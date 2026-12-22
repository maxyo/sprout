import {createHash, randomUUID} from 'node:crypto';
import {workflowActionApprovalPreview} from './workflow-action-approval-preview';
import {resolveWorkflowEngineTool} from '../../catalog/workflow-engine-tool-catalog';
import {Injectable} from '@nestjs/common';
import {DataSource, type EntityManager} from 'typeorm';
import {z} from 'zod';
import {WorkflowLiveExecutableRegistryService} from '../runtime/workflow-live-executable-registry.service';
import {
    ApprovalApproverConstraintsSchema,
    ApprovalRequesterConstraintsSchema,
    type ApprovalSubject,
} from '../../../approvals/approval-contracts';
import {
    approvalSubjectDigest,
    ApprovalService,
    type ApprovalAuthorization,
} from '../../../approvals/approval.service';
import {
    approvalPolicyDigest,
    ApprovalPolicyConfigSchema,
    type ApprovalPolicyConfig,
} from '../../../approvals/approval-policy';
import {
    WorkflowActionApprovalDeliveryPayloadSchema,
    WorkflowChannelDeliveryDestinationSchema,
} from '../../../channels/core/workflow-question-delivery';
import {
    WorkflowActionSetEntity,
    WorkflowApprovalUseEntity,
} from '../../entities/workflow-engine-state.entities';
import {ResumeEventEntity} from '../../entities/resume-event.entity';
import {WaitRequestEntity} from '../../entities/wait-request.entity';
import {
    ApprovalDeliveryOutboxEntity,
    WorkflowActionJournalEntity,
} from '../../entities/workflow-recovery-state.entities';
import {WorkflowRunEntity} from '../../entities/workflow-run.entity';
import {redactWorkflowSensitiveString} from '../../runtime/workflow-redaction';
import {
    WorkflowActionApprovalLevelSchema,
    WorkflowEngineIntegrationCredentialBindingSchema,
    workflowActionApprovalSatisfies,
    type WorkflowEngineIntegrationCredentialBinding,
} from '../action-admission';
import {
    Sha256DigestSchema,
    stableJson,
    stableSha256,
    workflowRuntimeStepId,
    WorkflowValueSchema,
} from '../common';
import {CompiledWorkflowGraphSchema} from '../compiler';
import {
    assertSafeWorkflowObjectKeys,
    WorkflowObjectMaterializationError,
} from '../object-materialization';
import {WorkflowResultEnvelopeSchema} from '../result-envelope';
import {
    assertDynamicWorkflowActionSetLaunchAuthorization,
    DynamicWorkflowLaunchApprovalAttestationSchema,
    type DynamicWorkflowActionSetAdmissionBinding,
} from '../dynamic-action-approval';
import type {WorkflowEngineExecutableSnapshot} from '../workflow-engine-launch.service';
import {
    AcquireWorkflowActionReconciliationSchema,
    PrepareWorkflowActionSetSchema,
    ReconcileWorkflowActionSetSchema,
    WorkflowActionInspectionSchema,
    WorkflowActionLeaseSchema,
    WorkflowActionReconciliationLeaseSchema,
    WorkflowActionReconciliationResultSchema,
    WorkflowActionSetExecutionResultSchema,
    WorkflowExternalActionResultSchema,
    WorkflowPersistedActionSetSchema,
    WorkflowResolvedActionGuardSchema,
    type AcquireWorkflowActionReconciliation,
    type PrepareWorkflowActionSet,
    type ReconcileWorkflowActionSet,
    type WorkflowActionInspection,
    type WorkflowActionLease,
    type WorkflowActionReconciliationLease,
    type WorkflowActionReconciliationResult,
    type WorkflowActionSetExecutionResult,
    type WorkflowActionSetAuthorization,
    type WorkflowExternalActionResult,
    type WorkflowPersistedActionSet,
    type WorkflowPersistedExternalAction,
} from './action-contracts';
import {WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS} from '../runtime/workflow-runtime-limits';
import {
    PackageInvocationConfigSnapshotSchema,
    type PackageInvocationConfigSnapshot,
} from '../../catalog/package-invocation-config';
import {
    WorkflowActionAdapterRegistry,
    type WorkflowActionAdapterContext,
    type WorkflowActionExecutionOptions,
} from './workflow-action-adapter';

const MAX_DISPATCH_FAILURE_DIAGNOSTIC_LENGTH = 1_500;
const WorkflowActionDispatchFailureEvidenceSchema = z.object({
    kind: z.literal('dispatch_failure'),
    diagnostic: z.string().min(1).max(MAX_DISPATCH_FAILURE_DIAGNOSTIC_LENGTH),
    adapterEvidence: WorkflowValueSchema,
}).strict();
const WorkflowActionReasonEvidenceSchema = z.object({
    reason: z.string().trim().min(1),
}).loose();
const WorkflowPackageToolFailureEvidenceSchema = z.object({
    packageToolFailure: z.object({
        message: z.string().trim().min(1),
        code: z.string().trim().min(1).max(128).optional(),
    }).loose(),
}).loose();
const WorkflowExternalEvaluationFailureEvidenceSchema = z.object({
    externalEvaluation: z.object({
        status: z.literal('failed'),
        errorCode: z.string().trim().min(1),
    }).loose(),
}).loose();

const ActionSetIdSchema = z.uuid();
const ActionReconciliationMarkerSchema = z.discriminatedUnion('state', [
    z.object({
        state: z.literal('pending'),
        actionSetId: ActionSetIdSchema,
        actionDigest: Sha256DigestSchema,
        approvalStage: z.number().int().positive(),
        continuationAttempt: z.number().int().positive(),
        executionEpoch: z.number().int().positive(),
        leaseToken: z.string().min(1).max(256),
    }).strict(),
    z.object({
        state: z.literal('settled'),
        actionSetId: ActionSetIdSchema,
        actionDigest: Sha256DigestSchema,
        approvalStage: z.number().int().positive(),
        continuationAttempt: z.number().int().positive(),
        executionEpoch: z.number().int().positive(),
        leaseToken: z.string().min(1).max(256),
        outcome: z.enum(['applied', 'not_applied', 'pending', 'ambiguous']),
    }).strict(),
]);

type ActionReconciliationMarker = z.infer<typeof ActionReconciliationMarkerSchema>;

const WorkflowActionJournalPayloadSchema = z.object({
    version: z.literal(1),
    originInspection: WorkflowActionInspectionSchema.nullable(),
    result: WorkflowExternalActionResultSchema.nullable(),
}).strict();

type WorkflowActionJournalPayload = z.infer<typeof WorkflowActionJournalPayloadSchema>;

export const RequestWorkflowActionSetApprovalSchema = z.object({
    ...WorkflowActionLeaseSchema.shape,
    actionSetId: ActionSetIdSchema,
    policy: ApprovalPolicyConfigSchema,
    requester: ApprovalRequesterConstraintsSchema.optional(),
    approverConstraints: ApprovalApproverConstraintsSchema.optional(),
    deliveryReference: WorkflowChannelDeliveryDestinationSchema.optional(),
    expiresAt: z.date().optional(),
}).strict();

export const ConsumeWorkflowActionSetApprovalSchema = z.object({
    ...WorkflowActionLeaseSchema.shape,
    actionSetId: ActionSetIdSchema,
    approvalId: z.string().min(1).max(128),
}).strict();

export const ExecuteWorkflowActionSetSchema = z.object({
    ...WorkflowActionLeaseSchema.shape,
    actionSetId: ActionSetIdSchema,
}).strict();

export const ReadWorkflowActionSetResultSchema = ExecuteWorkflowActionSetSchema;

export const AdoptWorkflowActionSetLeaseSchema = z.object({
    ...WorkflowActionLeaseSchema.shape,
    actionSetId: ActionSetIdSchema,
}).strict();

export const TerminalizeWorkflowActionApprovalsSchema = z.object({
    workflowRunId: z.string().min(1).max(128),
    terminalStatus: z.enum(['failed', 'cancelled', 'recovery_required']),
    reason: z.string().trim().min(1).max(2_000),
    now: z.date().default(() => new Date()),
}).strict();

const PublicActionSetStatusSchema = z.enum([
    'prepared',
    'waiting',
    'approved',
    'consumed',
    'executing',
    'pending',
    'completed',
    'ambiguous',
    'cancelled',
]);

export const PreparedWorkflowActionSetViewSchema = z.object({
    id: ActionSetIdSchema,
    workflowRunId: z.string().min(1).max(128),
    stepId: z.string().min(1).max(128),
    ownerKey: z.string().min(1).max(512),
    actionDigest: Sha256DigestSchema,
    approvalLevel: WorkflowActionApprovalLevelSchema,
    status: PublicActionSetStatusSchema,
    executionEpoch: z.number().int().nonnegative(),
    leaseToken: z.string().min(1).max(256),
    maxApprovalSetStages: z.number().int().min(1).max(16),
    maxKnownContinuationAttemptsPerStage: z.number().int().min(1).max(16),
    approvalStage: z.number().int().positive(),
    knownContinuationAttempts: z.number().int().nonnegative(),
}).strict();

export type PreparedWorkflowActionSetView = z.infer<typeof PreparedWorkflowActionSetViewSchema>;

export type RequestActionSetApprovalInput = z.input<
    typeof RequestWorkflowActionSetApprovalSchema
>;
export type ConsumeActionSetApprovalInput = z.input<
    typeof ConsumeWorkflowActionSetApprovalSchema
>;
export type ExecuteWorkflowActionSetInput = z.input<typeof ExecuteWorkflowActionSetSchema>;
export type ReadWorkflowActionSetResultInput = z.input<
    typeof ReadWorkflowActionSetResultSchema
>;
export type AdoptWorkflowActionSetLeaseInput = z.input<
    typeof AdoptWorkflowActionSetLeaseSchema
>;
export type TerminalizeWorkflowActionApprovalsInput = z.input<
    typeof TerminalizeWorkflowActionApprovalsSchema
>;

export type TerminalizedWorkflowActionApprovals = {
    actionSetsCancelled: number;
    waitRequestsCancelled: number;
};

export type WorkflowActionApprovalConsumption = {
    actionSetId: string;
    approvalId: string;
    useToken: string;
};

type ActionExecutionRuntime = {
    signal: AbortSignal;
    bindings: readonly WorkflowEngineIntegrationCredentialBinding[];
    packageInvocationConfigs: readonly PackageInvocationConfigSnapshot[];
    dispose: () => void;
};

export class WorkflowActionFenceError extends Error {
    override readonly name = 'WorkflowActionFenceError';
}

export class WorkflowActionProtocolError extends Error {
    override readonly name: string = 'WorkflowActionProtocolError';
}

export class WorkflowActionReconciliationLimitError extends WorkflowActionProtocolError {
    override readonly name = 'WorkflowActionReconciliationLimitError';
}

export class WorkflowActionDeadlineError extends WorkflowActionProtocolError {
    override readonly name = 'WorkflowActionDeadlineError';
}

function assertPreparedActionAdmissions(
    adapters: WorkflowActionAdapterRegistry,
    parsed: PrepareWorkflowActionSet,
    phase: 'preparation' | 'adoption' = 'preparation',
): void {
    const authorization = actionSetAuthorization(parsed);
    const dynamicBindings: DynamicWorkflowActionSetAdmissionBinding[] = [];
    for (const action of parsed.actions) {
        const admission = adapters.getAdmission(
            action.operation,
            action.packageRuntimeBinding ?? null,
        );
        if (
            admission.capabilityDigest !== action.capabilityDigest
            || stableJson(admission.engineDescriptor ?? null)
                !== stableJson(action.engineDescriptor ?? null)
            || stableJson(admission.hostToolBinding ?? null)
                !== stableJson(action.hostToolBinding ?? null)
            || stableJson(admission.packageRuntimeBinding ?? null)
                !== stableJson(action.packageRuntimeBinding ?? null)
        ) {
            throw new WorkflowActionProtocolError(
                `Action "${action.id}" capability admission changed before ${phase}.`,
            );
        }
        if (authorization.kind === 'exact_action' && !workflowActionApprovalSatisfies(
            parsed.approvalLevel,
            admission.requiredApproval,
        )) {
            throw new WorkflowActionProtocolError(
                `Action "${action.id}" declares approval "${parsed.approvalLevel}" `
                + `below required floor "${admission.requiredApproval}".`,
            );
        }
        if (authorization.kind === 'dynamic_launch') {
            const descriptorDigest = admission.hostToolBinding?.descriptorDigest
                ?? admission.packageRuntimeBinding?.descriptorDigest
                ?? admission.engineDescriptor?.descriptorDigest;
            if (descriptorDigest === undefined) {
                throw new WorkflowActionProtocolError(
                    `Dynamic action "${action.id}" has no exact immutable descriptor binding.`,
                );
            }
            dynamicBindings.push({
                actionId: action.id,
                operation: action.operation,
                descriptorDigest,
                requiredApproval: admission.requiredApproval,
            });
        }
    }
    if (authorization.kind === 'exact_action') return;
    if (parsed.approvalLevel !== 'none') {
        throw new WorkflowActionProtocolError(
            'Dynamic launch authorization is only valid for inherited none-level action sets.',
        );
    }
    try {
        assertDynamicWorkflowActionSetLaunchAuthorization({
            workflowRunId: parsed.workflowRunId,
            workflowDigest: parsed.workflowDigest,
            capabilityDigest: parsed.capabilityDigest,
            policyDigest: parsed.policyDigest,
            authorization,
            actions: dynamicBindings,
        });
    } catch (error) {
        throw new WorkflowActionProtocolError(
            `Dynamic action-set launch authorization is invalid: ${errorMessage(error)}`,
        );
    }
}

function actionSetAuthorization(
    input: Pick<PrepareWorkflowActionSet, 'authorization'>,
): WorkflowActionSetAuthorization {
    return input.authorization ?? {kind: 'exact_action'};
}

async function assertActionSetAuthorizationMatchesRun(
    run: WorkflowRunEntity,
    input: PrepareWorkflowActionSet,
    resolveExecutableSnapshot: (
        run: Pick<WorkflowRunEntity, 'id' | 'executableSnapshotJson'>,
    ) => Promise<WorkflowEngineExecutableSnapshot>,
    adapters: WorkflowActionAdapterRegistry,
): Promise<void> {
    const authorization = actionSetAuthorization(input);
    if (authorization.kind === 'exact_action') {
        await assertDynamicRootActionSetUsesDeclaredAuthorization(
            run,
            input,
            resolveExecutableSnapshot,
            adapters,
        );
        return;
    }
    const subject = authorization.launchApprovalSubject;
    const expectedTeamId = run.scope === 'team' ? run.direction : null;
    const expectedPersonalOwner = run.scope === 'personal' ? run.ownerUserId : null;
    const sourceMatches = subject.source === 'dynamic-v1'
        ? run.workflowSource === 'dynamic'
            && run.dynamicWorkflowDefinitionId === subject.definitionId
        : run.workflowSource === 'catalog'
            && run.dynamicWorkflowDefinitionId === null;
    if (
        !sourceMatches
        || run.id !== subject.rootWorkflowRunId
        || run.workflowName !== subject.workflowName
        || input.stepId !== workflowRuntimeStepId(
            subject.workflowName,
            authorization.compiledStepId,
        )
        || run.launchExecutableDigest !== subject.graphDigest
        || run.launchInputDigest !== subject.inputDigest
        || run.launchCapabilityDigest !== subject.launchCapabilityDigest
        || run.launchPolicyDigest !== subject.policyDigest
        || run.createdByUserId !== subject.ownerUserId
        || expectedPersonalOwner !== (run.scope === 'personal' ? subject.ownerUserId : null)
        || expectedTeamId !== subject.ownerTeamId
    ) {
        throw new WorkflowActionProtocolError(
            'Action-set launch authorization does not match its workflow run.',
        );
    }
    const persistedAttestationJson = subject.source === 'dynamic-v1'
        ? run.dynamicLaunchApprovalAttestationJson
        : run.catalogLaunchApprovalAttestationJson;
    if (persistedAttestationJson === null) {
        throw new WorkflowActionProtocolError(
            'Workflow run has no persisted launch approval attestation.',
        );
    }
    let persistedAttestation: z.infer<
        typeof DynamicWorkflowLaunchApprovalAttestationSchema
    >;
    try {
        persistedAttestation = DynamicWorkflowLaunchApprovalAttestationSchema.parse(
            JSON.parse(persistedAttestationJson) as unknown,
        );
    } catch (error) {
        throw new WorkflowActionProtocolError(
            `Dynamic workflow run has an invalid launch approval attestation: `
            + errorMessage(error),
        );
    }
    if (
        persistedAttestationJson !== stableJson(persistedAttestation)
        || stableJson(persistedAttestation)
            !== stableJson(authorization.launchApprovalAttestation)
    ) {
        throw new WorkflowActionProtocolError(
            'Dynamic action-set launch authorization does not match the persisted attestation.',
        );
    }
}

