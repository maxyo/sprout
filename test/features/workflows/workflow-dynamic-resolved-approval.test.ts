import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import {DataSource} from 'typeorm';
import {ApprovalService} from '../../../src/features/approvals/approval.service';
import {WorkflowActionSetEntity, WorkflowApprovalUseEntity} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {WorkflowActionJournalEntity, ApprovalDeliveryOutboxEntity} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {WaitRequestEntity} from '../../../src/features/workflows/entities/wait-request.entity';
import {ResumeEventEntity} from '../../../src/features/workflows/entities/resume-event.entity';
import {PrepareWorkflowActionSetSchema, WorkflowPersistedActionSetSchema} from '../../../src/features/workflows/engine/actions/action-contracts';
import {WorkflowActionAdapterRegistry, type WorkflowActionAdapter, type WorkflowActionAdapterContext} from '../../../src/features/workflows/engine/actions/workflow-action-adapter';
import {WorkflowActionSetService} from '../../../src/features/workflows/engine/actions/workflow-action-set.service';
import {compileDynamicWorkflowDsl} from '../../../src/features/workflows/engine/compiler';
import {stableJson, stableSha256, WORKFLOW_ENGINE_VERSION} from '../../../src/features/workflows/engine/common';
import {
    createDynamicWorkflowLaunchApprovalAttestation,
    createDynamicWorkflowLaunchApprovalSubject,
    resolveDynamicWorkflowApproval,
} from '../../../src/features/workflows/engine/dynamic-action-approval';
import {buildWorkflowReachabilityAttestation, resolveWorkflowGraphReachability} from '../../../src/features/workflows/engine/reachability';
import {WorkflowResultEnvelopeSchema} from '../../../src/features/workflows/engine/result-envelope';
import {WorkflowRuntimePolicySchema} from '../../../src/features/workflows/engine/runtime-policy';
import {WorkflowLiveExecutableRegistryService} from '../../../src/features/workflows/engine/runtime/workflow-live-executable-registry.service';
import {WorkflowEngineExecutableSnapshotSchema} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import {createApprovalTestMetrics} from '../approvals/approval-test-metrics';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const DIGEST_C = `sha256:${'c'.repeat(64)}`;
const TOOL_ID = 'example_query';
const PACKAGE_BINDING = {
    packageName: '@sprout/example', packageVersion: '1.0.0', artifactDigest: DIGEST_A,
    kind: 'tool' as const, id: TOOL_ID, descriptorDigest: DIGEST_B, handlerDigest: DIGEST_C,
};
type ApprovalLevel = 'none' | 'normal' | 'critical';

