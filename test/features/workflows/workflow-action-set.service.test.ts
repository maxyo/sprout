import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import type {ApprovalSubject} from '../../../src/features/approvals/approval-contracts';
import {
    ApprovalAuthorizationFenceError,
    ApprovalService,
} from '../../../src/features/approvals/approval.service';
import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';
import type {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {
    WorkflowActionSetEntity,
    WorkflowApprovalUseEntity,
} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {ResumeEventEntity} from '../../../src/features/workflows/entities/resume-event.entity';
import {
    ApprovalDeliveryOutboxEntity,
    WorkflowActionJournalEntity,
} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {WaitRequestEntity} from '../../../src/features/workflows/entities/wait-request.entity';
import {
    PrepareWorkflowActionSetSchema,
    WorkflowPersistedActionSetSchema,
    type WorkflowActionInspection,
} from '../../../src/features/workflows/engine/actions/action-contracts';
import {
    WorkflowActionAdapterRegistry,
    type WorkflowActionAdapter,
    type WorkflowActionAdapterContext,
} from '../../../src/features/workflows/engine/actions/workflow-action-adapter';
import {
    WorkflowActionFenceError,
    WorkflowActionProtocolError,
    WorkflowActionReconciliationLimitError,
    WorkflowActionSetService,
} from '../../../src/features/workflows/engine/actions/workflow-action-set.service';
import {
    workflowIntegrationBindingRef,
} from '../../../src/features/workflows/engine/action-admission';
import {
    WorkflowResultEnvelopeSchema,
} from '../../../src/features/workflows/engine/result-envelope';
import {
    stableJson,
    stableSha256,
    WORKFLOW_ENGINE_VERSION,
    workflowRuntimeStepId,
} from '../../../src/features/workflows/engine/common';
import {
    compileDynamicWorkflowDsl,
    compileWorkflowDsl,
    type CompiledWorkflowGraph,
    type WorkflowResolvedToolDescriptor,
} from '../../../src/features/workflows/engine/compiler';
import {
    createDynamicWorkflowLaunchApprovalAttestation,
    createDynamicWorkflowLaunchApprovalSubject,
    resolveDynamicWorkflowApproval,
} from '../../../src/features/workflows/engine/dynamic-action-approval';
import {
    buildWorkflowReachabilityAttestation,
    resolveWorkflowGraphReachability,
} from '../../../src/features/workflows/engine/reachability';
import {
    WorkflowRuntimePolicySchema,
} from '../../../src/features/workflows/engine/runtime-policy';
import {
    WorkflowEngineExecutableSnapshotSchema,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import {
    WorkflowActionReconciliationWorkerService,
} from '../../../src/features/workflows/engine/runtime/workflow-action-reconciliation-worker.service';
import {WorkflowLiveExecutableRegistryService} from '../../../src/features/workflows/engine/runtime/workflow-live-executable-registry.service';
import {
    parseWorkflowActionApprovalDelivery,
} from '../../../src/features/channels/core/workflow-question-delivery';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const DIGEST_C = `sha256:${'c'.repeat(64)}`;
const EXAMPLE_TOOL_ID = 'example_publish';
const PACKAGE_ACTION_BINDING = {
    packageName: '@sprout/example',
    packageVersion: '1.0.0',
    artifactDigest: DIGEST_A,
    kind: 'tool' as const,
    id: EXAMPLE_TOOL_ID,
    descriptorDigest: DIGEST_B,
    handlerDigest: DIGEST_C,
};

class TestCipher {
    isReady(): boolean {
        return true;
    }

    encrypt(plaintext: string): string {
        return plaintext;
    }

    decrypt(value: string): string {
        return value;
    }
}

void test('action-set contracts are strict and reject duplicate actions or unresolved guards', () => {
    const valid = prepareInput(Uint8Array.from(Buffer.from('request', 'utf8')));
    const validAction = valid.actions[0];
    assert.ok(validAction);
    assert.equal(PrepareWorkflowActionSetSchema.safeParse(valid).success, true);
    assert.equal(PrepareWorkflowActionSetSchema.safeParse({
        ...valid,
        visibility: 'internal',
    }).success, false);
    assert.equal(PrepareWorkflowActionSetSchema.safeParse({
        ...valid,
        actions: [...valid.actions, {...validAction}],
    }).success, false);
    assert.equal(PrepareWorkflowActionSetSchema.safeParse({
        ...valid,
        actions: [{
            ...validAction,
            guards: [{kind: 'resource_digest', expectedDigest: 'not-a-digest'}],
        }],
    }).success, false);
    assert.equal(PrepareWorkflowActionSetSchema.safeParse({
        ...valid,
        mutationRetries: 1,
    }).success, false);
    const withoutStepAttempt: Record<string, unknown> = {...valid};
    delete withoutStepAttempt.stepAttemptId;
    assert.equal(
        PrepareWorkflowActionSetSchema.safeParse(withoutStepAttempt).success,
        false,
    );
});

void test('action-set preparation rejects prototype keys in JSON request objects', async () => {
    const fixture = await createFixture();
    try {
        fixture.registry.register(noopAdapter());
        for (const key of ['__proto__', 'prototype', 'constructor']) {
            const requestBytes = Uint8Array.from(Buffer.from(
                `{"payload":{"${key}":{"polluted":true}}}`,
                'utf8',
            ));
            await assert.rejects(
                () => fixture.service.prepare(
                    PrepareWorkflowActionSetSchema.parse(prepareInput(requestBytes)),
                ),
                (error: unknown) =>
                    error instanceof WorkflowActionProtocolError
                    && /unsafe object key/iu.test(error.message),
            );
        }
        assert.equal(({} as {polluted?: boolean}).polluted, undefined);
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('action adapter admission preserves a deep-copied engine descriptor', () => {
    const registry = new WorkflowActionAdapterRegistry();
    const descriptorIdentity = {
        namespace: 'example',
        descriptorVersion: 1,
        operation: 'example.publish',
        requestContractId: 'sprout://contracts/example-publish-request',
        requestSchemaDigest: DIGEST_A,
        resultContractId: 'sprout://contracts/example-publish-result',
        resultSchemaDigest: DIGEST_B,
        requiredApproval: 'normal' as const,
        requestBindingRef: null,
    };
    const engineDescriptor = {
        ...descriptorIdentity,
        descriptorDigest: stableSha256(descriptorIdentity),
    };
    const capabilityDigest = stableSha256({
        kind: 'engine_builtin_action_admission',
        descriptorDigest: engineDescriptor.descriptorDigest,
        requiredIntegrations: [],
    });
    registry.register({
        operation: 'example.publish',
        admission: {
            capabilityDigest,
            requiredIntegrations: [],
            requiredApproval: 'normal',
            requestBindingRef: null,
            engineDescriptor,
        },
        inspect: async () => ({
            decision: 'not_applied',
            evidence: null,
            authoritativeLookup: null,
            pollAfterMs: null,
        }),
        dispatch: async () => undefined,
    });

    const first = registry.getAdmission('example.publish');
    assert.deepEqual(first.engineDescriptor, engineDescriptor);
    assert.ok(first.engineDescriptor);
    first.engineDescriptor.namespace = 'mutated-copy';
    assert.deepEqual(
        registry.getAdmission('example.publish').engineDescriptor,
        engineDescriptor,
    );
});

void test('action set persists exact ordered bytes, consumes one exact approval, and dispatches once', async () => {
    const fixture = await createFixture();
    try {
        const dispatched: string[] = [];
        const dispatchContexts: WorkflowActionAdapterContext[] = [];
        const inspected: WorkflowActionAdapterContext[] = [];
        const packageAdapter: WorkflowActionAdapter = {
            operation: EXAMPLE_TOOL_ID,
            admission: {
                capabilityDigest: DIGEST_A,
                requiredIntegrations: [],
                requiredApproval: 'normal',
                requestBindingRef: null,
                packageRuntimeBinding: PACKAGE_ACTION_BINDING,
            },
            inspect: async (context): Promise<WorkflowActionInspection> => {
                inspected.push(context);
                if (context.phase === 'before_dispatch') {
                    context.requestBytes.fill(0);
                    return {
                        decision: 'dispatch',
                        evidence: {
                            version: 1,
                            secret: `origin-${context.actionId}`,
                        },
                        authoritativeLookup: null,
                        pollAfterMs: null,
                    };
                }
                return {
                    decision: 'applied',
                    evidence: {providerId: 'published-1', secret: 'observed-secret'},
                    authoritativeLookup: 'example.getPublished',
                    pollAfterMs: null,
                };
            },
            dispatch: async (context) => {
                dispatched.push(Buffer.from(context.requestBytes).toString('utf8'));
                dispatchContexts.push({
                    ...context,
                    phase: 'after_dispatch',
                    dispatchError: null,
                });
                const activeJournal = await fixture.dataSource
                    .getRepository(WorkflowActionJournalEntity)
                    .findOneByOrFail({
                        workflowRunId: context.workflowRunId,
                        status: 'dispatching',
                    });
                const persistedPayload = JSON.parse(
                    activeJournal.resultJson ?? '',
                ) as {
                    originInspection: unknown;
                    result: unknown;
                };
                assert.deepEqual(persistedPayload.originInspection, context.originInspection);
                assert.equal(persistedPayload.result, null);
            },
        };
        fixture.registry.setPackageDelegate({
            mutationToolNames: () => [EXAMPLE_TOOL_ID],
            activeMutationToolBinding: () => PACKAGE_ACTION_BINDING,
            mutationToolAdmission: () => packageAdapter.admission,
            mutationToolAdapter: (binding) => {
                assert.deepEqual(binding, PACKAGE_ACTION_BINDING);
                return packageAdapter;
            },
        });
        const exactRequest = '{"method":"POST","path":"/reports/1","secret":"request-secret"}';
        const secondRequest = '{"method":"POST","path":"/audit/1"}';
        const baseInput = prepareInput(Uint8Array.from(Buffer.from(exactRequest, 'utf8')));
        const firstAction = baseInput.actions[0];
        assert.ok(firstAction);
        const prepared = await fixture.service.prepare({
            ...baseInput,
            actions: [
                {
                    ...firstAction,
                    operation: EXAMPLE_TOOL_ID,
                    packageRuntimeBinding: PACKAGE_ACTION_BINDING,
                },
                {
                    id: 'publish-audit',
                    operation: EXAMPLE_TOOL_ID,
                    capabilityDigest: DIGEST_A,
                    bindingRefs: [],
                    selectedBindingRef: null,
                    packageRuntimeBinding: PACKAGE_ACTION_BINDING,
                    requestBytes: Uint8Array.from(Buffer.from(secondRequest, 'utf8')),
                    guards: [],
                },
            ],
        });

        const stored = await fixture.dataSource.getRepository(WorkflowActionSetEntity)
            .findOneByOrFail({id: prepared.id});
        assert.doesNotThrow(() => JSON.parse(stored.requestBytesJson));
        assert.doesNotMatch(stored.requestBytesJson, /request-secret/u);
        assert.equal(stored.status, 'prepared');
        const persistedSnapshot = JSON.parse(
            fixture.cipher.decrypt(stored.requestBytesJson),
        ) as Record<string, unknown>;
        const legacySnapshot = {...persistedSnapshot};
        delete legacySnapshot.catalogSnapshotId;
        delete legacySnapshot.stepAttemptId;
        assert.equal(
            stableSha256(WorkflowPersistedActionSetSchema.parse(legacySnapshot)),
            stableSha256(legacySnapshot),
            'legacy snapshots must not acquire digest-changing defaults',
        );
        const journals = await fixture.dataSource.getRepository(WorkflowActionJournalEntity)
            .findBy({workflowRunId: 'run-1'});
        assert.equal(journals.length, 2);
        assert.equal(journals.every(({status}) => status === 'planned'), true);

        const authorization = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            policy: {
                mode: 'full_auto',
                allowedModes: ['full_auto'],
                minimumNoApprovalLevel: 'critical',
            },
        });
        assert.equal(authorization.authorized, true);
        if (!authorization.authorized) assert.fail('Expected a policy grant.');
        const authorizationRetry = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            policy: {
                mode: 'full_auto',
                allowedModes: ['full_auto'],
                minimumNoApprovalLevel: 'critical',
            },
        });
        assert.equal(authorizationRetry.authorized, true);
        if (!authorizationRetry.authorized) assert.fail('Expected the persisted exact grant.');
        assert.equal(authorizationRetry.grantId, authorization.grantId);
        const consumed = await fixture.service.consumeApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            approvalId: authorization.grantId,
        });
        const consumedAgain = await fixture.service.consumeApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            approvalId: authorization.grantId,
        });
        assert.equal(consumedAgain.useToken, consumed.useToken);
        assert.equal(
            await fixture.dataSource.getRepository(WorkflowApprovalUseEntity).count(),
            1,
        );

        const result = await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, executionOptions());
        assert.equal(result.status, 'completed');
        assert.equal(result.outcome, 'applied');
        assert.deepEqual(dispatched, [exactRequest, secondRequest]);
        assert.deepEqual(inspected.map(({phase}) => phase), [
            'before_dispatch',
            'after_dispatch',
            'before_dispatch',
            'after_dispatch',
        ]);
        assert.deepEqual(
            inspected.map(({bindingAuthority}) => bindingAuthority.packageRuntimeBinding),
            Array.from({length: 4}, () => PACKAGE_ACTION_BINDING),
        );
        assert.deepEqual(
            inspected.map(({catalogSnapshotId, stepAttemptId}) => ({
                catalogSnapshotId,
                stepAttemptId,
            })),
            Array.from({length: 4}, () => ({
                catalogSnapshotId: 'catalog-1',
                stepAttemptId: 17,
            })),
        );
        assert.deepEqual(
            inspected.map(({phase, originInspection}) => ({
                phase,
                originInspection,
            })),
            [
                {phase: 'before_dispatch', originInspection: null},
                {
                    phase: 'after_dispatch',
                    originInspection: {
                        decision: 'dispatch',
                        evidence: {version: 1, secret: 'origin-publish-report'},
                        authoritativeLookup: null,
                        pollAfterMs: null,
                    },
                },
                {phase: 'before_dispatch', originInspection: null},
                {
                    phase: 'after_dispatch',
                    originInspection: {
                        decision: 'dispatch',
                        evidence: {version: 1, secret: 'origin-publish-audit'},
                        authoritativeLookup: null,
                        pollAfterMs: null,
                    },
                },
            ],
        );
        assert.equal(dispatchContexts.length, 2);
        assert.equal(
            dispatchContexts.every(({originInspection}) => originInspection !== null),
            true,
        );

        const repeated = await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, executionOptions());
        assert.deepEqual(repeated, result);
        assert.deepEqual(dispatched, [exactRequest, secondRequest]);
        const journal = await fixture.dataSource.getRepository(WorkflowActionJournalEntity)
            .findOneByOrFail({actionName: EXAMPLE_TOOL_ID});
        assert.equal(journal.status, 'observed');
        assert.match(journal.resultJson ?? '', /observed-secret/u);
        assert.match(journal.resultJson ?? '', /origin-publish-/u);
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('package none-level action sets execute without approval consumption and survive readResult restart', async () => {
    const fixture = await createFixture();
    try {
        const inspectApprovalLevels: WorkflowActionAdapterContext['approvalLevel'][] = [];
        const dispatchApprovalLevels: WorkflowActionAdapterContext['approvalLevel'][] = [];
        const packageAdapter: WorkflowActionAdapter = {
            operation: EXAMPLE_TOOL_ID,
            admission: {
                capabilityDigest: DIGEST_A,
                requiredIntegrations: [],
                requiredApproval: 'none',
                requestBindingRef: null,
                packageRuntimeBinding: PACKAGE_ACTION_BINDING,
            },
            inspect: async (context): Promise<WorkflowActionInspection> => {
                inspectApprovalLevels.push(context.approvalLevel);
                return {
                    decision: 'dispatch',
                    evidence: {packageToolRequest: {target: 'resource-1'}},
                    authoritativeLookup: null,
                    pollAfterMs: null,
                };
            },
            dispatch: async (context) => {
                dispatchApprovalLevels.push(context.approvalLevel);
                return {
                    decision: 'applied',
                    evidence: {
                        packageToolRequest: {target: 'resource-1'},
                        packageToolResult: {accepted: true},
                    },
                    authoritativeLookup: null,
                    pollAfterMs: null,
                };
            },
        };
        fixture.registry.setPackageDelegate({
            mutationToolNames: () => [EXAMPLE_TOOL_ID],
            activeMutationToolBinding: () => PACKAGE_ACTION_BINDING,
            mutationToolAdmission: () => packageAdapter.admission,
            mutationToolAdapter: () => packageAdapter,
        });
        const base = prepareInput(
            Uint8Array.from(Buffer.from('{"target":"resource-1"}', 'utf8')),
            {approvalLevel: 'none'},
        );
        const action = base.actions[0];
        assert.ok(action);
        const prepared = await fixture.service.prepare({
            ...base,
            actions: [{
                ...action,
                operation: EXAMPLE_TOOL_ID,
                packageRuntimeBinding: PACKAGE_ACTION_BINDING,
            }],
        });

        await assert.rejects(
            fixture.service.requestApproval({
                workflowRunId: 'run-1',
                executionEpoch: 2,
                leaseToken: 'lease-2',
                actionSetId: prepared.id,
                policy: {
                    mode: 'full_auto',
                    allowedModes: ['full_auto'],
                },
            }),
            /does not allow approval requests/u,
        );

        await fixture.dataSource.getRepository(WorkflowActionSetEntity).update(
            {id: prepared.id},
            {status: 'waiting'},
        );
        await assert.rejects(
            fixture.service.consumeApproval({
                workflowRunId: 'run-1',
                executionEpoch: 2,
                leaseToken: 'lease-2',
                actionSetId: prepared.id,
                approvalId: 'approval-none',
            }),
            /does not allow approval consumption/u,
        );
        await fixture.dataSource.getRepository(WorkflowActionSetEntity).update(
            {id: prepared.id},
            {status: 'prepared'},
        );

        const result = await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, executionOptions());
        assert.equal(result.status, 'completed');
        assert.equal(result.outcome, 'applied');
        assert.equal(
            await fixture.dataSource.getRepository(WorkflowApprovalUseEntity).count(),
            0,
        );
        assert.deepEqual(inspectApprovalLevels, ['none']);
        assert.deepEqual(dispatchApprovalLevels, ['none']);

        const restartedService = new WorkflowActionSetService(
            fixture.dataSource,
            fixture.approvals,
            fixture.registry,
            new WorkflowLiveExecutableRegistryService(),
        );
        assert.deepEqual(
            await restartedService.readResult({
                workflowRunId: 'run-1',
                executionEpoch: 2,
                leaseToken: 'lease-2',
                actionSetId: prepared.id,
            }),
            result,
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('prepare rejects approval below the adapter floor before persistence', async () => {
    const fixture = await createFixture();
    try {
        fixture.registry.register(noopAdapter());
        await assert.rejects(
            fixture.service.prepare(prepareInput(
                Uint8Array.from(Buffer.from('request', 'utf8')),
                {approvalLevel: 'none'},
            )),
            (error: unknown) =>
                error instanceof WorkflowActionProtocolError
                && /below required floor "normal"/u.test(error.message),
        );
        assert.equal(
            await fixture.dataSource.getRepository(WorkflowActionSetEntity).count(),
            0,
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('inherited dynamic action preparation requires the exact persisted launch authorization', async () => {
    const fixture = await createFixture();
    try {
        const packageAdapter: WorkflowActionAdapter = {
            operation: EXAMPLE_TOOL_ID,
            admission: {
                capabilityDigest: DIGEST_A,
                requiredIntegrations: [],
                requiredApproval: 'normal',
                requestBindingRef: null,
                packageRuntimeBinding: PACKAGE_ACTION_BINDING,
            },
            inspect: async (): Promise<WorkflowActionInspection> => ({
                decision: 'not_applied',
                evidence: null,
                authoritativeLookup: null,
                pollAfterMs: null,
            }),
            dispatch: async () => undefined,
        };
        fixture.registry.setPackageDelegate({
            mutationToolNames: () => [EXAMPLE_TOOL_ID],
            activeMutationToolBinding: () => PACKAGE_ACTION_BINDING,
            mutationToolAdmission: () => packageAdapter.admission,
            mutationToolAdapter: () => packageAdapter,
        });
        const graph = compileDynamicWorkflowDsl({
            dslVersion: 3,
            name: 'dynamic-action-service-test',
            entrypoint: true,
            agents: {},
            inputSchema: 'sprout://contracts/dynamic-action-service-input',
            outputSchema: 'sprout://contracts/dynamic-action-service-output',
            steps: {
                mutate: {
                    tool: EXAMPLE_TOOL_ID,
                    approval: 'inherited',
                    with: {target: 'report-1'},
                },
                mutateOther: {
                    tool: EXAMPLE_TOOL_ID,
                    approval: 'inherited',
                    with: {target: 'report-1'},
                },
            },
            returns: {status: 'ready'},
        }, {
            resolveToolDescriptor: () => dynamicPackageToolDescriptor(),
        });
        const resolution = resolveDynamicWorkflowApproval({
            compiledWorkflow: graph,
            effectiveFloor: ({capabilityFloor}) => capabilityFloor,
        });
        const subject = createDynamicWorkflowLaunchApprovalSubject({
            compiledWorkflow: graph,
            approvalResolution: resolution,
            rootWorkflowRunId: 'run-1',
            definitionId: '11111111-1111-4111-8111-111111111111',
            definitionDigest: DIGEST_B,
            inputDigest: DIGEST_B,
            launchCapabilityDigest: DIGEST_C,
            policyDigest: DIGEST_A,
            ownerUserId: 'user-1',
            ownerTeamId: null,
            requiresApproval: true,
        });
        const pendingAttestation = createDynamicWorkflowLaunchApprovalAttestation({
            subject,
            authorization: {outcome: 'authorization_required'},
        });
        const consumedAttestation = createDynamicWorkflowLaunchApprovalAttestation({
            subject,
            authorization: {
                outcome: 'grant_consumed',
                grantId: 'dynamic-grant-1',
                consumptionIdempotencyKey: `dynamic-launch:${subject.subjectDigest}`,
            },
        });
        WorkflowLiveExecutableRegistryService.set('run-1', {graph} as never);
        await fixture.dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'run-1'},
            {
                workflowName: graph.name,
                workflowConfigId: null,
                workflowSource: 'dynamic',
                dynamicWorkflowDefinitionId: subject.definitionId,
                dynamicWorkflowDefinitionDigest: subject.definitionDigest,
                launchExecutableDigest: subject.graphDigest,
                launchInputDigest: subject.inputDigest,
                launchCapabilityDigest: subject.launchCapabilityDigest,
                launchPolicyDigest: subject.policyDigest,
                dynamicLaunchApprovalAttestationJson: stableJson(consumedAttestation),
            },
        );
                const base = prepareInput(
            Uint8Array.from(Buffer.from('{"target":"report-1"}', 'utf8')),
            {approvalLevel: 'none'},
        );
        const action = base.actions[0];
        assert.ok(action);
        const dynamicInput = {
            ...base,
            stepId: 'mutate',
            workflowDigest: graph.graphDigest,
            capabilityDigest: subject.launchCapabilityDigest,
            policyDigest: subject.policyDigest,
            authorization: {
                kind: 'dynamic_launch' as const,
                compiledStepId: 'mutate',
                approvalResolution: resolution,
                launchApprovalSubject: subject,
                launchApprovalAttestation: consumedAttestation,
            },
            actions: [{
                ...action,
                id: 'invoke',
                operation: EXAMPLE_TOOL_ID,
                packageRuntimeBinding: PACKAGE_ACTION_BINDING,
            }],
        };

        await assert.rejects(
            fixture.service.prepare({
                ...dynamicInput,
                approvalLevel: 'normal',
                authorization: {kind: 'exact_action'},
            }),
            /requires launch authorization/u,
        );
        await assert.rejects(
            fixture.service.prepare({
                ...dynamicInput,
                approvalLevel: 'normal',
                authorization: {kind: 'exact_action'},
                workflowDigest: DIGEST_A,
            }),
            /mismatched workflow digest/u,
        );
        await assert.rejects(
            fixture.service.prepare({
                ...dynamicInput,
                authorization: {
                    ...dynamicInput.authorization,
                    launchApprovalAttestation: pendingAttestation,
                },
            }),
            /grant has not been consumed/u,
        );
        await assert.rejects(
            fixture.service.prepare({
                ...dynamicInput,
                authorization: {
                    ...dynamicInput.authorization,
                    compiledStepId: 'mutateOther',
                },
            }),
            /does not match its workflow run/u,
        );
        await fixture.dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'run-1'},
            {dynamicLaunchApprovalAttestationJson: stableJson(pendingAttestation)},
        );
        await assert.rejects(
            fixture.service.prepare(dynamicInput),
            /does not match the persisted attestation/u,
        );
        await fixture.dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'run-1'},
            {dynamicLaunchApprovalAttestationJson: stableJson(consumedAttestation)},
        );

        const prepared = await fixture.service.prepare(dynamicInput);
        assert.equal(prepared.approvalLevel, 'none');
        const entity = await fixture.dataSource.getRepository(WorkflowActionSetEntity)
            .findOneByOrFail({id: prepared.id});
        const snapshot = WorkflowPersistedActionSetSchema.parse(JSON.parse(
            fixture.cipher.decrypt(entity.requestBytesJson),
        ) as unknown);
        assert.equal(snapshot.authorization.kind, 'dynamic_launch');
        assert.equal(stableSha256(snapshot), entity.actionDigest);
        assert.equal(
            await fixture.dataSource.getRepository(WorkflowApprovalUseEntity).count(),
            0,
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('catalog child action set keeps exact approval under a persisted dynamic source', async () => {
    const fixture = await createFixture();
    try {
        const packageAdapter: WorkflowActionAdapter = {
            operation: EXAMPLE_TOOL_ID,
            admission: {
                capabilityDigest: DIGEST_A,
                requiredIntegrations: [],
                requiredApproval: 'normal',
                requestBindingRef: null,
                packageRuntimeBinding: PACKAGE_ACTION_BINDING,
            },
            inspect: async (): Promise<WorkflowActionInspection> => ({
                decision: 'not_applied',
                evidence: null,
                authoritativeLookup: null,
                pollAfterMs: null,
            }),
            dispatch: async () => undefined,
        };
        fixture.registry.setPackageDelegate({
            mutationToolNames: () => [EXAMPLE_TOOL_ID],
            activeMutationToolBinding: () => PACKAGE_ACTION_BINDING,
            mutationToolAdmission: () => packageAdapter.admission,
            mutationToolAdapter: () => packageAdapter,
        });
        const graph = compileWorkflowDsl({
            dslVersion: 3,
            name: 'catalog-child-action-service-test',
            entrypoint: false,
            agents: {},
            inputSchema: 'sprout://contracts/catalog-child-action-service-input',
            outputSchema: 'sprout://contracts/catalog-child-action-service-output',
            steps: {
                mutate: {
                    tool: EXAMPLE_TOOL_ID,
                    approval: 'normal',
                    with: {target: 'report-1'},
                },
            },
            returns: {status: 'ready'},
        }, {
            resolveToolDescriptor: () => dynamicPackageToolDescriptor(),
        });
        assert.equal(graph.dynamicApproval, undefined);
        const dynamicRoot = compileDynamicWorkflowDsl({
            dslVersion: 3,
            name: 'dynamic-persisted-child-root',
            entrypoint: true,
            agents: {},
            inputSchema: 'sprout://contracts/dynamic-persisted-child-input',
            outputSchema: 'sprout://contracts/dynamic-persisted-child-output',
            steps: {
                result: {value: {status: 'ready'}},
            },
            returns: {status: 'ready'},
        });
        const dynamicResolution = resolveDynamicWorkflowApproval({
            compiledWorkflow: dynamicRoot,
            effectiveFloor: ({capabilityFloor}) => capabilityFloor,
        });
        const dynamicSubject = createDynamicWorkflowLaunchApprovalSubject({
            compiledWorkflow: dynamicRoot,
            approvalResolution: dynamicResolution,
            rootWorkflowRunId: 'dynamic-parent-run-1',
            definitionId: '11111111-1111-4111-8111-111111111111',
            definitionDigest: DIGEST_B,
            inputDigest: DIGEST_B,
            launchCapabilityDigest: DIGEST_C,
            policyDigest: DIGEST_A,
            ownerUserId: 'user-1',
            ownerTeamId: null,
            requiresApproval: false,
        });
        const carriedAttestation = createDynamicWorkflowLaunchApprovalAttestation({
            subject: dynamicSubject,
            authorization: {outcome: 'not_required'},
        });
        WorkflowLiveExecutableRegistryService.set('run-1', {graph} as never);
        await fixture.dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'run-1'},
            {
                workflowName: graph.name,
                workflowConfigId: null,
                workflowSource: 'dynamic',
                dynamicWorkflowDefinitionId: '11111111-1111-4111-8111-111111111111',
                dynamicWorkflowDefinitionDigest: DIGEST_B,
                launchExecutableDigest: graph.graphDigest,
                launchCapabilityDigest: DIGEST_B,
                launchPolicyDigest: DIGEST_C,
                dynamicLaunchApprovalAttestationJson: stableJson(carriedAttestation),
            },
        );
        const base = prepareInput(
            Uint8Array.from(Buffer.from('{"target":"report-1"}', 'utf8')),
            {approvalLevel: 'normal'},
        );
        const action = base.actions[0];
        assert.ok(action);

        const prepared = await fixture.service.prepare({
            ...base,
            stepId: workflowRuntimeStepId(
                'dynamic-root@child:catalog-child-action-service-test',
                'mutate',
            ),
            workflowDigest: graph.graphDigest,
            authorization: {kind: 'exact_action'},
            actions: [{
                ...action,
                operation: EXAMPLE_TOOL_ID,
                packageRuntimeBinding: PACKAGE_ACTION_BINDING,
            }],
        });

        assert.equal(prepared.approvalLevel, 'normal');
        assert.equal(
            (await fixture.dataSource.getRepository(WorkflowActionSetEntity)
                .findOneByOrFail({id: prepared.id})).status,
            'prepared',
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('exact action-set adoption rejects approval-level drift across resume', async () => {
    const fixture = await createFixture();
    try {
        fixture.registry.register(noopAdapter());
        await fixture.service.prepareOrAdoptExact(prepareInput(
            Uint8Array.from(Buffer.from('resumable', 'utf8')),
            {approvalLevel: 'normal'},
        ));
        await assert.rejects(
            fixture.service.prepareOrAdoptExact(prepareInput(
                Uint8Array.from(Buffer.from('resumable', 'utf8')),
                {approvalLevel: 'critical'},
            )),
            /changed across workflow resume/u,
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('dispatch observation completes an action without a provider reconciliation call', async () => {
    const fixture = await createFixture();
    try {
        const inspectedPhases: string[] = [];
        let dispatches = 0;
        fixture.registry.register({
            operation: 'example.publish',
            admission: actionAdmission(),
            inspect: async (context): Promise<WorkflowActionInspection> => {
                inspectedPhases.push(context.phase);
                if (context.phase !== 'before_dispatch') {
                    throw new Error('Dispatch success must not invoke provider reconciliation.');
                }
                return {
                    decision: 'dispatch',
                    evidence: {packageToolRequest: {value: 'persisted'}},
                    authoritativeLookup: null,
                    pollAfterMs: null,
                };
            },
            dispatch: async (): Promise<WorkflowActionInspection> => {
                dispatches += 1;
                return {
                    decision: 'applied',
                    evidence: {
                        packageToolRequest: {value: 'persisted'},
                        packageToolResult: {ok: true},
                    },
                    authoritativeLookup: null,
                    pollAfterMs: null,
                };
            },
        });
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('{"value":"persisted"}', 'utf8')),
        ));
        await authorizeAndConsume(fixture, prepared.id);

        const result = await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, executionOptions());

        assert.equal(result.status, 'completed');
        assert.equal(result.outcome, 'applied');
        assert.deepEqual(inspectedPhases, ['before_dispatch']);
        assert.equal(dispatches, 1);

        await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, executionOptions());
        assert.deepEqual(inspectedPhases, ['before_dispatch']);
        assert.equal(dispatches, 1);
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('ambiguous dispatch failures preserve adapter evidence with a bounded redacted diagnostic', async () => {
    const fixture = await createFixture();
    try {
        const secretBearer = 'bearer-secret-123456789';
        const secretToken = 'plain-token-secret';
        const secretPassword = 'userinfo-password';
        const rawDiagnostic = 'Checkout failed: '
            + `Authorization: Bearer ${secretBearer} `
            + `token=${secretToken} `
            + `https://git-user:${secretPassword}@git.example.test/project.git `
            + 'x'.repeat(2_000);
        const redactedDiagnostic = 'Checkout failed: '
            + 'Authorization: Bearer [REDACTED] '
            + 'token=[REDACTED] '
            + 'https://[REDACTED]:[REDACTED]@git.example.test/project.git '
            + 'x'.repeat(2_000);
        const boundedDiagnostic = `${redactedDiagnostic.slice(0, 1_497)}...`;
        let postDispatchError: string | null = null;
        fixture.registry.register({
            operation: 'example.publish',
            admission: actionAdmission(),
            inspect: async (context): Promise<WorkflowActionInspection> => {
                if (context.phase === 'before_dispatch') {
                    return {
                        decision: 'dispatch',
                        evidence: {providerRequest: 'persisted'},
                        authoritativeLookup: null,
                        pollAfterMs: null,
                    };
                }
                postDispatchError = context.dispatchError;
                return {
                    decision: 'ambiguous',
                    evidence: {providerState: 'unknown'},
                    authoritativeLookup: 'example.getPublished',
                    pollAfterMs: null,
                };
            },
            dispatch: async () => {
                throw new Error(rawDiagnostic);
            },
        });
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('{"value":"ambiguous"}', 'utf8')),
        ));
        await authorizeAndConsume(fixture, prepared.id);

        const result = await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, executionOptions());

        assert.equal(result.status, 'recovery_required');
        assert.equal(result.outcome, 'ambiguous');
        assert.equal(postDispatchError, boundedDiagnostic);
        assert.deepEqual(result.actions[0]?.evidence, {
            kind: 'dispatch_failure',
            diagnostic: boundedDiagnostic,
            adapterEvidence: {providerState: 'unknown'},
        });
        assert.deepEqual(await fixture.service.readResult({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }), result);
        const durableJournal = await fixture.dataSource
            .getRepository(WorkflowActionJournalEntity)
            .findOneByOrFail({workflowRunId: 'run-1'});
        const exposed = `${stableJson(result)}\n${postDispatchError}\n`
            + (durableJournal.resultJson ?? '');
        assert.doesNotMatch(exposed, new RegExp(secretBearer, 'u'));
        assert.doesNotMatch(exposed, new RegExp(secretToken, 'u'));
        assert.doesNotMatch(exposed, new RegExp(secretPassword, 'u'));
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('known post-dispatch outcomes preserve diagnostics only when the mutation was not applied', async () => {
    for (const decision of ['applied', 'not_applied'] as const) {
        const fixture = await createFixture();
        try {
            let postDispatchError: string | null = null;
            fixture.registry.register({
                operation: 'example.publish',
                admission: actionAdmission(),
                inspect: async (context): Promise<WorkflowActionInspection> => {
                    if (context.phase === 'before_dispatch') {
                        return {
                            decision: 'dispatch',
                            evidence: null,
                            authoritativeLookup: null,
                            pollAfterMs: null,
                        };
                    }
                    postDispatchError = context.dispatchError;
                    return {
                        decision,
                        evidence: {providerState: decision},
                        authoritativeLookup: 'example.getPublished',
                        pollAfterMs: null,
                    };
                },
                dispatch: async () => {
                    throw new Error('Authorization: Bearer bearer-secret-123456789');
                },
            });
            const prepared = await fixture.service.prepare(prepareInput(
                Uint8Array.from(Buffer.from(`{"value":"${decision}"}`, 'utf8')),
            ));
            await authorizeAndConsume(fixture, prepared.id);

            const result = await fixture.service.execute({
                workflowRunId: 'run-1',
                executionEpoch: 2,
                leaseToken: 'lease-2',
                actionSetId: prepared.id,
            }, executionOptions());

            assert.equal(result.status, 'completed');
            assert.equal(result.outcome, decision);
            assert.equal(postDispatchError, 'Authorization: Bearer [REDACTED]');
            assert.deepEqual(
                result.actions[0]?.evidence,
                decision === 'not_applied'
                    ? {
                        kind: 'dispatch_failure',
                        diagnostic: 'Authorization: Bearer [REDACTED]',
                        adapterEvidence: {providerState: decision},
                    }
                    : {providerState: decision},
            );
            if (decision === 'not_applied') {
                const durableJournal = await fixture.dataSource
                    .getRepository(WorkflowActionJournalEntity)
                    .findOneByOrFail({workflowRunId: 'run-1'});
                const persisted = durableJournal.resultJson ?? '';
                assert.match(persisted, /Authorization: Bearer \[REDACTED\]/u);
                assert.doesNotMatch(persisted, /bearer-secret-123456789/u);
            }
        } finally {
            await fixture.dataSource.destroy();
        }
    }
});

void test('legacy action snapshots remain digest-readable but cannot start a new dispatch', async () => {
    const fixture = await createFixture();
    try {
        let inspections = 0;
        fixture.registry.register({
            ...noopAdapter(),
            inspect: async (): Promise<WorkflowActionInspection> => {
                inspections += 1;
                return {
                    decision: 'dispatch',
                    evidence: null,
                    authoritativeLookup: null,
                    pollAfterMs: null,
                };
            },
        });
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('legacy-action-snapshot', 'utf8')),
        ));
        const repository = fixture.dataSource.getRepository(WorkflowActionSetEntity);
        const stored = await repository.findOneByOrFail({id: prepared.id});
        const legacySnapshot = JSON.parse(
            fixture.cipher.decrypt(stored.requestBytesJson),
        ) as Record<string, unknown>;
        delete legacySnapshot.catalogSnapshotId;
        delete legacySnapshot.stepAttemptId;
        await repository.update({id: stored.id}, {
            requestBytesJson: fixture.cipher.encrypt(stableJson(legacySnapshot)),
            actionDigest: stableSha256(legacySnapshot),
        });
        await authorizeAndConsume(fixture, prepared.id);

        await assert.rejects(
            fixture.service.execute({
                workflowRunId: 'run-1',
                executionEpoch: 2,
                leaseToken: 'lease-2',
                actionSetId: prepared.id,
            }, executionOptions()),
            WorkflowActionProtocolError,
        );
        assert.equal(inspections, 0);
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('manual approval is atomically bound to one exact action set', async () => {
    const fixture = await createFixture();
    try {
        fixture.registry.register(noopAdapter());
        const first = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('first', 'utf8')),
        ));
        const authorization = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: first.id,
            policy: {
                mode: 'approvals_for_all',
                allowedModes: ['approvals_for_all'],
            },
            deliveryReference: {
                channel: 'slack',
                context: {
                    channel: 'slack',
                    channelId: 'C-approvals',
                    threadId: 'thread-1',
                    externalUserId: 'U-external',
                    userId: 'user-1',
                    tenantId: 'T-1',
                    isDirectMessage: false,
                },
            },
        });
        assert.equal(authorization.authorized, false);
        if (authorization.authorized) assert.fail('Expected a pending approval.');
        const delivery = await fixture.dataSource
            .getRepository(ApprovalDeliveryOutboxEntity)
            .findOneByOrFail({waitRequestId: authorization.waitRequestId});
        const parsedDelivery = parseWorkflowActionApprovalDelivery(
            JSON.parse(delivery.destinationJson) as unknown,
            JSON.parse(delivery.payloadJson) as unknown,
            'slack',
        );
        assert.notEqual(parsedDelivery, null);
        assert.equal(parsedDelivery?.payload.kind, 'action_approval');
        assert.equal(parsedDelivery?.payload.actionSetId, first.id);
        assert.deepEqual(parsedDelivery?.payload.args, {actions: [{operation: 'example.publish', request: 'first'}]});
        assert.equal(
            (await fixture.dataSource.getRepository(WorkflowRunEntity)
                .findOneByOrFail({id: 'run-1'})).status,
            'running',
        );
        await fixture.dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'run-1'},
            {status: 'waiting'},
        );
        assert.equal(
            await fixture.approvals.resolve(
                authorization.waitRequestId,
                'approve',
                null,
                'manual-approval-1',
            ),
            'resolved',
        );
        const consumed = await fixture.service.consumeApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: first.id,
            approvalId: authorization.waitRequestId,
        });
        assert.equal(consumed.approvalId, authorization.waitRequestId);
        const wait = await fixture.dataSource.getRepository(WaitRequestEntity)
            .findOneByOrFail({id: authorization.waitRequestId});
        const use = await fixture.dataSource.getRepository(WorkflowApprovalUseEntity)
            .findOneByOrFail({actionSetId: first.id});
        assert.notEqual(wait.consumedAt, null);
        assert.equal(wait.consumedByIdempotencyKey, `workflow-action-set:${first.id}:${first.actionDigest}`);
        assert.equal(use.actionDigest, first.actionDigest);
        assert.equal(
            (await fixture.dataSource.getRepository(WorkflowRunEntity)
                .findOneByOrFail({id: 'run-1'})).status,
            'waiting',
        );

        await fixture.dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'run-1'},
            {status: 'running', resumeRequestedAt: null},
        );
        const second = await fixture.service.prepare({
            ...prepareInput(Uint8Array.from(Buffer.from('second', 'utf8'))),
            stepId: 'publishSecond',
        });
        await assert.rejects(
            fixture.service.consumeApproval({
                workflowRunId: 'run-1',
                executionEpoch: 2,
                leaseToken: 'lease-2',
                actionSetId: second.id,
                approvalId: authorization.waitRequestId,
            }),
            WorkflowActionProtocolError,
        );
        assert.equal(
            await fixture.dataSource.getRepository(WorkflowApprovalUseEntity).count(),
            1,
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('manual approval remains bound to the exact action set across lease adoption', async () => {
    const fixture = await createFixture();
    try {
        fixture.registry.register(noopAdapter());
        const requestBytes = Uint8Array.from(Buffer.from('approval-across-lease', 'utf8'));
        const prepared = await fixture.service.prepareOrAdoptExact(
            prepareInput(requestBytes),
        );
        const authorization = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            policy: {
                mode: 'approvals_for_all',
                allowedModes: ['approvals_for_all'],
            },
        });
        assert.equal(authorization.authorized, false);
        if (authorization.authorized) assert.fail('Expected a pending approval.');
        await fixture.dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'run-1', status: 'running', executionEpoch: 2},
            {status: 'waiting'},
        );
        await fixture.dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'run-1', status: 'waiting', executionEpoch: 2},
            {
                status: 'running',
                executionEpoch: 3,
                leaseToken: 'lease-3',
                leaseOwnerId: 'worker-3',
            },
        );
        const waitBeforeResolution = await fixture.dataSource
            .getRepository(WaitRequestEntity)
            .findOneByOrFail({id: authorization.waitRequestId});
        assert.equal(waitBeforeResolution.executionEpoch, 2);
        assert.equal(
            await fixture.approvals.resolve(
                authorization.waitRequestId,
                'approve',
                null,
                'approval-after-lease-reacquisition',
            ),
            'resolved',
        );
        const adopted = await fixture.service.prepareOrAdoptExact({
            ...prepareInput(requestBytes),
            executionEpoch: 3,
            leaseToken: 'lease-3',
            stepAttemptId: 18,
        });
        assert.equal(adopted.id, prepared.id);
        assert.equal(adopted.executionEpoch, 3);
        const resumedAuthorization = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 3,
            leaseToken: 'lease-3',
            actionSetId: prepared.id,
            policy: {
                mode: 'approvals_for_all',
                allowedModes: ['approvals_for_all'],
            },
        });
        assert.equal(resumedAuthorization.authorized, true);
        if (!resumedAuthorization.authorized) {
            assert.fail('Expected the exact resumed approval grant.');
        }
        assert.equal(resumedAuthorization.grantId, authorization.waitRequestId);
        const consumed = await fixture.service.consumeApproval({
            workflowRunId: 'run-1',
            executionEpoch: 3,
            leaseToken: 'lease-3',
            actionSetId: prepared.id,
            approvalId: resumedAuthorization.grantId,
        });
        assert.equal(consumed.approvalId, authorization.waitRequestId);
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('a tightened effective approval policy invalidates an unconsumed prior grant', async () => {
    const fixture = await createFixture();
    try {
        fixture.registry.register(noopAdapter());
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('policy-bound', 'utf8')),
        ));
        const permissive = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            policy: {
                mode: 'full_auto',
                allowedModes: ['full_auto'],
                minimumNoApprovalLevel: 'critical',
            },
        });
        assert.equal(permissive.authorized, true);
        if (!permissive.authorized) assert.fail('Expected a policy grant.');

        const tightened = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            policy: {
                mode: 'approvals_for_all',
                allowedModes: ['approvals_for_all'],
            },
        });
        assert.equal(tightened.authorized, false);
        if (tightened.authorized) assert.fail('Expected a new manual approval.');
        assert.notEqual(tightened.waitRequestId, permissive.grantId);
        assert.equal(
            (await fixture.dataSource.getRepository(WaitRequestEntity)
                .findOneByOrFail({id: permissive.grantId})).status,
            'expired',
        );
        await assert.rejects(
            fixture.service.consumeApproval({
                workflowRunId: 'run-1',
                executionEpoch: 2,
                leaseToken: 'lease-2',
                actionSetId: prepared.id,
                approvalId: permissive.grantId,
            }),
            WorkflowActionProtocolError,
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('explicit reconciliation survives restart, fences stale workers, and never redispatches', async () => {
    const fixture = await createFixture();
    try {
        let authoritative = false;
        let dispatches = 0;
        let reconciliationInspections = 0;
        const reconciliationOrigins:
            WorkflowActionAdapterContext['originInspection'][] = [];
        fixture.registry.register({
            operation: 'example.publish',
            admission: actionAdmission(),
            inspect: async (context): Promise<WorkflowActionInspection> => {
                if (context.phase === 'before_dispatch') {
                    return {
                        decision: 'dispatch',
                        evidence: {origin: 'reconcile-action'},
                        authoritativeLookup: null,
                        pollAfterMs: null,
                    };
                }
                if (context.phase === 'reconcile') {
                    reconciliationInspections += 1;
                    reconciliationOrigins.push(context.originInspection);
                }
                return authoritative
                    ? {
                        decision: 'applied',
                        evidence: {providerId: 'published-after-reconcile'},
                        authoritativeLookup: 'example.getPublished',
                        pollAfterMs: null,
                    }
                    : {
                        decision: 'ambiguous',
                        evidence: {networkOutcome: 'unknown'},
                        authoritativeLookup: 'example.getPublished',
                        pollAfterMs: null,
                    };
            },
            dispatch: async () => {
                dispatches += 1;
                throw new Error('connection reset after write');
            },
        });
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('ambiguous', 'utf8')),
            {maxKnownContinuationAttemptsPerStage: 2},
        ));
        const authorization = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            policy: {
                mode: 'full_auto',
                allowedModes: ['full_auto'],
                minimumNoApprovalLevel: 'critical',
            },
        });
        assert.equal(authorization.authorized, true);
        if (!authorization.authorized) assert.fail('Expected a policy grant.');
        await fixture.service.consumeApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            approvalId: authorization.grantId,
        });

        const ambiguous = await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, executionOptions());
        assert.equal(ambiguous.status, 'recovery_required');
        assert.equal(ambiguous.outcome, 'ambiguous');
        assert.deepEqual(await fixture.service.readResult({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }), ambiguous);
        assert.equal(dispatches, 1);
        const run = await fixture.dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: 'run-1'});
        assert.equal(run.status, 'running');
        assert.equal(run.outputsJson, null);
        assert.equal(
            WorkflowResultEnvelopeSchema.parse(
                JSON.parse(run.resultEnvelopeJson) as unknown,
            ).status,
            'running',
        );
        assert.equal(
            ['completed', 'failed', 'cancelled', 'recovery_required'].includes(run.status)
                && !run.resultEnvelopeJson,
            false,
            'the action protocol must not persist a terminal run without its result envelope',
        );
        assert.equal(
            (await fixture.dataSource.getRepository(WorkflowActionSetEntity)
                .findOneByOrFail({id: prepared.id})).status,
            'ambiguous',
        );

        await persistRecoveryRequired(fixture.dataSource, 2, 'lease-2');
        const recoveryCleanup = await fixture.service.terminalizeOpenApprovalsByRun({
            workflowRunId: 'run-1',
            terminalStatus: 'recovery_required',
            reason: 'External outcome requires authoritative reconciliation.',
        });
        assert.deepEqual(recoveryCleanup, {
            actionSetsCancelled: 0,
            waitRequestsCancelled: 0,
        });
        const acquisitionInput = {
            workflowRunId: 'run-1',
            actionSetId: prepared.id,
            actionDigest: prepared.actionDigest,
            expectedExecutionEpoch: 2,
            expectedCompletionSequence: 1,
            workerId: 'recovery-worker',
            idempotencyKey: 'reconcile-attempt-1',
            leaseTtlMs: 30_000,
        };
        const firstLease = await fixture.service.acquireReconciliation(acquisitionInput);
        const repeatedAcquire = await fixture.service.acquireReconciliation(acquisitionInput);
        assert.equal(repeatedAcquire.leaseToken, firstLease.leaseToken);
        assert.equal(repeatedAcquire.executionEpoch, firstLease.executionEpoch);
        assert.equal(repeatedAcquire.continuationAttempt, 1);

        const restartedService = new WorkflowActionSetService(
            fixture.dataSource,
            fixture.approvals,
            fixture.registry,
            new WorkflowLiveExecutableRegistryService(),
        );
        const unresolved = await restartedService.reconcile({
            workflowRunId: 'run-1',
            actionSetId: prepared.id,
            actionDigest: prepared.actionDigest,
            executionEpoch: firstLease.executionEpoch,
            leaseToken: firstLease.leaseToken,
            approvalStage: firstLease.approvalStage,
            continuationAttempt: firstLease.continuationAttempt,
        }, executionOptions());
        assert.equal(unresolved.actionSet.status, 'recovery_required');
        assert.equal(unresolved.runStatus, 'recovery_required');
        assert.equal(reconciliationInspections, 1);
        const unresolvedAgain = await restartedService.reconcile({
            workflowRunId: 'run-1',
            actionSetId: prepared.id,
            actionDigest: prepared.actionDigest,
            executionEpoch: firstLease.executionEpoch,
            leaseToken: firstLease.leaseToken,
            approvalStage: firstLease.approvalStage,
            continuationAttempt: firstLease.continuationAttempt,
        }, executionOptions());
        assert.deepEqual(unresolvedAgain, unresolved);
        assert.equal(reconciliationInspections, 1);

        const secondLease = await restartedService.acquireReconciliation({
            workflowRunId: 'run-1',
            actionSetId: prepared.id,
            actionDigest: prepared.actionDigest,
            expectedExecutionEpoch: firstLease.executionEpoch,
            expectedCompletionSequence: 1,
            workerId: 'recovery-worker',
            idempotencyKey: 'reconcile-attempt-2',
            leaseTtlMs: 30_000,
        });
        assert.equal(secondLease.continuationAttempt, 2);
        await assert.rejects(
            restartedService.reconcile({
                workflowRunId: 'run-1',
                actionSetId: prepared.id,
                actionDigest: prepared.actionDigest,
                executionEpoch: firstLease.executionEpoch,
                leaseToken: firstLease.leaseToken,
                approvalStage: firstLease.approvalStage,
                continuationAttempt: firstLease.continuationAttempt,
            }, executionOptions()),
            WorkflowActionFenceError,
        );

        authoritative = true;
        const reconciled = await restartedService.reconcile({
            workflowRunId: 'run-1',
            actionSetId: prepared.id,
            actionDigest: prepared.actionDigest,
            executionEpoch: secondLease.executionEpoch,
            leaseToken: secondLease.leaseToken,
            approvalStage: secondLease.approvalStage,
            continuationAttempt: secondLease.continuationAttempt,
        }, executionOptions());
        assert.equal(reconciled.actionSet.status, 'completed');
        assert.equal(reconciled.actionSet.outcome, 'applied');
        assert.equal(reconciled.runStatus, 'queued');
        assert.equal(dispatches, 1);
        assert.equal(reconciliationInspections, 2);

        const runAfterReconciliation = await fixture.dataSource
            .getRepository(WorkflowRunEntity).findOneByOrFail({id: 'run-1'});
        assert.equal(runAfterReconciliation.status, 'queued');
        assert.equal(runAfterReconciliation.completionSequence, 1);
        assert.equal(runAfterReconciliation.error, null);
        assert.equal(runAfterReconciliation.recoveryJson, null);
        assert.equal(runAfterReconciliation.finishedAt, null);
        assert.notEqual(runAfterReconciliation.resultEnvelopeJson, null);
        assert.equal(
            WorkflowResultEnvelopeSchema.parse(JSON.parse(
                runAfterReconciliation.resultEnvelopeJson ?? 'null',
            ) as unknown).status,
            'queued',
        );
        assert.equal(
            (await fixture.dataSource.getRepository(WorkflowActionSetEntity)
                .findOneByOrFail({id: prepared.id})).status,
            'completed',
        );

        const reconciledAgain = await restartedService.reconcile({
            workflowRunId: 'run-1',
            actionSetId: prepared.id,
            actionDigest: prepared.actionDigest,
            executionEpoch: secondLease.executionEpoch,
            leaseToken: secondLease.leaseToken,
            approvalStage: secondLease.approvalStage,
            continuationAttempt: secondLease.continuationAttempt,
        }, executionOptions());
        assert.deepEqual(reconciledAgain, reconciled);
        assert.equal(reconciliationInspections, 2);
        assert.equal(dispatches, 1);
        assert.deepEqual(
            reconciliationOrigins,
            Array.from({length: 2}, () => ({
                decision: 'dispatch',
                evidence: {origin: 'reconcile-action'},
                authoritativeLookup: null,
                pollAfterMs: null,
            })),
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('reconciliation cannot exceed the persisted continuation-attempt bound', async () => {
    const fixture = await createFixture();
    try {
        let dispatches = 0;
        fixture.registry.register({
            operation: 'example.publish',
            admission: actionAdmission(),
            inspect: async (context): Promise<WorkflowActionInspection> => context.phase === 'before_dispatch'
                ? {
                    decision: 'dispatch', evidence: null, authoritativeLookup: null, pollAfterMs: null,
                }
                : {
                    decision: 'ambiguous',
                    evidence: {providerState: 'unknown'},
                    authoritativeLookup: 'example.getPublished',
                    pollAfterMs: null,
                },
            dispatch: async () => {
                dispatches += 1;
            },
        });
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('bounded-reconciliation', 'utf8')),
        ));
        const authorization = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            policy: {
                mode: 'full_auto',
                allowedModes: ['full_auto'],
                minimumNoApprovalLevel: 'critical',
            },
        });
        assert.equal(authorization.authorized, true);
        if (!authorization.authorized) assert.fail('Expected a policy grant.');
        await fixture.service.consumeApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            approvalId: authorization.grantId,
        });
        assert.equal((await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, executionOptions())).status, 'recovery_required');
        assert.equal(dispatches, 1);

        await persistRecoveryRequired(fixture.dataSource, 2, 'lease-2');
        const lease = await fixture.service.acquireReconciliation({
            workflowRunId: 'run-1',
            actionSetId: prepared.id,
            actionDigest: prepared.actionDigest,
            expectedExecutionEpoch: 2,
            expectedCompletionSequence: 1,
            workerId: 'bounded-worker',
            idempotencyKey: 'bounded-attempt-1',
            leaseTtlMs: 30_000,
        });
        const unresolved = await fixture.service.reconcile({
            workflowRunId: 'run-1',
            actionSetId: prepared.id,
            actionDigest: prepared.actionDigest,
            executionEpoch: lease.executionEpoch,
            leaseToken: lease.leaseToken,
            approvalStage: lease.approvalStage,
            continuationAttempt: lease.continuationAttempt,
        }, executionOptions());
        assert.equal(unresolved.runStatus, 'recovery_required');
        await assert.rejects(
            fixture.service.acquireReconciliation({
                workflowRunId: 'run-1',
                actionSetId: prepared.id,
                actionDigest: prepared.actionDigest,
                expectedExecutionEpoch: lease.executionEpoch,
                expectedCompletionSequence: 1,
                workerId: 'bounded-worker',
                idempotencyKey: 'bounded-attempt-2',
                leaseTtlMs: 30_000,
            }),
            WorkflowActionReconciliationLimitError,
        );
        const actionSet = await fixture.dataSource.getRepository(WorkflowActionSetEntity)
            .findOneByOrFail({id: prepared.id});
        assert.equal(actionSet.knownContinuationAttempts, 1);
        assert.equal(actionSet.maxKnownContinuationAttemptsPerStage, 1);
        assert.equal(
            (await fixture.dataSource.getRepository(WorkflowRunEntity)
                .findOneByOrFail({id: 'run-1'})).status,
            'recovery_required',
        );
        assert.equal(dispatches, 1);
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('production reconciliation worker settles approval-free ambiguous action from its persisted request', async () => {
    const fixture = await createFixture();
    try {
        let dispatches = 0;
        let reconciliations = 0;
        const inspectApprovalLevels: WorkflowActionAdapterContext['approvalLevel'][] = [];
        fixture.registry.register({
            operation: 'example.publish',
            admission: actionAdmission({requiredApproval: 'none'}),
            inspect: async (context): Promise<WorkflowActionInspection> => {
                inspectApprovalLevels.push(context.approvalLevel);
                if (context.phase === 'before_dispatch') {
                    return {
                        decision: 'dispatch',
                        evidence: null,
                        authoritativeLookup: null,
                        pollAfterMs: null,
                    };
                }
                if (context.phase === 'reconcile') {
                    reconciliations += 1;
                    return {
                        decision: 'applied',
                        evidence: {providerId: 'reconciled'},
                        authoritativeLookup: 'example.getPublished:worker',
                        pollAfterMs: null,
                    };
                }
                return {
                    decision: 'ambiguous',
                    evidence: {networkOutcome: 'unknown'},
                    authoritativeLookup: 'example.getPublished:worker',
                    pollAfterMs: null,
                };
            },
            dispatch: async () => {
                dispatches += 1;
                throw new Error('connection reset after provider acceptance');
            },
        });
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('worker-reconciliation', 'utf8')),
            {approvalLevel: 'none'},
        ));
        await persistExecutableSnapshot(
            fixture.dataSource,
            fixture.cipher as unknown as TestCipher,
            {
                runId: 'run-1',
                graph: compileWorkflowDsl({
                    dslVersion: 3,
                    name: 'publish-report',
                    entrypoint: true,
                    agents: {},
                    inputSchema: 'sprout://contracts/worker-reconciliation-input',
                    outputSchema: 'sprout://contracts/worker-reconciliation-output',
                    steps: {
                        result: {value: {status: 'ready'}},
                    },
                    returns: {status: 'ready'},
                }),
            },
        );
        assert.equal(
            await fixture.dataSource.getRepository(WorkflowApprovalUseEntity)
                .countBy({actionSetId: prepared.id}),
            0,
        );
        assert.equal((await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, executionOptions())).status, 'recovery_required');
        await persistRecoveryRequired(fixture.dataSource, 2, 'lease-2');

        const worker = new WorkflowActionReconciliationWorkerService(
            fixture.dataSource,
            fixture.service,
            new WorkflowLiveExecutableRegistryService(),
        );
        const recoveryQueries: string[] = [];
        fixture.dataSource.logger.logQuery = sql => {recoveryQueries.push(sql);};
        const processed = await worker.pollOnce(new Date(Date.now() + 1_000));
        const candidateSql = recoveryQueries.find(sql => sql.includes('LIMIT 8'));
        assert.ok(candidateSql);
        assert.doesNotMatch(candidateSql, /executableSnapshotJson|inputsJson|outputsJson|connectionBindingsJson|resultEnvelopeJson/u);
        const markerSql = recoveryQueries.find(sql => sql.includes('workflow_action_journal') && sql.startsWith('SELECT'));
        assert.ok(markerSql);
        assert.doesNotMatch(markerSql.split(' FROM ')[0], /resultJson|stepPathJson/u);
        assert.deepEqual(processed, {
            status: 'processed',
            workflowRunId: 'run-1',
            actionSetId: prepared.id,
        });
        assert.equal(dispatches, 1);
        assert.equal(reconciliations, 1);
        assert.deepEqual(inspectApprovalLevels, ['none', 'none', 'none']);
        assert.equal(
            (await fixture.dataSource.getRepository(WorkflowRunEntity)
                .findOneByOrFail({id: 'run-1'})).status,
            'queued',
        );
        assert.equal(
            (await fixture.dataSource.getRepository(WorkflowActionSetEntity)
                .findOneByOrFail({id: prepared.id})).status,
            'completed',
        );
        assert.deepEqual(await worker.pollOnce(new Date(Date.now() + 2_000)), {
            status: 'idle',
        });
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('known not_applied outcome completes the set without dispatch or run recovery', async () => {
    const fixture = await createFixture();
    try {
        let dispatches = 0;
        fixture.registry.register({
            operation: 'example.publish',
            admission: actionAdmission(),
            inspect: async (): Promise<WorkflowActionInspection> => ({
                decision: 'not_applied',
                evidence: {guardMatched: false},
                authoritativeLookup: 'example.getPublished',
                pollAfterMs: null,
            }),
            dispatch: async () => {
                dispatches += 1;
            },
        });
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('known-not-applied', 'utf8')),
        ));
        const authorization = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            policy: {
                mode: 'full_auto',
                allowedModes: ['full_auto'],
                minimumNoApprovalLevel: 'critical',
            },
        });
        assert.equal(authorization.authorized, true);
        if (!authorization.authorized) assert.fail('Expected a policy grant.');
        await fixture.service.consumeApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            approvalId: authorization.grantId,
        });
        const result = await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, executionOptions());
        assert.equal(result.status, 'completed');
        assert.equal(result.outcome, 'not_applied');
        assert.equal(dispatches, 0);
        assert.equal(
            (await fixture.dataSource.getRepository(WorkflowRunEntity)
                .findOneByOrFail({id: 'run-1'})).status,
            'running',
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('known pending action waits and resumes through inspect-only polling', async () => {
    const fixture = await createFixture();
    try {
        let dispatches = 0;
        let polls = 0;
        const phases: WorkflowActionAdapterContext['phase'][] = [];
        const origins: WorkflowActionAdapterContext['originInspection'][] = [];
        fixture.registry.register({
            operation: 'example.publish',
            admission: actionAdmission(),
            inspect: async (context): Promise<WorkflowActionInspection> => {
                phases.push(context.phase);
                origins.push(context.originInspection);
                if (context.phase === 'before_dispatch') {
                    return {
                        decision: 'dispatch',
                        evidence: {origin: 'pending-action'},
                        authoritativeLookup: null,
                        pollAfterMs: null,
                    };
                }
                if (context.phase === 'after_dispatch') {
                    return {
                        decision: 'pending',
                        evidence: {providerStatus: 'accepted'},
                        authoritativeLookup: 'example.getPublished:request-1',
                        pollAfterMs: 5_000,
                    };
                }
                polls += 1;
                return polls === 1
                    ? {
                        decision: 'pending',
                        evidence: {providerStatus: 'processing'},
                        authoritativeLookup: 'example.getPublished:request-1',
                        pollAfterMs: 10_000,
                    }
                    : {
                        decision: 'applied',
                        evidence: {providerStatus: 'completed'},
                        authoritativeLookup: 'example.getPublished:request-1',
                        pollAfterMs: null,
                    };
            },
            dispatch: async () => {
                dispatches += 1;
            },
        });
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('known-pending', 'utf8')),
        ));
        await authorizeAndConsume(fixture, prepared.id);

        const accepted = await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, executionOptions());
        assert.equal(accepted.status, 'waiting');
        assert.equal(accepted.outcome, 'pending');
        assert.equal(accepted.pollAfterMs, 5_000);
        assert.equal(dispatches, 1);
        assert.equal(
            (await fixture.dataSource.getRepository(WorkflowActionSetEntity)
                .findOneByOrFail({id: prepared.id})).status,
            'pending',
        );
        const restartedService = new WorkflowActionSetService(
            fixture.dataSource,
            fixture.approvals,
            fixture.registry,
            new WorkflowLiveExecutableRegistryService(),
        );
        const adoptedEpoch = 3;
        const adoptedLeaseToken = 'lease-3';
        const runLeaseUpdate = await fixture.dataSource
            .getRepository(WorkflowRunEntity)
            .update({
                id: 'run-1',
                status: 'running',
                executionEpoch: 2,
                leaseToken: 'lease-2',
            }, {
                leaseOwnerId: 'worker-after-restart',
                executionEpoch: adoptedEpoch,
                leaseToken: adoptedLeaseToken,
                heartbeatAt: new Date(),
                lockExpiresAt: new Date(Date.now() + 60_000),
            });
        assert.equal(runLeaseUpdate.affected, 1);
        await restartedService.adoptLease({
            workflowRunId: 'run-1',
            executionEpoch: adoptedEpoch,
            leaseToken: adoptedLeaseToken,
            actionSetId: prepared.id,
        });
        await assert.rejects(
            fixture.service.execute({
                workflowRunId: 'run-1',
                executionEpoch: 2,
                leaseToken: 'lease-2',
                actionSetId: prepared.id,
            }, executionOptions()),
            WorkflowActionFenceError,
        );

        const stillPending = await restartedService.execute({
            workflowRunId: 'run-1',
            executionEpoch: adoptedEpoch,
            leaseToken: adoptedLeaseToken,
            actionSetId: prepared.id,
        }, executionOptions());
        assert.equal(stillPending.status, 'waiting');
        assert.equal(stillPending.pollAfterMs, 10_000);
        assert.equal(dispatches, 1);
        const adoptedJournal = await fixture.dataSource
            .getRepository(WorkflowActionJournalEntity)
            .findOneByOrFail({workflowRunId: 'run-1'});
        assert.equal(adoptedJournal.executionEpoch, adoptedEpoch);
        assert.equal(adoptedJournal.leaseToken, adoptedLeaseToken);

        const completed = await restartedService.execute({
            workflowRunId: 'run-1',
            executionEpoch: adoptedEpoch,
            leaseToken: adoptedLeaseToken,
            actionSetId: prepared.id,
        }, executionOptions());
        assert.equal(completed.status, 'completed');
        assert.equal(completed.outcome, 'applied');
        assert.equal(dispatches, 1);
        assert.deepEqual(phases, [
            'before_dispatch',
            'after_dispatch',
            'poll',
            'poll',
        ]);
        assert.deepEqual(origins, [
            null,
            {
                decision: 'dispatch',
                evidence: {origin: 'pending-action'},
                authoritativeLookup: null,
                pollAfterMs: null,
            },
            {
                decision: 'dispatch',
                evidence: {origin: 'pending-action'},
                authoritativeLookup: null,
                pollAfterMs: null,
            },
            {
                decision: 'dispatch',
                evidence: {origin: 'pending-action'},
                authoritativeLookup: null,
                pollAfterMs: null,
            },
        ]);
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('hard action deadline returns ambiguous after dispatch starts and never redispatches', async () => {
    const fixture = await createFixture();
    try {
        let dispatches = 0;
        fixture.registry.register({
            operation: 'example.publish',
            admission: actionAdmission(),
            inspect: async (context): Promise<WorkflowActionInspection> => context.phase === 'before_dispatch'
                ? {
                    decision: 'dispatch',
                    evidence: null,
                    authoritativeLookup: null,
                    pollAfterMs: null,
                }
                : {
                    decision: 'ambiguous',
                    evidence: {providerStatus: 'unknown'},
                    authoritativeLookup: 'example.getPublished:timeout',
                    pollAfterMs: null,
                },
            dispatch: async () => {
                dispatches += 1;
                await new Promise<void>(() => undefined);
            },
        });
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('deadline', 'utf8')),
        ));
        await authorizeAndConsume(fixture, prepared.id);
        const startedAt = Date.now();
        const result = await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, {
            signal: new AbortController().signal,
            timeoutMs: 250,
            bindings: [],
        });
        assert.equal(result.status, 'recovery_required');
        assert.equal(result.outcome, 'ambiguous');
        assert.equal(dispatches, 1);
        assert.ok(Date.now() - startedAt < 2_000);
        assert.equal(dispatches, 1);
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('action adapter receives only its exact immutable integration binding', async () => {
    const fixture = await createFixture();
    try {
        const binding = integrationBinding('jira', 'jira-1');
        const unrelated = integrationBinding('gitlab', 'gitlab-1');
        const contexts: WorkflowActionAdapterContext[] = [];
        fixture.registry.register({
            operation: 'example.publish',
            admission: actionAdmission({requiredIntegrations: ['jira']}),
            inspect: async (context): Promise<WorkflowActionInspection> => {
                contexts.push(context);
                return {
                    decision: 'not_applied',
                    evidence: {guardMatched: false},
                    authoritativeLookup: 'jira.issue:TEST-1',
                    pollAfterMs: null,
                };
            },
            dispatch: async () => assert.fail('Known not_applied action must not dispatch.'),
        });
        const base = prepareInput(Uint8Array.from(Buffer.from('binding', 'utf8')));
        const prepared = await fixture.service.prepare({
            ...base,
            actions: base.actions.map((action) => ({
                ...action,
                bindingRefs: [binding.bindingRef],
            })),
        });
        await authorizeAndConsume(fixture, prepared.id);
        await assert.rejects(
            fixture.service.execute({
                workflowRunId: 'run-1',
                executionEpoch: 2,
                leaseToken: 'lease-2',
                actionSetId: prepared.id,
            }, {
                ...executionOptions(),
                bindings: [unrelated],
            }),
            WorkflowActionProtocolError,
        );
        const result = await fixture.service.execute({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
        }, {
            ...executionOptions(),
            bindings: [unrelated, binding],
        });
        assert.equal(result.status, 'completed');
        assert.equal(contexts.length, 1);
        assert.equal(contexts[0]?.workflowName, 'publish-report');
        assert.deepEqual(contexts[0]?.principal, {userId: 'user-1', teamId: null});
        assert.deepEqual(contexts[0]?.bindingAuthority.bindings, [binding]);
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('terminal cleanup atomically cancels open action approval and rejects late approval', async () => {
    const fixture = await createFixture();
    try {
        fixture.registry.register(noopAdapter());
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('terminal-cleanup', 'utf8')),
        ));
        const authorization = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            policy: {
                mode: 'approvals_for_all',
                allowedModes: ['approvals_for_all'],
            },
        });
        assert.equal(authorization.authorized, false);
        if (authorization.authorized) assert.fail('Expected a pending approval.');
        await makeRunDynamicApprovalRoot(fixture.dataSource);
        const dynamicLaunchAuthorization = await fixture.approvals.authorize({
            originKind: 'workflow',
            level: 'normal',
            subject: dynamicLaunchApprovalSubject('terminal-cleanup'),
            policy: {
                mode: 'approvals_for_all',
                allowedModes: ['approvals_for_all'],
            },
            workflowSource: 'dynamic-v1',
        });
        assert.equal(dynamicLaunchAuthorization.authorized, false);
        if (dynamicLaunchAuthorization.authorized) {
            assert.fail('Expected a pending dynamic launch approval.');
        }
        const cleanup = await persistFailedAndTerminalize(
            fixture,
            'Terminal workflow failure.',
        );
        assert.deepEqual(cleanup, {
            actionSetsCancelled: 1,
            waitRequestsCancelled: 2,
        });
        assert.equal(
            (await fixture.dataSource.getRepository(WorkflowActionSetEntity)
                .findOneByOrFail({id: prepared.id})).status,
            'cancelled',
        );
        assert.equal(
            (await fixture.dataSource.getRepository(WaitRequestEntity)
                .findOneByOrFail({id: authorization.waitRequestId})).status,
            'cancelled',
        );
        assert.equal(
            (await fixture.dataSource.getRepository(WaitRequestEntity)
                .findOneByOrFail({id: dynamicLaunchAuthorization.waitRequestId})).status,
            'cancelled',
        );
        assert.equal(
            await fixture.approvals.resolve(
                authorization.waitRequestId,
                'approve',
                null,
                'late-approval',
            ),
            'inactive',
        );
        assert.equal(
            await fixture.approvals.resolve(
                dynamicLaunchAuthorization.waitRequestId,
                'approve',
                null,
                'late-dynamic-launch-approval',
            ),
            'inactive',
        );
        await assert.rejects(
            fixture.service.requestApproval({
                workflowRunId: 'run-1',
                executionEpoch: 2,
                leaseToken: 'lease-2',
                actionSetId: prepared.id,
                policy: {
                    mode: 'approvals_for_all',
                    allowedModes: ['approvals_for_all'],
                },
            }),
            WorkflowActionFenceError,
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('approval resolution fail-closes against a terminal action run before cleanup', async () => {
    const fixture = await createFixture();
    try {
        fixture.registry.register(noopAdapter());
        const prepared = await fixture.service.prepare(prepareInput(
            Uint8Array.from(Buffer.from('late-resolution', 'utf8')),
        ));
        const authorization = await fixture.service.requestApproval({
            workflowRunId: 'run-1',
            executionEpoch: 2,
            leaseToken: 'lease-2',
            actionSetId: prepared.id,
            policy: {
                mode: 'approvals_for_all',
                allowedModes: ['approvals_for_all'],
            },
        });
        assert.equal(authorization.authorized, false);
        if (authorization.authorized) assert.fail('Expected a pending approval.');
        await makeRunDynamicApprovalRoot(fixture.dataSource);
        const dynamicLaunchAuthorization = await fixture.approvals.authorize({
            originKind: 'workflow',
            level: 'normal',
            subject: dynamicLaunchApprovalSubject('late-resolution'),
            policy: {
                mode: 'approvals_for_all',
                allowedModes: ['approvals_for_all'],
            },
            workflowSource: 'dynamic-v1',
        });
        assert.equal(dynamicLaunchAuthorization.authorized, false);
        if (dynamicLaunchAuthorization.authorized) {
            assert.fail('Expected a pending dynamic launch approval.');
        }
        await persistFailed(fixture.dataSource, 'Terminal before approval.');
        assert.equal(
            await fixture.approvals.resolve(
                authorization.waitRequestId,
                'approve',
                null,
                'late-terminal-approval',
            ),
            'inactive',
        );
        assert.equal(
            await fixture.approvals.resolve(
                dynamicLaunchAuthorization.waitRequestId,
                'approve',
                null,
                'late-terminal-dynamic-launch-approval',
            ),
            'inactive',
        );
        assert.equal(
            (await fixture.dataSource.getRepository(WaitRequestEntity)
                .findOneByOrFail({id: authorization.waitRequestId})).status,
            'cancelled',
        );
        assert.equal(
            (await fixture.dataSource.getRepository(WaitRequestEntity)
                .findOneByOrFail({id: dynamicLaunchAuthorization.waitRequestId})).status,
            'cancelled',
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('dynamic launch authorization cannot create a wait after the root run is terminal', async () => {
    const fixture = await createFixture();
    try {
        await makeRunDynamicApprovalRoot(fixture.dataSource);
        await persistFailed(fixture.dataSource, 'Terminal before authorization.');
        await assert.rejects(
            fixture.approvals.authorize({
                originKind: 'workflow',
                level: 'normal',
                subject: dynamicLaunchApprovalSubject('post-terminal-authorization'),
                policy: {
                    mode: 'approvals_for_all',
                    allowedModes: ['approvals_for_all'],
                },
                display: {kind: 'dynamic_launch_approval'},
                deliveryReference: {
                    channel: 'slack',
                    context: {
                        channel: 'slack',
                        channelId: 'C-approvals',
                        threadId: 'thread-1',
                        externalUserId: 'U-external',
                        userId: 'user-1',
                        tenantId: 'T-1',
                        isDirectMessage: false,
                    },
                },
                workflowSource: 'dynamic-v1',
            }),
            ApprovalAuthorizationFenceError,
        );
        assert.equal(
            await fixture.dataSource.getRepository(WaitRequestEntity).count(),
            0,
        );
        assert.equal(
            await fixture.dataSource.getRepository(ApprovalDeliveryOutboxEntity).count(),
            0,
        );
        assert.equal(
            await fixture.dataSource.getRepository(ResumeEventEntity).count(),
            0,
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('stale epoch or lease cannot prepare, dispatch, or settle an action', async () => {
    const fixture = await createFixture();
    try {
        fixture.registry.register(noopAdapter());
        await assert.rejects(
            fixture.service.prepare({
                ...prepareInput(Uint8Array.from(Buffer.from('stale', 'utf8'))),
                leaseToken: 'stale-lease',
            }),
            WorkflowActionFenceError,
        );
        assert.equal(
            await fixture.dataSource.getRepository(WorkflowActionSetEntity).count(),
            0,
        );
        assert.equal(
            await fixture.dataSource.getRepository(WorkflowActionJournalEntity).count(),
            0,
        );
    } finally {
        await fixture.dataSource.destroy();
    }
});

void test('exact action owner adopts a resumed lease without creating a second action set', async () => {
    const fixture = await createFixture();
    try {
        fixture.registry.register(noopAdapter());
        const first = await fixture.service.prepareOrAdoptExact(
            prepareInput(Uint8Array.from(Buffer.from('resumable', 'utf8'))),
        );
        await fixture.dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'run-1'},
            {
                executionEpoch: 3,
                leaseToken: 'lease-3',
                status: 'running',
            },
        );
        const resumed = await fixture.service.prepareOrAdoptExact({
            ...prepareInput(Uint8Array.from(Buffer.from('resumable', 'utf8'))),
            executionEpoch: 3,
            leaseToken: 'lease-3',
            stepAttemptId: 18,
        });

        assert.equal(resumed.id, first.id);
        assert.equal(resumed.executionEpoch, 3);
        assert.equal(resumed.leaseToken, 'lease-3');
        assert.equal(
            await fixture.dataSource.getRepository(WorkflowActionSetEntity).count(),
            1,
        );
        const journals = await fixture.dataSource
            .getRepository(WorkflowActionJournalEntity).find();
        assert.equal(journals.length, 1);
        assert.equal(journals[0]?.executionEpoch, 3);
        assert.equal(journals[0]?.leaseToken, 'lease-3');
    } finally {
        await fixture.dataSource.destroy();
    }
});

type Fixture = {
    dataSource: DataSource;
    approvals: ApprovalService;
    registry: WorkflowActionAdapterRegistry;
    cipher: TokenCipherService;
    service: WorkflowActionSetService;
};

async function persistExecutableSnapshot(
    dataSource: DataSource,
    cipher: TestCipher,
    input: {
        runId: string;
        graph: CompiledWorkflowGraph;
        dynamicApproval?: ReturnType<typeof resolveDynamicWorkflowApproval> | null;
        dynamicLaunchApprovalSubject?: Record<string, unknown> | null;
        packageInvocationConfigs?: readonly Record<string, unknown>[];
    },
): Promise<void> {
    const run = await dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({
        id: input.runId,
    });
    const runtimePolicy = WorkflowRuntimePolicySchema.parse({});
    const packageRuntimePolicy = {};
    const approvalContext = {
        requester: {userId: run.createdByUserId, roles: []},
        approverConstraints: {
            userIds: [],
            externalUserIds: [],
            channels: [],
            teamIds: [],
            roles: [],
            requireRequesterMatch: false,
        },
        deliveryReference: null,
    };
    const snapshot = WorkflowEngineExecutableSnapshotSchema.parse({
        contractId: 'sprout://contracts/workflow-executable-snapshot',
        engineVersion: WORKFLOW_ENGINE_VERSION,
        source: run.workflowSource === 'dynamic'
            ? {
                type: 'dynamic-v1',
                definitionId: run.dynamicWorkflowDefinitionId,
                digest: DIGEST_B,
            }
            : {
                type: 'catalog-v1',
                workflowConfigId: run.workflowConfigId,
            },
        workflowDisplayName: null,
        dynamicWorkflowSource: null,
        dynamicWorkflowSourceDigest: null,
        catalogSnapshotId: run.catalogSnapshotId,
        catalogSnapshotHash: DIGEST_A,
        packageName: '@sprout/test',
        packageVersion: '1.0.0',
        sourcePath: `workflows/${input.graph.name}.yaml`,
        graph: input.graph,
        inputSchema: {},
        outputSchema: {},
        inputDigest: run.launchInputDigest,
        reachability: buildWorkflowReachabilityAttestation(
            run.launchInputDigest,
            [resolveWorkflowGraphReachability({
                graph: input.graph,
                inputs: undefined,
            })],
        ),
        runtimePolicy,
        runtimePolicyDigest: stableSha256(runtimePolicy),
        resultDelivery: 'none',
        approval: {
            policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']},
            policyDigest: stableSha256({
                mode: 'approvals_for_all',
                allowedModes: ['approvals_for_all'],
            }),
            ...approvalContext,
            contextDigest: stableSha256(approvalContext),
        },
        dynamicApproval: input.dynamicApproval ?? null,
        dynamicLaunchApprovalSubject: input.dynamicLaunchApprovalSubject ?? null,
        contracts: {},
        definitions: [{
            workflowConfigId: run.workflowConfigId,
            catalogSnapshotId: run.catalogSnapshotId,
            name: input.graph.name,
            packageName: '@sprout/test',
            packageVersion: '1.0.0',
            sourcePath: `workflows/${input.graph.name}.yaml`,
            yamlDigest: stableSha256({workflowName: input.graph.name, kind: 'yaml'}),
            graphDigest: input.graph.graphDigest,
            graph: input.graph,
            inputSchema: {},
            outputSchema: {},
            packageRuntimePolicy,
            packagePolicyDigest: stableSha256(packageRuntimePolicy),
            agentBindings: [],
            agentBindingsDigest: stableSha256([]),
            runtimePolicy,
        }],
        agentSnapshots: [],
        modelDecisions: [],
        actionBindings: [],
        inputValidatorBindings: [],
        questionResponderBindings: [],
        packageModuleArtifacts: [],
        packageInvocationConfigs: input.packageInvocationConfigs ?? [],
        standalonePackageMutation: null,
    });
    await dataSource.getRepository(WorkflowRunEntity).update(
        {id: run.id},
        {executableSnapshotJson: cipher.encrypt(stableJson(snapshot))},
    );
}

async function createFixture(): Promise<Fixture> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [
            WorkflowRunEntity,
            WorkflowActionSetEntity,
            WorkflowApprovalUseEntity,
            WorkflowActionJournalEntity,
            ApprovalDeliveryOutboxEntity,
            WaitRequestEntity,
            ResumeEventEntity,
        ],
    });
    await dataSource.initialize();
    const startedAt = new Date();
    const initialEnvelope = WorkflowResultEnvelopeSchema.parse({
        runId: 'run-1',
        status: 'running',
        output: null,
        error: null,
        recovery: null,
        runtimeMetadata: {
            catalogSnapshotHash: DIGEST_A,
            workflowGraphHash: DIGEST_B,
            executionEpoch: 2,
            createdAt: startedAt.toISOString(),
            startedAt: startedAt.toISOString(),
            finishedAt: null,
            durationMs: null,
        },
    });
    const runs = dataSource.getRepository(WorkflowRunEntity);
    await runs.save(runs.create({
        id: 'run-1',
        workflowName: 'publish-report',
        scope: 'personal',
        ownerUserId: 'user-1',
        direction: null,
        createdByUserId: 'user-1',
        workflowConfigId: 'config-1',
        catalogSnapshotId: 'catalog-1',
        workflowSource: 'catalog',
        launchChannel: 'mcp',
        launchChannelId: null,
        launchThreadId: null,
        launchExternalUserId: null,
        launchTenantId: null,
        launchIsDirectMessage: false,
        leaseOwnerId: 'worker-1',
        executionEpoch: 2,
        leaseToken: 'lease-2',
        executionPhase: 'source',
        resumeRequestedAt: null,
        completionMode: null,
        executableSnapshotJson: 'encrypted-snapshot',
        launchExecutableDigest: DIGEST_A,
        launchInputDigest: DIGEST_B,
        launchCapabilityDigest: DIGEST_C,
        launchPolicyDigest: DIGEST_A,
        heartbeatAt: new Date(),
        lockExpiresAt: new Date(Date.now() + 60 * 60 * 1_000),
        status: 'running',
        workflowConfigJson: '{}',
        inputsJson: '{}',
        callerContextJson: '{}',
        connectionBindingsJson:
            stableJson({selectors: {}, models: [], integrations: []}),
        runtimePolicyJson: '{}',
        outputsJson: null,
        pendingPromptJson: null,
        error: null,
        cancellationRequestedAt: null,
        resultEnvelopeJson: JSON.stringify(initialEnvelope),
        completionSequence: 0,
        recoveryJson: null,
        startedAt,
        finishedAt: null,
    }));
    const metrics = {
        recordWorkflowOperational: () => undefined,
    } as unknown as AgentMetricsService;
    const approvals = new ApprovalService(dataSource, metrics);
    const registry = new WorkflowActionAdapterRegistry();
    const cipher = new TestCipher() as unknown as TokenCipherService;
    await persistExecutableSnapshot(
        dataSource,
        cipher as unknown as TestCipher,
        {
            runId: 'run-1',
            graph: compileWorkflowDsl({
                dslVersion: 3,
                name: 'publish-report',
                entrypoint: true,
                agents: {},
                inputSchema: 'sprout://contracts/action-set-fixture-input',
                outputSchema: 'sprout://contracts/action-set-fixture-output',
                steps: {
                    result: {value: {status: 'ready'}},
                },
                returns: {status: 'ready'},
            }),
        },
    );
    return {
        dataSource,
        approvals,
        registry,
        cipher,
        service: new WorkflowActionSetService(
            dataSource,
            approvals,
            registry,
            new WorkflowLiveExecutableRegistryService(),
        ),
    };
}

async function makeRunDynamicApprovalRoot(dataSource: DataSource): Promise<void> {
    const changed = await dataSource.getRepository(WorkflowRunEntity).update(
        {id: 'run-1', status: 'running'},
        {
            workflowConfigId: null,
            workflowSource: 'dynamic',
            dynamicWorkflowDefinitionId: '11111111-1111-4111-8111-111111111111',
            dynamicWorkflowDefinitionDigest: DIGEST_B,
            dynamicLaunchApprovalAttestationJson: '{}',
        },
    );
    assert.equal(changed.affected, 1);
}

function dynamicLaunchApprovalSubject(key: string): ApprovalSubject {
    return {
        kind: 'dynamic_workflow_launch',
        key: `dynamic:run-1:${key}`,
        actionName: 'workflow.run.dynamic',
        args: {definitionId: '11111111-1111-4111-8111-111111111111'},
        capabilityDigest: DIGEST_C,
        policyDigest: DIGEST_A,
        rootWorkflowRunId: 'run-1',
        workflowRunId: 'run-1',
        workflowName: 'publish-report',
        agentRunId: null,
        definitionRevision: DIGEST_C,
        stepId: null,
        stepPath: [],
        executableDigest: DIGEST_A,
        inputDigest: DIGEST_B,
    };
}

function prepareInput(
    requestBytes: Uint8Array,
    overrides: {
        approvalLevel?: 'none' | 'normal' | 'critical';
        maxApprovalSetStages?: number;
        maxKnownContinuationAttemptsPerStage?: number;
        mutationRetries?: 0;
    } = {},
) {
    return PrepareWorkflowActionSetSchema.parse({
        workflowRunId: 'run-1',
        executionEpoch: 2,
        leaseToken: 'lease-2',
        stepId: 'publish',
        stepAttemptId: 17,
        ownerKey: 'report-1',
        approvalLevel: 'critical' as const,
        workflowDigest: DIGEST_A,
        capabilityDigest: DIGEST_B,
        policyDigest: DIGEST_C,
        ...overrides,
        actions: [{
            id: 'publish-report',
            operation: 'example.publish',
            capabilityDigest: DIGEST_A,
            bindingRefs: [],
            selectedBindingRef: null,
            requestBytes,
            guards: [{kind: 'provider_version' as const, expectedVersion: 'version-1'}],
        }],
    });
}

async function persistRecoveryRequired(
    dataSource: DataSource,
    executionEpoch: number,
    leaseToken: string,
): Promise<void> {
    const run = await dataSource.getRepository(WorkflowRunEntity)
        .findOneByOrFail({id: 'run-1'});
    const finishedAt = new Date();
    const recovery = {
        reason: 'External mutation outcome is ambiguous.',
        actionId: 'publish-report',
        reconciliationRequired: true as const,
        authoritativeLookup: 'example.getPublished',
    };
    const error = {
        code: 'workflow.external_outcome_ambiguous',
        category: 'recovery' as const,
        message: recovery.reason,
        stepId: 'publish',
        actionId: 'publish-report',
    };
    const envelope = WorkflowResultEnvelopeSchema.parse({
        runId: run.id,
        status: 'recovery_required',
        output: null,
        error,
        recovery,
        runtimeMetadata: {
            catalogSnapshotHash: DIGEST_A,
            workflowGraphHash: DIGEST_B,
            executionEpoch,
            createdAt: run.createdAt.toISOString(),
            startedAt: (run.startedAt ?? finishedAt).toISOString(),
            finishedAt: finishedAt.toISOString(),
            durationMs: Math.max(
                0,
                finishedAt.getTime() - (run.startedAt ?? finishedAt).getTime(),
            ),
        },
    });
    await dataSource.getRepository(WorkflowRunEntity).update(
        {id: run.id},
        {
            status: 'recovery_required',
            executionEpoch,
            leaseToken,
            error: error.message,
            recoveryJson: JSON.stringify(recovery),
            resultEnvelopeJson: JSON.stringify(envelope),
            completionSequence: 1,
            finishedAt,
            heartbeatAt: finishedAt,
            lockExpiresAt: finishedAt,
        },
    );
}

async function persistFailedAndTerminalize(
    fixture: Fixture,
    reason: string,
) {
    const run = await fixture.dataSource.getRepository(WorkflowRunEntity)
        .findOneByOrFail({id: 'run-1'});
    const update = failedRunUpdate(run, reason);
    return fixture.dataSource.transaction(async (manager) => {
        const changed = await manager.getRepository(WorkflowRunEntity).update(
            {id: run.id, status: 'running', executionEpoch: run.executionEpoch},
            update,
        );
        assert.equal(changed.affected, 1);
        return fixture.service.terminalizeOpenApprovalsByRunWithManager(manager, {
            workflowRunId: run.id,
            terminalStatus: 'failed',
            reason,
            now: update.finishedAt,
        });
    });
}

async function persistFailed(
    dataSource: DataSource,
    reason: string,
): Promise<void> {
    const run = await dataSource.getRepository(WorkflowRunEntity)
        .findOneByOrFail({id: 'run-1'});
    const changed = await dataSource.getRepository(WorkflowRunEntity).update(
        {id: run.id, status: 'running', executionEpoch: run.executionEpoch},
        failedRunUpdate(run, reason),
    );
    assert.equal(changed.affected, 1);
}

function failedRunUpdate(run: WorkflowRunEntity, reason: string) {
    const finishedAt = new Date();
    const error = {
        code: 'workflow.test_terminal_failure',
        category: 'execution' as const,
        message: reason,
        stepId: 'publish',
        actionId: null,
    };
    const envelope = WorkflowResultEnvelopeSchema.parse({
        runId: run.id,
        status: 'failed',
        output: null,
        error,
        recovery: null,
        runtimeMetadata: {
            catalogSnapshotHash: DIGEST_A,
            workflowGraphHash: DIGEST_B,
            executionEpoch: run.executionEpoch,
            createdAt: run.createdAt.toISOString(),
            startedAt: (run.startedAt ?? finishedAt).toISOString(),
            finishedAt: finishedAt.toISOString(),
            durationMs: Math.max(
                0,
                finishedAt.getTime() - (run.startedAt ?? finishedAt).getTime(),
            ),
        },
    });
    return {
        status: 'failed' as const,
        completionMode: 'original' as const,
        outputsJson: null,
        pendingPromptJson: null,
        error: reason,
        recoveryJson: null,
        resultEnvelopeJson: JSON.stringify(envelope),
        completionSequence: 1,
        finishedAt,
        heartbeatAt: finishedAt,
        lockExpiresAt: finishedAt,
    };
}

function noopAdapter(): WorkflowActionAdapter {
    return {
        operation: 'example.publish',
        admission: actionAdmission(),
        inspect: async (): Promise<WorkflowActionInspection> => ({
            decision: 'not_applied',
            evidence: null,
            authoritativeLookup: null,
            pollAfterMs: null,
        }),
        dispatch: async () => undefined,
    };
}

function actionAdmission(
    overrides: Partial<WorkflowActionAdapter['admission']> = {},
): WorkflowActionAdapter['admission'] {
    return {
        capabilityDigest: DIGEST_A,
        requiredIntegrations: [],
        requiredApproval: 'normal',
        requestBindingRef: null,
        ...overrides,
    };
}

function dynamicPackageToolDescriptor(): WorkflowResolvedToolDescriptor {
    const contract = (usage: 'request' | 'inspection' | 'result') => {
        const contractId = `sprout://contracts/example-publish-${usage}`;
        const schemaDigest = stableSha256({operation: EXAMPLE_TOOL_ID, usage});
        return {
            contractId,
            schemaDigest,
            effectiveSchemaId:
                `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
        };
    };
    return {
        effect: 'mutation',
        idempotent: true,
        surfaces: ['workflow'],
        integrationIds: [],
        descriptorDigest: PACKAGE_ACTION_BINDING.descriptorDigest,
        requiredApproval: 'normal',
        packageRuntimeBinding: PACKAGE_ACTION_BINDING,
        input: contract('request'),
        inspection: contract('inspection'),
        output: contract('result'),
    };
}

function executionOptions() {
    return {
        signal: new AbortController().signal,
        timeoutMs: 5_000,
        bindings: [],
    };
}

async function authorizeAndConsume(
    fixture: Fixture,
    actionSetId: string,
): Promise<void> {
    const authorization = await fixture.service.requestApproval({
        workflowRunId: 'run-1',
        executionEpoch: 2,
        leaseToken: 'lease-2',
        actionSetId,
        policy: {
            mode: 'full_auto',
            allowedModes: ['full_auto'],
            minimumNoApprovalLevel: 'critical',
        },
    });
    assert.equal(authorization.authorized, true);
    if (!authorization.authorized) assert.fail('Expected a policy grant.');
    await fixture.service.consumeApproval({
        workflowRunId: 'run-1',
        executionEpoch: 2,
        leaseToken: 'lease-2',
        actionSetId,
        approvalId: authorization.grantId,
    });
}

function integrationBinding(
    provider: 'jira' | 'gitlab',
    suffix: string,
) {
    const immutable = {
        provider,
        connectionId: `connection-${suffix}`,
        connectionReference: {
            provider,
            scope: {kind: 'user' as const, id: 'user-1'},
            connectionRef: `reference-${suffix}`,
        },
        packageBinding: {
            packageName: provider === 'gitlab' ? '@sprout/scm' : '@sprout/jira',
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: 'v1',
        },
        credentialRevision: '2026-07-28T08:00:00.000Z',
        credentialDigest: DIGEST_A,
        credentialOwnerUserId: 'user-1',
        audit: {
            source: 'user' as const,
            provider,
        },
    };
    return {
        ...immutable,
        bindingRef: workflowIntegrationBindingRef(immutable),
        authType: 'pat_bearer',
        accountId: null,
        scopes: null,
    };
}

for (const level of ['none', 'normal', 'critical'] as const) {
    void test(`action-set resolves and persists ${level} approval before approval or dispatch`, async () => {
        const fixture = await createFixture();
        try {
            fixture.registry.register({
                ...noopAdapter(),
                admission: actionAdmission({requiredApproval: 'none'}),
                resolveApproval: async (context) => {
                    assert.equal(Buffer.from(context.requestBytes).toString('utf8'), '{"query":"select 1"}');
                    assert.deepEqual(context.principal, {userId: 'user-1', teamId: null});
                    return level;
                },
            });
            const input = prepareInput(Buffer.from('{"query":"select 1"}'), {approvalLevel: 'none'});
            const prepared = await fixture.service.prepareOrAdoptExact(input, executionOptions());
            assert.equal(prepared.approvalLevel, level);
            const stored = await fixture.dataSource.getRepository(WorkflowActionSetEntity).findOneByOrFail({id: prepared.id});
            const snapshot = WorkflowPersistedActionSetSchema.parse(JSON.parse(stored.requestBytesJson) as unknown);
            assert.equal(snapshot.approvalLevel, level);
            assert.equal(stableSha256(snapshot), stored.actionDigest);
            const resumed = await fixture.service.prepareOrAdoptExact(input, executionOptions());
            assert.equal(resumed.id, prepared.id);
            if (level !== 'none') {
                await assert.rejects(fixture.service.execute({
                    workflowRunId: 'run-1', executionEpoch: 2, leaseToken: 'lease-2', actionSetId: prepared.id,
                }, executionOptions()), /approv/);
            }
        } finally {
            await fixture.dataSource.destroy();
            WorkflowLiveExecutableRegistryService.delete('run-1');
        }
    });
}

void test('action-set resolver cannot lower immutable floor and requires trusted execution options', async () => {
    const fixture = await createFixture();
    try {
        fixture.registry.register({...noopAdapter(), resolveApproval: async () => 'none'});
        await assert.rejects(fixture.service.prepare(
            prepareInput(Buffer.from('{}'), {approvalLevel: 'none'}), executionOptions(),
        ), /below required floor/);
        await assert.rejects(fixture.service.prepare(prepareInput(Buffer.from('{}'))), /execution options are invalid/);
        const prepared = await fixture.service.prepare(prepareInput(Buffer.from('{}')), executionOptions());
        assert.equal(prepared.approvalLevel, 'critical');
    } finally {
        await fixture.dataSource.destroy();
        WorkflowLiveExecutableRegistryService.delete('run-1');
    }
});

void test('action-set rejects changed resolver approval across resume without changing durable request', async () => {
    const fixture = await createFixture();
    try {
        let level: 'none' | 'critical' = 'none';
        fixture.registry.register({
            ...noopAdapter(), admission: actionAdmission({requiredApproval: 'none'}), resolveApproval: async () => level,
        });
        const input = prepareInput(Buffer.from('{}'), {approvalLevel: 'none'});
        const prepared = await fixture.service.prepareOrAdoptExact(input, executionOptions());
        level = 'critical';
        await assert.rejects(fixture.service.prepareOrAdoptExact(input, executionOptions()), /changed across workflow resume/);
        const stored = await fixture.dataSource.getRepository(WorkflowActionSetEntity).findOneByOrFail({id: prepared.id});
        assert.equal(stored.approvalLevel, 'none');
    } finally {
        await fixture.dataSource.destroy();
        WorkflowLiveExecutableRegistryService.delete('run-1');
    }
});

void test('action-set resolver failure or invalid result cannot create an approvable action', async () => {
    for (const mode of ['throws', 'invalid'] as const) {
        const fixture = await createFixture();
        try {
            fixture.registry.register({
                ...noopAdapter(), admission: actionAdmission({requiredApproval: 'none'}),
                resolveApproval: async () => {
                    if (mode === 'throws') throw new Error('resolver unavailable');
                    return 'unexpected' as never;
                },
            });
            await assert.rejects(fixture.service.prepare(
                prepareInput(Buffer.from('{}'), {approvalLevel: 'none'}), executionOptions(),
            ));
            assert.equal(await fixture.dataSource.getRepository(WorkflowActionSetEntity).count(), 0);
            assert.equal(await fixture.dataSource.getRepository(WorkflowActionJournalEntity).count(), 0);
        } finally {
            await fixture.dataSource.destroy();
            WorkflowLiveExecutableRegistryService.delete('run-1');
        }
    }
});