async function assertDynamicRootActionSetUsesDeclaredAuthorization(
    run: WorkflowRunEntity,
    input: PrepareWorkflowActionSet,
    resolveExecutableSnapshot: (
        run: Pick<WorkflowRunEntity, 'id' | 'executableSnapshotJson'>,
    ) => Promise<WorkflowEngineExecutableSnapshot>,
    adapters: WorkflowActionAdapterRegistry,
): Promise<void> {
    if (
        run.workflowSource === 'catalog'
        && run.catalogLaunchApprovalAttestationJson == null
    ) return;
    let graph: z.infer<typeof CompiledWorkflowGraphSchema>;
    try {
        graph = (await resolveExecutableSnapshot(run)).graph;
    } catch (error) {
        throw new WorkflowActionProtocolError(
            `Dynamic workflow executable approval manifest is invalid: ${errorMessage(error)}`,
        );
    }
    const {graphDigest, ...graphBody} = graph;
    if (
        graphDigest !== stableSha256(graphBody)
        || graphDigest !== run.launchExecutableDigest
        || graph.name !== run.workflowName
    ) {
        throw new WorkflowActionProtocolError(
            'Dynamic workflow executable approval manifest does not match its workflow run.',
        );
    }
    if (
        graph.dynamicApproval === undefined
        || graph.dynamicApproval.source
            !== (run.workflowSource === 'dynamic' ? 'dynamic-v1' : 'catalog-v1')
    ) return;
    const binding = graph.dynamicApproval.actionSets.find(({stepId}) =>
        workflowRuntimeStepId(graph.name, stepId) === input.stepId
    );
    if (binding === undefined) return;
    if (input.workflowDigest !== graphDigest) {
        throw new WorkflowActionProtocolError(
            `Root action set "${binding.stepId}" has a mismatched workflow digest.`,
        );
    }
    const resolvesApproval = input.actions.some((action) => adapters.get(
        action.operation, action.packageRuntimeBinding ?? null,
    ).resolveApproval !== undefined);
    const strengthenedApproval = resolvesApproval
        && input.approvalLevel !== 'none'
        && workflowActionApprovalSatisfies(input.approvalLevel, binding.executionApproval);
    if (binding.mode === 'inherited' && !strengthenedApproval) {
        throw new WorkflowActionProtocolError(
            `Inherited action set "${binding.stepId}" requires launch authorization.`,
        );
    }
    if (input.approvalLevel !== binding.executionApproval && !strengthenedApproval) {
        throw new WorkflowActionProtocolError(
            `Dynamic action set "${binding.stepId}" exact approval does not match `
            + `compiled mode "${binding.mode}".`,
        );
    }
}

@Injectable()
export class WorkflowActionSetService {
    constructor(
        private readonly dataSource: DataSource,
        private readonly approvals: ApprovalService,
        private readonly adapters: WorkflowActionAdapterRegistry,
        private readonly liveExecutables?: WorkflowLiveExecutableRegistryService,
    ) {}

    private async requireExecutableSnapshot(
        run: Pick<WorkflowRunEntity, 'id' | 'executableSnapshotJson'>,
    ): Promise<WorkflowEngineExecutableSnapshot> {
        if (this.liveExecutables !== undefined) {
            return this.liveExecutables.resolve(run);
        }
        const live = WorkflowLiveExecutableRegistryService.get(run.id);
        if (live !== null) return live;
        throw new WorkflowActionProtocolError(
            'The live workflow definition is unavailable.',
        );
    }

    private async resolvePreparedApproval(
        input: PrepareWorkflowActionSet,
        options: WorkflowActionExecutionOptions | undefined,
    ): Promise<PrepareWorkflowActionSet> {
        const parsed = PrepareWorkflowActionSetSchema.parse(input);
        assertPreparedActionAdmissions(this.adapters, parsed);
        const resolvers = parsed.actions.map((action) => {
            const adapter = this.adapters.get(action.operation, action.packageRuntimeBinding ?? null);
            return adapter.resolveApproval?.bind(adapter);
        });
        if (resolvers.every((resolver) => resolver === undefined)) return parsed;
        const runtime = createActionExecutionRuntime(options);
        try {
            const run = await assertRunFence(this.dataSource.manager, parsed, ['running', 'waiting']);
            await assertActionSetAuthorizationMatchesRun(
                run, parsed, (candidate) => this.requireExecutableSnapshot(candidate), this.adapters,
            );
            const snapshot = preparePersistedSnapshot(parsed);
            let approvalLevel = parsed.approvalLevel;
            for (const [index, action] of snapshot.actions.entries()) {
                const resolver = resolvers[index];
                if (resolver === undefined) continue;
                const context = await actionAdapterContext(
                    this.adapters,
                    {id: 'approval-resolution', workflowRunId: parsed.workflowRunId, approvalLevel},
                    snapshot, action, parsed, run, runtime, null,
                    (candidate) => this.requireExecutableSnapshot(candidate),
                );
                const required = WorkflowActionApprovalLevelSchema.parse(
                    await runAdapterCall(runtime.signal, () => resolver(context)),
                );
                if (!workflowActionApprovalSatisfies(approvalLevel, required)) approvalLevel = required;
            }
            return {
                ...parsed,
                approvalLevel,
                ...(approvalLevel !== 'none' && actionSetAuthorization(parsed).kind === 'dynamic_launch'
                    ? {authorization: {kind: 'exact_action' as const}}
                    : {}),
            };
        } finally {
            runtime.dispose();
        }
    }

    async prepare(
        input: PrepareWorkflowActionSet,
        options?: WorkflowActionExecutionOptions,
    ): Promise<PreparedWorkflowActionSetView> {
        const parsed = await this.resolvePreparedApproval(input, options);
        assertPreparedActionAdmissions(this.adapters, parsed);
        const snapshot = preparePersistedSnapshot(parsed);
        const actionDigest = stableSha256(snapshot);
        const requestBytesJson = stableJson(snapshot);
        const guardsJson = stableJson(snapshot.actions.map((action) => ({
            actionId: action.id,
            guardDigest: action.guardDigest,
            guards: action.guards,
        })));

        return this.dataSource.transaction(async (manager) => {
            const run = await assertRunFence(manager, parsed, ['running']);
            await assertActionSetAuthorizationMatchesRun(
                run,
                parsed,
                (candidate) => this.requireExecutableSnapshot(candidate),
                this.adapters,
            );
            const repository = manager.getRepository(WorkflowActionSetEntity);
            const existing = await repository.findOne({
                where: {workflowRunId: parsed.workflowRunId, actionDigest},
            });
            if (existing !== null) {
                if (
                    existing.executionEpoch !== parsed.executionEpoch
                    || existing.leaseToken !== parsed.leaseToken
                ) {
                    throw new WorkflowActionFenceError(
                        'The exact action set already belongs to a different execution lease.',
                    );
                }
                return toPreparedView(existing);
            }

            const id = randomUUID();
            const entity = repository.create({
                id,
                workflowRunId: parsed.workflowRunId,
                stepId: parsed.stepId,
                ownerKey: parsed.ownerKey,
                actionDigest,
                approvalLevel: parsed.approvalLevel,
                requestBytesJson,
                guardsJson,
                status: 'prepared',
                executionEpoch: parsed.executionEpoch,
                leaseToken: parsed.leaseToken,
                maxApprovalSetStages: parsed.maxApprovalSetStages,
                maxKnownContinuationAttemptsPerStage:
                    parsed.maxKnownContinuationAttemptsPerStage,
                approvalStage: 1,
                knownContinuationAttempts: 0,
            });
            await repository.save(entity);
            const journals = snapshot.actions.map((action) =>
                manager.getRepository(WorkflowActionJournalEntity).create({
                    id: randomUUID(),
                    workflowRunId: parsed.workflowRunId,
                    executionEpoch: parsed.executionEpoch,
                    leaseToken: parsed.leaseToken,
                    stepPathJson: stableJson([parsed.stepId, action.id]),
                    actionName: action.operation,
                    subjectDigest: action.journalSubjectDigest,
                    risk: 'mutating',
                    status: 'planned',
                    resultJson: null,
                    preconditionDigest: action.guardDigest,
                    reconciliationJson: null,
                })
            );
            await manager.getRepository(WorkflowActionJournalEntity).save(journals);
            return toPreparedView(entity);
        });
    }

    async prepareOrAdoptExact(
        input: PrepareWorkflowActionSet,
        options?: WorkflowActionExecutionOptions,
    ): Promise<PreparedWorkflowActionSetView> {
        const parsed = await this.resolvePreparedApproval(input, options);
        assertPreparedActionAdmissions(this.adapters, parsed, 'adoption');
        const candidates = await this.dataSource.getRepository(WorkflowActionSetEntity).find({
            where: {
                workflowRunId: parsed.workflowRunId,
                stepId: parsed.stepId,
                ownerKey: parsed.ownerKey,
            },
            order: {id: 'ASC'},
            take: 2,
        });
        if (candidates.length === 0) return this.prepare(parsed, options);
        if (candidates.length !== 1) {
            throw new WorkflowActionProtocolError(
                `Exact action owner "${parsed.ownerKey}" has multiple durable action sets.`,
            );
        }
        const [existing] = candidates;
        const persisted = loadSnapshot(existing);
        const expected = preparePersistedSnapshot(parsed);
        if (
            stableJson(resumableActionSetIdentity(persisted))
            !== stableJson(resumableActionSetIdentity(expected))
        ) {
            throw new WorkflowActionProtocolError(
                `Exact action owner "${parsed.ownerKey}" changed across workflow resume.`,
            );
        }
        return this.dataSource.transaction(async (manager) => {
            const run = await assertRunFence(manager, parsed, ['running', 'waiting']);
            await assertActionSetAuthorizationMatchesRun(
                run,
                parsed,
                (candidate) => this.requireExecutableSnapshot(candidate),
                this.adapters,
            );
            const updated = await manager.getRepository(WorkflowActionSetEntity)
                .createQueryBuilder().update()
                .set({
                    executionEpoch: parsed.executionEpoch,
                    leaseToken: parsed.leaseToken,
                })
                .where('id = :id', {id: existing.id})
                .andWhere('workflowRunId = :workflowRunId', {
                    workflowRunId: parsed.workflowRunId,
                })
                .execute();
            if (updated.affected !== 1) {
                throw new WorkflowActionFenceError(
                    `Exact action set "${existing.id}" could not adopt the workflow lease.`,
                );
            }
            await manager.getRepository(WorkflowActionJournalEntity)
                .createQueryBuilder().update()
                .set({
                    executionEpoch: parsed.executionEpoch,
                    leaseToken: parsed.leaseToken,
                })
                .where('workflowRunId = :workflowRunId', {
                    workflowRunId: parsed.workflowRunId,
                })
                .andWhere('subjectDigest IN (:...subjectDigests)', {
                    subjectDigests: persisted.actions.map(
                        (action) => action.journalSubjectDigest,
                    ),
                })
                .execute();
            return PreparedWorkflowActionSetViewSchema.parse({
                ...toPreparedView(existing),
                executionEpoch: parsed.executionEpoch,
                leaseToken: parsed.leaseToken,
            });
        });
    }