async function fixture(t: TestContext, resolvedLevel: ApprovalLevel, floor: ApprovalLevel = 'none', hasResolver = true) {
    const runId = randomUUID();
    const dataSource = new DataSource({
        type: 'better-sqlite3', database: ':memory:', synchronize: true,
        entities: [WorkflowRunEntity, WorkflowActionSetEntity, WorkflowApprovalUseEntity,
            WorkflowActionJournalEntity, ApprovalDeliveryOutboxEntity, WaitRequestEntity, ResumeEventEntity],
    });
    await dataSource.initialize();
    t.after(async () => {
        WorkflowLiveExecutableRegistryService.delete(runId);
        await dataSource.destroy();
    });
    const contract = {
        contractId: 'sprout://contracts/dynamic-resolved-query', schemaDigest: DIGEST_A,
        effectiveSchemaId: `sprout://contracts/dynamic-resolved-query#sha256=${DIGEST_A.slice(7)}`,
    };
    const graph = compileDynamicWorkflowDsl({
        dslVersion: 3, name: 'dynamic-resolved-query', entrypoint: true, agents: {},
        inputSchema: 'sprout://contracts/dynamic-resolved-input',
        outputSchema: 'sprout://contracts/dynamic-resolved-output',
        steps: {query: {tool: TOOL_ID, approval: 'inherited', with: {query: 'select 1'}}},
        returns: {status: 'ready'},
    }, {resolveToolDescriptor: () => ({
        effect: 'mutation', idempotent: true, surfaces: ['workflow'], integrationIds: [],
        descriptorDigest: PACKAGE_BINDING.descriptorDigest, requiredApproval: floor,
        packageRuntimeBinding: PACKAGE_BINDING, input: contract, inspection: contract, output: contract,
    })});
    const resolution = resolveDynamicWorkflowApproval({
        compiledWorkflow: graph, effectiveFloor: ({capabilityFloor}) => capabilityFloor,
    });
    const policy = {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']};
    const subject = createDynamicWorkflowLaunchApprovalSubject({
        compiledWorkflow: graph, approvalResolution: resolution, rootWorkflowRunId: runId,
        definitionId: randomUUID(), definitionDigest: DIGEST_B, inputDigest: DIGEST_B,
        launchCapabilityDigest: DIGEST_C, policyDigest: stableSha256(policy),
        ownerUserId: 'user-1', ownerTeamId: null, requiresApproval: floor !== 'none',
    });
    const attestation = createDynamicWorkflowLaunchApprovalAttestation({
        subject,
        authorization: floor === 'none' ? {outcome: 'not_required'} : {
            outcome: 'grant_consumed', grantId: 'launch-only-grant',
            consumptionIdempotencyKey: `dynamic-launch:${subject.subjectDigest}`,
        },
    });
    const runtimePolicy = WorkflowRuntimePolicySchema.parse({});
    const approvalContext = {
        requester: {userId: 'user-1', roles: []},
        approverConstraints: {userIds: [], externalUserIds: [], channels: [], teamIds: [], roles: [], requireRequesterMatch: false},
        deliveryReference: null,
    };
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse({
        contractId: 'sprout://contracts/workflow-executable-snapshot', engineVersion: WORKFLOW_ENGINE_VERSION,
        source: {type: 'dynamic-v1', definitionId: subject.definitionId, digest: subject.definitionDigest},
        workflowDisplayName: null, dynamicWorkflowSource: null, dynamicWorkflowSourceDigest: null,
        catalogSnapshotId: 'catalog-1', catalogSnapshotHash: DIGEST_A,
        packageName: '@sprout/example', packageVersion: '1.0.0', sourcePath: 'dynamic.yaml',
        graph, inputSchema: {}, outputSchema: {}, inputDigest: subject.inputDigest,
        reachability: buildWorkflowReachabilityAttestation(subject.inputDigest, [
            resolveWorkflowGraphReachability({graph, inputs: undefined}),
        ]),
        runtimePolicy, runtimePolicyDigest: stableSha256(runtimePolicy), resultDelivery: 'none',
        approval: {policy, policyDigest: stableSha256(policy), ...approvalContext, contextDigest: stableSha256(approvalContext)},
        dynamicApproval: resolution, dynamicLaunchApprovalSubject: subject, contracts: {},
        definitions: [{
            workflowConfigId: null, catalogSnapshotId: 'catalog-1', name: graph.name,
            packageName: '@sprout/example', packageVersion: '1.0.0', sourcePath: 'dynamic.yaml',
            yamlDigest: DIGEST_A, graphDigest: graph.graphDigest, graph,
            inputSchema: {}, outputSchema: {}, packageRuntimePolicy: {}, packagePolicyDigest: stableSha256({}),
            agentBindings: [], agentBindingsDigest: stableSha256([]), runtimePolicy,
        }],
        agentSnapshots: [], modelDecisions: [], actionBindings: [], inputValidatorBindings: [],
        questionResponderBindings: [], packageModuleArtifacts: [], packageInvocationConfigs: [], standalonePackageMutation: null,
    });
    const startedAt = new Date();
    const resultEnvelope = WorkflowResultEnvelopeSchema.parse({
        runId, status: 'running', output: null, error: null, recovery: null,
        runtimeMetadata: {catalogSnapshotHash: DIGEST_A, workflowGraphHash: graph.graphDigest, executionEpoch: 2,
            createdAt: startedAt.toISOString(), startedAt: startedAt.toISOString(), finishedAt: null, durationMs: null},
    });
    await dataSource.getRepository(WorkflowRunEntity).save({
        id: runId, workflowName: graph.name, scope: 'personal', ownerUserId: 'user-1', direction: null,
        createdByUserId: 'user-1', workflowConfigId: null, catalogSnapshotId: 'catalog-1', workflowSource: 'dynamic',
        dynamicWorkflowDefinitionId: subject.definitionId, dynamicWorkflowDefinitionDigest: subject.definitionDigest,
        dynamicLaunchApprovalAttestationJson: stableJson(attestation), launchChannel: 'mcp',
        leaseOwnerId: 'worker-1', executionEpoch: 2, leaseToken: 'lease-2', executionPhase: 'source',
        executableSnapshotJson: stableJson(snapshot), launchExecutableDigest: graph.graphDigest,
        launchInputDigest: subject.inputDigest, launchCapabilityDigest: subject.launchCapabilityDigest,
        launchPolicyDigest: subject.policyDigest, heartbeatAt: startedAt, lockExpiresAt: new Date(Date.now() + 60_000),
        status: 'running', workflowConfigJson: '{}', inputsJson: '{}', callerContextJson: '{}',
        connectionBindingsJson: stableJson({selectors: {}, models: [], integrations: []}), runtimePolicyJson: '{}',
        resultEnvelopeJson: stableJson(resultEnvelope), completionSequence: 0, startedAt,
    });
    const resolutions: Array<Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>> = [];
    const dispatches: ApprovalLevel[] = [];
    const inspections: ApprovalLevel[] = [];
    const adapter: WorkflowActionAdapter = {
        operation: TOOL_ID,
        admission: {capabilityDigest: DIGEST_A, requiredIntegrations: [], requiredApproval: floor,
            requestBindingRef: null, packageRuntimeBinding: PACKAGE_BINDING},
        ...(hasResolver ? {resolveApproval: async (context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>) => {
            resolutions.push(context);
            return resolvedLevel;
        }} : {}),
        inspect: async (context) => {
            inspections.push(context.approvalLevel);
            return {decision: context.phase === 'before_dispatch' ? 'dispatch' : 'applied',
                evidence: null, authoritativeLookup: 'example.read', pollAfterMs: null};
        },
        dispatch: async (context) => { dispatches.push(context.approvalLevel); },
    };
    const registry = new WorkflowActionAdapterRegistry();
    registry.setPackageDelegate({
        mutationToolNames: () => [TOOL_ID], activeMutationToolBinding: () => PACKAGE_BINDING,
        mutationToolAdmission: () => adapter.admission, mutationToolAdapter: () => adapter,
    });
    const approvals = new ApprovalService(dataSource, createApprovalTestMetrics());
    const service = new WorkflowActionSetService(dataSource, approvals, registry, new WorkflowLiveExecutableRegistryService());
    const input = PrepareWorkflowActionSetSchema.parse({
        workflowRunId: runId, executionEpoch: 2, leaseToken: 'lease-2', stepId: 'query', stepAttemptId: 17,
        ownerKey: 'query-1', approvalLevel: 'none', workflowDigest: graph.graphDigest,
        capabilityDigest: subject.launchCapabilityDigest, policyDigest: subject.policyDigest,
        authorization: {kind: 'dynamic_launch', compiledStepId: 'query', approvalResolution: resolution,
            launchApprovalSubject: subject, launchApprovalAttestation: attestation},
        actions: [{id: 'invoke', operation: TOOL_ID, capabilityDigest: DIGEST_A, bindingRefs: [],
            selectedBindingRef: null, packageRuntimeBinding: PACKAGE_BINDING,
            requestBytes: Buffer.from('{"query":"select 1"}'), guards: []}],
    });
    const options = {signal: new AbortController().signal, timeoutMs: 5_000, bindings: []};
    const lease = {workflowRunId: runId, executionEpoch: 2, leaseToken: 'lease-2'};
    return {dataSource, service, approvals, input, options, lease, attestation, subject, resolutions, inspections, dispatches};
}

for (const level of ['none', 'normal', 'critical'] as const) {
    void test(`dynamic launch none resolves to ${level} and persists the corresponding authorization`, async (t) => {
        const f = await fixture(t, level);
        const prepared = await f.service.prepareOrAdoptExact(f.input, f.options);
        assert.equal(prepared.approvalLevel, level);
        const stored = await f.dataSource.getRepository(WorkflowActionSetEntity).findOneByOrFail({id: prepared.id});
        const snapshot = WorkflowPersistedActionSetSchema.parse(JSON.parse(stored.requestBytesJson) as unknown);
        assert.equal(snapshot.approvalLevel, level);
        assert.deepEqual(snapshot.authorization, level === 'none' ? f.input.authorization : {kind: 'exact_action'});
        assert.equal(stableSha256(snapshot), stored.actionDigest);
        assert.equal((await f.service.prepareOrAdoptExact(f.input, f.options)).id, prepared.id);
        assert.ok(f.resolutions.length > 0);
        assert.equal(Buffer.from(f.resolutions[0].requestBytes).toString(), '{"query":"select 1"}');
        assert.deepEqual(f.resolutions[0].bindingAuthority.packageRuntimeBinding, PACKAGE_BINDING);
        assert.equal(await f.dataSource.getRepository(WorkflowApprovalUseEntity).count(), 0);
        if (level === 'none') {
            const result = await f.service.execute({...f.lease, actionSetId: prepared.id}, f.options);
            assert.equal(result.outcome, 'applied');
            assert.deepEqual(f.dispatches, ['none']);
        } else {
            await assert.rejects(f.service.execute({...f.lease, actionSetId: prepared.id}, f.options), /requires approval before execution/u);
            assert.deepEqual(f.inspections, []);
            assert.deepEqual(f.dispatches, []);
            assert.equal((await f.dataSource.getRepository(WorkflowActionJournalEntity).findOneByOrFail({workflowRunId: f.lease.workflowRunId})).status, 'planned');
        }
    });
}

void test('a none-level launch cannot dispatch a resolved critical write before a fresh exact grant', async (t) => {
    const f = await fixture(t, 'critical');
    assert.equal(f.subject.requiredApproval, 'none');
    assert.equal(f.attestation.authorization.outcome, 'not_required');
    const prepared = await f.service.prepare(f.input, f.options);
    await assert.rejects(f.service.execute({...f.lease, actionSetId: prepared.id}, f.options), /requires approval/u);
    const authorization = await f.service.requestApproval({
        ...f.lease, actionSetId: prepared.id,
        policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']},
    });
    assert.equal(authorization.authorized, false);
    if (authorization.authorized) assert.fail('Expected a fresh exact approval request.');
    const wait = await f.dataSource.getRepository(WaitRequestEntity).findOneByOrFail({id: authorization.waitRequestId});
    assert.equal(wait.approvalLevel, 'critical');
    assert.equal(wait.subjectKind, 'workflow_action_set');
    assert.ok(wait.subjectKey?.includes(prepared.actionDigest));
    assert.equal(await f.dataSource.getRepository(WorkflowApprovalUseEntity).count(), 0);
    assert.deepEqual(f.dispatches, []);
    assert.equal(await f.approvals.resolve(authorization.waitRequestId, 'approve', null, 'dynamic-write-approval'), 'resolved');
    await f.service.consumeApproval({...f.lease, actionSetId: prepared.id, approvalId: authorization.waitRequestId});
    const result = await f.service.execute({...f.lease, actionSetId: prepared.id}, f.options);
    assert.equal(result.outcome, 'applied');
    assert.deepEqual(f.dispatches, ['critical']);
    const use = await f.dataSource.getRepository(WorkflowApprovalUseEntity).findOneByOrFail({actionSetId: prepared.id});
    assert.equal(use.approvalId, authorization.waitRequestId);
    assert.equal(use.actionDigest, prepared.actionDigest);
});

void test('dynamic resolver rejects invalid launch proof and exact bindings before resolution or persistence', async (t) => {
    const f = await fixture(t, 'critical', 'normal');
    assert.equal(f.input.authorization?.kind, 'dynamic_launch');
    if (f.input.authorization?.kind !== 'dynamic_launch') assert.fail('Expected inherited launch authorization.');
    const pending = createDynamicWorkflowLaunchApprovalAttestation({
        subject: f.subject, authorization: {outcome: 'authorization_required'},
    });
    await assert.rejects(f.service.prepare({...f.input, authorization: {
        ...f.input.authorization, launchApprovalAttestation: pending,
    }}, f.options), /grant has not been consumed/u);
    await f.dataSource.getRepository(WorkflowRunEntity).update({id: f.lease.workflowRunId}, {
        dynamicLaunchApprovalAttestationJson: stableJson(pending),
    });
    await assert.rejects(f.service.prepare(f.input, f.options), /does not match the persisted attestation/u);
    await f.dataSource.getRepository(WorkflowRunEntity).update({id: f.lease.workflowRunId}, {
        dynamicLaunchApprovalAttestationJson: stableJson(f.attestation),
    });
    await assert.rejects(f.service.prepare({...f.input, workflowDigest: DIGEST_B}, f.options), /launch authorization is invalid/u);
    await assert.rejects(f.service.prepare({...f.input, actions: f.input.actions.map((action) => ({
        ...action, packageRuntimeBinding: {...PACKAGE_BINDING, handlerDigest: DIGEST_A},
    }))}, f.options), /capability admission changed/u);
    await assert.rejects(f.service.prepare({...f.input, actions: f.input.actions.map((action) => ({
        ...action, bindingRefs: [DIGEST_A], selectedBindingRef: DIGEST_A,
    }))}, f.options), /cannot resolve admitted binding/u);
    assert.deepEqual(f.resolutions, []);
    assert.deepEqual(f.inspections, []);
    assert.deepEqual(f.dispatches, []);
    assert.equal(await f.dataSource.getRepository(WorkflowActionSetEntity).count(), 0);
    assert.equal(await f.dataSource.getRepository(WorkflowActionJournalEntity).count(), 0);
});

void test('an inherited action cannot use exact authorization without a resolver or with none-level approval', async (t) => {
    const unresolved = await fixture(t, 'none', 'none', false);
    await assert.rejects(unresolved.service.prepare({...unresolved.input,
        authorization: {kind: 'exact_action'}, approvalLevel: 'critical',
    }, unresolved.options), /requires launch authorization/u);
    const none = await fixture(t, 'none');
    await assert.rejects(none.service.prepare({...none.input,
        authorization: {kind: 'exact_action'}, approvalLevel: 'none',
    }, none.options), /requires launch authorization/u);
    assert.deepEqual(none.resolutions, []);
    assert.equal(await none.dataSource.getRepository(WorkflowActionSetEntity).count(), 0);
    assert.equal(await unresolved.dataSource.getRepository(WorkflowActionSetEntity).count(), 0);
});