    async requestApproval(
        input: RequestActionSetApprovalInput,
    ): Promise<ApprovalAuthorization> {
        const parsed = RequestWorkflowActionSetApprovalSchema.parse(input);
        const requester = parsed.requester;
        const approverConstraints = parsed.approverConstraints;
        const {actionSet, run, snapshot} = await this.readFencedActionSet(parsed, [
            'prepared',
            'waiting',
            'approved',
            'consumed',
            'executing',
            'pending',
        ], ['running', 'waiting']);
        if (actionSet.approvalLevel === 'none') {
            throw new WorkflowActionProtocolError(
                `Action set "${actionSet.id}" does not allow approval requests.`,
            );
        }
        if (
            actionSet.status === 'approved'
            || actionSet.status === 'consumed'
            || actionSet.status === 'executing'
            || actionSet.status === 'pending'
        ) {
            const existing = await this.findApprovalUse(actionSet.id);
            if (existing !== null) {
                return {authorized: true, grantId: existing.approvalId, persistedPolicyGrant: false};
            }
            if (actionSet.status !== 'approved') {
                throw new WorkflowActionProtocolError(
                    `Action set "${actionSet.id}" lost its consumed exact approval.`,
                );
            }
        }
        const effectivePolicyDigest = approvalPolicyDigest(parsed.policy, snapshot.policyDigest);
        const subject = approvalSubject(
            actionSet,
            run,
            snapshot,
            effectivePolicyDigest,
        );
        await invalidateSupersededActionApprovals(
            this.dataSource,
            actionSet,
            effectivePolicyDigest,
        );
        const persistedAuthorization = await findPersistedAuthorization(
            this.dataSource,
            subject,
            actionSet.approvalLevel,
            parsed.policy,
        );
        const approvalLevel = requireApprovalLevel(actionSet.approvalLevel);
        const authorization = persistedAuthorization ?? await this.approvals.authorize({
            originKind: 'workflow',
            level: approvalLevel,
            subject,
            policy: parsed.policy,
            ...(requester === undefined ? {} : {requester}),
            ...(approverConstraints === undefined ? {} : {approverConstraints}),
            display: approvalDisplay(actionSet, run, snapshot),
            ...(parsed.deliveryReference === undefined
                ? {}
                : {deliveryReference: parsed.deliveryReference}),
            ...(parsed.expiresAt === undefined ? {} : {expiresAt: parsed.expiresAt}),
        });

        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, parsed, ['running', 'waiting']);
            const actionSets = manager.getRepository(WorkflowActionSetEntity);
            const nextStatus = authorization.authorized
                ? 'approved'
                : authorization.terminal
                    ? 'cancelled'
                    : 'waiting';
            const updated = await actionSets.createQueryBuilder().update()
                .set({status: nextStatus})
                .where(
                    'id = :id AND executionEpoch = :executionEpoch AND leaseToken = :leaseToken '
                    + 'AND status IN (:...statuses)',
                    {
                        id: actionSet.id,
                        executionEpoch: parsed.executionEpoch,
                        leaseToken: parsed.leaseToken,
                        statuses: ['prepared', 'waiting', 'approved'],
                    },
                )
                .execute();
            if (updated.affected !== 1) {
                throw new WorkflowActionFenceError(
                    'Action-set approval state changed under a different execution lease.',
                );
            }
        });
        return authorization;
    }

    async consumeApproval(
        input: ConsumeActionSetApprovalInput,
    ): Promise<WorkflowActionApprovalConsumption> {
        const parsed = ConsumeWorkflowActionSetApprovalSchema.parse(input);
        const {actionSet, run, snapshot} = await this.readFencedActionSet(parsed, [
            'waiting',
            'approved',
            'consumed',
            'executing',
            'pending',
        ], ['running', 'waiting']);
        if (actionSet.approvalLevel === 'none') {
            throw new WorkflowActionProtocolError(
                `Action set "${actionSet.id}" does not allow approval consumption.`,
            );
        }
        const existing = await this.findApprovalUse(actionSet.id);
        if (existing !== null) {
            if (
                existing.approvalId !== parsed.approvalId
                || existing.actionDigest !== actionSet.actionDigest
            ) {
                throw new WorkflowActionProtocolError(
                    'The action set has already consumed a different exact approval.',
                );
            }
            return {
                actionSetId: actionSet.id,
                approvalId: existing.approvalId,
                useToken: existing.useToken,
            };
        }

        return this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, parsed, ['running', 'waiting']);
            const consumption = await consumeExactApproval(
                manager,
                parsed.approvalId,
                actionSet,
                run,
                snapshot,
            );
            const actionSetUpdate = await manager.getRepository(WorkflowActionSetEntity)
                .createQueryBuilder().update()
                .set({status: 'consumed'})
                .where(
                    'id = :id AND executionEpoch = :executionEpoch AND leaseToken = :leaseToken '
                    + 'AND status IN (:...statuses)',
                    {
                        id: actionSet.id,
                        executionEpoch: parsed.executionEpoch,
                        leaseToken: parsed.leaseToken,
                        statuses: ['waiting', 'approved', 'consumed'],
                    },
                )
                .execute();
            if (actionSetUpdate.affected !== 1) {
                throw new WorkflowActionFenceError(
                    'Action-set approval consumption lost its execution fence.',
                );
            }
            return consumption;
        });
    }

    async adoptLease(input: AdoptWorkflowActionSetLeaseInput): Promise<void> {
        const parsed = AdoptWorkflowActionSetLeaseSchema.parse(input);
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, parsed, ['running', 'waiting']);
            const actionSet = await requiredActionSet(manager, parsed.actionSetId);
            if (actionSet.workflowRunId !== parsed.workflowRunId) {
                throw new WorkflowActionFenceError('Action set belongs to another workflow run.');
            }
            if (actionSet.status === 'completed' || actionSet.status === 'cancelled') return;
            await manager.getRepository(WorkflowActionSetEntity).update(
                {id: actionSet.id},
                {executionEpoch: parsed.executionEpoch, leaseToken: parsed.leaseToken},
            );
            await manager.getRepository(WorkflowActionJournalEntity)
                .createQueryBuilder().update()
                .set({executionEpoch: parsed.executionEpoch, leaseToken: parsed.leaseToken})
                .where('workflowRunId = :workflowRunId', {
                    workflowRunId: parsed.workflowRunId,
                })
                .andWhere('subjectDigest IN (:...subjectDigests)', {
                    subjectDigests: loadSnapshot(actionSet).actions.map(
                        (action) => action.journalSubjectDigest,
                    ),
                })
                .execute();
        });
    }

    async terminalizeOpenApprovalsByRun(
        input: TerminalizeWorkflowActionApprovalsInput,
    ): Promise<TerminalizedWorkflowActionApprovals> {
        const parsed = TerminalizeWorkflowActionApprovalsSchema.parse(input);
        return this.dataSource.transaction((manager) =>
            this.terminalizeOpenApprovalsByRunWithManager(manager, parsed)
        );
    }

    async terminalizeOpenApprovalsByRunWithManager(
        manager: EntityManager,
        input: TerminalizeWorkflowActionApprovalsInput,
    ): Promise<TerminalizedWorkflowActionApprovals> {
        const parsed = TerminalizeWorkflowActionApprovalsSchema.parse(input);
        const run = await manager.getRepository(WorkflowRunEntity)
            .findOne({where: {id: parsed.workflowRunId}});
        if (run === null || run.status !== parsed.terminalStatus) {
            throw new WorkflowActionFenceError(
                'Action approval cleanup requires the exact terminal workflow run state.',
            );
        }
        const preservedStatuses = parsed.terminalStatus === 'recovery_required'
            ? ['completed', 'ambiguous', 'cancelled']
            : ['completed', 'cancelled'];
        const actionSetUpdate = await manager.getRepository(WorkflowActionSetEntity)
            .createQueryBuilder().update()
            .set({status: 'cancelled'})
            .where('workflowRunId = :workflowRunId', {
                workflowRunId: parsed.workflowRunId,
            })
            .andWhere('status NOT IN (:...preservedStatuses)', {preservedStatuses})
            .execute();

        const waits = await manager.getRepository(WaitRequestEntity)
            .createQueryBuilder('wait')
            .where(
                '(wait.workflowRunId = :workflowRunId '
                + 'OR wait.rootWorkflowRunId = :workflowRunId)',
                {workflowRunId: parsed.workflowRunId},
            )
            .andWhere('wait.type = :type', {type: 'approval'})
            .andWhere('wait.subjectKind IN (:...subjectKinds)', {
                subjectKinds: ['workflow_action_set', 'dynamic_workflow_launch'],
            })
            .andWhere('wait.status IN (:...statuses)', {
                statuses: ['active', 'resumed'],
            })
            .andWhere('wait.consumedAt IS NULL')
            .orderBy('wait.createdAt', 'ASC')
            .addOrderBy('wait.id', 'ASC')
            .getMany();
        let waitRequestsCancelled = 0;
        for (const wait of waits) {
            const update = await manager.getRepository(WaitRequestEntity)
                .createQueryBuilder().update()
                .set({status: 'cancelled'})
                .where('id = :id AND status = :status AND consumedAt IS NULL', {
                    id: wait.id,
                    status: wait.status,
                })
                .execute();
            if (update.affected !== 1) continue;
            waitRequestsCancelled += 1;
            await appendActionApprovalCancellationEvent(
                manager,
                wait,
                parsed.terminalStatus,
                parsed.reason,
                parsed.now,
            );
            await manager.getRepository(ApprovalDeliveryOutboxEntity)
                .createQueryBuilder().update()
                .set({
                    deliveredAt: parsed.now,
                    lastError: `terminal_${parsed.terminalStatus}`,
                    claimToken: null,
                    claimExpiresAt: null,
                })
                .where('waitRequestId = :waitRequestId AND deliveredAt IS NULL', {
                    waitRequestId: wait.id,
                })
                .execute();
        }
        return {
            actionSetsCancelled: actionSetUpdate.affected ?? 0,
            waitRequestsCancelled,
        };
    }

    async execute(
        input: ExecuteWorkflowActionSetInput,
        options: WorkflowActionExecutionOptions,
    ): Promise<WorkflowActionSetExecutionResult> {
        const runtime = createActionExecutionRuntime(options);
        try {
            return await this.executeWithRuntime(input, runtime);
        } finally {
            runtime.dispose();
        }
    }

    async readResult(
        input: ReadWorkflowActionSetResultInput,
    ): Promise<WorkflowActionSetExecutionResult> {
        const parsed = ReadWorkflowActionSetResultSchema.parse(input);
        return this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, parsed, ['running']);
            const actionSet = await requiredActionSet(manager, parsed.actionSetId);
            if (
                actionSet.workflowRunId !== parsed.workflowRunId
                || actionSet.executionEpoch !== parsed.executionEpoch
                || actionSet.leaseToken !== parsed.leaseToken
            ) {
                throw new WorkflowActionFenceError(
                    'Action-set epoch or lease token does not match the workflow executor.',
                );
            }
            if (
                actionSet.status !== 'completed'
                && actionSet.status !== 'pending'
                && actionSet.status !== 'ambiguous'
            ) {
                throw new WorkflowActionProtocolError(
                    `Action set "${actionSet.id}" has no settled result in status `
                    + `"${actionSet.status}".`,
                );
            }
            await assertActionSetApprovalInvariant(manager, actionSet);
            const snapshot = loadSnapshot(actionSet);
            const journals = await requiredActionJournals(manager, actionSet, snapshot);
            return readActionSetJournalResult(actionSet, snapshot, journals);
        });
    }

    private async executeWithRuntime(
        input: ExecuteWorkflowActionSetInput,
        runtime: ActionExecutionRuntime,
    ): Promise<WorkflowActionSetExecutionResult> {
        throwIfActionAborted(runtime.signal);
        const parsed = ExecuteWorkflowActionSetSchema.parse(input);
        const initial = await this.readFencedActionSet(parsed, [
            'prepared',
            'consumed',
            'executing',
            'pending',
            'completed',
        ], ['running']);
        if (initial.actionSet.status === 'completed') {
            return this.readCompletedResult(initial.actionSet, initial.snapshot);
        }
        if (
            (initial.actionSet.status === 'prepared'
                && initial.actionSet.approvalLevel === 'none')
            || initial.actionSet.status === 'consumed'
            || initial.actionSet.status === 'pending'
        ) {
            await this.transitionActionSetToExecuting(initial.actionSet, parsed);
        } else if (initial.actionSet.status === 'prepared') {
            throw new WorkflowActionProtocolError(
                `Action set "${initial.actionSet.id}" requires approval before execution.`,
            );
        }

        const results: WorkflowExternalActionResult[] = [];
        for (const action of initial.snapshot.actions) {
            const result = await this.executeAction(
                initial.actionSet,
                initial.snapshot,
                action,
                parsed,
                initial.run,
                runtime,
            );
            results.push(result);
            if (result.outcome === 'ambiguous' || result.outcome === 'pending') {
                return actionSetResult(initial.actionSet.id, results);
            }
        }
        await this.completeActionSet(initial.actionSet, parsed);
        return actionSetResult(initial.actionSet.id, results);
    }

    async acquireReconciliation(
        input: AcquireWorkflowActionReconciliation,
    ): Promise<WorkflowActionReconciliationLease> {
        const parsed = AcquireWorkflowActionReconciliationSchema.parse(input);
        const leaseOwnerId = reconciliationLeaseOwner(parsed);
        const now = new Date();
        const expiresAt = new Date(now.getTime() + parsed.leaseTtlMs);

        return this.dataSource.transaction(async (manager) => {
            const run = await manager.getRepository(WorkflowRunEntity)
                .findOne({where: {id: parsed.workflowRunId}});
            const actionSet = await requiredActionSet(manager, parsed.actionSetId);
            if (
                run === null
                || actionSet.workflowRunId !== parsed.workflowRunId
                || actionSet.actionDigest !== parsed.actionDigest
            ) {
                throw new WorkflowActionFenceError(
                    'Action reconciliation does not match the exact workflow run and action set.',
                );
            }
            const snapshot = loadSnapshot(actionSet);
            await assertActionSetApprovalInvariant(manager, actionSet);
            assertRecoveryRun(run, parsed.expectedCompletionSequence);
            if (run.cancellationRequestedAt !== null) {
                throw new WorkflowActionProtocolError(
                    'A cancelled workflow run cannot acquire an action reconciliation lease.',
                );
            }

            const sameAcquisition = run.leaseOwnerId === leaseOwnerId
                && actionSet.status === 'ambiguous'
                && actionSet.executionEpoch === run.executionEpoch
                && actionSet.leaseToken === run.leaseToken
                && actionSet.knownContinuationAttempts > 0;
            if (sameAcquisition) {
                assertReconciliationBounds(actionSet, snapshot);
                const markers = await requiredActionJournals(manager, actionSet, snapshot);
                assertReconciliationMarkers(
                    markers,
                    actionSet,
                    actionSet.approvalStage,
                    actionSet.knownContinuationAttempts,
                    run.executionEpoch,
                    run.leaseToken,
                );
                const renewed = await manager.getRepository(WorkflowRunEntity)
                    .createQueryBuilder().update()
                    .set({heartbeatAt: now, lockExpiresAt: expiresAt})
                    .where(
                        'id = :id AND status = :status AND executionEpoch = :executionEpoch '
                        + 'AND leaseToken = :leaseToken AND leaseOwnerId = :leaseOwnerId',
                        {
                            id: run.id,
                            status: 'recovery_required',
                            executionEpoch: run.executionEpoch,
                            leaseToken: run.leaseToken,
                            leaseOwnerId,
                        },
                    )
                    .execute();
                if (renewed.affected !== 1) {
                    throw new WorkflowActionFenceError(
                        'The idempotent action reconciliation lease was superseded.',
                    );
                }
                return reconciliationLeaseView(
                    parsed,
                    actionSet,
                    run.executionEpoch,
                    requireLeaseToken(run.leaseToken),
                    expiresAt,
                );
            }

            if (
                run.executionEpoch !== parsed.expectedExecutionEpoch
                || actionSet.executionEpoch !== run.executionEpoch
                || actionSet.leaseToken !== run.leaseToken
                || actionSet.status !== 'ambiguous'
            ) {
                throw new WorkflowActionFenceError(
                    'Action reconciliation expected a different recovery epoch or action state.',
                );
            }
            if (run.lockExpiresAt.getTime() > now.getTime()) {
                throw new WorkflowActionFenceError(
                    'The workflow recovery lease is still owned by another worker.',
                );
            }
            assertReconciliationBounds(actionSet, snapshot);
            if (
                actionSet.knownContinuationAttempts
                >= actionSet.maxKnownContinuationAttemptsPerStage
            ) {
                throw new WorkflowActionReconciliationLimitError(
                    `Action set "${actionSet.id}" exhausted reconciliation stage `
                    + `${actionSet.approvalStage} after `
                    + `${actionSet.maxKnownContinuationAttemptsPerStage} attempts.`,
                );
            }

            const executionEpoch = run.executionEpoch + 1;
            const leaseToken = randomUUID();
            const continuationAttempt = actionSet.knownContinuationAttempts + 1;
            const runUpdate = await manager.getRepository(WorkflowRunEntity)
                .createQueryBuilder().update()
                .set({
                    leaseOwnerId,
                    executionEpoch,
                    leaseToken,
                    executionPhase: 'recovery_verification',
                    heartbeatAt: now,
                    lockExpiresAt: expiresAt,
                })
                .where(
                    'id = :id AND status = :status AND executionEpoch = :expectedExecutionEpoch '
                    + 'AND completionSequence = :expectedCompletionSequence',
                    {
                        id: run.id,
                        status: 'recovery_required',
                        expectedExecutionEpoch: parsed.expectedExecutionEpoch,
                        expectedCompletionSequence: parsed.expectedCompletionSequence,
                    },
                )
                .execute();
            if (runUpdate.affected !== 1) {
                throw new WorkflowActionFenceError(
                    'The workflow recovery epoch changed while acquiring reconciliation.',
                );
            }
            const actionSetUpdate = await manager.getRepository(WorkflowActionSetEntity)
                .createQueryBuilder().update()
                .set({
                    executionEpoch,
                    leaseToken,
                    knownContinuationAttempts: continuationAttempt,
                })
                .where(
                    'id = :id AND status = :status AND executionEpoch = :expectedExecutionEpoch '
                    + 'AND leaseToken = :expectedLeaseToken '
                    + 'AND knownContinuationAttempts = :expectedContinuationAttempts',
                    {
                        id: actionSet.id,
                        status: 'ambiguous',
                        expectedExecutionEpoch: parsed.expectedExecutionEpoch,
                        expectedLeaseToken: actionSet.leaseToken,
                        expectedContinuationAttempts: actionSet.knownContinuationAttempts,
                    },
                )
                .execute();
            if (actionSetUpdate.affected !== 1) {
                throw new WorkflowActionFenceError(
                    'The action-set recovery state changed while acquiring reconciliation.',
                );
            }

            const marker = pendingReconciliationMarker(
                actionSet,
                actionSet.approvalStage,
                continuationAttempt,
                executionEpoch,
                leaseToken,
            );
            const journals = await requiredActionJournals(manager, actionSet, snapshot);
            for (const journal of journals) {
                const journalUpdate = await manager.getRepository(WorkflowActionJournalEntity)
                    .createQueryBuilder().update()
                    .set({
                        executionEpoch,
                        leaseToken,
                        reconciliationJson: stableJson(marker),
                    })
                    .where(
                        'id = :id AND executionEpoch = :expectedExecutionEpoch '
                        + 'AND leaseToken = :expectedLeaseToken',
                        {
                            id: journal.id,
                            expectedExecutionEpoch: parsed.expectedExecutionEpoch,
                            expectedLeaseToken: actionSet.leaseToken,
                        },
                    )
                    .execute();
                if (journalUpdate.affected !== 1) {
                    throw new WorkflowActionFenceError(
                        `Action journal "${journal.id}" lost its recovery fence.`,
                    );
                }
            }
            actionSet.knownContinuationAttempts = continuationAttempt;
            return reconciliationLeaseView(
                parsed,
                actionSet,
                executionEpoch,
                leaseToken,
                expiresAt,
            );
        });
    }

    async reconcile(
        input: ReconcileWorkflowActionSet,
        options: WorkflowActionExecutionOptions,
    ): Promise<WorkflowActionReconciliationResult> {
        const runtime = createActionExecutionRuntime(options);
        try {
            return await this.reconcileWithRuntime(input, runtime);
        } finally {
            runtime.dispose();
        }
    }

    private async reconcileWithRuntime(
        input: ReconcileWorkflowActionSet,
        runtime: ActionExecutionRuntime,
    ): Promise<WorkflowActionReconciliationResult> {
        throwIfActionAborted(runtime.signal);
        const parsed = ReconcileWorkflowActionSetSchema.parse(input);
        const initial = await this.dataSource.transaction(async (manager) => {
            const run = await manager.getRepository(WorkflowRunEntity)
                .findOne({where: {id: parsed.workflowRunId}});
            const actionSet = await requiredActionSet(manager, parsed.actionSetId);
            if (
                run === null
                || actionSet.workflowRunId !== parsed.workflowRunId
                || actionSet.actionDigest !== parsed.actionDigest
                || actionSet.executionEpoch !== parsed.executionEpoch
                || actionSet.leaseToken !== parsed.leaseToken
                || actionSet.approvalStage !== parsed.approvalStage
                || actionSet.knownContinuationAttempts !== parsed.continuationAttempt
            ) {
                throw new WorkflowActionFenceError(
                    'Action reconciliation does not match the exact action lease and stage.',
                );
            }
            const snapshot = loadSnapshot(actionSet);
            assertReconciliationBounds(actionSet, snapshot);
            await assertActionSetApprovalInvariant(manager, actionSet);
            const journals = await requiredActionJournals(manager, actionSet, snapshot);
            const markerState = assertReconciliationMarkers(
                journals,
                actionSet,
                parsed.approvalStage,
                parsed.continuationAttempt,
                parsed.executionEpoch,
                parsed.leaseToken,
            );
            if (markerState === 'settled') {
                if (
                    actionSet.status !== 'completed'
                    && actionSet.status !== 'pending'
                    && actionSet.status !== 'ambiguous'
                ) {
                    throw new WorkflowActionProtocolError(
                        'Settled reconciliation markers require a settled action set.',
                    );
                }
                const actionResult = readActionSetJournalResult(
                    actionSet,
                    snapshot,
                    journals,
                );
                return {
                    run,
                    actionSet,
                    snapshot,
                    journals,
                    cached: WorkflowActionReconciliationResultSchema.parse({
                        actionSet: actionResult,
                        runStatus: actionSet.status === 'ambiguous'
                            ? 'recovery_required'
                            : 'queued',
                        approvalStage: parsed.approvalStage,
                        continuationAttempt: parsed.continuationAttempt,
                    }),
                };
            }
            await assertRunFence(manager, parsed, ['recovery_required']);
            if (actionSet.status !== 'ambiguous') {
                throw new WorkflowActionProtocolError(
                    `Action set "${actionSet.id}" is not awaiting reconciliation.`,
                );
            }
            return {run, actionSet, snapshot, journals, cached: null};
        });
        if (initial.cached !== null) return initial.cached;

        const results: WorkflowExternalActionResult[] = [];
        for (const [index, action] of initial.snapshot.actions.entries()) {
            const journal = initial.journals[index];
            const persistedResult = readJournalResult(journal);
            if (
                persistedResult !== null
                && persistedResult.outcome !== 'ambiguous'
                && (journal.status === 'observed' || journal.status === 'reconciled')
            ) {
                assertActionResultBinding(action, persistedResult);
                results.push(persistedResult);
                continue;
            }
            const inspection = await this.inspectForReconciliation(
                initial.actionSet,
                initial.snapshot,
                action,
                journal,
                parsed,
                initial.run,
                runtime,
            );
            results.push(resultFromInspection(action, inspection, false));
        }

        return this.dataSource.transaction(async (manager) => {
            const run = await assertRunFence(manager, parsed, ['recovery_required']);
            if (run.cancellationRequestedAt !== null) {
                throw new WorkflowActionFenceError(
                    'Action reconciliation was cancelled before settlement.',
                );
            }
            const actionSet = await requiredActionSet(manager, parsed.actionSetId);
            if (
                actionSet.workflowRunId !== parsed.workflowRunId
                || actionSet.actionDigest !== parsed.actionDigest
                || actionSet.status !== 'ambiguous'
                || actionSet.executionEpoch !== parsed.executionEpoch
                || actionSet.leaseToken !== parsed.leaseToken
                || actionSet.approvalStage !== parsed.approvalStage
                || actionSet.knownContinuationAttempts !== parsed.continuationAttempt
            ) {
                throw new WorkflowActionFenceError(
                    'Action reconciliation lost its action-set lease before settlement.',
                );
            }
            const snapshot = loadSnapshot(actionSet);
            await assertActionSetApprovalInvariant(manager, actionSet);
            const journals = await requiredActionJournals(manager, actionSet, snapshot);
            const markerState = assertReconciliationMarkers(
                journals,
                actionSet,
                parsed.approvalStage,
                parsed.continuationAttempt,
                parsed.executionEpoch,
                parsed.leaseToken,
            );
            if (markerState === 'settled') {
                const cached = readActionSetJournalResult(
                    actionSet,
                    snapshot,
                    journals,
                );
                return WorkflowActionReconciliationResultSchema.parse({
                    actionSet: cached,
                    runStatus: 'recovery_required',
                    approvalStage: parsed.approvalStage,
                    continuationAttempt: parsed.continuationAttempt,
                });
            }
            const now = new Date();
            for (const [index, action] of snapshot.actions.entries()) {
                const journal = journals[index];
                const result = results[index];
                assertActionResultBinding(action, result);
                const update = await manager.getRepository(WorkflowActionJournalEntity)
                    .createQueryBuilder().update()
                    .set({
                        status: 'reconciled',
                        resultJson: serializeJournalPayload(
                            readJournalPayload(journal).originInspection,
                            result,
                        ),
                        reconciliationJson: stableJson(settledReconciliationMarker(
                            actionSet,
                            parsed.approvalStage,
                            parsed.continuationAttempt,
                            parsed.executionEpoch,
                            parsed.leaseToken,
                            result.outcome,
                        )),
                    })
                    .where(
                        'id = :id AND executionEpoch = :executionEpoch '
                        + 'AND leaseToken = :leaseToken',
                        {
                            id: journal.id,
                            executionEpoch: parsed.executionEpoch,
                            leaseToken: parsed.leaseToken,
                        },
                    )
                    .execute();
                if (update.affected !== 1) {
                    throw new WorkflowActionFenceError(
                        `Action journal "${journal.id}" lost its reconciliation lease.`,
                    );
                }
            }

            const actionResult = actionSetResult(actionSet.id, results);
            const nextActionSetStatus = actionResult.status === 'completed'
                ? 'completed'
                : actionResult.status === 'waiting'
                    ? 'pending'
                    : 'ambiguous';
            const actionSetUpdate = await manager.getRepository(WorkflowActionSetEntity)
                .createQueryBuilder().update()
                .set({status: nextActionSetStatus})
                .where(
                    'id = :id AND status = :status AND executionEpoch = :executionEpoch '
                    + 'AND leaseToken = :leaseToken',
                    {
                        id: actionSet.id,
                        status: 'ambiguous',
                        executionEpoch: parsed.executionEpoch,
                        leaseToken: parsed.leaseToken,
                    },
                )
                .execute();
            if (actionSetUpdate.affected !== 1) {
                throw new WorkflowActionFenceError(
                    'Action set lost its reconciliation lease during settlement.',
                );
            }

            if (actionResult.status === 'recovery_required') {
                const retryAt = new Date(now.getTime() + parsed.retryAfterMs);
                const runUpdate = await manager.getRepository(WorkflowRunEntity)
                    .createQueryBuilder().update()
                    .set({heartbeatAt: now, lockExpiresAt: retryAt})
                    .where(
                        'id = :id AND status = :status AND executionEpoch = :executionEpoch '
                        + 'AND leaseToken = :leaseToken',
                        {
                            id: run.id,
                            status: 'recovery_required',
                            executionEpoch: parsed.executionEpoch,
                            leaseToken: parsed.leaseToken,
                        },
                    )
                    .execute();
                if (runUpdate.affected !== 1) {
                    throw new WorkflowActionFenceError(
                        'Ambiguous reconciliation lost its workflow recovery lease.',
                    );
                }
                return WorkflowActionReconciliationResultSchema.parse({
                    actionSet: actionResult,
                    runStatus: 'recovery_required',
                    approvalStage: parsed.approvalStage,
                    continuationAttempt: parsed.continuationAttempt,
                });
            }

            const queuedEnvelope = queuedEnvelopeAfterReconciliation(
                run,
                parsed.executionEpoch,
            );
            const runUpdate = await manager.getRepository(WorkflowRunEntity)
                .createQueryBuilder().update()
                .set({
                    status: 'queued',
                    executionPhase: 'recovery_continuation',
                    completionMode: 'recovered_resumed',
                    outputsJson: null,
                    pendingPromptJson: null,
                    error: null,
                    resumeRequestedAt: null,
                    resultEnvelopeJson: stableJson(queuedEnvelope),
                    recoveryJson: null,
                    startedAt: null,
                    finishedAt: null,
                    heartbeatAt: now,
                    lockExpiresAt: now,
                })
                .where(
                    'id = :id AND status = :status AND executionEpoch = :executionEpoch '
                    + 'AND leaseToken = :leaseToken',
                    {
                        id: run.id,
                        status: 'recovery_required',
                        executionEpoch: parsed.executionEpoch,
                        leaseToken: parsed.leaseToken,
                    },
                )
                .execute();
            if (runUpdate.affected !== 1) {
                throw new WorkflowActionFenceError(
                    'Proven reconciliation could not atomically requeue the workflow run.',
                );
            }
            return WorkflowActionReconciliationResultSchema.parse({
                actionSet: actionResult,
                runStatus: 'queued',
                approvalStage: parsed.approvalStage,
                continuationAttempt: parsed.continuationAttempt,
            });
        });
    }

    private async inspectForReconciliation(
        actionSet: WorkflowActionSetEntity,
        snapshot: WorkflowPersistedActionSet,
        action: WorkflowPersistedExternalAction,
        journal: WorkflowActionJournalEntity,
        lease: WorkflowActionLease,
        run: WorkflowRunEntity,
        runtime: ActionExecutionRuntime,
    ): Promise<WorkflowActionInspection> {
        try {
            await this.dataSource.transaction(async (manager) => {
                const currentRun = await assertRunFence(
                    manager,
                    lease,
                    ['recovery_required'],
                );
                if (currentRun.cancellationRequestedAt !== null) {
                    throw new WorkflowActionFenceError(
                        'Action reconciliation was cancelled before inspection.',
                    );
                }
                const currentActionSet = await requiredActionSet(manager, actionSet.id);
                if (
                    currentActionSet.status !== 'ambiguous'
                    || currentActionSet.executionEpoch !== lease.executionEpoch
                    || currentActionSet.leaseToken !== lease.leaseToken
                ) {
                    throw new WorkflowActionFenceError(
                        'Action reconciliation lost its exact action-set fence.',
                    );
                }
            });
            const adapter = this.adapters.get(
                action.operation,
                action.packageRuntimeBinding ?? null,
            );
            const context = await actionAdapterContext(
                this.adapters,
                actionSet,
                snapshot,
                action,
                lease,
                run,
                runtime,
                readJournalPayload(journal).originInspection,
                (candidate) => this.requireExecutableSnapshot(candidate),
            );
            return await safeInspect(adapter, {
                ...context,
                actionSetId: actionSet.id,
                workflowRunId: actionSet.workflowRunId,
                executionEpoch: lease.executionEpoch,
                leaseToken: lease.leaseToken,
                stepId: snapshot.stepId,
                actionId: action.id,
                operation: action.operation,
                requestBytes: decodeAndVerifyRequest(action),
                requestDigest: action.requestDigest,
                guards: cloneGuards(action),
                phase: 'reconcile',
                dispatchError: null,
            }, runtime.signal, true);
        } catch {
            return {
                decision: 'ambiguous',
                evidence: {adapterUnavailable: true},
                authoritativeLookup: null,
                pollAfterMs: null,
            };
        }
    }

    private async readFencedActionSet(
        input: WorkflowActionLease & {actionSetId: string},
        allowedStatuses: readonly WorkflowActionSetEntity['status'][],
        allowedRunStatuses: readonly WorkflowRunEntity['status'][],
    ): Promise<{
        actionSet: WorkflowActionSetEntity;
        run: WorkflowRunEntity;
        snapshot: WorkflowPersistedActionSet;
    }> {
        return this.dataSource.transaction(async (manager) => {
            const run = await assertRunFence(manager, input, allowedRunStatuses);
            const actionSet = await requiredActionSet(manager, input.actionSetId);
            if (
                actionSet.workflowRunId !== input.workflowRunId
                || actionSet.executionEpoch !== input.executionEpoch
                || actionSet.leaseToken !== input.leaseToken
            ) {
                throw new WorkflowActionFenceError(
                    'Action-set epoch or lease token does not match the workflow executor.',
                );
            }
            if (!allowedStatuses.includes(actionSet.status)) {
                throw new WorkflowActionProtocolError(
                    `Action set "${actionSet.id}" cannot be used from status "${actionSet.status}".`,
                );
            }
            return {actionSet, run, snapshot: loadSnapshot(actionSet)};
        });
    }

    private async transitionActionSetToExecuting(
        actionSet: WorkflowActionSetEntity,
        lease: WorkflowActionLease,
    ): Promise<void> {
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, lease, ['running']);
            const update = await manager.getRepository(WorkflowActionSetEntity)
                .createQueryBuilder().update()
                .set({status: 'executing'})
                .where(
                    'id = :id AND status = :status AND executionEpoch = :executionEpoch '
                    + 'AND leaseToken = :leaseToken',
                    {
                        id: actionSet.id,
                        status: actionSet.status,
                        executionEpoch: lease.executionEpoch,
                        leaseToken: lease.leaseToken,
                    },
                )
                .execute();
            if (update.affected !== 1) {
                throw new WorkflowActionFenceError(
                    'Action set could not enter execution under the current lease.',
                );
            }
        });
    }

    private async executeAction(
        actionSet: WorkflowActionSetEntity,
        snapshot: WorkflowPersistedActionSet,
        action: WorkflowPersistedExternalAction,
        lease: WorkflowActionLease,
        run: WorkflowRunEntity,
        runtime: ActionExecutionRuntime,
    ): Promise<WorkflowExternalActionResult> {
        const journal = await this.requiredJournal(actionSet, action);
        const journalPayload = readJournalPayload(journal);
        const persistedResult = journalPayload.result;
        if (
            persistedResult !== null
            && (
                persistedResult.outcome === 'applied'
                || persistedResult.outcome === 'not_applied'
            )
            && (journal.status === 'observed' || journal.status === 'reconciled')
        ) {
            return persistedResult;
        }
        if (
            persistedResult?.outcome === 'pending'
            && (journal.status === 'observed' || journal.status === 'reconciled')
        ) {
            return this.pollPendingAction(
                actionSet,
                snapshot,
                action,
                lease,
                run,
                runtime,
                persistedResult,
                journalPayload.originInspection,
            );
        }

        if (
            journal.status === 'dispatching'
            || persistedResult?.outcome === 'ambiguous'
        ) {
            const result = persistedResult ?? WorkflowExternalActionResultSchema.parse({
                actionId: action.id,
                operation: action.operation,
                requestDigest: action.requestDigest,
                outcome: 'ambiguous',
                evidence: {
                    reconciliationRequired: true,
                    persistedJournalStatus: journal.status,
                },
                authoritativeLookup: null,
                pollAfterMs: null,
            });
            await this.assertOperationFence(actionSet, action, lease, true);
            await this.recordOutcome(actionSet, action, lease, result, 'observed');
            return result;
        }

        await this.assertOperationFence(actionSet, action, lease, false);
        assertNewDispatchProvenance(snapshot);
        const requestBytes = decodeAndVerifyRequest(action);
        const adapter = this.adapters.get(
            action.operation,
            action.packageRuntimeBinding ?? null,
        );
        const context = await actionAdapterContext(
            this.adapters,
            actionSet,
            snapshot,
            action,
            lease,
            run,
            runtime,
            null,
            (candidate) => this.requireExecutableSnapshot(candidate),
        );
        const before = await safeInspect(adapter, {
            ...context,
            actionSetId: actionSet.id,
            workflowRunId: actionSet.workflowRunId,
            executionEpoch: lease.executionEpoch,
            leaseToken: lease.leaseToken,
            stepId: snapshot.stepId,
            actionId: action.id,
            operation: action.operation,
            requestBytes,
            requestDigest: action.requestDigest,
            guards: cloneGuards(action),
            phase: 'before_dispatch',
            dispatchError: null,
        }, runtime.signal, false);
        if (before.decision !== 'dispatch') {
            const result = resultFromInspection(action, before, true);
            await this.assertOperationFence(actionSet, action, lease, true);
            await this.recordOutcome(actionSet, action, lease, result, 'observed');
            return result;
        }

        const originInspection = await this.markDispatching(
            actionSet,
            action,
            lease,
            before,
        );
        await this.assertOperationFence(actionSet, action, lease, false);
        let dispatchError: string | null = null;
        let dispatchObservation: WorkflowActionInspection | null = null;
        const dispatchAttempt = {started: false};
        try {
            dispatchObservation = await runAdapterCall(runtime.signal, async () => {
                dispatchAttempt.started = true;
                const observed = await adapter.dispatch({
                    ...context,
                    originInspection: cloneInspection(originInspection),
                    actionSetId: actionSet.id,
                    workflowRunId: actionSet.workflowRunId,
                    executionEpoch: lease.executionEpoch,
                    leaseToken: lease.leaseToken,
                    stepId: snapshot.stepId,
                    actionId: action.id,
                    operation: action.operation,
                    requestBytes: decodeAndVerifyRequest(action),
                    requestDigest: action.requestDigest,
                    guards: cloneGuards(action),
                });
                return observed === undefined
                    ? null
                    : WorkflowActionInspectionSchema.parse(observed);
            });
        } catch (error) {
            dispatchError = boundedDispatchFailureDiagnostic(error);
        }
        if (!dispatchAttempt.started) {
            const result = WorkflowExternalActionResultSchema.parse({
                actionId: action.id,
                operation: action.operation,
                requestDigest: action.requestDigest,
                outcome: 'not_applied',
                evidence: {
                    dispatchStarted: false,
                    cancelledBeforeProviderCall: runtime.signal.aborted,
                },
                authoritativeLookup: null,
                pollAfterMs: null,
            });
            await this.assertOperationFence(actionSet, action, lease, true);
            await this.recordOutcome(actionSet, action, lease, result, 'observed');
            return result;
        }
        const after = dispatchObservation ?? await safeInspect(adapter, {
            ...context,
            originInspection: cloneInspection(originInspection),
            actionSetId: actionSet.id,
            workflowRunId: actionSet.workflowRunId,
            executionEpoch: lease.executionEpoch,
            leaseToken: lease.leaseToken,
            stepId: snapshot.stepId,
            actionId: action.id,
            operation: action.operation,
            requestBytes: decodeAndVerifyRequest(action),
            requestDigest: action.requestDigest,
            guards: cloneGuards(action),
            phase: 'after_dispatch',
            dispatchError,
        }, runtime.signal, true);
        const result = resultFromInspection(action, after, false, dispatchError);
        await this.assertOperationFence(actionSet, action, lease, true);
        await this.recordOutcome(actionSet, action, lease, result, 'observed');
        return result;
    }

    private async pollPendingAction(
        actionSet: WorkflowActionSetEntity,
        snapshot: WorkflowPersistedActionSet,
        action: WorkflowPersistedExternalAction,
        lease: WorkflowActionLease,
        run: WorkflowRunEntity,
        runtime: ActionExecutionRuntime,
        persistedResult: WorkflowExternalActionResult,
        originInspection: WorkflowActionInspection | null,
    ): Promise<WorkflowExternalActionResult> {
        await this.assertOperationFence(actionSet, action, lease, false);
        const adapter = this.adapters.get(
            action.operation,
            action.packageRuntimeBinding ?? null,
        );
        const context = await actionAdapterContext(
            this.adapters,
            actionSet,
            snapshot,
            action,
            lease,
            run,
            runtime,
            originInspection,
            (candidate) => this.requireExecutableSnapshot(candidate),
        );
        let inspection: WorkflowActionInspection;
        try {
            inspection = await safeInspect(adapter, {
                ...context,
                phase: 'poll',
                dispatchError: null,
            }, runtime.signal, false);
        } catch (error) {
            throwIfActionAborted(runtime.signal);
            inspection = WorkflowActionInspectionSchema.parse({
                decision: 'pending',
                evidence: {
                    priorEvidence: persistedResult.evidence,
                    pollFailed: true,
                    error: errorMessage(error),
                },
                authoritativeLookup: persistedResult.authoritativeLookup,
                pollAfterMs: persistedResult.pollAfterMs,
            });
        }
        const result = resultFromInspection(action, inspection, false);
        await this.assertOperationFence(actionSet, action, lease, true);
        await this.recordOutcome(actionSet, action, lease, result, 'observed');
        return result;
    }

    private async assertOperationFence(
        actionSet: WorkflowActionSetEntity,
        action: WorkflowPersistedExternalAction,
        lease: WorkflowActionLease,
        allowCancellation: boolean,
    ): Promise<void> {
        await this.dataSource.transaction(async (manager) => {
            const run = await assertRunFence(manager, lease, ['running']);
            if (
                !allowCancellation
                && (run.cancellationRequestedAt !== null || run.status === 'cancelling')
            ) {
                throw new WorkflowActionFenceError(
                    'External mutation dispatch was cancelled before the provider call.',
                );
            }
            const currentActionSet = await requiredActionSet(manager, actionSet.id);
            if (
                currentActionSet.workflowRunId !== lease.workflowRunId
                || currentActionSet.executionEpoch !== lease.executionEpoch
                || currentActionSet.leaseToken !== lease.leaseToken
                || currentActionSet.status !== 'executing'
            ) {
                throw new WorkflowActionFenceError(
                    'External mutation operation lost its exact action-set fence.',
                );
            }
            const journal = await manager.getRepository(WorkflowActionJournalEntity)
                .findOne({
                    where: {
                        workflowRunId: lease.workflowRunId,
                        subjectDigest: action.journalSubjectDigest,
                    },
                });
            if (
                journal === null
                || journal.executionEpoch !== lease.executionEpoch
                || journal.leaseToken !== lease.leaseToken
            ) {
                throw new WorkflowActionFenceError(
                    'External mutation operation lost its exact journal fence.',
                );
            }
        });
    }

    private async markDispatching(
        actionSet: WorkflowActionSetEntity,
        action: WorkflowPersistedExternalAction,
        lease: WorkflowActionLease,
        inspection: WorkflowActionInspection,
    ): Promise<WorkflowActionInspection> {
        const originInspection = WorkflowActionInspectionSchema.parse(inspection);
        if (originInspection.decision !== 'dispatch') {
            throw new WorkflowActionProtocolError(
                'Only an exact dispatch inspection can enter the dispatching state.',
            );
        }
        const persistedPayload = serializeJournalPayload(
            originInspection,
            null,
        );
        return this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, lease, ['running']);
            const repository = manager.getRepository(WorkflowActionJournalEntity);
            const update = await repository
                .createQueryBuilder().update()
                .set({
                    status: 'dispatching',
                    resultJson: persistedPayload,
                })
                .where(
                    'workflowRunId = :workflowRunId AND subjectDigest = :subjectDigest '
                    + 'AND executionEpoch = :executionEpoch AND leaseToken = :leaseToken '
                    + 'AND status = :status',
                    {
                        workflowRunId: actionSet.workflowRunId,
                        subjectDigest: action.journalSubjectDigest,
                        executionEpoch: lease.executionEpoch,
                        leaseToken: lease.leaseToken,
                        status: 'planned',
                    },
                )
                .execute();
            if (update.affected !== 1) {
                throw new WorkflowActionFenceError(
                    'External mutation dispatch was rejected by the action lease fence.',
                );
            }
            const persisted = await repository.findOne({
                where: {
                    workflowRunId: actionSet.workflowRunId,
                    subjectDigest: action.journalSubjectDigest,
                },
            });
            if (
                persisted === null
                || persisted.status !== 'dispatching'
                || persisted.executionEpoch !== lease.executionEpoch
                || persisted.leaseToken !== lease.leaseToken
            ) {
                throw new WorkflowActionFenceError(
                    'Persisted origin inspection lost its dispatch journal fence.',
                );
            }
            const persistedOrigin = readJournalPayload(persisted).originInspection;
            if (
                persistedOrigin === null
                || stableJson(persistedOrigin) !== stableJson(originInspection)
            ) {
                throw new WorkflowActionProtocolError(
                    'Persisted origin inspection failed its exact serialized round trip.',
                );
            }
            return persistedOrigin;
        });
    }

    private async recordOutcome(
        actionSet: WorkflowActionSetEntity,
        action: WorkflowPersistedExternalAction,
        lease: WorkflowActionLease,
        result: WorkflowExternalActionResult,
        journalStatus: 'observed' | 'reconciled',
    ): Promise<void> {
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, lease, ['running', 'recovery_required']);
            const repository = manager.getRepository(WorkflowActionJournalEntity);
            const journal = await repository.findOne({
                where: {
                    workflowRunId: actionSet.workflowRunId,
                    subjectDigest: action.journalSubjectDigest,
                },
            });
            if (
                journal === null
                || journal.executionEpoch !== lease.executionEpoch
                || journal.leaseToken !== lease.leaseToken
            ) {
                throw new WorkflowActionFenceError(
                    'External mutation outcome lost its exact journal fence.',
                );
            }
            const resultJson = serializeJournalPayload(
                readJournalPayload(journal).originInspection,
                result,
            );
            const update = await repository
                .createQueryBuilder().update()
                .set({
                    status: journalStatus,
                    resultJson,
                    reconciliationJson: stableJson({
                        outcome: result.outcome,
                        authoritativeLookup: result.authoritativeLookup,
                    }),
                })
                .where(
                    'workflowRunId = :workflowRunId AND subjectDigest = :subjectDigest '
                    + 'AND executionEpoch = :executionEpoch AND leaseToken = :leaseToken',
                    {
                        workflowRunId: actionSet.workflowRunId,
                        subjectDigest: action.journalSubjectDigest,
                        executionEpoch: lease.executionEpoch,
                        leaseToken: lease.leaseToken,
                    },
                )
                .execute();
            if (update.affected !== 1) {
                throw new WorkflowActionFenceError(
                    'External mutation outcome could not be recorded under a stale lease.',
                );
            }
            if (result.outcome === 'ambiguous') {
                const setUpdate = await manager.getRepository(WorkflowActionSetEntity)
                    .createQueryBuilder().update()
                    .set({status: 'ambiguous'})
                    .where(
                        'id = :id AND executionEpoch = :executionEpoch AND leaseToken = :leaseToken '
                        + 'AND status IN (:...statuses)',
                        {
                            id: actionSet.id,
                            executionEpoch: lease.executionEpoch,
                            leaseToken: lease.leaseToken,
                            statuses: ['executing', 'ambiguous'],
                        },
                    )
                    .execute();
                if (setUpdate.affected !== 1) {
                    throw new WorkflowActionFenceError(
                        'Ambiguous action-set state lost its execution fence.',
                    );
                }
            }
            if (result.outcome === 'pending') {
                const setUpdate = await manager.getRepository(WorkflowActionSetEntity)
                    .createQueryBuilder().update()
                    .set({status: 'pending'})
                    .where(
                        'id = :id AND executionEpoch = :executionEpoch AND leaseToken = :leaseToken '
                        + 'AND status IN (:...statuses)',
                        {
                            id: actionSet.id,
                            executionEpoch: lease.executionEpoch,
                            leaseToken: lease.leaseToken,
                            statuses: ['executing', 'pending'],
                        },
                    )
                    .execute();
                if (setUpdate.affected !== 1) {
                    throw new WorkflowActionFenceError(
                        'Pending action-set state lost its execution fence.',
                    );
                }
            }
        });
    }

    private async completeActionSet(
        actionSet: WorkflowActionSetEntity,
        lease: WorkflowActionLease,
    ): Promise<void> {
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, lease, ['running', 'recovery_required']);
            const update = await manager.getRepository(WorkflowActionSetEntity)
                .createQueryBuilder().update()
                .set({status: 'completed'})
                .where(
                    'id = :id AND executionEpoch = :executionEpoch AND leaseToken = :leaseToken '
                    + 'AND status IN (:...statuses)',
                    {
                        id: actionSet.id,
                        executionEpoch: lease.executionEpoch,
                        leaseToken: lease.leaseToken,
                        statuses: ['executing', 'ambiguous'],
                    },
                )
                .execute();
            if (update.affected !== 1) {
                throw new WorkflowActionFenceError(
                    'Completed action set lost its execution lease.',
                );
            }
        });
    }

    private async readCompletedResult(
        actionSet: WorkflowActionSetEntity,
        snapshot: WorkflowPersistedActionSet,
    ): Promise<WorkflowActionSetExecutionResult> {
        const results: WorkflowExternalActionResult[] = [];
        for (const action of snapshot.actions) {
            const journal = await this.requiredJournal(actionSet, action);
            const result = readJournalResult(journal);
            if (
                result === null
                || result.outcome === 'ambiguous'
                || result.outcome === 'pending'
            ) {
                throw new WorkflowActionProtocolError(
                    `Completed action set "${actionSet.id}" has an incomplete action journal.`,
                );
            }
            results.push(result);
        }
        return WorkflowActionSetExecutionResultSchema.parse({
            actionSetId: actionSet.id,
            status: 'completed',
            outcome: results.some((result) => result.outcome === 'not_applied')
                ? 'not_applied'
                : 'applied',
            actions: results,
        });
    }

    private async requiredJournal(
        actionSet: WorkflowActionSetEntity,
        action: WorkflowPersistedExternalAction,
    ): Promise<WorkflowActionJournalEntity> {
        const journal = await this.dataSource.getRepository(WorkflowActionJournalEntity)
            .findOne({
                where: {
                    workflowRunId: actionSet.workflowRunId,
                    subjectDigest: action.journalSubjectDigest,
                },
            });
        if (journal === null) {
            throw new WorkflowActionProtocolError(
                `Action journal is missing for "${action.id}".`,
            );
        }
        return journal;
    }

    private findApprovalUse(actionSetId: string): Promise<WorkflowApprovalUseEntity | null> {
        return this.dataSource.getRepository(WorkflowApprovalUseEntity)
            .findOne({where: {actionSetId}});
    }
}

function preparePersistedSnapshot(input: PrepareWorkflowActionSet): WorkflowPersistedActionSet {
    return WorkflowPersistedActionSetSchema.parse({
        workflowRunId: input.workflowRunId,
        stepId: input.stepId,
        stepAttemptId: input.stepAttemptId,
        ownerKey: input.ownerKey,
        approvalLevel: input.approvalLevel,
        authorization: actionSetAuthorization(input),
        workflowDigest: input.workflowDigest,
        capabilityDigest: input.capabilityDigest,
        policyDigest: input.policyDigest,
        maxApprovalSetStages: input.maxApprovalSetStages,
        maxKnownContinuationAttemptsPerStage:
            input.maxKnownContinuationAttemptsPerStage,
        mutationRetries: input.mutationRetries,
        actions: input.actions.map((action, order) => {
            const requestBytes = Buffer.from(action.requestBytes);
            assertSafeActionRequestObjectKeys(requestBytes, action.id);
            const requestDigest = rawSha256(requestBytes);
            const guardDigest = stableSha256(action.guards);
            return {
                order,
                id: action.id,
                operation: action.operation,
                requestBase64: requestBytes.toString('base64'),
                requestByteLength: requestBytes.byteLength,
                requestDigest,
                guardDigest,
                guards: action.guards,
                capabilityDigest: action.capabilityDigest,
                bindingRefs: action.bindingRefs,
                selectedBindingRef: action.selectedBindingRef,
                ...(action.engineDescriptor === undefined
                    ? {}
                    : {engineDescriptor: action.engineDescriptor}),
                ...(action.hostToolBinding === undefined
                    ? {}
                    : {hostToolBinding: action.hostToolBinding}),
                ...(action.packageRuntimeBinding === undefined
                    ? {}
                    : {packageRuntimeBinding: action.packageRuntimeBinding}),
                journalSubjectDigest: stableSha256({
                    workflowRunId: input.workflowRunId,
                    stepId: input.stepId,
                    stepAttemptId: input.stepAttemptId,
                    ownerKey: input.ownerKey,
                    order,
                    actionId: action.id,
                    operation: action.operation,
                    requestDigest,
                    guardDigest,
                    capabilityDigest: action.capabilityDigest,
                    bindingRefs: action.bindingRefs,
                    selectedBindingRef: action.selectedBindingRef,
                    engineDescriptor: action.engineDescriptor ?? null,
                    hostToolBinding: action.hostToolBinding ?? null,
                    packageRuntimeBinding: action.packageRuntimeBinding ?? null,
                }),
            };
        }),
    });
}

function resumableActionSetIdentity(
    snapshot: WorkflowPersistedActionSet,
): Omit<WorkflowPersistedActionSet, 'stepAttemptId' | 'actions'> & {
    actions: Array<Omit<WorkflowPersistedExternalAction, 'journalSubjectDigest'>>;
} {
    const {
        stepAttemptId,
        actions,
        ...identity
    } = snapshot;
    void stepAttemptId;
    return {
        ...identity,
        actions: actions.map((action) => {
            const {
                journalSubjectDigest,
                ...exactAction
            } = action;
            void journalSubjectDigest;
            return exactAction;
        }),
    };
}

function loadSnapshot(
    actionSet: WorkflowActionSetEntity,
): WorkflowPersistedActionSet {
    const snapshot = WorkflowPersistedActionSetSchema.parse(
        JSON.parse(actionSet.requestBytesJson) as unknown,
    );
    if (
        snapshot.workflowRunId !== actionSet.workflowRunId
        || snapshot.stepId !== actionSet.stepId
        || snapshot.ownerKey !== actionSet.ownerKey
        || snapshot.approvalLevel !== actionSet.approvalLevel
        || snapshot.maxApprovalSetStages !== actionSet.maxApprovalSetStages
        || snapshot.maxKnownContinuationAttemptsPerStage
            !== actionSet.maxKnownContinuationAttemptsPerStage
        || stableJson(snapshot.actions.map((action) => ({
            actionId: action.id,
            guardDigest: action.guardDigest,
            guards: action.guards,
        }))) !== actionSet.guardsJson
        || stableSha256(snapshot) !== actionSet.actionDigest
    ) {
        throw new WorkflowActionProtocolError(
            `Persisted action set "${actionSet.id}" failed its exact digest check.`,
        );
    }
    assertReconciliationBounds(actionSet, snapshot);
    for (const [index, action] of snapshot.actions.entries()) {
        if (action.order !== index) {
            throw new WorkflowActionProtocolError(
                `Persisted action set "${actionSet.id}" has a non-canonical action order.`,
            );
        }
        decodeAndVerifyRequest(action);
    }
    return snapshot;
}

function decodeAndVerifyRequest(action: WorkflowPersistedExternalAction): Uint8Array {
    const bytes = Buffer.from(action.requestBase64, 'base64');
    if (
        bytes.byteLength !== action.requestByteLength
        || bytes.toString('base64') !== action.requestBase64
        || rawSha256(bytes) !== action.requestDigest
    ) {
        throw new WorkflowActionProtocolError(
            `Persisted request bytes for action "${action.id}" failed their digest check.`,
        );
    }
    assertSafeActionRequestObjectKeys(bytes, action.id);
    return Uint8Array.from(bytes);
}

function assertSafeActionRequestObjectKeys(
    requestBytes: Uint8Array,
    actionId: string,
): void {
    let request: unknown;
    try {
        request = JSON.parse(Buffer.from(requestBytes).toString('utf8')) as unknown;
    } catch {
        return;
    }
    try {
        assertSafeWorkflowObjectKeys(request, '$');
    } catch (error) {
        if (error instanceof WorkflowObjectMaterializationError) {
            throw new WorkflowActionProtocolError(
                `Action "${actionId}" request contains an unsafe object key: ${error.message}`,
            );
        }
        throw error;
    }
}

function cloneGuards(
    action: WorkflowPersistedExternalAction,
): WorkflowPersistedExternalAction['guards'] {
    return action.guards.map((guard) => WorkflowResolvedActionGuardSchema.parse(guard));
}

function rawSha256(bytes: Uint8Array): string {
    return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

async function assertRunFence(
    manager: EntityManager,
    lease: WorkflowActionLease,
    allowedStatuses: readonly WorkflowRunEntity['status'][],
): Promise<WorkflowRunEntity> {
    const run = await manager.getRepository(WorkflowRunEntity).findOne({
        where: {id: lease.workflowRunId},
    });
    if (
        run === null
        || run.executionEpoch !== lease.executionEpoch
        || run.leaseToken !== lease.leaseToken
        || !allowedStatuses.includes(run.status)
        || run.lockExpiresAt.getTime() <= Date.now()
    ) {
        throw new WorkflowActionFenceError(
            'Workflow action write was rejected by the run lease or execution epoch.',
        );
    }
    return run;
}

async function requiredActionSet(
    manager: EntityManager,
    actionSetId: string,
): Promise<WorkflowActionSetEntity> {
    const actionSet = await manager.getRepository(WorkflowActionSetEntity)
        .findOne({where: {id: actionSetId}});
    if (actionSet === null) {
        throw new WorkflowActionProtocolError(`Action set "${actionSetId}" was not found.`);
    }
    return actionSet;
}

async function appendActionApprovalCancellationEvent(
    manager: EntityManager,
    wait: WaitRequestEntity,
    terminalStatus: 'failed' | 'cancelled' | 'recovery_required',
    reason: string,
    now: Date,
): Promise<void> {
    const events = manager.getRepository(ResumeEventEntity);
    const workflowRunId = wait.workflowRunId ?? wait.rootWorkflowRunId;
    if (workflowRunId === null) {
        throw new WorkflowActionProtocolError(
            `Action approval wait "${wait.id}" is not bound to a workflow run.`,
        );
    }
    const idempotencyKey =
        `workflow-action-terminal:${workflowRunId}`
        + `:${terminalStatus}:${wait.id}`;
    if (await events.existsBy({waitRequestId: wait.id, idempotencyKey})) return;
    const sequence = await events.count({where: {waitRequestId: wait.id}}) + 1;
    await events.save(events.create({
        id: randomUUID(),
        waitRequestId: wait.id,
        sequence,
        type: 'wait_request.cancelled',
        actorUserId: null,
        actorJson: null,
        action: 'cancel',
        idempotencyKey,
        payloadJson: stableJson({
            source: 'workflow_terminal',
            terminalStatus,
            reason,
        }),
        createdAt: now,
    }));
}

async function consumeExactApproval(
    manager: EntityManager,
    approvalId: string,
    actionSet: WorkflowActionSetEntity,
    run: WorkflowRunEntity,
    snapshot: WorkflowPersistedActionSet,
): Promise<WorkflowActionApprovalConsumption> {
    const uses = manager.getRepository(WorkflowApprovalUseEntity);
    const existing = await uses.findOne({where: {actionSetId: actionSet.id}});
    if (existing !== null) {
        if (
            existing.approvalId !== approvalId
            || existing.actionDigest !== actionSet.actionDigest
        ) {
            throw new WorkflowActionProtocolError(
                'The action set approval was consumed by a conflicting request.',
            );
        }
        return {
            actionSetId: actionSet.id,
            approvalId: existing.approvalId,
            useToken: existing.useToken,
        };
    }

    const waits = manager.getRepository(WaitRequestEntity);
    const wait = await waits.findOne({where: {id: approvalId}});
    const now = new Date();
    const subject = wait?.policyDigest === null || wait?.policyDigest === undefined
        ? null
        : approvalSubject(actionSet, run, snapshot, wait.policyDigest);
    const expectedSubjectDigest = approvalSubjectDigest(
        subject ?? approvalSubject(actionSet, run, snapshot, 'invalid-policy-digest'),
        requireApprovalLevel(actionSet.approvalLevel),
    );
    if (
        wait === null
        || subject === null
        || wait.status !== 'resumed'
        || wait.approvalLevel !== actionSet.approvalLevel
        || wait.subjectDigest !== expectedSubjectDigest
        || wait.expiresAt !== null && wait.expiresAt <= now
    ) {
        throw new WorkflowActionProtocolError(
            'The exact action-set approval is unavailable, expired, or mismatched.',
        );
    }
    const idempotencyKey = `workflow-action-set:${actionSet.id}:${actionSet.actionDigest}`;
    if (
        wait.consumedAt !== null
        && wait.consumedByIdempotencyKey !== idempotencyKey
    ) {
        throw new WorkflowActionProtocolError(
            'The approval has already been consumed by another action set.',
        );
    }
    if (wait.consumedAt === null) {
        const update = await waits.createQueryBuilder().update()
            .set({consumedAt: now, consumedByIdempotencyKey: idempotencyKey})
            .where(
                'id = :approvalId AND status = :status AND consumedAt IS NULL',
                {approvalId, status: 'resumed'},
            )
            .execute();
        if (update.affected !== 1) {
            throw new WorkflowActionProtocolError(
                'The approval was consumed concurrently by another action set.',
            );
        }
    }

    const useToken = randomUUID();
    await uses.save(uses.create({
        id: randomUUID(),
        actionSetId: actionSet.id,
        approvalId,
        actionDigest: actionSet.actionDigest,
        useToken,
        usedAt: now,
    }));
    const resumeEvents = manager.getRepository(ResumeEventEntity);
    const sequence = await resumeEvents.count({where: {waitRequestId: approvalId}}) + 1;
    await resumeEvents.save(resumeEvents.create({
        id: randomUUID(),
        waitRequestId: approvalId,
        sequence,
        type: 'wait_request.grant_consumed',
        actorUserId: null,
        actorJson: null,
        action: 'approve',
        idempotencyKey,
        payloadJson: stableJson({
            actionSetId: actionSet.id,
            actionDigest: actionSet.actionDigest,
            subjectDigest: expectedSubjectDigest,
        }),
    }));
    return {actionSetId: actionSet.id, approvalId, useToken};
}

async function findPersistedAuthorization(
    dataSource: DataSource,
    subject: ApprovalSubject,
    level: WorkflowActionSetEntity['approvalLevel'],
    policy: ApprovalPolicyConfig,
): Promise<ApprovalAuthorization | null> {
    const subjectDigest = approvalSubjectDigest(subject, requireApprovalLevel(level));
    const expectedPolicyDigest = approvalPolicyDigest(policy, subject.policyDigest);
    const wait = await dataSource.getRepository(WaitRequestEntity).findOne({
        where: {
            subjectKey: subject.key,
            subjectDigest,
            type: 'approval',
        },
        order: {updatedAt: 'DESC'},
    });
    if (
        wait === null
        || wait.approvalLevel !== level
        || wait.policyDigest !== expectedPolicyDigest
    ) return null;
    const now = new Date();
    if (wait.status === 'active') {
        if (wait.expiresAt !== null && wait.expiresAt <= now) {
            return {
                authorized: false,
                waitRequestId: wait.id,
                reason: 'approval_expired',
                terminal: true,
            };
        }
        return {
            authorized: false,
            waitRequestId: wait.id,
            reason: 'approval_required',
        };
    }
    if (
        wait.status === 'resumed'
        && (wait.expiresAt === null || wait.expiresAt > now)
        && wait.consumedAt === null
    ) {
        return {authorized: true, grantId: wait.id, persistedPolicyGrant: false};
    }
    return {
        authorized: false,
        waitRequestId: wait.id,
        reason: `approval_${wait.status}`,
        terminal: true,
    };
}

async function invalidateSupersededActionApprovals(
    dataSource: DataSource,
    actionSet: WorkflowActionSetEntity,
    effectivePolicyDigest: string,
): Promise<void> {
    await dataSource.transaction(async (manager) => {
        const waits = manager.getRepository(WaitRequestEntity);
        const candidates = await waits.find({
            where: {
                workflowRunId: actionSet.workflowRunId,
                stepId: actionSet.stepId,
                subjectKind: 'workflow_action_set',
            },
        });
        for (const candidate of candidates) {
            if (
                candidate.policyDigest === effectivePolicyDigest
                || candidate.consumedAt !== null
                || candidate.status !== 'active' && candidate.status !== 'resumed'
            ) continue;
            const update = await waits.createQueryBuilder().update()
                .set({status: 'expired'})
                .where(
                    'id = :id AND status = :status AND consumedAt IS NULL',
                    {id: candidate.id, status: candidate.status},
                )
                .execute();
            if (update.affected !== 1) continue;
            const events = manager.getRepository(ResumeEventEntity);
            const sequence = await events.count({where: {waitRequestId: candidate.id}}) + 1;
            await events.save(events.create({
                id: randomUUID(),
                waitRequestId: candidate.id,
                sequence,
                type: 'wait_request.expired',
                actorUserId: null,
                actorJson: null,
                action: 'expire',
                idempotencyKey:
                    `workflow-action-policy:${actionSet.id}:${effectivePolicyDigest}`,
                payloadJson: stableJson({
                    source: 'effective_policy_changed',
                    actionSetId: actionSet.id,
                    actionDigest: actionSet.actionDigest,
                }),
            }));
        }
    });
}

function toPreparedView(entity: WorkflowActionSetEntity): PreparedWorkflowActionSetView {
    return PreparedWorkflowActionSetViewSchema.parse({
        id: entity.id,
        workflowRunId: entity.workflowRunId,
        stepId: entity.stepId,
        ownerKey: entity.ownerKey,
        actionDigest: entity.actionDigest,
        approvalLevel: entity.approvalLevel,
        status: entity.status,
        executionEpoch: entity.executionEpoch,
        leaseToken: entity.leaseToken,
        maxApprovalSetStages: entity.maxApprovalSetStages,
        maxKnownContinuationAttemptsPerStage:
            entity.maxKnownContinuationAttemptsPerStage,
        approvalStage: entity.approvalStage,
        knownContinuationAttempts: entity.knownContinuationAttempts,
    });
}

function approvalSubject(
    actionSet: WorkflowActionSetEntity,
    run: WorkflowRunEntity,
    snapshot: WorkflowPersistedActionSet,
    effectivePolicyDigest: string,
): ApprovalSubject {
    return {
        kind: 'workflow_action_set',
        key: `workflow-action-set:${actionSet.actionDigest}:${effectivePolicyDigest}`,
        actionName: 'workflow.action-set',
        args: {
            actionSetId: actionSet.id,
            actionDigest: actionSet.actionDigest,
            ownerKey: actionSet.ownerKey,
            actions: snapshot.actions.map((action) => ({
                order: action.order,
                id: action.id,
                operation: action.operation,
                requestDigest: action.requestDigest,
                guardDigest: action.guardDigest,
            })),
        },
        capabilityDigest: snapshot.capabilityDigest,
        policyDigest: snapshot.policyDigest,
        rootWorkflowRunId: actionSet.workflowRunId,
        workflowRunId: actionSet.workflowRunId,
        workflowName: run.workflowName,
        definitionRevision: snapshot.workflowDigest,
        stepId: actionSet.stepId,
        stepPath: [actionSet.stepId],
        executionEpoch: actionSet.executionEpoch,
        executionPhase: run.executionPhase,
                leaseToken: requireLeaseToken(actionSet.leaseToken),
        executableDigest: actionSet.actionDigest,
        inputDigest: actionSet.actionDigest,
    };
}

function approvalDisplay(
    actionSet: WorkflowActionSetEntity,
    run: WorkflowRunEntity,
    snapshot: WorkflowPersistedActionSet,
): unknown {
    return WorkflowActionApprovalDeliveryPayloadSchema.parse({
        kind: 'action_approval',
        workflowRunId: actionSet.workflowRunId,
        workflowName: run.workflowName,
        actionSetId: actionSet.id,
        actionName: snapshot.actions.length === 1
            ? snapshot.actions[0]?.operation ?? 'workflow.action-set'
            : 'workflow.action-set',
        level: requireApprovalLevel(actionSet.approvalLevel),
        args: workflowActionApprovalPreview(snapshot.actions.map((action) => ({
            operation: action.operation,
            requestBytes: decodeAndVerifyRequest(action),
            inputRedaction: resolveWorkflowEngineTool(action.operation)?.descriptor.redaction?.input,
        }))),
    });
}

function reconciliationLeaseOwner(
    input: z.infer<typeof AcquireWorkflowActionReconciliationSchema>,
): string {
    return `workflow-action-reconcile:${stableSha256({
        workflowRunId: input.workflowRunId,
        actionSetId: input.actionSetId,
        actionDigest: input.actionDigest,
        expectedExecutionEpoch: input.expectedExecutionEpoch,
        expectedCompletionSequence: input.expectedCompletionSequence,
        idempotencyKey: input.idempotencyKey,
    })}`;
}

function reconciliationLeaseView(
    input: z.infer<typeof AcquireWorkflowActionReconciliationSchema>,
    actionSet: WorkflowActionSetEntity,
    executionEpoch: number,
    leaseToken: string,
    expiresAt: Date,
): WorkflowActionReconciliationLease {
    return WorkflowActionReconciliationLeaseSchema.parse({
        workflowRunId: input.workflowRunId,
        actionSetId: actionSet.id,
        actionDigest: actionSet.actionDigest,
        executionEpoch,
        leaseToken,
        workerId: input.workerId,
        expiresAt: expiresAt.toISOString(),
        approvalStage: actionSet.approvalStage,
        continuationAttempt: actionSet.knownContinuationAttempts,
        maxApprovalSetStages: actionSet.maxApprovalSetStages,
        maxKnownContinuationAttemptsPerStage:
            actionSet.maxKnownContinuationAttemptsPerStage,
    });
}

function requireLeaseToken(leaseToken: string | null): string {
    if (leaseToken === null || leaseToken.length === 0) {
        throw new WorkflowActionFenceError(
            'Workflow reconciliation requires a non-empty exact lease token.',
        );
    }
    return leaseToken;
}

function assertReconciliationBounds(
    actionSet: WorkflowActionSetEntity,
    snapshot: WorkflowPersistedActionSet,
): void {
    if (
        !Number.isInteger(actionSet.maxApprovalSetStages)
        || actionSet.maxApprovalSetStages < 1
        || actionSet.maxApprovalSetStages > 16
        || !Number.isInteger(actionSet.maxKnownContinuationAttemptsPerStage)
        || actionSet.maxKnownContinuationAttemptsPerStage < 1
        || actionSet.maxKnownContinuationAttemptsPerStage > 16
        || !Number.isInteger(actionSet.approvalStage)
        || actionSet.approvalStage < 1
        || actionSet.approvalStage > actionSet.maxApprovalSetStages
        || !Number.isInteger(actionSet.knownContinuationAttempts)
        || actionSet.knownContinuationAttempts < 0
        || actionSet.knownContinuationAttempts
            > actionSet.maxKnownContinuationAttemptsPerStage
        || snapshot.maxApprovalSetStages !== actionSet.maxApprovalSetStages
        || snapshot.maxKnownContinuationAttemptsPerStage
            !== actionSet.maxKnownContinuationAttemptsPerStage
    ) {
        throw new WorkflowActionProtocolError(
            `Action set "${actionSet.id}" has invalid or mismatched reconciliation bounds.`,
        );
    }
}

function requireApprovalLevel(
    level: WorkflowActionSetEntity['approvalLevel'],
): 'normal' | 'critical' {
    if (level === 'none') {
        throw new WorkflowActionProtocolError(
            'Approval-only helpers cannot use the "none" approval level.',
        );
    }
    return level;
}

async function assertNoApprovalUse(
    manager: EntityManager,
    actionSet: WorkflowActionSetEntity,
): Promise<void> {
    const approvalUse = await manager.getRepository(WorkflowApprovalUseEntity)
        .findOne({where: {actionSetId: actionSet.id}});
    if (approvalUse !== null) {
        throw new WorkflowActionProtocolError(
            `Action set "${actionSet.id}" unexpectedly consumed approval for "none" level.`,
        );
    }
}

async function assertActionSetApprovalInvariant(
    manager: EntityManager,
    actionSet: WorkflowActionSetEntity,
): Promise<void> {
    if (actionSet.approvalLevel === 'none') {
        await assertNoApprovalUse(manager, actionSet);
        return;
    }
    await assertConsumedExactApproval(manager, actionSet);
}

async function assertConsumedExactApproval(
    manager: EntityManager,
    actionSet: WorkflowActionSetEntity,
): Promise<void> {
    const approvalUse = await manager.getRepository(WorkflowApprovalUseEntity)
        .findOne({where: {actionSetId: actionSet.id}});
    if (
        approvalUse === null
        || approvalUse.actionDigest !== actionSet.actionDigest
        || approvalUse.useToken.length === 0
    ) {
        throw new WorkflowActionProtocolError(
            `Action set "${actionSet.id}" has no consumed approval for its exact digest.`,
        );
    }
}

function assertRecoveryRun(run: WorkflowRunEntity, completionSequence: number): void {
    if (
        run.status !== 'recovery_required'
        || run.completionSequence !== completionSequence
        || run.completionSequence <= 0
        || run.error === null
        || run.recoveryJson === null
        || run.finishedAt === null
    ) {
        throw new WorkflowActionFenceError(
            'Action reconciliation requires the exact terminal recovery result.',
        );
    }
    let envelope: z.infer<typeof WorkflowResultEnvelopeSchema>;
    try {
        envelope = WorkflowResultEnvelopeSchema.parse(
            JSON.parse(run.resultEnvelopeJson) as unknown,
        );
    } catch {
        throw new WorkflowActionProtocolError(
            `Workflow run "${run.id}" has an invalid terminal recovery envelope.`,
        );
    }
    if (
        envelope.runId !== run.id
        || envelope.status !== 'recovery_required'
    ) {
        throw new WorkflowActionProtocolError(
            `Workflow run "${run.id}" is not an action-reconciliation terminal result.`,
        );
    }
}

async function requiredActionJournals(
    manager: EntityManager,
    actionSet: WorkflowActionSetEntity,
    snapshot: WorkflowPersistedActionSet,
): Promise<WorkflowActionJournalEntity[]> {
    const repository = manager.getRepository(WorkflowActionJournalEntity);
    const journals: WorkflowActionJournalEntity[] = [];
    for (const action of snapshot.actions) {
        const journal = await repository.findOne({
            where: {
                workflowRunId: actionSet.workflowRunId,
                subjectDigest: action.journalSubjectDigest,
            },
        });
        if (journal === null) {
            throw new WorkflowActionProtocolError(
                `Action journal is missing for "${action.id}".`,
            );
        }
        journals.push(journal);
    }
    return journals;
}

function pendingReconciliationMarker(
    actionSet: WorkflowActionSetEntity,
    approvalStage: number,
    continuationAttempt: number,
    executionEpoch: number,
    leaseToken: string,
): ActionReconciliationMarker {
    return ActionReconciliationMarkerSchema.parse({
        state: 'pending',
        actionSetId: actionSet.id,
        actionDigest: actionSet.actionDigest,
        approvalStage,
        continuationAttempt,
        executionEpoch,
        leaseToken,
    });
}

function settledReconciliationMarker(
    actionSet: WorkflowActionSetEntity,
    approvalStage: number,
    continuationAttempt: number,
    executionEpoch: number,
    leaseToken: string,
    outcome: WorkflowExternalActionResult['outcome'],
): ActionReconciliationMarker {
    return ActionReconciliationMarkerSchema.parse({
        state: 'settled',
        actionSetId: actionSet.id,
        actionDigest: actionSet.actionDigest,
        approvalStage,
        continuationAttempt,
        executionEpoch,
        leaseToken,
        outcome,
    });
}

function assertReconciliationMarkers(
    journals: readonly WorkflowActionJournalEntity[],
    actionSet: WorkflowActionSetEntity,
    approvalStage: number,
    continuationAttempt: number,
    executionEpoch: number,
    leaseTokenInput: string | null,
): ActionReconciliationMarker['state'] {
    const leaseToken = requireLeaseToken(leaseTokenInput);
    const states = new Set<ActionReconciliationMarker['state']>();
    for (const journal of journals) {
        let marker: ActionReconciliationMarker;
        try {
            marker = ActionReconciliationMarkerSchema.parse(
                journal.reconciliationJson === null
                    ? null
                    : JSON.parse(journal.reconciliationJson) as unknown,
            );
        } catch {
            throw new WorkflowActionProtocolError(
                `Action journal "${journal.id}" has an invalid reconciliation marker.`,
            );
        }
        if (
            marker.actionSetId !== actionSet.id
            || marker.actionDigest !== actionSet.actionDigest
            || marker.approvalStage !== approvalStage
            || marker.continuationAttempt !== continuationAttempt
            || marker.executionEpoch !== executionEpoch
            || marker.leaseToken !== leaseToken
            || journal.executionEpoch !== executionEpoch
            || journal.leaseToken !== leaseToken
        ) {
            throw new WorkflowActionFenceError(
                `Action journal "${journal.id}" does not match the reconciliation lease.`,
            );
        }
        states.add(marker.state);
    }
    if (states.size !== 1) {
        throw new WorkflowActionProtocolError(
            `Action set "${actionSet.id}" has a partially settled reconciliation attempt.`,
        );
    }
    return states.has('pending') ? 'pending' : 'settled';
}

function assertActionResultBinding(
    action: WorkflowPersistedExternalAction,
    result: WorkflowExternalActionResult,
): void {
    if (
        result.actionId !== action.id
        || result.operation !== action.operation
        || result.requestDigest !== action.requestDigest
    ) {
        throw new WorkflowActionProtocolError(
            `Persisted result for action "${action.id}" does not match its exact request.`,
        );
    }
}

function actionSetResult(
    actionSetId: string,
    results: readonly WorkflowExternalActionResult[],
): WorkflowActionSetExecutionResult {
    const ambiguous = results.some((result) => result.outcome === 'ambiguous');
    const pending = ambiguous
        ? undefined
        : results.find((result) => result.outcome === 'pending');
    return WorkflowActionSetExecutionResultSchema.parse({
        actionSetId,
        status: ambiguous
            ? 'recovery_required'
            : pending === undefined
                ? 'completed'
                : 'waiting',
        outcome: ambiguous
            ? 'ambiguous'
            : pending === undefined
                ? results.some((result) => result.outcome === 'not_applied')
                    ? 'not_applied'
                    : 'applied'
                : 'pending',
        pollAfterMs: pending?.pollAfterMs ?? null,
        actions: results,
    });
}

function readActionSetJournalResult(
    actionSet: WorkflowActionSetEntity,
    snapshot: WorkflowPersistedActionSet,
    journals: readonly WorkflowActionJournalEntity[],
): WorkflowActionSetExecutionResult {
    const results: WorkflowExternalActionResult[] = [];
    let foundIncompleteAction = false;
    for (const [index, action] of snapshot.actions.entries()) {
        const journal = journals[index];
        const result = readJournalResult(journal);
        if (result === null) {
            foundIncompleteAction = true;
            continue;
        }
        if (foundIncompleteAction) {
            throw new WorkflowActionProtocolError(
                `Action journal for "${action.id}" is settled after an incomplete predecessor.`,
            );
        }
        assertActionResultBinding(action, result);
        results.push(result);
    }
    if (
        results.length === 0
        || actionSet.status === 'completed' && results.length !== snapshot.actions.length
    ) {
        throw new WorkflowActionProtocolError(
            `Action set "${actionSet.id}" has incomplete exact journal results.`,
        );
    }
    const result = actionSetResult(actionSet.id, results);
    if (
        actionSet.status === 'completed' && result.status !== 'completed'
        || actionSet.status === 'pending' && result.status !== 'waiting'
        || actionSet.status === 'ambiguous' && result.status !== 'recovery_required'
    ) {
        throw new WorkflowActionProtocolError(
            `Action set "${actionSet.id}" disagrees with its exact journal results.`,
        );
    }
    return result;
}

function queuedEnvelopeAfterReconciliation(
    run: WorkflowRunEntity,
    executionEpoch: number,
): z.infer<typeof WorkflowResultEnvelopeSchema> {
    assertRecoveryRun(run, run.completionSequence);
    const previous = WorkflowResultEnvelopeSchema.parse(
        JSON.parse(run.resultEnvelopeJson) as unknown,
    );
    return WorkflowResultEnvelopeSchema.parse({
        runId: run.id,
        status: 'queued',
        output: null,
        error: null,
        recovery: null,
        runtimeMetadata: {
            ...previous.runtimeMetadata,
            executionEpoch,
            startedAt: null,
            finishedAt: null,
            durationMs: null,
        },
    });
}

function createActionExecutionRuntime(
    options: unknown,
): ActionExecutionRuntime {
    const parsedOptions = z.object({
        signal: z.instanceof(AbortSignal),
        timeoutMs: z.number().int().min(1).max(WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS),
        bindings: z.array(WorkflowEngineIntegrationCredentialBindingSchema).max(64),
        packageInvocationConfigs: z.array(PackageInvocationConfigSnapshotSchema).default([]),
    }).strict().safeParse(options);
    if (!parsedOptions.success) {
        // The same parse validates the credential bindings, so naming only the
        // signal and the timeout would point at the wrong cause.
        throw new WorkflowActionProtocolError(
            'Action execution options are invalid: '
            + parsedOptions.error.issues
                .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
                .join('; '),
        );
    }
    const {signal, timeoutMs, bindings, packageInvocationConfigs} = parsedOptions.data;
    if (new Set(bindings.map((binding) => binding.bindingRef)).size !== bindings.length) {
        throw new WorkflowActionProtocolError(
            'Action binding authority contains a duplicate opaque binding reference.',
        );
    }
    const controller = new AbortController();
    const forwardAbort = (): void => {
        controller.abort(
            signal.reason ?? new WorkflowActionProtocolError('Action execution was aborted.'),
        );
    };
    if (signal.aborted) {
        forwardAbort();
    } else {
        signal.addEventListener('abort', forwardAbort, {once: true});
    }
    const timer = setTimeout(() => {
        controller.abort(
            new WorkflowActionDeadlineError(
                `Workflow action exceeded its ${timeoutMs}ms hard deadline.`,
            ),
        );
    }, timeoutMs);
    // Deliberately not `unref()`ed. An unref'd deadline does not hold the event loop, so
    // when nothing else is pending — a dispatch that hangs without an open handle is
    // exactly that case — the loop drains and the deadline never fires, leaving the
    // action awaiting forever. `dispose()` runs in a `finally`, so the timer is always
    // cleared and this cannot keep the process alive past the call.
    return {
        signal: controller.signal,
        bindings,
        packageInvocationConfigs,
        dispose: () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', forwardAbort);
        },
    };
}

function throwIfActionAborted(signal: AbortSignal): void {
    if (!signal.aborted) return;
    if (signal.reason instanceof Error) throw signal.reason;
    throw new WorkflowActionProtocolError('Workflow action execution was aborted.');
}

async function runAdapterCall<T>(
    signal: AbortSignal,
    execute: () => Promise<T>,
): Promise<T> {
    throwIfActionAborted(signal);
    return new Promise<T>((resolve, reject) => {
        const dispose = (): void => {
            signal.removeEventListener('abort', abort);
        };
        const abort = (): void => {
            dispose();
            reject(
                signal.reason instanceof Error
                    ? signal.reason
                    : new WorkflowActionProtocolError('Workflow action execution was aborted.'),
            );
        };
        signal.addEventListener('abort', abort, {once: true});
        if (signal.aborted) {
            abort();
            return;
        }
        void Promise.resolve().then(execute).then(
            (value) => {
                dispose();
                resolve(value);
            },
            (error: unknown) => {
                dispose();
                reject(
                    error instanceof Error
                        ? error
                        : new WorkflowActionProtocolError(errorMessage(error)),
                );
            },
        );
    });
}

async function actionAdapterContext(
    adapters: WorkflowActionAdapterRegistry,
    actionSet: Pick<WorkflowActionSetEntity, 'id' | 'workflowRunId' | 'approvalLevel'>,
    snapshot: WorkflowPersistedActionSet,
    action: WorkflowPersistedExternalAction,
    lease: WorkflowActionLease,
    run: WorkflowRunEntity,
    runtime: ActionExecutionRuntime,
    originInspection: WorkflowActionInspection | null,
    resolveExecutableSnapshot: (
        run: Pick<WorkflowRunEntity, 'id' | 'executableSnapshotJson'>,
    ) => Promise<WorkflowEngineExecutableSnapshot>,
): Promise<Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>> {
    const admission = adapters.getAdmission(
        action.operation,
        action.packageRuntimeBinding ?? null,
    );
    if (
        admission.capabilityDigest !== action.capabilityDigest
        || stableJson(admission.engineDescriptor ?? null)
            !== stableJson(action.engineDescriptor ?? null)
        || stableJson(admission.hostToolBinding ?? null)
            !== stableJson(action.hostToolBinding ?? null)
    ) {
        throw new WorkflowActionProtocolError(
            `Action "${action.id}" adapter capability differs from its admitted snapshot.`,
        );
    }
    if (
        stableJson(admission.packageRuntimeBinding ?? null)
        !== stableJson(action.packageRuntimeBinding ?? null)
    ) {
        throw new WorkflowActionProtocolError(
            `Action "${action.id}" package runtime binding differs from its admitted snapshot.`,
        );
    }
    const authority = new Map(
        runtime.bindings.map((binding) => [binding.bindingRef, binding] as const),
    );
    const bindings = action.bindingRefs.map((bindingRef) => {
        const binding = authority.get(bindingRef);
        if (binding === undefined) {
            throw new WorkflowActionProtocolError(
                `Action "${action.id}" cannot resolve admitted binding "${bindingRef}".`,
            );
        }
        return binding;
    });
    const requiredProviders = new Set(admission.requiredIntegrations);
    if (
        admission.requiredIntegrations.some((provider) =>
            !bindings.some((binding) => binding.provider === provider)
        )
        || (
            admission.requestBindingRef === null
            && bindings.some((binding) => !requiredProviders.has(binding.provider))
        )
        || (
            admission.requestBindingRef !== null
            && action.selectedBindingRef === null
            && admission.requestBindingRef.required
        )
    ) {
        throw new WorkflowActionProtocolError(
            `Action "${action.id}" exact bindings do not match adapter integration admission.`,
        );
    }
    const selectedBinding = action.selectedBindingRef === null
        ? null
        : bindings.find(({bindingRef}) => bindingRef === action.selectedBindingRef) ?? null;
    if (action.selectedBindingRef !== null && selectedBinding === null) {
        throw new WorkflowActionProtocolError(
            `Action "${action.id}" selected binding is unavailable.`,
        );
    }
    const userId = run.scope === 'team'
        ? run.createdByUserId
        : run.ownerUserId ?? run.createdByUserId;
    const teamId = run.scope === 'team' ? run.direction : null;
    if (run.scope === 'team' && teamId === null) {
        throw new WorkflowActionProtocolError(
            `Action "${action.id}" workflow principal is incomplete.`,
        );
    }
    const executableSnapshot = await resolveExecutableSnapshot(run);
    return {
        actionSetId: actionSet.id,
        approvalLevel: actionSet.approvalLevel,
        workflowRunId: actionSet.workflowRunId,
        rootWorkflowRunId: workflowRootRunId(run),
        workflowName: run.workflowName,
        catalogSnapshotId: executableSnapshot.catalogSnapshotId,
        executionEpoch: lease.executionEpoch,
        leaseToken: lease.leaseToken,
        stepId: snapshot.stepId,
        stepAttemptId: snapshot.stepAttemptId ?? null,
        runStartedAt: run.startedAt === null ? null : run.startedAt.toISOString(),
        actionId: action.id,
        operation: action.operation,
        requestBytes: decodeAndVerifyRequest(action),
        requestDigest: action.requestDigest,
        guards: cloneGuards(action),
        principal: {userId, teamId},
        bindingAuthority: {
            capabilityDigest: action.capabilityDigest,
            bindings,
            selectedBinding,
            packageRuntimeBinding: action.packageRuntimeBinding ?? null,
        },
        signal: runtime.signal,
        packageInvocationConfigs: runtime.packageInvocationConfigs,
        originInspection: originInspection === null
            ? null
            : cloneInspection(originInspection),
    };
}

function workflowRootRunId(run: WorkflowRunEntity): string {
    try {
        const context = JSON.parse(run.callerContextJson) as unknown;
        if (
            typeof context === 'object'
            && context !== null
            && !Array.isArray(context)
        ) {
            const candidate: unknown = Reflect.get(context, 'rootWorkflowRunId') as unknown;
            if (typeof candidate === 'string' && candidate.trim().length > 0) {
                return candidate;
            }
        }
    } catch {
        throw new WorkflowActionProtocolError(
            `Workflow run "${run.id}" has invalid caller context.`,
        );
    }
    return run.id;
}

async function safeInspect(
    adapter: ReturnType<WorkflowActionAdapterRegistry['get']>,
    context: Parameters<ReturnType<WorkflowActionAdapterRegistry['get']>['inspect']>[0],
    signal: AbortSignal,
    ambiguousOnFailure: boolean,
): Promise<WorkflowActionInspection> {
    try {
        return WorkflowActionInspectionSchema.parse(
            await runAdapterCall(signal, () => adapter.inspect(context)),
        );
    } catch (error) {
        if (!ambiguousOnFailure) throw error;
        return {
            decision: 'ambiguous',
            evidence: {inspectionFailed: true},
            authoritativeLookup: null,
            pollAfterMs: null,
        };
    }
}

function resultFromInspection(
    action: WorkflowPersistedExternalAction,
    inspection: WorkflowActionInspection,
    allowDispatch: boolean,
    dispatchFailureDiagnostic: string | null = null,
): WorkflowExternalActionResult {
    const decision = inspection.decision === 'dispatch'
        ? allowDispatch
            ? 'not_applied'
            : 'ambiguous'
        : inspection.decision;
    const evidence = (
        decision === 'ambiguous'
        || decision === 'not_applied'
    ) && dispatchFailureDiagnostic !== null
        ? WorkflowActionDispatchFailureEvidenceSchema.parse({
            kind: 'dispatch_failure',
            diagnostic: dispatchFailureDiagnostic,
            adapterEvidence: inspection.evidence,
        })
        : inspection.evidence;
    return WorkflowExternalActionResultSchema.parse({
        actionId: action.id,
        operation: action.operation,
        requestDigest: action.requestDigest,
        outcome: decision,
        evidence,
        authoritativeLookup: inspection.authoritativeLookup,
        pollAfterMs: inspection.pollAfterMs,
    });
}

export function workflowActionDispatchFailureDiagnostic(
    evidence: unknown,
): string | null {
    const workflowValue = WorkflowValueSchema.safeParse(evidence);
    if (!workflowValue.success) return null;
    const parsed = WorkflowActionDispatchFailureEvidenceSchema.safeParse(workflowValue.data);
    return parsed.success
        ? boundedFailureDiagnostic(parsed.data.diagnostic)
        : null;
}

export function workflowActionFailureDiagnostic(evidence: unknown): string | null {
    const dispatchFailure = workflowActionDispatchFailureDiagnostic(evidence);
    if (dispatchFailure !== null) return dispatchFailure;

    const packageFailure = WorkflowPackageToolFailureEvidenceSchema.safeParse(evidence);
    if (packageFailure.success) {
        return boundedFailureDiagnostic(packageFailure.data.packageToolFailure.message);
    }

    const reason = WorkflowActionReasonEvidenceSchema.safeParse(evidence);
    if (reason.success) return boundedFailureDiagnostic(reason.data.reason);

    const externalEvaluation = WorkflowExternalEvaluationFailureEvidenceSchema.safeParse(evidence);
    if (externalEvaluation.success) {
        return boundedFailureDiagnostic(
            `External evaluation failed with code "${externalEvaluation.data.externalEvaluation.errorCode}".`,
        );
    }
    return null;
}

export function workflowActionFailureCode(evidence: unknown): string | null {
    if (WorkflowActionDispatchFailureEvidenceSchema.safeParse(evidence).success) {
        return 'dispatch_failure';
    }

    const packageFailure = WorkflowPackageToolFailureEvidenceSchema.safeParse(evidence);
    if (packageFailure.success) {
        return packageFailure.data.packageToolFailure.code ?? 'package_tool_failure';
    }

    const reason = WorkflowActionReasonEvidenceSchema.safeParse(evidence);
    if (reason.success) {
        const code = reason.data.reason.slice(0, 128);
        return /^[A-Za-z][A-Za-z0-9_.-]*$/u.test(code) ? code : 'not_applied';
    }

    const externalEvaluation = WorkflowExternalEvaluationFailureEvidenceSchema.safeParse(evidence);
    if (externalEvaluation.success) {
        return externalEvaluation.data.externalEvaluation.errorCode.slice(0, 128);
    }
    return null;
}

function boundedDispatchFailureDiagnostic(error: unknown): string {
    return boundedFailureDiagnostic(errorMessage(error));
}

function boundedFailureDiagnostic(value: string): string {
    const redacted = redactWorkflowSensitiveString(value).trim()
        || 'External action dispatch failed.';
    if (redacted.length <= MAX_DISPATCH_FAILURE_DIAGNOSTIC_LENGTH) return redacted;
    return `${redacted.slice(0, MAX_DISPATCH_FAILURE_DIAGNOSTIC_LENGTH - 3)}...`;
}

function assertNewDispatchProvenance(
    snapshot: WorkflowPersistedActionSet,
): void {
    if (
        snapshot.stepAttemptId === undefined
    ) {
        throw new WorkflowActionProtocolError(
            'A new external mutation dispatch requires persisted step-attempt identity.',
        );
    }
}

function serializeJournalPayload(
    originInspection: WorkflowActionInspection | null,
    result: WorkflowExternalActionResult | null,
): string {
    return stableJson(WorkflowActionJournalPayloadSchema.parse({
        version: 1,
        originInspection,
        result,
    }));
}

function cloneInspection(
    inspection: WorkflowActionInspection,
): WorkflowActionInspection {
    return WorkflowActionInspectionSchema.parse(
        JSON.parse(stableJson(inspection)) as unknown,
    );
}

function readJournalPayload(
    journal: WorkflowActionJournalEntity,
): WorkflowActionJournalPayload {
    if (journal.resultJson === null) {
        return {version: 1, originInspection: null, result: null};
    }
    const value = JSON.parse(journal.resultJson) as unknown;
    const payload = WorkflowActionJournalPayloadSchema.safeParse(value);
    if (payload.success) return payload.data;
    return {
        version: 1,
        originInspection: null,
        result: WorkflowExternalActionResultSchema.parse(value),
    };
}

function readJournalResult(
    journal: WorkflowActionJournalEntity,
): WorkflowExternalActionResult | null {
    return readJournalPayload(journal).result;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
