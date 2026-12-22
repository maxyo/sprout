import {randomUUID} from 'node:crypto';
import {
    isSproutWorkflowFailureError,
    type SproutWorkflowFailureError,
} from '@sprout/sdk/package';
import {Inject, Injectable, Logger, Optional} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {EventEmitter2} from '@nestjs/event-emitter';
import {DataSource, type EntityManager, type Repository} from 'typeorm';
import {z} from 'zod';
import {WorkflowStepRuntimeSchema, type WorkflowStepRuntime} from '../workflow-step-runtime';
import {
    AgentConfigSchema,
    WorkflowAgentRuntimeMountsSchema,
} from '../../../agent-configs/schemas/agent-config.schema';
import type {McpRuntimeToolBudgetHooks} from '../../../mcp/contracts/mcp-tool.types';
import type {
    ContinuationOutcome,
    ContinuationRequest,
} from '../../../agents/llm/continuations/continuation.contracts';
import {
    ContinuationOutcomeUncertainError,
} from '../../../agents/llm/continuations/continuation.errors';
import {
    workflowRunLaunchDestination,
    type WorkflowChannelDeliveryDestination,
} from '../../../channels/core/workflow-question-delivery';
import {ToolRegistryService} from '../../../mcp/tools/tool-registry.service';
import {
    buildApprovalPolicyConfig,
    intersectApprovalPolicies,
    requiresApprovalForAction,
} from '../../../approvals/approval-policy';
import {ApprovalService} from '../../../approvals/approval.service';
import {IntegrationCredentialService} from '../../../identity/auth/integration-credential.service';
import {TeamModulePolicyService} from '../../../modules';
import {AppConfig} from '../../../../platform/config/app.config';
import {
    WorkflowActionSetEntity,
    WorkflowQuestionSetEntity,
    WorkflowRunRelationEntity,
} from '../../entities/workflow-engine-state.entities';
import {
    WorkflowRunEntity,
    type WorkflowRunSource,
    type WorkflowRunStatus,
} from '../../entities/workflow-run.entity';
import {WorkflowStepStateEntity} from '../../entities/workflow-step-state.entity';
import {WaitRequestEntity} from '../../entities/wait-request.entity';
import {WorkflowBudgetAccountEntity} from '../../entities/workflow-recovery-state.entities';
import {
    WorkflowInputValidatorFailureCodeSchema,
    WorkflowInputValidatorFailureError,
} from '../../validators/workflow-input-validator.decorator';
import {
    WorkflowInputValidatorRegistryService,
} from '../../validators/workflow-input-validator-registry.service';
import {redactWorkflowSensitive} from '../../runtime/workflow-redaction';
import {
    WORKFLOW_RUN_PROGRESS_EVENT,
    type WorkflowRunEventPayload,
    type WorkflowRunProgressEventPayload,
    type WorkflowRunStepTransition,
} from '../../runtime/workflow-run-events';
import {
    WorkflowDurableActionOutcomeError,
} from '../../runtime/workflow-recovery-required.error';
import {
    workflowActionDispatchFailureDiagnostic,
    workflowActionFailureCode,
    workflowActionFailureDiagnostic,
    WorkflowActionSetService,
    type WorkflowActionSetAuthorization,
    type WorkflowActionSetExecutionResult,
} from '../actions';
import {
    WorkflowEngineBindingRefSchema,
    workflowActionApprovalSatisfies,
    WorkflowEngineIntegrationCredentialBindingSchema,
    type WorkflowEngineIntegrationCredentialBinding,
} from '../action-admission';
import {
    isRecord,
    stableJson,
    stableSha256,
    workflowNestedStateScope,
    workflowRuntimeStepId,
    WorkflowValueSchema,
    type WorkflowValue,
} from '../common';
import {
    COMPILED_WORKFLOW_GRAPH_VERSION,
    isCurrentCompiledWorkflowGraph,
    type CompiledWorkflowGraph,
    type CompiledWorkflowNode,
    WorkflowToolExecutionSchema,
    type WorkflowToolExecution,
} from '../compiler';
import {
    buildWorkflowStepInputAsync,
    resolveWorkflowReturnsAsync,
    resolveWorkflowValueAsync,
    resolveWorkflowValueSelectAsync,
    type AsyncWorkflowExpressionEvaluator,
    WorkflowValueSelectError,
} from '../data-transfer';
import {
    WORKFLOW_ASSERTION_MESSAGE_MAX_LENGTH,
    workflowAssertionMessageExpression,
    type WorkflowForEachConfigSchema,
    type WorkflowRepeatConfigSchema,
    type WorkflowSession,
    type WorkflowStep,
} from '../dsl';
import {
    evaluateWorkflowExpressionAsync,
    evaluateWorkflowCodeAsync,
    type WorkflowExpressionScope,
} from '../expression';
import {
    assertDynamicWorkflowLaunchApprovalAttestation,
    assertDynamicWorkflowLaunchApprovalAuthorized,
    createDynamicWorkflowLaunchApprovalAttestation,
    DynamicWorkflowLaunchApprovalAttestationSchema,
    dynamicWorkflowLaunchApprovalGrantSubject,
    dynamicWorkflowLaunchApprovalGrantSubjectDigest,
    resolveWorkflowActionSetExecutionApproval,
    type DynamicWorkflowApprovalActionBinding,
    type DynamicWorkflowLaunchApprovalAttestation,
} from '../dynamic-action-approval';
import type {ZodContractIdentity, ZodContractRegistry} from '../zod-contract-registry';
import {
    WorkflowResultEnvelopeSchema,
    WorkflowRuntimeErrorSchema,
    type WorkflowResultEnvelope,
    type WorkflowRuntimeError,
} from '../result-envelope';
import {
    compileWorkflowJsonSchema,
    formatWorkflowJsonSchemaValidationError,
    type CompiledWorkflowJsonSchema,
} from '../json-schema-validation';
import {projectWorkflowMutationReport} from '../mutation-report';
import {parseWorkflowPartialOutcomeJsonPath} from '../partial-outcome-path';
import {
    WorkflowRuntimePolicySchema,
    type WorkflowRuntimePolicy,
} from '../runtime-policy';
import {
    assertWorkflowReachabilityMatchesGraphsAsync,
    isWorkflowStepAdmitted,
    workflowStepWhenExpressions,
} from '../reachability';
import {
    WorkflowEngineExecutableSnapshotSchema,
    WorkflowEngineLaunchError,
    WorkflowEngineLaunchService,
    bundleContractSchema,
    executableSnapshotCapabilityDigest,
    type WorkflowEngineExecutableSource,
    type WorkflowEngineModelDecision,
} from '../workflow-engine-launch.service';
import {PackageRuntimeRegistryService} from '../../catalog/package-runtime-registry.service';
import {
    WorkflowEngineStateConflictError,
    WorkflowEngineStateNotFoundError,
    WorkflowQuestionSetService,
    WorkflowResultOutboxService,
    WorkflowRunRelationService,
    WorkflowSessionCheckpointService,
    WorkflowSessionCheckpointUnavailableError,
} from '../state';
import {
    WORKFLOW_ENGINE_AGENT_ADAPTER,
    WORKFLOW_ENGINE_TOOL_ADAPTER,
    WorkflowEngineAgentRetryableError,
    type WorkflowEngineAdapterContext,
    type WorkflowEngineAgentAdapter,
    type WorkflowEngineToolAdapter,
} from './runtime-contracts';
import {
    WorkflowEngineBudgetFenceError,
    WorkflowEngineBudgetHooksService,
    type WorkflowEngineBudgetFence,
} from './workflow-engine-budget-hooks.service';
import {
    parseWorkflowZodContractValue,
    WorkflowZodRuntimeRegistryError,
    WorkflowZodRuntimeRegistryService,
} from './workflow-zod-runtime-registry.service';
import {WorkflowLiveExecutableRegistryService} from './workflow-live-executable-registry.service';
import {
    exceedsWorkflowRuntimeLimit,
    isUnlimitedWorkflowRuntimeLimit,
    persistedChildActiveLimit,
    reduceWorkflowRuntimeLimit,
    workflowActionDeadlineMs,
} from './workflow-runtime-limits';

const RuntimeExecutableSnapshotSchema = WorkflowEngineExecutableSnapshotSchema.safeExtend({
    contracts: z.record(z.string().min(1), z.record(z.string(), z.unknown())),
});

type RuntimeExecutableSnapshot = z.infer<typeof RuntimeExecutableSnapshotSchema>;
type RuntimeExecutableDefinition = RuntimeExecutableSnapshot['definitions'][number];
type ForEachDefinition = z.infer<typeof WorkflowForEachConfigSchema>;
type RepeatDefinition = z.infer<typeof WorkflowRepeatConfigSchema>;

const ConnectionBindingsSchema = z.object({
    selectors: z.record(z.string(), z.unknown()).default({}),
    integrations: z.array(z.record(z.string(), z.unknown())).default([]),
}).loose();

const AttemptUsageSchema = z.object({
    agentCalls: z.number().int().nonnegative().default(0),
    toolCalls: z.number().int().nonnegative().default(0),
    selectedItems: z.number().int().nonnegative().default(0),
    loopIterations: z.number().int().nonnegative().default(0),
});

const StoredBudgetReservationSchema = z.object({
    key: z.string().min(1),
    usage: AttemptUsageSchema,
}).strict();

const StoredForEachCheckpointEntrySchema = z.object({
    key: z.string(),
    index: z.number().int().nonnegative(),
    completionOrdinal: z.number().int().nonnegative(),
    output: WorkflowValueSchema,
}).strict();

const StoredForEachCheckpointSchema = z.object({
    completed: z.array(StoredForEachCheckpointEntrySchema),
    missing: z.array(z.object({
        key: z.string(),
        index: z.number().int().nonnegative(),
    }).strict()),
}).strict();

const StoredStepMetadataSchema = z.object({
    skipped: z.boolean().default(false),
    sessionRef: z.string().nullable().optional(),
    selectedTargetStepId: z.string().nullable().optional(),
    toolExecution: WorkflowToolExecutionSchema.nullable().optional(),
    handledFailure: WorkflowRuntimeErrorSchema.nullable().optional(),
    reservations: z.array(StoredBudgetReservationSchema).default([]),
    reservationKey: z.string().nullable().optional(),
    usage: AttemptUsageSchema.default({
        agentCalls: 0,
        toolCalls: 0,
        selectedItems: 0,
        loopIterations: 0,
    }),
    agentMcpToolCalls: z.number().int().nonnegative().default(0),
    forEachCheckpoint: StoredForEachCheckpointSchema.nullable().optional(),
    retryFailure: z.object({
        disposition: z.enum(['retryable', 'terminal']),
        failure: WorkflowRuntimeErrorSchema,
        retryNotBefore: z.iso.datetime({offset: true}).nullable(),
    }).strict().optional(),
}).loose();

type StoredStepMetadata = z.infer<typeof StoredStepMetadataSchema>;

export type WorkflowEngineLease = {
    runId: string;
    workerId: string;
    executionEpoch: number;
    leaseToken: string;
    leaseExpiresAt: Date;
};

export type WorkflowEnginePollResult =
    | {status: 'idle'}
    | {
        status: 'processed';
        runId: string;
        envelope: WorkflowResultEnvelope<WorkflowValue>;
    };

export class WorkflowEngineFenceError extends Error {
    override readonly name = 'WorkflowEngineFenceError';
}

export class WorkflowEngineExecutionError extends Error {
    override readonly name = 'WorkflowEngineExecutionError';

    public constructor(
        message: string,
        public readonly code = 'workflow.execution_failed',
        public readonly category: WorkflowRuntimeError['category'] = 'execution',
        public readonly stepId: string | null = null,
        public readonly actionId: string | null = null,
    ) {
        super(message);
    }
}

class WorkflowEngineWaitSignal extends Error {
    override readonly name = 'WorkflowEngineWaitSignal';
    private readonly attemptChain: Array<{
        attemptId: number;
        stateScope: string;
        subjectDigest: string;
    }> = [];

    public constructor(
        public readonly stepId: string,
        public readonly prompt: WorkflowValue,
    ) {
        super(`Workflow step "${stepId}" is waiting.`);
    }

    bindAttempt(
        attemptId: number,
        stateScope: string,
        subjectDigest: string,
    ): void {
        if (this.attemptChain.some((candidate) => candidate.attemptId === attemptId)) return;
        this.attemptChain.push({attemptId, stateScope, subjectDigest});
    }

    requireAttemptIdentity(): {
        attemptId: number;
        stateScope: string;
        subjectDigest: string;
    } {
        const identity = this.attemptChain.at(0);
        if (identity === undefined) {
            throw new WorkflowEngineExecutionError(
                `Workflow wait at step "${this.stepId}" has no exact persisted attempt identity.`,
                'workflow.wait_identity_missing',
                'recovery',
                this.stepId,
            );
        }
        return identity;
    }
}

class WorkflowEngineRecoverySignal extends Error {
    override readonly name = 'WorkflowEngineRecoverySignal';

    public constructor(
        message: string,
        public readonly stepId: string,
        public readonly actionId: string | null,
        public readonly authoritativeLookup: string | null,
    ) {
        super(message);
    }
}

class WorkflowEngineCancellationSignal extends Error {
    override readonly name = 'WorkflowEngineCancellationSignal';
}

type AcquiredRun = {
    run: WorkflowRunEntity;
    lease: WorkflowEngineLease;
};

type StepValue = {
    output: WorkflowValue;
    sessionRef: string | null;
    selectedTargetStepId: string | null;
    execution?: WorkflowToolExecution | null;
    failure?: WorkflowRuntimeError | null;
    runtime?: WorkflowStepRuntime;
};

type ResolvedAgentContinuation = {
    request: ContinuationRequest;
    parentCheckpointId: string | null;
};

type ExecutionScope = {
    inputs: WorkflowValue;
    context: Readonly<Record<string, unknown>>;
    run: Readonly<{
        id: string;
        workflowName: string;
        startedAt: string;
    }>;
    item?: unknown;
    index?: number;
    session?: unknown;
};

type RuntimeContext = {
    acquired: AcquiredRun;
    snapshot: RuntimeExecutableSnapshot;
    definitions: ReadonlyMap<string, RuntimeExecutableDefinition>;
    contracts: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    contractBundles: Map<string, Readonly<Record<string, unknown>>>;
    zodRegistry?: ZodContractRegistry;
    connectionBindings: Readonly<Record<string, unknown>>;
    sessionLaunchExecutableDigest?: string;
    userId: string | null;
    teamId: string | null;
    signal: AbortSignal;
    budget: RuntimeBudget;
};

type Attempt = {
    id: number;
    attempt: number;
    stateScope: string;
    stepId: string;
};

type PreparedActionGuard =
    | {kind: 'resource_exists'; expected: boolean}
    | {kind: 'provider_version'; expectedVersion: unknown}
    | {kind: 'resource_digest'; expectedDigest: unknown};

type ActionSetDefinition = {
    ownerKey: string;
    approval: 'none' | 'normal' | 'critical';
    onFailure: 'fail' | 'return';
    maxApprovalSetStages: number;
    maxKnownContinuationAttemptsPerStage: number;
    actions: readonly [{
        id: 'invoke';
        operation: string;
        effect: 'external_mutation';
        request: Record<string, unknown>;
        guards: readonly PreparedActionGuard[];
    }];
};

type PreparedStepInput =
    | {kind: 'tool'; data: Record<string, unknown>}
    | {kind: 'agent'; data: Record<string, unknown>}
    | {kind: 'workflow'; data: Record<string, unknown>}
    | {kind: 'code'; data: Record<string, unknown>}
    | {kind: 'branch'; value: unknown; childInput?: Record<string, unknown>}
    | {kind: 'forEach'; items: unknown}
    | {kind: 'repeat'; initial: unknown}
    | {
        kind: 'questionSet';
        enabled: boolean;
        idempotencyKey: unknown;
        questions: unknown;
    }
    | {kind: 'value'; value: unknown};

type PreparedActionSetInput = {
    enabled: boolean;
    ownerKey: unknown;
    actions: readonly {
        request: Record<string, unknown>;
        guards: readonly PreparedActionGuard[];
    }[];
};

const MutationToolConfigSchema = z.object({
    approval: z.enum(['none', 'normal', 'critical']),
    onFailure: z.enum(['fail', 'return']).default('fail'),
    maxApprovalSetStages: z.number().int().min(1).max(16).default(1),
    maxKnownContinuationAttemptsPerStage: z.number().int().min(1).max(16).default(1),
}).strict();

type MutationToolConfig = z.infer<typeof MutationToolConfigSchema>;

type AttemptUsage = z.infer<typeof AttemptUsageSchema>;

const EMPTY_USAGE: AttemptUsage = {
    agentCalls: 0,
    toolCalls: 0,
    selectedItems: 0,
    loopIterations: 0,
};
const INACTIVE_BRANCH_TARGET = '';

@Injectable()
export class WorkflowEngineExecutorService {
    private readonly logger = new Logger(WorkflowEngineExecutorService.name);
    private readonly activeExecutions = new Map<string, AbortController>();

    public constructor(
        private readonly dataSource: DataSource,
        private readonly outbox: WorkflowResultOutboxService,
        private readonly moduleRef: ModuleRef,
        private readonly relations: WorkflowRunRelationService,
        private readonly appConfig: AppConfig,
        private readonly budgetHooks: WorkflowEngineBudgetHooksService,
        @Optional()
        @Inject(WORKFLOW_ENGINE_TOOL_ADAPTER)
        private readonly toolAdapter?: WorkflowEngineToolAdapter,
        @Optional()
        @Inject(WORKFLOW_ENGINE_AGENT_ADAPTER)
        private readonly agentAdapter?: WorkflowEngineAgentAdapter,
        @Optional() private readonly questions?: WorkflowQuestionSetService,
        @Optional() private readonly actionSets?: WorkflowActionSetService,
        @Optional() private readonly sessions?: WorkflowSessionCheckpointService,
        @Optional()
        private readonly inputValidators?: WorkflowInputValidatorRegistryService,
        @Optional()
        private readonly approvals?: ApprovalService,
        @Optional()
        private readonly modulePolicies?: TeamModulePolicyService,
        @Optional()
        private readonly integrationCredentials?: IntegrationCredentialService,
        @Optional() private readonly events?: EventEmitter2,
        @Optional()
        private readonly liveExecutables?: WorkflowLiveExecutableRegistryService,
    ) {}

    /**
     * Announces freshly committed run/step state.
     *
     * Must only be called after the owning transaction has resolved, otherwise listeners would
     * read state that can still roll back. Uses `emit` rather than `emitAsync` so a slow or
     * failing listener can never stall or fail the run.
     */
    private emitProgress(
        run: WorkflowRunEntity,
        step: {stateScope: string; stepId: string; stepStatus: WorkflowRunStepTransition} | null,
        override: {status?: WorkflowRunStatus; completionSequence?: number} = {},
    ): void {
        if (this.events === undefined) return;
        const payload: WorkflowRunProgressEventPayload = {
            workflowRunId: run.id,
            workflowName: run.workflowName,
            status: override.status ?? run.status,
            completionSequence: override.completionSequence ?? run.completionSequence,
            stateScope: step?.stateScope ?? null,
            stepId: step?.stepId ?? null,
            stepStatus: step?.stepStatus ?? null,
        };
        try {
            this.events.emit(WORKFLOW_RUN_PROGRESS_EVENT, payload);
        } catch (error) {
            this.logger.warn(
                `Workflow progress event dispatch failed run=${run.id}: ${errorMessage(error)}`,
            );
        }
    }

    async pollOnce(workerId: string, now = new Date()): Promise<WorkflowEnginePollResult> {
        await this.wakeResumableWaits(now);
        const acquired = await this.acquireNext(workerId, now);
        if (acquired === null) return {status: 'idle'};
        const envelope = await this.execute(acquired);
        return {status: 'processed', runId: acquired.run.id, envelope};
    }

    async acquireNext(workerIdInput: string, now = new Date()): Promise<AcquiredRun | null> {
        const workerId = z.string().trim().min(1).max(256).parse(workerIdInput);
        const acquired = await this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(WorkflowRunEntity);
            const candidate = await repository.createQueryBuilder('run')
                .where('run.workflowSource IN (:...workflowSources)', {
                    workflowSources: ['catalog', 'dynamic'] satisfies WorkflowRunSource[],
                })
                .andWhere(
                    `NOT EXISTS (
                        SELECT 1 FROM "workflow_run_relations" AS "parentRelation"
                        WHERE "parentRelation"."childWorkflowRunId" = "run"."id"
                          AND "parentRelation"."status" = 'cancelling'
                          AND "run"."status" <> 'cancelling'
                    )`,
                )
                .andWhere(
                    `(run.status = 'queued' OR (run.status IN (:...recoverableStatuses) `
                    + 'AND run.lockExpiresAt <= :now) OR (run.status = \'waiting\' '
                    + 'AND run.resumeRequestedAt IS NOT NULL AND run.resumeRequestedAt <= :now))',
                    {
                        recoverableStatuses: ['running', 'cancelling'],
                        now,
                    },
                )
                .orderBy(
                    `CASE run.status WHEN 'cancelling' THEN 0 WHEN 'queued' THEN 1 `
                    + `WHEN 'running' THEN 2 ELSE 3 END`,
                    'ASC',
                )
                .addOrderBy('run.createdAt', 'ASC')
                .addOrderBy('run.id', 'ASC')
                .getOne();
            return this.claimCandidateWithManager(manager, repository, candidate, workerId, now);
        });
        if (acquired !== null) this.emitProgress(acquired.run, null);
        return acquired;
    }

    async acquireById(
        runIdInput: string,
        workerIdInput: string,
        now = new Date(),
    ): Promise<AcquiredRun | null> {
        const runId = z.string().trim().min(1).max(256).parse(runIdInput);
        const workerId = z.string().trim().min(1).max(256).parse(workerIdInput);
        const acquired = await this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(WorkflowRunEntity);
            const candidate = await repository.createQueryBuilder('run')
                .where('run.id = :runId', {runId})
                .andWhere('run.workflowSource IN (:...workflowSources)', {
                    workflowSources: ['catalog', 'dynamic'] satisfies WorkflowRunSource[],
                })
                .andWhere(
                    `NOT EXISTS (
                        SELECT 1 FROM "workflow_run_relations" AS "parentRelation"
                        WHERE "parentRelation"."childWorkflowRunId" = "run"."id"
                          AND "parentRelation"."status" = 'cancelling'
                          AND "run"."status" <> 'cancelling'
                    )`,
                )
                .andWhere(
                    `(run.status = 'queued' OR (run.status IN (:...recoverableStatuses) `
                    + 'AND run.lockExpiresAt <= :now) OR (run.status = \'waiting\' '
                    + 'AND run.resumeRequestedAt IS NOT NULL AND run.resumeRequestedAt <= :now))',
                    {
                        recoverableStatuses: ['running', 'cancelling'],
                        now,
                    },
                )
                .getOne();
            return this.claimCandidateWithManager(manager, repository, candidate, workerId, now);
        });
        if (acquired !== null) this.emitProgress(acquired.run, null);
        return acquired;
    }

    async execute(acquired: AcquiredRun): Promise<WorkflowResultEnvelope<WorkflowValue>> {
        let snapshot: RuntimeExecutableSnapshot;
        try {
            snapshot = await this.loadAndValidateSnapshot(acquired.run);
        } catch (error) {
            return this.finalizeFailure(
                acquired,
                fallbackSnapshotMetadata(acquired.run),
                runtimeError(
                    'workflow.snapshot_invalid',
                    'validation',
                    errorMessage(error),
                ),
            );
        }

        const abort = new AbortController();
        this.activeExecutions.set(acquired.run.id, abort);
        const stopHeartbeat = this.startLeaseHeartbeat(acquired, snapshot.runtimePolicy, abort);
        let executionContext: RuntimeContext | null = null;
        try {
            await this.persistNonTerminalEnvelope(
                acquired,
                snapshot,
                acquired.run.status === 'cancelling' ? 'cancelling' : 'running',
            );
            await this.assertActiveLease(acquired);
            if (
                acquired.run.status === 'cancelling'
                || acquired.run.cancellationRequestedAt !== null
            ) {
                throw new WorkflowEngineCancellationSignal();
            }

            const dynamicLaunchWait = await this.ensureDynamicLaunchApproval(
                acquired,
                snapshot,
            );
            if (dynamicLaunchWait !== null) return dynamicLaunchWait;

            const inputs = parseWorkflowValue(acquired.run.inputsJson, 'workflow run inputs');
            const rootDefinition = requiredDefinition(snapshot, snapshot.graph.name);
            const schemaValidatedInputs = validateJsonValue(
                inputs,
                bundleContractSchema(
                    rootDefinition.graph.inputSchema,
                    snapshot.contracts,
                ),
                `Workflow "${rootDefinition.name}" inputs`,
            );
            const callerContext = parseRecord(
                acquired.run.callerContextJson,
                'workflow caller context',
            );
            const connectionBindings = this.loadConnectionBindings(acquired.run);
            const budget = await RuntimeBudget.load(
                this.dataSource,
                acquired.run.id,
                snapshot.runtimePolicy,
                acquired.lease.leaseToken,
            );
            const context: RuntimeContext = {
                acquired,
                snapshot,
                definitions: new Map(snapshot.definitions.map((definition) => [
                    definition.name,
                    definition,
                ])),
                contracts: snapshot.contracts,
                contractBundles: new Map(),
                connectionBindings,
                userId: workflowRunUserId(acquired.run),
                teamId: acquired.run.scope === 'team' ? acquired.run.direction : null,
                signal: abort.signal,
                budget,
            };
            executionContext = context;
            const validatedInputs = await this.normalizeContractValue(
                context,
                rootDefinition.graph.inputSchema,
                rootDefinition,
                schemaValidatedInputs,
                `Workflow "${rootDefinition.name}" inputs`,
                'workflow.input_validation_failed',
            );
            if (stableSha256(validatedInputs) !== snapshot.inputDigest) {
                throw new WorkflowEngineExecutionError(
                    'Persisted workflow inputs do not match the executable snapshot digest.',
                    'workflow.input_digest_mismatch',
                    'validation',
                );
            }
            try {
                await assertWorkflowReachabilityMatchesGraphsAsync({
                    attestation: snapshot.reachability,
                    rootWorkflowName: rootDefinition.name,
                    rootInputs: validatedInputs,
                    definitions: snapshot.definitions.map((definition) => ({
                        name: definition.name,
                        graph: definition.graph,
                    })),
                }, {signal: context.signal});
            } catch (error) {
                throw new WorkflowEngineExecutionError(
                    `Executable snapshot reachability is inconsistent: ${errorMessage(error)}`,
                    'workflow.snapshot_reachability_mismatch',
                    'validation',
                );
            }
            budget.assertContext(validatedInputs, 'workflow inputs');
            await this.withDeadline(context, (signal) => assertWorkflowAssertions(
                rootDefinition.graph.preflight.assert,
                buildExpressionScope({
                    inputs: validatedInputs,
                    context: callerContext,
                    run: workflowRunExpressionContext(acquired.run),
                }, new Map()),
                (source, scope) => evaluateWorkflowExpressionAsync(source, scope, undefined, {signal}),
                rootDefinition.name,
                null,
            ));
            const output = await this.executeDefinition(
                rootDefinition,
                rootDefinition.name,
                {
                    inputs: validatedInputs,
                    context: callerContext,
                    run: workflowRunExpressionContext(acquired.run),
                },
                context,
            );
            const validatedOutput = await this.normalizeContractValue(
                context,
                rootDefinition.graph.outputSchema,
                rootDefinition,
                output,
                `Workflow "${rootDefinition.name}" output`,
                'workflow.output_validation_failed',
            );
            context.budget.assertOutput(validatedOutput, `Workflow "${rootDefinition.name}" output`);
            return await this.finalizeCompleted(context, validatedOutput);
        } catch (error) {
            if (
                error instanceof WorkflowEngineFenceError
                || abort.signal.reason instanceof WorkflowEngineFenceError
            ) {
                throw error instanceof WorkflowEngineFenceError
                    ? error
                    : abort.signal.reason;
            }
            if (error instanceof WorkflowEngineWaitSignal) {
                return await this.finalizeWaiting(acquired, snapshot, error);
            }
            if (error instanceof WorkflowEngineRecoverySignal) {
                return await this.finalizeRecoveryRequired(acquired, snapshot, error);
            }
            if (error instanceof WorkflowEngineCancellationSignal || isAbortError(error)) {
                const current = await this.readRun(acquired.run.id);
                if (
                    current?.status === 'cancelling'
                    || current?.cancellationRequestedAt !== null
                ) {
                    return await this.finalizeCancelled(acquired, snapshot);
                }
            }
            if (
                error instanceof WorkflowEngineExecutionError
                && (error.category === 'budget' || error.category === 'timeout')
                && executionContext !== null
            ) {
                const partial = await this.tryResolveDeclaredPartial(executionContext);
                if (partial !== null) {
                    return await this.finalizeCompleted(executionContext, partial);
                }
            }
            const runtime = error instanceof WorkflowEngineExecutionError
                ? runtimeError(error.code, error.category, error.message, error.stepId, error.actionId)
                : runtimeError('workflow.execution_failed', 'execution', errorMessage(error));
            return await this.finalizeFailure(acquired, snapshot, runtime);
        } finally {
            stopHeartbeat();
            this.activeExecutions.delete(acquired.run.id);
        }
    }

    private async ensureDynamicLaunchApproval(
        acquired: AcquiredRun,
        snapshot: RuntimeExecutableSnapshot,
    ): Promise<WorkflowResultEnvelope<WorkflowValue> | null> {
        if (snapshot.dynamicApproval === null) {
            if (
                acquired.run.dynamicLaunchApprovalAttestationJson !== null
                || acquired.run.catalogLaunchApprovalAttestationJson !== null
            ) {
                throw new WorkflowEngineExecutionError(
                    'Workflow run without a launch approval manifest carries approval state.',
                    'workflow.dynamic_launch_approval_invalid',
                    'validation',
                );
            }
            return null;
        }
        const subject = snapshot.dynamicLaunchApprovalSubject;
        if (subject === null || subject.source !== snapshot.source.type) {
            throw new WorkflowEngineExecutionError(
                'Workflow executable snapshot has no matching launch approval subject.',
                'workflow.dynamic_launch_approval_invalid',
                'validation',
            );
        }
        await this.assertCurrentDynamicExecutableAdmission(acquired.run, snapshot);
        const isApprovalRoot = acquired.run.id === subject.rootWorkflowRunId
            && snapshot.graph.name === subject.workflowName
            && snapshot.graph.graphDigest === subject.graphDigest;
        if (!isApprovalRoot) {
            if (snapshot.graph.dynamicApproval !== undefined) {
                throw new WorkflowEngineExecutionError(
                    'Dynamic workflow child snapshot carries an unrelated approval manifest.',
                    'workflow.dynamic_launch_approval_invalid',
                    'validation',
                );
            }
            const carried = this.parseDynamicLaunchApprovalAttestation(
                acquired.run,
                subject,
            );
            assertDynamicWorkflowLaunchApprovalAuthorized({
                subject,
                attestation: carried,
            });
            return null;
        }
        const inheritedBypassDenied = this.assertCurrentDynamicModuleAdmission(snapshot);
        if (
            !subject.requiresApproval
            && (
                inheritedBypassDenied
                || (
                    subject.requiredApproval !== 'none'
                    && this.currentApprovalPolicyRequires(
                        snapshot,
                        subject.requiredApproval,
                    )
                )
            )
        ) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow launch approval policy became stricter after admission.',
                'workflow.dynamic_launch_policy_changed',
                'approval',
            );
        }
        let attestation = this.parseDynamicLaunchApprovalAttestation(
            acquired.run,
            subject,
        );
        if (
            attestation.authorization.outcome === 'not_required'
            || attestation.authorization.outcome === 'grant_consumed'
        ) {
            assertDynamicWorkflowLaunchApprovalAuthorized({subject, attestation});
            return null;
        }
        if (this.approvals === undefined) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow launch approval service is unavailable.',
                'workflow.dynamic_launch_approval_unavailable',
                'availability',
            );
        }
        if (subject.requiredApproval === 'none') {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow none approval floor unexpectedly requires authorization.',
                'workflow.dynamic_launch_approval_invalid',
                'validation',
            );
        }
        if (attestation.authorization.outcome === 'authorization_required') {
            const authorization = await this.approvals.authorize({
                originKind: 'workflow',
                level: subject.requiredApproval,
                subject: dynamicWorkflowLaunchApprovalGrantSubject(subject),
                policy: this.effectiveApprovalPolicy(snapshot),
                requester: snapshot.approval.requester,
                approverConstraints: snapshot.approval.approverConstraints,
                display: dynamicLaunchApprovalDisplay(
                    subject,
                    snapshot.dynamicApproval,
                    snapshot.workflowDisplayName,
                    snapshot.graph.nodes,
                ),
                ...(snapshot.approval.deliveryReference === null
                    ? {}
                    : {deliveryReference: snapshot.approval.deliveryReference}),
                workflowSource: subject.source,
            });
            if (!authorization.authorized && authorization.terminal === true) {
                throw new WorkflowEngineExecutionError(
                    `Dynamic workflow launch approval is unavailable: ${authorization.reason}.`,
                    'workflow.dynamic_launch_approval_denied',
                    'approval',
                );
            }
            const grantId = authorization.authorized
                ? authorization.grantId
                : authorization.waitRequestId;
            const grantRequired = createDynamicWorkflowLaunchApprovalAttestation({
                subject,
                authorization: {outcome: 'grant_required', grantId},
            });
            await this.persistDynamicLaunchApprovalAttestation(
                acquired,
                attestation,
                grantRequired,
            );
            attestation = grantRequired;
            if (!authorization.authorized) {
                return this.persistDynamicLaunchApprovalWaiting(
                    acquired,
                    snapshot,
                    grantId,
                );
            }
        }
        if (attestation.authorization.outcome !== 'grant_required') {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow launch approval state is invalid.',
                'workflow.dynamic_launch_approval_invalid',
                'validation',
            );
        }
        const consumptionIdempotencyKey = `dynamic-launch:${subject.subjectDigest}`;
        const consumption = await this.approvals.consumeGrant({
            grantId: attestation.authorization.grantId,
            idempotencyKey: consumptionIdempotencyKey,
            subject: dynamicWorkflowLaunchApprovalGrantSubject(subject),
            level: subject.requiredApproval,
        });
        if (consumption === 'consumed' || consumption === 'duplicate') {
            const consumed = createDynamicWorkflowLaunchApprovalAttestation({
                subject,
                authorization: {
                    outcome: 'grant_consumed',
                    grantId: attestation.authorization.grantId,
                    consumptionIdempotencyKey,
                },
            });
            await this.persistDynamicLaunchApprovalAttestation(
                acquired,
                attestation,
                consumed,
            );
            return null;
        }
        if (consumption === 'mismatch') {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow launch approval grant does not match its immutable subject.',
                'workflow.dynamic_launch_approval_mismatch',
                'approval',
            );
        }
        const authorization = await this.approvals.authorize({
            originKind: 'workflow',
            level: subject.requiredApproval,
            subject: dynamicWorkflowLaunchApprovalGrantSubject(subject),
            policy: this.effectiveApprovalPolicy(snapshot),
            requester: snapshot.approval.requester,
            approverConstraints: snapshot.approval.approverConstraints,
            display: dynamicLaunchApprovalDisplay(
                subject,
                snapshot.dynamicApproval,
                snapshot.workflowDisplayName,
                snapshot.graph.nodes,
            ),
            ...(snapshot.approval.deliveryReference === null
                ? {}
                : {deliveryReference: snapshot.approval.deliveryReference}),
            workflowSource: subject.source,
        });
        if (authorization.authorized) {
            if (authorization.grantId !== attestation.authorization.grantId) {
                throw new WorkflowEngineExecutionError(
                    'Dynamic workflow launch approval grant identity changed.',
                    'workflow.dynamic_launch_approval_mismatch',
                    'approval',
                );
            }
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow launch approval grant could not be consumed.',
                'workflow.dynamic_launch_approval_unavailable',
                'approval',
            );
        }
        if (
            authorization.terminal === true
            || authorization.waitRequestId !== attestation.authorization.grantId
        ) {
            throw new WorkflowEngineExecutionError(
                `Dynamic workflow launch approval is unavailable: ${authorization.reason}.`,
                'workflow.dynamic_launch_approval_denied',
                'approval',
            );
        }
        return this.persistDynamicLaunchApprovalWaiting(
            acquired,
            snapshot,
            authorization.waitRequestId,
        );
    }

    private async assertCurrentDynamicExecutableAdmission(
        run: WorkflowRunEntity,
        snapshot: RuntimeExecutableSnapshot,
    ): Promise<void> {
        const subject = snapshot.dynamicLaunchApprovalSubject;
        const resolution = snapshot.dynamicApproval;
        if (subject === null || resolution === null) {
            throw new WorkflowEngineExecutionError(
                'Workflow executable snapshot has no launch approval subject.',
                'workflow.dynamic_launch_approval_invalid',
                'validation',
            );
        }
        const isApprovalRoot = run.id === subject.rootWorkflowRunId;
        if (
            !runMatchesExecutableSource(run, snapshot.source)
            || run.workflowName !== snapshot.graph.name
            || run.launchExecutableDigest !== snapshot.graph.graphDigest
            || resolution.graphDigest !== subject.graphDigest
            || resolution.bindingDigest !== subject.approvalBindingDigest
            || resolution.requiredApproval !== subject.requiredApproval
            || subject.policyDigest !== snapshot.approval.policyDigest
            || (
                isApprovalRoot
                && (
                    snapshot.graph.name !== subject.workflowName
                    || snapshot.graph.graphDigest !== subject.graphDigest
                    || snapshot.inputDigest !== subject.inputDigest
                    || run.launchInputDigest !== subject.inputDigest
                    || run.launchCapabilityDigest !== subject.launchCapabilityDigest
                    || run.launchPolicyDigest !== subject.policyDigest
                )
            )
        ) {
            throw new WorkflowEngineExecutionError(
                'Workflow executable admission no longer matches its launch approval subject.',
                'workflow.dynamic_launch_approval_invalid',
                'validation',
            );
        }
        if (this.modulePolicies === undefined) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow current runtime admission is unavailable.',
                'workflow.dynamic_runtime_admission_unavailable',
                'availability',
            );
        }

        for (const definition of snapshot.definitions) {
            this.assertCurrentDynamicCapabilityAccess(snapshot, {
                moduleId: definition.packageName,
                kind: 'workflow',
                capability: definition.name,
            });
        }

        const workflowTools = snapshot.definitions.flatMap((definition) => {
            const reachability = requiredRuntimeDefinitionReachability(
                snapshot,
                definition.name,
            );
            return definition.graph.nodes.flatMap((node) => {
                if (
                    !isWorkflowStepAdmitted(reachability, node.id)
                    || node.toolDescriptor === undefined
                ) return [];
                return [{
                    workflowName: definition.name,
                    stepId: node.id,
                    descriptor: node.toolDescriptor,
                }];
            });
        });
        for (const entry of workflowTools) {
            this.assertCurrentDynamicCapabilityAccess(snapshot, {
                moduleId: entry.descriptor.packageRuntimeBinding?.packageName
                    ?? runtimeModuleId(entry.descriptor.toolId),
                kind: 'tool',
                capability: entry.descriptor.toolId,
            }, entry.stepId);
        }

        const validatorsByDefinition = new Map(snapshot.inputValidatorBindings.map((binding) => [
            `${binding.workflowName}\0${binding.validatorName}`,
            binding,
        ]));
        for (const definition of snapshot.definitions) {
            const validatorName = definition.graph.inputValidator;
            if (validatorName === null) continue;
            if (this.inputValidators === undefined) {
                throw new WorkflowEngineExecutionError(
                    `Input validator "${definition.name}.${validatorName}" is unavailable.`,
                    'workflow.dynamic_runtime_binding_unavailable',
                    'availability',
                );
            }
            const binding = validatorsByDefinition.get(
                `${definition.name}\0${validatorName}`,
            );
            if (binding === undefined) {
                if (
                    !this.inputValidators.has(validatorName)
                    || this.inputValidators.packageBinding(validatorName) !== undefined
                ) {
                    throw new WorkflowEngineExecutionError(
                        `Input validator "${definition.name}.${validatorName}" is unavailable after admission.`,
                        'workflow.dynamic_runtime_binding_unavailable',
                        'availability',
                    );
                }
                continue;
            }
            try {
                const loaded = this.requireCurrentPackageRuntime().resolveExact(
                    binding.packageRuntimeBinding,
                );
                if (
                    loaded.descriptor.kind !== 'validator'
                    || loaded.descriptor.id !== validatorName
                ) throw new Error('wrong validator descriptor');
            } catch {
                throw new WorkflowEngineExecutionError(
                    `Exact input validator "${definition.name}.${validatorName}" is unavailable after admission.`,
                    'workflow.dynamic_runtime_binding_unavailable',
                    'availability',
                );
            }
        }

        const toolCount = snapshot.agentSnapshots.reduce(
            (total, agent) => total + agent.tools.length,
            0,
        );
        if (toolCount > 0) {
            const tools = this.requireCurrentToolRegistry();
            for (const agent of snapshot.agentSnapshots) {
                for (const persisted of agent.tools) {
                    const current = tools.byName(
                        persisted.name,
                        persisted.packageRuntimeBinding ?? undefined,
                    );
                    let inputSchemaDigest: string | null = null;
                    if (current !== undefined) {
                        try {
                            inputSchemaDigest = stableSha256(z.toJSONSchema(
                                current.parameters,
                                {target: 'draft-2020-12', io: 'input'},
                            ));
                        } catch {
                            inputSchemaDigest = null;
                        }
                    }
                    const currentCapability = current === undefined
                        ? null
                        : {
                            name: current.name,
                            readOnlyHint: current.annotations?.readOnlyHint,
                            requiredIntegration: current.requiredIntegration ?? null,
                            requiredIntegrations: [
                                ...(current.requiredIntegrations ?? []),
                            ].sort(),
                            moduleId: current.module?.moduleId
                                ?? runtimeModuleId(current.name),
                            inputSchemaDigest,
                            packageRuntimeBinding:
                                current.packageRuntime?.toolBinding ?? null,
                        };
                    if (
                        currentCapability === null
                        || inputSchemaDigest === null
                        || stableSha256(currentCapability) !== persisted.capabilityDigest
                    ) {
                        throw new WorkflowEngineExecutionError(
                            `Agent "${agent.name}" tool "${persisted.name}" is unavailable or changed after admission.`,
                            'workflow.dynamic_runtime_binding_unavailable',
                            'availability',
                        );
                    }
                    this.assertCurrentDynamicCapabilityAccess(snapshot, {
                        moduleId: persisted.moduleId,
                        kind: 'tool',
                        capability: persisted.name,
                    });
                }
            }
        }

        for (const binding of snapshot.actionBindings) {
            this.assertCurrentDynamicActionBindingAdmission(snapshot, binding);
        }
        await this.assertCurrentDynamicIntegrationBindings(run, snapshot);
    }

    private requireCurrentToolRegistry(): ToolRegistryService {
        try {
            return this.moduleRef.get(ToolRegistryService, {strict: false});
        } catch {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow tool registry is unavailable.',
                'workflow.dynamic_runtime_admission_unavailable',
                'availability',
            );
        }
    }

    private requireCurrentPackageRuntime(): PackageRuntimeRegistryService {
        try {
            return this.moduleRef.get(PackageRuntimeRegistryService, {strict: false});
        } catch {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow package runtime registry is unavailable.',
                'workflow.dynamic_runtime_admission_unavailable',
                'availability',
            );
        }
    }

    private assertCurrentDynamicCapabilityAccess(
        snapshot: RuntimeExecutableSnapshot,
        request: Omit<
            Parameters<TeamModulePolicyService['checkAccess']>[0],
            'teamId'
        >,
        stepId: string | null = null,
        actionId: string | null = null,
    ): void {
        const subject = snapshot.dynamicLaunchApprovalSubject;
        if (subject === null || this.modulePolicies === undefined) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow current module policy is unavailable.',
                'workflow.dynamic_runtime_admission_unavailable',
                'availability',
                stepId,
                actionId,
            );
        }
        const decision = this.modulePolicies.checkAccess({
            ...request,
            teamId: subject.ownerTeamId,
        });
        if (decision.ok) return;
        throw new WorkflowEngineExecutionError(
            decision.message,
            'workflow.dynamic_runtime_capability_denied',
            'approval',
            stepId,
            actionId,
        );
    }

    private async assertCurrentDynamicIntegrationBindings(
        run: WorkflowRunEntity,
        snapshot: RuntimeExecutableSnapshot,
    ): Promise<void> {
        let connectionBindings: Readonly<Record<string, unknown>>;
        try {
            connectionBindings = this.loadConnectionBindings(run);
        } catch (error) {
            if (error instanceof WorkflowEngineExecutionError) throw error;
            throw new WorkflowEngineExecutionError(
                `Dynamic workflow integration bindings are invalid: ${errorMessage(error)}`,
                'workflow.dynamic_runtime_binding_invalid',
                'validation',
            );
        }
        const rawIntegrations = connectionBindings.integrations;
        if (!Array.isArray(rawIntegrations)) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow integration bindings are unavailable.',
                'workflow.dynamic_runtime_binding_invalid',
                'validation',
            );
        }
        const integrations = rawIntegrations.map((raw, index) => {
            const parsed = WorkflowEngineIntegrationCredentialBindingSchema.safeParse(raw);
            if (parsed.success) return parsed.data;
            throw new WorkflowEngineExecutionError(
                `Dynamic workflow integration binding ${index} is invalid.`,
                'workflow.dynamic_runtime_binding_invalid',
                'validation',
            );
        });
        if (
            new Set(integrations.map(({bindingRef}) => bindingRef)).size
                !== integrations.length
            || new Set(integrations.map(({workflowAlias, provider}) => workflowAlias ?? provider)).size
                !== integrations.length
        ) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow integration bindings are duplicated.',
                'workflow.dynamic_runtime_binding_invalid',
                'validation',
            );
        }
        const byRef = new Map(integrations.map((binding) => [
            binding.bindingRef,
            binding,
        ]));
        const requiredRefs = new Set([
            ...snapshot.modelDecisions.flatMap(({integrationBindingRefs}) =>
                integrationBindingRefs
            ),
            ...snapshot.actionBindings.flatMap(({bindingRefs, selectableBindingRefs}) => [
                ...bindingRefs,
                ...selectableBindingRefs,
            ]),
        ]);
        if ([...requiredRefs].some((bindingRef) => !byRef.has(bindingRef))) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow executable references an unavailable integration binding.',
                'workflow.dynamic_runtime_binding_invalid',
                'validation',
            );
        }
        /**
         * Every alias this executable can actually route to has to be bound.
         *
         * The aliases are the *original* root's, not this graph's own: a persisted
         * child inherits its parent's bindings verbatim, and every definition in the
         * snapshot keeps an `integrationAliasRouting` that maps its own aliases onto
         * that root's. So a child whose root declares fewer aliases than its parent —
         * `develop` under `jira-develop`, say — routes to a strict subset, and
         * comparing this graph's alias keys against the bound ones would reject it
         * although nothing is missing. The requirement is coverage, not equality;
         * duplication is refused above, and a binding nothing routes to is
         * unreachable because a step only ever reaches one through the routing.
         */
        const routedAliases = new Set(snapshot.definitions.flatMap(
            (definition) => Object.values(definition.integrationAliasRouting),
        ));
        const availableAliases = new Set(integrations.map(
            ({workflowAlias, provider}) => workflowAlias ?? provider,
        ));
        const unbound = [...routedAliases].filter((alias) => !availableAliases.has(alias)).sort();
        if (unbound.length > 0) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow executable does not retain every routed integration alias: '
                + `${unbound.join(', ')}.`,
                'workflow.dynamic_runtime_binding_invalid',
                'validation',
            );
        }
        if (integrations.length === 0) return;
        const callerUserId = workflowRunUserId(run);
        if (callerUserId === null || this.integrationCredentials === undefined) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow integration credential admission is unavailable.',
                'workflow.dynamic_runtime_admission_unavailable',
                'availability',
            );
        }
        const subject = snapshot.dynamicLaunchApprovalSubject;
        if (subject === null) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow launch subject is unavailable for credential admission.',
                'workflow.dynamic_runtime_binding_invalid',
                'validation',
            );
        }
        for (const binding of integrations) {
            this.assertCurrentDynamicCapabilityAccess(snapshot, {
                moduleId: binding.packageBinding.packageName,
                kind: 'integration',
                capability: binding.provider,
                credential: {
                    source: binding.audit.source,
                    ...(binding.audit.alias === undefined
                        ? {}
                        : {alias: binding.audit.alias}),
                    ...(binding.audit.scope === undefined
                        ? {}
                        : {scope: binding.audit.scope}),
                },
            });
            let resolved: Awaited<ReturnType<
                IntegrationCredentialService['resolveBoundCredential']
            >>;
            try {
                resolved = await this.integrationCredentials.resolveBoundCredential({
                    callerUserId,
                    workflowName: subject.workflowName,
                    binding,
                });
            } catch {
                resolved = null;
            }
            if (
                resolved === null
                || resolved.provider !== binding.provider
                || resolved.connectionId !== binding.connectionId
                || stableJson(resolved.connectionReference)
                    !== stableJson(binding.connectionReference)
                || stableJson(resolved.packageBinding) !== stableJson(binding.packageBinding)
                || resolved.credentialOwnerUserId !== binding.credentialOwnerUserId
                || resolved.credentialRevision !== binding.credentialRevision
                || resolved.credentialDigest !== binding.credentialDigest
                || stableJson(resolved.audit) !== stableJson(binding.audit)
                || resolved.authType !== binding.authType
                || resolved.accountId !== binding.accountId
                || resolved.scopes !== binding.scopes
            ) {
                throw new WorkflowEngineExecutionError(
                    `Dynamic workflow integration credential "${binding.provider}" is unavailable or changed after admission.`,
                    'workflow.dynamic_runtime_credential_revoked',
                    'approval',
                );
            }
        }
    }

    private currentApprovalPolicyRequires(
        snapshot: RuntimeExecutableSnapshot,
        level: 'normal' | 'critical',
    ): boolean {
        return requiresApprovalForAction(
            this.effectiveApprovalPolicy(snapshot),
            level,
        ).requiresApproval;
    }

    private effectiveApprovalPolicy(
        snapshot: RuntimeExecutableSnapshot,
    ): ReturnType<typeof buildApprovalPolicyConfig> {
        const current = buildApprovalPolicyConfig({
            mode: this.appConfig.approvalPolicyMode,
            allowedModes: this.appConfig.approvalPolicyAllowedModes,
            ...(this.appConfig.approvalPolicyMinimumNoApprovalLevel === undefined
                ? {}
                : {
                    minimumNoApprovalLevel:
                        this.appConfig.approvalPolicyMinimumNoApprovalLevel,
                }),
        });
        return intersectApprovalPolicies(snapshot.approval.policy, current);
    }

    private assertCurrentDynamicModuleAdmission(
        snapshot: RuntimeExecutableSnapshot,
    ): boolean {
        const subject = snapshot.dynamicLaunchApprovalSubject;
        const resolution = snapshot.dynamicApproval;
        if (
            subject === null
            || resolution === null
            || snapshot.graph.name !== subject.workflowName
        ) return false;
        let inheritedBypassDenied = false;
        for (const action of resolution.inheritedActions) {
            if (!this.assertCurrentDynamicActionModuleAdmission(snapshot, action)) {
                inheritedBypassDenied = true;
            }
        }
        for (const actionSet of resolution.exactActionSets) {
            for (const action of actionSet.actions) {
                this.assertCurrentDynamicActionModuleAdmission(snapshot, action);
            }
        }
        return inheritedBypassDenied;
    }

    private assertCurrentDynamicActionModuleAdmission(
        snapshot: RuntimeExecutableSnapshot,
        action: DynamicWorkflowApprovalActionBinding,
    ): boolean {
        const subject = snapshot.dynamicLaunchApprovalSubject;
        if (subject === null) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow current module policy is unavailable.',
                'workflow.dynamic_launch_policy_unavailable',
                'availability',
                action.stepId,
                action.actionId,
            );
        }
        const binding = requiredActionBinding(
            snapshot,
            subject.workflowName,
            action.stepId,
            action.actionId,
            action.operation,
        );
        return this.assertCurrentDynamicActionBindingAdmission(snapshot, binding);
    }

    private assertCurrentDynamicActionBindingAdmission(
        snapshot: RuntimeExecutableSnapshot,
        binding: RuntimeExecutableSnapshot['actionBindings'][number],
    ): boolean {
        const subject = snapshot.dynamicLaunchApprovalSubject;
        if (subject === null || this.modulePolicies === undefined) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow current module policy is unavailable.',
                'workflow.dynamic_launch_policy_unavailable',
                'availability',
                binding.stepId,
                binding.actionId,
            );
        }
        const capability = {
            moduleId: binding.packageRuntimeBinding?.packageName
                ?? runtimeModuleId(binding.operation),
            kind: 'tool' as const,
            capability: binding.operation,
        };
        this.assertCurrentDynamicCapabilityAccess(
            snapshot,
            capability,
            binding.stepId,
            binding.actionId,
        );
        return this.modulePolicies.checkAccess({
            ...capability,
            teamId: subject.ownerTeamId,
            approval: {bypass: true},
        }).ok;
    }

    private parseDynamicLaunchApprovalAttestation(
        run: WorkflowRunEntity,
        subject: NonNullable<RuntimeExecutableSnapshot['dynamicLaunchApprovalSubject']>,
    ): DynamicWorkflowLaunchApprovalAttestation {
        const attestationJson = subject.source === 'dynamic-v1'
            ? run.dynamicLaunchApprovalAttestationJson
            : run.catalogLaunchApprovalAttestationJson;
        if (attestationJson === null) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow run has no launch approval attestation.',
                'workflow.dynamic_launch_approval_invalid',
                'validation',
            );
        }
        try {
            const attestation = DynamicWorkflowLaunchApprovalAttestationSchema.parse(
                JSON.parse(attestationJson) as unknown,
            );
            return assertDynamicWorkflowLaunchApprovalAttestation({
                subject,
                attestation,
            });
        } catch (error) {
            if (error instanceof WorkflowEngineExecutionError) throw error;
            throw new WorkflowEngineExecutionError(
                `Dynamic workflow launch approval attestation is invalid: ${errorMessage(error)}`,
                'workflow.dynamic_launch_approval_invalid',
                'validation',
            );
        }
    }

    private async persistDynamicLaunchApprovalAttestation(
        acquired: AcquiredRun,
        expected: DynamicWorkflowLaunchApprovalAttestation,
        next: DynamicWorkflowLaunchApprovalAttestation,
    ): Promise<void> {
        const expectedJson = stableJson(expected);
        const nextJson = stableJson(next);
        const isDynamic = expected.source === 'dynamic-v1';
        if (next.source !== expected.source) {
            throw new WorkflowEngineExecutionError(
                'Workflow launch approval attestation source changed.',
                'workflow.dynamic_launch_approval_invalid',
                'validation',
            );
        }
        const result = await this.dataSource.getRepository(WorkflowRunEntity)
            .createQueryBuilder().update()
            .set(isDynamic
                ? {dynamicLaunchApprovalAttestationJson: nextJson}
                : {catalogLaunchApprovalAttestationJson: nextJson})
            .where('id = :id', {id: acquired.run.id})
            .andWhere('executionEpoch = :executionEpoch', {
                executionEpoch: acquired.lease.executionEpoch,
            })
            .andWhere('leaseToken = :leaseToken', {
                leaseToken: acquired.lease.leaseToken,
            })
            .andWhere('status = :status', {status: 'running'})
            .andWhere(`${isDynamic
                ? 'dynamicLaunchApprovalAttestationJson'
                : 'catalogLaunchApprovalAttestationJson'} = :expectedJson`, {
                expectedJson,
            })
            .execute();
        if (result.affected !== 1) {
            throw new WorkflowEngineFenceError(
                `Workflow run "${acquired.run.id}" launch approval attestation lost its fence.`,
            );
        }
        if (isDynamic) acquired.run.dynamicLaunchApprovalAttestationJson = nextJson;
        else acquired.run.catalogLaunchApprovalAttestationJson = nextJson;
    }

    private async persistDynamicLaunchApprovalWaiting(
        acquired: AcquiredRun,
        snapshot: RuntimeExecutableSnapshot,
        waitRequestId: string,
    ): Promise<WorkflowResultEnvelope<WorkflowValue>> {
        const run = await this.readRun(acquired.run.id);
        if (run === null) {
            throw new WorkflowEngineFenceError(
                `Workflow run "${acquired.run.id}" is missing.`,
            );
        }
        const now = new Date();
        const subject = snapshot.dynamicLaunchApprovalSubject;
        if (subject === null) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow launch approval subject is unavailable while waiting.',
                'workflow.dynamic_launch_approval_invalid',
                'validation',
            );
        }
        const grantSubject = dynamicWorkflowLaunchApprovalGrantSubject(subject);
        const waitRequest = await this.dataSource.getRepository(WaitRequestEntity)
            .findOneBy({id: waitRequestId});
        if (
            waitRequest === null
            || waitRequest.type !== 'approval'
            || waitRequest.originKind !== 'workflow'
            || waitRequest.subjectKind !== grantSubject.kind
            || waitRequest.subjectKey !== grantSubject.key
            || waitRequest.subjectDigest
                !== dynamicWorkflowLaunchApprovalGrantSubjectDigest(subject)
            || waitRequest.workflowRunId !== subject.rootWorkflowRunId
            || waitRequest.rootWorkflowRunId !== subject.rootWorkflowRunId
            || waitRequest.workflowName !== subject.workflowName
            || waitRequest.workflowSource !== subject.source
            || waitRequest.executableDigest !== subject.graphDigest
            || waitRequest.inputDigest !== subject.inputDigest
            || waitRequest.capabilityDigest !== subject.launchCapabilityDigest
            || waitRequest.definitionRevision !== subject.definitionDigest
            || waitRequest.approvalLevel !== subject.requiredApproval
        ) {
            throw new WorkflowEngineExecutionError(
                'Dynamic workflow launch approval wait no longer matches its exact subject.',
                'workflow.dynamic_launch_approval_mismatch',
                'approval',
            );
        }
        if (
            (waitRequest.status !== 'active' && waitRequest.status !== 'resumed')
            || (waitRequest.status === 'resumed' && waitRequest.consumedAt !== null)
            || (waitRequest.expiresAt !== null && waitRequest.expiresAt <= now)
        ) {
            return this.finalizeFailure(
                acquired,
                snapshot,
                runtimeError(
                    'workflow.dynamic_launch_approval_denied',
                    'approval',
                    `Dynamic workflow launch approval is unavailable: approval_${waitRequest.status}.`,
                ),
            );
        }
        const suspendedAt = waitRequest.createdAt;
        const waitLimit = snapshot.runtimePolicy.dependencyWait.maxSuspendedMs;
        const deadlineAt = waitLimit === 0
            ? null
            : new Date(suspendedAt.getTime() + waitLimit);
        if (deadlineAt !== null && deadlineAt <= now) {
            return this.finalizeFailure(
                acquired,
                snapshot,
                runtimeError(
                    'workflow.dependency_wait_exhausted',
                    'timeout',
                    'Dynamic workflow launch approval wait exceeded its dependency limit.',
                ),
            );
        }
        const pendingPrompt = enrichWaitingPrompt(
            dynamicLaunchApprovalPendingPrompt(subject, waitRequestId),
            suspendedAt,
            deadlineAt,
        );
        const requestedWakeAt = new Date(
            now.getTime() + snapshot.runtimePolicy.dependencyWait.wakeIntervalMs,
        );
        const nextWakeAt = [deadlineAt, waitRequest.expiresAt]
            .filter((value): value is Date => value !== null)
            .reduce(
                (earliest, value) => value < earliest ? value : earliest,
                requestedWakeAt,
            );
        const envelope = WorkflowResultEnvelopeSchema.parse({
            runId: run.id,
            status: 'waiting',
            output: null,
            error: null,
            recovery: null,
            runtimeMetadata: runtimeMetadata(
                run.id,
                snapshot,
                acquired.lease.executionEpoch,
                run.createdAt,
                run.startedAt,
                null,
            ),
        }) as WorkflowResultEnvelope<WorkflowValue>;
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, acquired, ['running']);
            await stopActiveBudgetSession(manager, acquired, now);
            const result = await manager.getRepository(WorkflowRunEntity)
                .createQueryBuilder().update()
                .set({
                    status: 'waiting',
                    pendingPromptJson: stableJson(pendingPrompt),
                    resultEnvelopeJson: stableJson(envelope),
                    heartbeatAt: now,
                    lockExpiresAt: nextWakeAt,
                    resumeRequestedAt: null,
                })
                .where('id = :id', {id: acquired.run.id})
                .andWhere('executionEpoch = :executionEpoch', {
                    executionEpoch: acquired.lease.executionEpoch,
                })
                .andWhere('leaseToken = :leaseToken', {
                    leaseToken: acquired.lease.leaseToken,
                })
                .andWhere('status = :status', {status: 'running'})
                .execute();
            if (result.affected !== 1) {
                throw new WorkflowEngineFenceError(
                    `Workflow run "${acquired.run.id}" launch approval wait lost its fence.`,
                );
            }
        });
        acquired.run.status = 'waiting';
        acquired.run.pendingPromptJson = stableJson(pendingPrompt);

        if (
            subject.requiredApproval !== 'none'
            && this.approvals !== undefined
        ) {
            const recheck = await this.approvals.authorize({
                originKind: 'workflow',
                level: subject.requiredApproval,
                subject: dynamicWorkflowLaunchApprovalGrantSubject(subject),
                policy: this.effectiveApprovalPolicy(snapshot),
                requester: snapshot.approval.requester,
                approverConstraints: snapshot.approval.approverConstraints,
                display: dynamicLaunchApprovalDisplay(
                    subject,
                    snapshot.dynamicApproval,
                    snapshot.workflowDisplayName,
                    snapshot.graph.nodes,
                ),
                ...(snapshot.approval.deliveryReference === null
                    ? {}
                    : {deliveryReference: snapshot.approval.deliveryReference}),
                ...(deadlineAt === null ? {} : {expiresAt: deadlineAt}),
                workflowSource: subject.source,
            });
            const recheckGrantId = recheck.authorized
                ? recheck.grantId
                : recheck.waitRequestId;
            if (recheckGrantId !== waitRequestId) {
                throw new WorkflowEngineExecutionError(
                    'Dynamic workflow launch approval grant identity changed while waiting.',
                    'workflow.dynamic_launch_approval_mismatch',
                    'approval',
                );
            }
            if (recheck.authorized || recheck.terminal === true) {
                await this.dataSource.getRepository(WorkflowRunEntity)
                    .createQueryBuilder().update()
                    .set({resumeRequestedAt: now, lockExpiresAt: now})
                    .where('id = :id', {id: acquired.run.id})
                    .andWhere('executionEpoch = :executionEpoch', {
                        executionEpoch: acquired.lease.executionEpoch,
                    })
                    .andWhere('leaseToken = :leaseToken', {
                        leaseToken: acquired.lease.leaseToken,
                    })
                    .andWhere('status = :status', {status: 'waiting'})
                    .execute();
            }
        }
        return envelope;
    }

    stopActiveExecutions(): void {
        for (const [runId, abort] of this.activeExecutions) {
            abort.abort(new WorkflowEngineFenceError(
                `Workflow worker stopped while run "${runId}" was active.`,
            ));
        }
    }

    private async tryResolveDeclaredPartial(
        context: RuntimeContext,
    ): Promise<WorkflowValue | null> {
        const partial = context.snapshot.graph.partialOutcome;
        if (
            context.snapshot.runtimePolicy.exhaustion !== 'partial_if_supported'
            || partial === null
        ) {
            return null;
        }
        try {
            const definition = requiredDefinition(
                context.snapshot,
                context.snapshot.graph.name,
            );
            const storedInputs = parseWorkflowValue(
                context.acquired.run.inputsJson,
                'workflow run inputs',
            );
            const inputs = await this.normalizeContractValue(
                context,
                definition.graph.inputSchema,
                definition,
                storedInputs,
                `Workflow "${definition.name}" inputs`,
                'workflow.input_validation_failed',
            );
            const callerContext = parseRecord(
                context.acquired.run.callerContextJson,
                'workflow caller context',
            );
            const completed = await this.loadCompletedSteps(
                context.acquired.run.id,
                definition.name,
                definition.graph,
                context,
            );
            await this.loadForEachCheckpoints(
                context.acquired.run.id,
                definition.name,
                definition.graph,
                context,
                completed,
            );
            let selected: unknown;
            try {
                selected = await resolveWorkflowReturnsAsync(
                    definition.graph.returns,
                    buildExpressionScope(
                        {
                            inputs,
                            context: callerContext,
                            run: workflowRunExpressionContext(context.acquired.run),
                        },
                        completed,
                    ),
                    (source, scope) => evaluateWorkflowExpressionAsync(source, scope, undefined, {
                        signal: context.signal,
                    }),
                    `Workflow "${definition.name}" partial returns select`,
                );
            } catch (error) {
                throwWorkflowValueSelectRuntimeError(error);
            }
            const output = requireWorkflowValue(
                selected,
                `Workflow "${definition.name}" partial output`,
            );
            const validated = await this.normalizeContractValue(
                context,
                definition.graph.outputSchema,
                definition,
                output,
                `Workflow "${definition.name}" partial output`,
                'workflow.output_validation_failed',
            );
            if (
                stableJson(readSimpleJsonPath(validated, partial.discriminatorPath))
                !== stableJson(partial.literal)
            ) {
                return null;
            }
            if (
                !Array.isArray(readSimpleJsonPath(validated, partial.completedItemIdsPath))
                || !Array.isArray(readSimpleJsonPath(validated, partial.missingItemIdsPath))
            ) {
                return null;
            }
            return validated;
        } catch {
            return null;
        }
    }

    async renewLease(acquired: AcquiredRun, policy: WorkflowRuntimePolicy): Promise<Date> {
        const now = new Date();
        const leaseExpiresAt = new Date(now.getTime() + policy.dependencyWait.leaseTtlMs);
        const result = await this.dataSource.getRepository(WorkflowRunEntity)
            .createQueryBuilder().update()
            .set({heartbeatAt: now, lockExpiresAt: leaseExpiresAt})
            .where('id = :id', {id: acquired.run.id})
            .andWhere('executionEpoch = :executionEpoch', {
                executionEpoch: acquired.lease.executionEpoch,
            })
            .andWhere('leaseToken = :leaseToken', {
                leaseToken: acquired.lease.leaseToken,
            })
            .andWhere('status IN (:...statuses)', {
                statuses: ['running', 'waiting', 'cancelling'],
            })
            .execute();
        if (result.affected !== 1) {
            throw new WorkflowEngineFenceError(
                `Workflow run "${acquired.run.id}" lease is stale.`,
            );
        }
        acquired.lease.leaseExpiresAt = leaseExpiresAt;
        return leaseExpiresAt;
    }

    async wakeResumableWaits(now = new Date()): Promise<number> {
        await this.questions?.expireDue(now);
        const result = await this.dataSource.getRepository(WorkflowRunEntity)
            .createQueryBuilder().update()
            .set({resumeRequestedAt: now, lockExpiresAt: now})
            .where(`status = 'waiting'`)
            .andWhere('resumeRequestedAt IS NULL')
            .andWhere(
                `("lockExpiresAt" <= :now OR EXISTS (
                    SELECT 1 FROM "workflow_question_sets" AS "questionSet"
                    WHERE "questionSet"."workflowRunId" = "workflow_runs"."id"
                      AND "questionSet"."status" IN ('answered', 'expired', 'cancelled', 'superseded')
                ))`,
                {now},
            )
            .execute();
        return result.affected ?? 0;
    }

    private async executeDefinition(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        scope: ExecutionScope,
        context: RuntimeContext,
    ): Promise<WorkflowValue> {
        const graph = definition.graph;
        const completed = await this.loadCompletedSteps(
            context.acquired.run.id,
            stateScope,
            graph,
            context,
        );
        const controlSources = branchControlSources(graph);
        const remaining = new Map(graph.nodes.map((node) => [node.id, node]));
        for (const stepId of completed.keys()) remaining.delete(stepId);

        while (remaining.size > 0) {
            context.budget.assertWallClock();
            await this.assertActiveLease(context.acquired);
            const ready = [...remaining.values()]
                .filter((node) => node.dependencies.every((dependency) => completed.has(dependency)))
                .filter((node) => {
                    const branchIds = controlSources.get(node.id) ?? [];
                    return branchIds.every((branchId) => completed.has(branchId));
                })
                .sort((left, right) => left.ordinal - right.ordinal);
            if (ready.length === 0) {
                throw new WorkflowEngineExecutionError(
                    `Workflow "${definition.name}" has no executable step while unfinished steps remain.`,
                    'workflow.graph_deadlock',
                    'validation',
                );
            }
            const skipped = ready.filter((node) =>
                shouldSkipBranchTarget(node.id, controlSources, completed)
            );
            if (skipped.length > 0) {
                for (const node of skipped) {
                    const attempt = await this.startAttempt(
                        context,
                        stateScope,
                        definition.name,
                        node,
                        EMPTY_USAGE,
                        null,
                    );
                    const value: StepValue = {
                        output: null,
                        sessionRef: null,
                        selectedTargetStepId: 'branch' in node.definition
                            ? INACTIVE_BRANCH_TARGET
                            : null,
                    };
                    const completedValue = await this.completeAttempt(
                        context,
                        attempt,
                        value,
                        node,
                        {skipped: true},
                    );
                    completed.set(node.id, completedValue);
                    remaining.delete(node.id);
                }
                continue;
            }

            const configuredParallelism = context.snapshot.runtimePolicy.limits.parallelSteps;
            const parallelLimit = configuredParallelism === 0
                ? ready.length
                : Math.min(ready.length, configuredParallelism);
            const candidateBatch = ready.slice(0, parallelLimit);
            const batch = candidateBatch.some((node) =>
                nodeMaySuspend(node, context.definitions)
            )
                ? [ready[0]]
                : candidateBatch;
            if (batch.length === 1) {
                const node = batch[0];
                const value = await this.executeNodeWithRetries(
                    definition,
                    stateScope,
                    node,
                    scope,
                    completed,
                    context,
                );
                completed.set(node.id, value);
                remaining.delete(node.id);
                continue;
            }

            const batchAbort = new AbortController();
            const forwardAbort = () => { batchAbort.abort(context.signal.reason); };
            if (context.signal.aborted) forwardAbort();
            else context.signal.addEventListener('abort', forwardAbort, {once: true});
            const batchContext: RuntimeContext = {
                ...context,
                signal: batchAbort.signal,
            };
            const outcomes = await Promise.allSettled(batch.map(async (node) => {
                try {
                    const value = await this.executeNodeWithRetries(
                        definition,
                        stateScope,
                        node,
                        scope,
                        completed,
                        batchContext,
                    );
                    return {node, value};
                } catch (error) {
                    if (!batchAbort.signal.aborted) batchAbort.abort(error);
                    throw error;
                }
            }));
            context.signal.removeEventListener('abort', forwardAbort);
            const failure = outcomes.find(
                (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected',
            );
            if (failure !== undefined) throw failure.reason;
            for (const outcome of outcomes) {
                if (outcome.status !== 'fulfilled') continue;
                completed.set(outcome.value.node.id, outcome.value.value);
                remaining.delete(outcome.value.node.id);
            }
        }

        const expressionScope = buildExpressionScope(scope, completed);
        let result: unknown;
        try {
            result = await this.withDeadline(context, (signal) => resolveWorkflowReturnsAsync(
                graph.returns,
                expressionScope,
                (source, scope) => evaluateWorkflowExpressionAsync(source, scope, undefined, {signal}),
                `Workflow "${definition.name}" returns select`,
            ));
        } catch (error) {
            throwWorkflowValueSelectRuntimeError(error);
        }
        return requireWorkflowValue(
            result,
            `Workflow "${definition.name}" returns`,
        );
    }

    private async executeNodeWithRetries(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        scope: ExecutionScope,
        completed: ReadonlyMap<string, StepValue>,
        context: RuntimeContext,
    ): Promise<StepValue> {
        // An agent step reads its retry budget from the agent snapshot, and launch
        // admission only snapshots agents for steps it did not prune. A step whose
        // `when` resolved to false against the launch inputs still reaches this
        // point and is skipped by the guard inside the loop below, so resolving the
        // budget eagerly would demand a snapshot that deliberately does not exist.
        let resolvedRetryLimit: number | null | undefined;
        const retryLimit = (): number | null => {
            if (resolvedRetryLimit === undefined) {
                resolvedRetryLimit = node.kind === 'agent'
                    ? agentRetryLimit(definition, node, context.snapshot)
                    : node.kind === 'tool' && node.toolDescriptor?.effect === 'read'
                        ? context.snapshot.runtimePolicy.retry.readOnlyRetries
                        : 0;
            }
            return resolvedRetryLimit;
        };
        const durableRetryState = node.kind === 'agent'
            || (node.kind === 'tool' && node.toolDescriptor?.effect === 'read')
            ? await this.readDurableRetryState(
                context.acquired.run.id,
                stateScope,
                node.id,
            )
            : {
                consumedAttempts: 0,
                latestAttemptStatus: null,
                latestFailure: null,
            };
        let retryIndex = durableRetryState.consumedAttempts;
        if (durableRetryState.latestFailure?.disposition === 'terminal') {
            throw executionErrorFromRuntimeFailure(
                durableRetryState.latestFailure.failure,
            );
        }
        if (
            durableRetryState.latestFailure === null
            && durableRetryState.latestAttemptStatus !== null
        ) {
            if (node.kind === 'agent') {
                throw new WorkflowEngineRecoverySignal(
                    `Agent step "${node.id}" has an unfinished durable attempt; its `
                    + 'continuation outcome is uncertain.',
                    node.id,
                    null,
                    null,
                );
            }
            throw new WorkflowEngineExecutionError(
                `Step "${node.id}" has an unfinished durable attempt without retry disposition.`,
                'workflow.step_retry_state_missing',
                'recovery',
                node.id,
            );
        }
        if (retryIndex > 0) {
            const consumedLimit = retryLimit();
            if (consumedLimit !== null && retryIndex > consumedLimit) {
                throw stepRetriesExhausted(node.id, durableRetryState.latestFailure?.failure);
            }
        }
        if (durableRetryState.latestFailure?.retryNotBefore !== null
            && durableRetryState.latestFailure?.retryNotBefore !== undefined) {
            await delayUntil(
                durableRetryState.latestFailure.retryNotBefore,
                context.signal,
            );
        }
        for (;;) {
            const usage = EMPTY_USAGE;
            const reservationKey = `${stateScope}:${node.id}:attempt:${retryIndex}`;
            const newlyReserved = context.budget.reserve(usage, reservationKey);
            const attempt = await this.startAttempt(
                context,
                stateScope,
                definition.name,
                node,
                newlyReserved ? usage : EMPTY_USAGE,
                newlyReserved ? reservationKey : null,
            );
            try {
                const expressionScope = buildExpressionScope(scope, completed);
                const evaluateExpression = this.createAttemptExpressionEvaluator(
                    definition,
                    stateScope,
                    node,
                    attempt,
                    context,
                );
                if (!await shouldExecuteStepAsync(
                    node.definition,
                    expressionScope,
                    evaluateExpression,
                )) {
                    const skipped: StepValue = {
                        output: null,
                        sessionRef: null,
                        selectedTargetStepId: null,
                    };
                    return await this.completeAttempt(
                        context,
                        attempt,
                        skipped,
                        node,
                        {skipped: true},
                    );
                }
                await assertWorkflowAssertions(
                    node.definition.assert ?? [],
                    expressionScope,
                    evaluateExpression,
                    definition.name,
                    node.id,
                );
                if (!isRuntimeStepAdmitted(context.snapshot, definition.name, node.id)) {
                    throw new WorkflowEngineExecutionError(
                        `Step "${definition.name}.${node.id}" is pruned by the immutable `
                        + 'reachability attestation.',
                        'workflow.step_reachability_violation',
                        'validation',
                        node.id,
                    );
                }
                let preparedInput: PreparedStepInput;
                try {
                    preparedInput = await this.prepareStepInput(
                        definition,
                        node,
                        expressionScope,
                        context,
                        evaluateExpression,
                    );
                } catch (error) {
                    throwWorkflowValueSelectRuntimeError(error, node.id);
                }
                await this.persistAttemptInput(
                    context,
                    attempt,
                    node,
                    preparedStepAggregateValue(preparedInput),
                );
                await this.reserveAggregateUsage(
                    definition,
                    stateScope,
                    node,
                    attempt,
                    context,
                    `${reservationKey}:input`,
                    {
                        inputBytes: canonicalBytes(
                            preparedStepAggregateValue(preparedInput),
                        ),
                    },
                );
                const output = await this.executeStep(
                    definition,
                    stateScope,
                    node,
                    attempt,
                    scope,
                    completed,
                    context,
                    preparedInput,
                    evaluateExpression,
                );
                await this.reserveAggregateUsage(
                    definition,
                    stateScope,
                    node,
                    attempt,
                    context,
                    `${reservationKey}:output`,
                    {outputBytes: canonicalBytes(output.output)},
                );
                return await this.completeAttempt(context, attempt, output, node);
            } catch (caught) {
                const error = this.normalizeStepExecutionError(caught, node.id);
                if (
                    error instanceof WorkflowEngineWaitSignal
                    || error instanceof WorkflowEngineRecoverySignal
                    || error instanceof WorkflowEngineCancellationSignal
                    || error instanceof WorkflowEngineFenceError
                ) {
                    if (error instanceof WorkflowEngineWaitSignal) {
                        const subjectDigest = await this.waitAttempt(
                            context,
                            attempt,
                            error.prompt,
                            node.id,
                        );
                        error.bindAttempt(attempt.id, stateScope, subjectDigest);
                    }
                    throw error;
                }
                const retryable = isRetryableStepError(node, error);
                const failure = runtimeFailureFromStepError(error, node.id);
                const attemptLimit = retryLimit();
                const canRetry = retryable
                    && (attemptLimit === null || retryIndex < attemptLimit);
                if (!canRetry && canHandleStepFailure(node, error)) {
                    const handled: StepValue = {
                        output: null,
                        sessionRef: null,
                        selectedTargetStepId: null,
                        failure,
                    };
                    return await this.completeAttempt(context, attempt, handled, node);
                }
                const retryNotBefore = canRetry
                    ? new Date(
                        Date.now() + retryDelay(
                            context.snapshot.runtimePolicy,
                            retryIndex + 1,
                        ),
                    ).toISOString()
                    : null;
                await this.failAttempt(
                    context,
                    attempt,
                    failure,
                    node.id,
                    {
                        disposition: retryable ? 'retryable' : 'terminal',
                        failure,
                        retryNotBefore,
                    },
                );
                if (
                    error instanceof WorkflowEngineExecutionError
                    && (
                        error.category === 'budget'
                        || error.category === 'timeout'
                        || error.category === 'approval'
                        || error.category === 'recovery'
                        || error.category === 'cancelled'
                    )
                ) {
                    throw error;
                }
                if (!retryable) throw executionErrorFromRuntimeFailure(failure);
                if (attemptLimit !== null && retryIndex >= attemptLimit) {
                    throw stepRetriesExhausted(node.id, failure);
                }
                retryIndex++;
                if (retryNotBefore !== null) {
                    await delayUntil(retryNotBefore, context.signal);
                }
            }
        }
    }

    private normalizeStepExecutionError(error: unknown, stepId: string): unknown {
        if (error instanceof ContinuationOutcomeUncertainError) {
            return new WorkflowEngineRecoverySignal(
                error.message,
                stepId,
                null,
                null,
            );
        }
        if (error instanceof WorkflowDurableActionOutcomeError) {
            if (error.outcome.status === 'waiting_approval') {
                return new WorkflowEngineWaitSignal(stepId, {
                    kind: 'package_action_approval',
                    actionSetId: error.outcome.actionSetId,
                    waitRequestId: error.outcome.waitRequestId,
                });
            }
            if (error.outcome.status === 'waiting_execution') {
                return new WorkflowEngineWaitSignal(stepId, {
                    kind: 'package_action_pending',
                    actionSetId: error.outcome.actionSetId,
                    pollAfterMs: error.outcome.pollAfterMs,
                });
            }
            return new WorkflowEngineRecoverySignal(
                error.message,
                stepId,
                error.outcome.actionId,
                error.outcome.authoritativeLookup,
            );
        }
        if (!(error instanceof WorkflowEngineBudgetFenceError)) return error;
        if (error.reason === 'execution_fence') {
            return new WorkflowEngineFenceError(error.message);
        }
        if (error.reason === 'budget_exhausted') {
            return new WorkflowEngineExecutionError(
                error.message,
                'workflow.budget_exhausted',
                'budget',
                stepId,
            );
        }
        return new WorkflowEngineExecutionError(
            error.message,
            'workflow.budget_state_invalid',
            'recovery',
            stepId,
        );
    }

    private async readDurableRetryState(
        runId: string,
        stateScope: string,
        stepId: string,
    ): Promise<{
        consumedAttempts: number;
        latestAttemptStatus: 'started' | 'failed' | null;
        latestFailure: StoredStepMetadata['retryFailure'] | null;
    }> {
        const query = this.dataSource.getRepository(WorkflowStepStateEntity)
            .createQueryBuilder('step')
            .where('step.workflowRunId = :runId', {runId})
            .andWhere('step.workflowName = :stateScope', {stateScope})
            .andWhere('step.stepId = :stepId', {stepId})
            .andWhere('step.status IN (:...statuses)', {statuses: ['started', 'failed']});
        const [consumedAttempts, latest] = await Promise.all([
            query.clone().getCount(),
            query.clone().orderBy('step.attempt', 'DESC').addOrderBy('step.id', 'DESC')
                .getOne(),
        ]);
        return {
            consumedAttempts,
            latestAttemptStatus: latest?.status === 'started'
                || latest?.status === 'failed'
                ? latest.status
                : null,
            latestFailure: latest?.status === 'failed'
                ? parseStepMetadata(latest.metadataJson).retryFailure ?? null
                : null,
        };
    }

    private async reserveDynamicUsage(
        definition: RuntimeExecutableDefinition,
        context: RuntimeContext,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        usage: AttemptUsage,
        reservationKey: string,
    ): Promise<void> {
        const newlyReserved = context.budget.reserveOnce(usage, reservationKey);
        await this.reserveAggregateUsage(
            definition,
            stateScope,
            node,
            attempt,
            context,
            reservationKey,
            {
                toolCalls: usage.toolCalls,
                selectedItems: usage.selectedItems,
                loopIterations: usage.loopIterations,
            },
        );
        if (!newlyReserved) return;
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, context.acquired, ['running']);
            const repository = manager.getRepository(WorkflowStepStateEntity);
            const row = await repository.findOne({
                where: {
                    workflowRunId: context.acquired.run.id,
                    workflowName: stateScope,
                    stepId: node.id,
                    status: 'started',
                },
                order: {attempt: 'DESC', id: 'DESC'},
            });
            if (row === null) {
                throw new WorkflowEngineFenceError(
                    `Step "${node.id}" has no active attempt for its budget reservation.`,
                );
            }
            const metadata = parseStepMetadata(row.metadataJson);
            const existingReservation = metadata.reservations.find(
                ({key}) => key === reservationKey,
            );
            if (existingReservation !== undefined) {
                if (stableJson(existingReservation.usage) !== stableJson(usage)) {
                    throw new WorkflowEngineExecutionError(
                        `Workflow budget reservation "${reservationKey}" has conflicting usage.`,
                        'workflow.budget_reservation_conflict',
                        'recovery',
                        node.id,
                    );
                }
                return;
            }
            const result = await repository.update(
                {
                    id: row.id,
                    status: 'started',
                    executionEpoch: context.acquired.lease.executionEpoch,
                    leaseToken: context.acquired.lease.leaseToken,
                },
                {
                    metadataJson: stableJson({
                        ...metadata,
                        reservations: [
                            ...metadata.reservations,
                            {key: reservationKey, usage},
                        ],
                        usage: addUsage(metadata.usage, usage),
                    }),
                },
            );
            if (result.affected !== 1) {
                throw new WorkflowEngineFenceError(
                    `Step "${node.id}" dynamic budget reservation lost its fence.`,
                );
            }
        });
    }

    private async persistForEachCheckpoint(
        context: RuntimeContext,
        attempt: Attempt,
        node: CompiledWorkflowNode,
        child: RuntimeExecutableDefinition,
        items: readonly {key: string; index: number}[],
        completed: readonly {key: string; index: number; output: WorkflowValue}[],
    ): Promise<void> {
        const knownItems = new Map(items.map((item) => [item.key, item]));
        if (knownItems.size !== items.length) {
            throw new WorkflowEngineExecutionError(
                `forEach step "${node.id}" checkpoint has duplicate item keys.`,
                'workflow.foreach_checkpoint_invalid',
                'recovery',
                node.id,
            );
        }
        const completedByKey = new Map<string, {
            key: string;
            index: number;
            completionOrdinal: number;
            output: WorkflowValue;
        }>();
        for (const [completionOrdinal, entry] of completed.entries()) {
            const item = knownItems.get(entry.key);
            if (item === undefined || item.index !== entry.index || completedByKey.has(entry.key)) {
                throw new WorkflowEngineExecutionError(
                    `forEach step "${node.id}" checkpoint does not match selected items.`,
                    'workflow.foreach_checkpoint_invalid',
                    'recovery',
                    node.id,
                );
            }
            completedByKey.set(entry.key, {
                key: entry.key,
                index: entry.index,
                completionOrdinal,
                output: await this.normalizeContractValue(
                    context,
                    child.graph.outputSchema,
                    child,
                    entry.output,
                    `forEach step "${node.id}" child output`,
                    'workflow.output_validation_failed',
                    node.id,
                ),
            });
        }
        const checkpoint = StoredForEachCheckpointSchema.parse({
            completed: [...completedByKey.values()]
                .sort((left, right) => left.index - right.index),
            missing: items
                .filter((item) => !completedByKey.has(item.key))
                .map(({key, index}) => ({key, index})),
        });
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, context.acquired, ['running']);
            const repository = manager.getRepository(WorkflowStepStateEntity);
            const row = await repository.findOneBy({id: attempt.id});
            if (row === null) {
                throw new WorkflowEngineFenceError(`Step attempt ${attempt.id} is missing.`);
            }
            const metadata = parseStepMetadata(row.metadataJson);
            const result = await repository.createQueryBuilder().update()
                .set({metadataJson: stableJson({...metadata, forEachCheckpoint: checkpoint})})
                .where('id = :id', {id: attempt.id})
                .andWhere('status = :status', {status: 'started'})
                .andWhere('executionEpoch = :executionEpoch', {
                    executionEpoch: context.acquired.lease.executionEpoch,
                })
                .andWhere('leaseToken = :leaseToken', {
                    leaseToken: context.acquired.lease.leaseToken,
                })
                .execute();
            if (result.affected !== 1) {
                throw new WorkflowEngineFenceError(
                    `forEach step "${node.id}" checkpoint was rejected by its execution fence.`,
                );
            }
        });
    }

    private async reserveAggregateUsage(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        context: RuntimeContext,
        reservationKey: string,
        usage: {
            toolCalls?: number;
            selectedItems?: number;
            loopIterations?: number;
            inputBytes?: number;
            outputBytes?: number;
        },
    ): Promise<void> {
        try {
            await this.budgetHooks.reserveAggregateUsage(
                this.budgetFence(definition, stateScope, node, attempt, context),
                {
                    reservationKey: stableSha256({
                        kind: 'workflow.aggregate_usage',
                        reservationKey,
                    }),
                    ...usage,
                },
            );
        } catch (error) {
            if (!(error instanceof WorkflowEngineBudgetFenceError)) throw error;
            if (/stale or fenced/iu.test(error.message)) {
                throw new WorkflowEngineFenceError(error.message);
            }
            if (/budget is exhausted/iu.test(error.message)) {
                throw new WorkflowEngineExecutionError(
                    error.message,
                    'workflow.aggregate_budget_exhausted',
                    'budget',
                    node.id,
                );
            }
            throw new WorkflowEngineExecutionError(
                error.message,
                'workflow.aggregate_budget_state_invalid',
                'recovery',
                node.id,
            );
        }
    }

    private createAttemptExpressionEvaluator(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        _attempt: Attempt,
        context: RuntimeContext,
    ): AsyncWorkflowExpressionEvaluator {
        return async (source, scope) => {
            const program = requiredExpressionProgram(definition.graph, source, node.id);
            return this.withDeadline(context, (signal) => evaluateWorkflowExpressionAsync(
                source,
                scope,
                {
                    graphDigest: definition.graphDigest,
                    expressionDigest: program.bodyDigest,
                    zodEnvironmentDigest: program.zodEnvironmentDigest,
                    jsRuntimeVersion: program.jsRuntimeVersion,
                },
                {signal},
            ));
        };
    }

    private async prepareStepInput(
        definition: RuntimeExecutableDefinition,
        node: CompiledWorkflowNode,
        expressionScope: WorkflowExpressionScope,
        context: RuntimeContext,
        evaluateExpression: AsyncWorkflowExpressionEvaluator,
    ): Promise<PreparedStepInput> {
        const step = node.definition;
        if ('code' in step) {
            return {
                kind: 'code',
                data: await buildWorkflowStepInputAsync(
                    {with: step.with}, expressionScope, undefined, evaluateExpression,
                ),
            };
        }
        if ('tool' in step) {
            return {
                kind: 'tool',
                data: await buildWorkflowStepInputAsync(
                    {with: step.with},
                    expressionScope,
                    undefined,
                    evaluateExpression,
                ),
            };
        }
        if ('agent' in step) {
            return {
                kind: 'agent',
                data: await buildWorkflowStepInputAsync(
                    {with: step.with},
                    expressionScope,
                    undefined,
                    evaluateExpression,
                ),
            };
        }
        if ('workflow' in step) {
            const child = requiredDefinition(context.snapshot, step.workflow);
            return {
                kind: 'workflow',
                data: await buildWorkflowStepInputAsync(
                    {with: step.with},
                    expressionScope,
                    requiredContract(context, child.graph.inputSchema, child),
                    evaluateExpression,
                ),
            };
        }
        if ('branch' in step) {
            const value = await evaluateExpression(step.branch.value, expressionScope);
            if (
                !isWorkflowBranchValueAllowed(step.branch.allowedValues, value)
            ) {
                throw new WorkflowEngineExecutionError(
                    `Branch step "${node.id}" received a value outside allowedValues.`,
                    'workflow.branch_value_unknown',
                    'validation',
                    node.id,
                );
            }
            const match = step.branch.cases.find((candidate) =>
                stableJson(candidate.value) === stableJson(value)
            );
            const target = match?.target ?? step.branch.default;
            if (target === undefined || 'step' in target) return {kind: 'branch', value};
            const child = requiredDefinition(context.snapshot, target.workflow);
            return {
                kind: 'branch',
                value,
                childInput: await buildWorkflowStepInputAsync(
                    {with: target.with},
                    expressionScope,
                    requiredContract(context, child.graph.inputSchema, child),
                    evaluateExpression,
                ),
            };
        }
        if ('forEach' in step) {
            return {
                kind: 'forEach',
                items: await evaluateExpression(step.forEach.items, expressionScope),
            };
        }
        if ('repeat' in step) {
            return {
                kind: 'repeat',
                initial: await resolveWorkflowValueAsync(
                    step.repeat.initial,
                    expressionScope,
                    evaluateExpression,
                ),
            };
        }
        if ('questionSet' in step) {
            return {
                kind: 'questionSet',
                enabled: true,
                idempotencyKey: await resolveWorkflowValueAsync(
                    step.questionSet.idempotencyKey,
                    expressionScope,
                    evaluateExpression,
                ),
                questions: await resolveWorkflowValueAsync(
                    step.questionSet.questions,
                    expressionScope,
                    evaluateExpression,
                ),
            };
        }
        if ('value' in step || 'select' in step) {
            let value: unknown;
            try {
                value = 'select' in step
                    ? await resolveWorkflowValueSelectAsync(
                        step.select,
                        expressionScope,
                        evaluateExpression,
                        `Value step "${node.id}" select`,
                    )
                    : await resolveWorkflowValueAsync(
                        step.value,
                        expressionScope,
                        evaluateExpression,
                    );
            } catch (error) {
                throwWorkflowValueSelectRuntimeError(error, node.id);
            }
            return {
                kind: 'value',
                value,
            };
        }
        throw unsupportedStep(node, `unknown step definition in "${definition.name}"`);
    }

    private async executeStep(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        scope: ExecutionScope,
        completed: ReadonlyMap<string, StepValue>,
        context: RuntimeContext,
        preparedInput: PreparedStepInput,
        evaluateExpression: AsyncWorkflowExpressionEvaluator,
    ): Promise<StepValue> {
        const expressionScope = buildExpressionScope(scope, completed);
        const step = node.definition;
        if (node.kind === 'tool') {
            if (preparedInput.kind !== 'tool') throw preparedStepMismatch(node);
            const toolDescriptor = node.toolDescriptor;
            if (toolDescriptor === undefined) {
                throw unsupportedStep(node, 'Tool descriptor is unavailable');
            }
            const data = preparedInput.data;
            context.budget.assertContext(data, `Step "${node.id}" input`);
            if (toolDescriptor.effect === 'read') {
                const toolAdapter = this.toolAdapter;
                if (toolAdapter === undefined) {
                    throw unsupportedStep(node, 'workflow Tool adapter is unavailable');
                }
                await this.reserveDynamicUsage(
                    definition,
                    context,
                    stateScope,
                    node,
                    attempt,
                    {...EMPTY_USAGE, toolCalls: 1},
                    `${stateScope}:${node.id}:attempt:${attempt.attempt}:tool:${toolDescriptor.toolId}`,
                );
                const output = await this.withDeadline(context, (signal) =>
                    toolAdapter.execute({
                        ...this.adapterContext(definition, node, context, signal),
                        stepAttemptId: attempt.id,
                        toolName: toolDescriptor.toolId,
                        data,
                        descriptor: toolDescriptor,
                    })
                );
                const outputSchema = 'tool' in step ? step.outputSchema : undefined;
                return {
                    output: await this.validateStepOutput(
                        output,
                        outputSchema,
                        definition,
                        context,
                    ),
                    sessionRef: null,
                    selectedTargetStepId: null,
                };
            }
            return this.executeMutationTool(
                definition,
                stateScope,
                node,
                attempt,
                context,
                data,
            );
        }
        if ('code' in step) {
            if (preparedInput.kind !== 'code') throw preparedStepMismatch(node);
            context.budget.assertContext(preparedInput.data, `Step "${node.id}" input`);
            const program = definition.graph.codePrograms.find((candidate) => candidate.stepId === node.id);
            if (program === undefined || program.bodyDigest !== stableSha256(step.code)) {
                throw unsupportedStep(node, 'JavaScript program identity is unavailable or changed');
            }
            const output = await this.withDeadline(context, (signal) =>
                evaluateWorkflowCodeAsync(step.code, preparedInput.data, {signal}),
            );
            return {
                output: await this.validateStepOutput(output, step.outputSchema, definition, context),
                sessionRef: null,
                selectedTargetStepId: null,
            };
        }
        if ('value' in step || 'select' in step) {
            if (preparedInput.kind !== 'value') throw preparedStepMismatch(node);
            const output = requireWorkflowValue(
                preparedInput.value,
                `Step "${node.id}" output`,
            );
            return {
                output: await this.validateStepOutput(output, step.outputSchema, definition, context),
                sessionRef: null,
                selectedTargetStepId: null,
            };
        }
        if ('agent' in step) {
            if (preparedInput.kind !== 'agent') throw preparedStepMismatch(node);
            return this.executeAgentStep(
                definition,
                stateScope,
                node,
                attempt,
                step,
                expressionScope,
                context,
                preparedInput.data,
                evaluateExpression,
            );
        }
        if ('workflow' in step) {
            if (preparedInput.kind !== 'workflow') throw preparedStepMismatch(node);
            const child = requiredDefinition(context.snapshot, step.workflow);
            return this.executeChild(
                definition,
                stateScope,
                node,
                attempt,
                child,
                step.execution,
                null,
                preparedInput.data,
                scope,
                context,
            );
        }
        if ('branch' in step) {
            if (preparedInput.kind !== 'branch') throw preparedStepMismatch(node);
            return this.executeBranch(
                definition,
                stateScope,
                node,
                attempt,
                step,
                scope,
                context,
                preparedInput,
            );
        }
        if ('forEach' in step) {
            if (preparedInput.kind !== 'forEach') throw preparedStepMismatch(node);
            return this.executeForEach(
                definition,
                stateScope,
                node,
                attempt,
                step.forEach,
                expressionScope,
                scope,
                context,
                preparedInput.items,
                evaluateExpression,
            );
        }
        if ('repeat' in step) {
            if (preparedInput.kind !== 'repeat') throw preparedStepMismatch(node);
            return this.executeRepeat(
                definition,
                stateScope,
                node,
                attempt,
                step.repeat,
                expressionScope,
                scope,
                context,
                preparedInput.initial,
                evaluateExpression,
            );
        }
        if ('questionSet' in step) {
            if (preparedInput.kind !== 'questionSet') throw preparedStepMismatch(node);
            return this.executeQuestionSet(
                definition,
                stateScope,
                node,
                step.questionSet,
                context,
                preparedInput,
            );
        }
        throw unsupportedStep(node, 'unknown step definition');
    }

    private async executeMutationTool(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        context: RuntimeContext,
        request: Record<string, unknown>,
    ): Promise<StepValue> {
        const toolDescriptor = node.toolDescriptor;
        if (toolDescriptor?.effect !== 'mutation') {
            throw unsupportedStep(node, 'mutation Tool descriptor is unavailable');
        }
        requiredMutationToolConfig(node);
        const canonicalRequest = await this.parseExactValue(
            context,
            toolDescriptor.input,
            request,
            `Mutation Tool step "${node.id}" input`,
            'workflow.tool_input_invalid',
            node.id,
        );
        if (!isRecord(canonicalRequest)) {
            throw new WorkflowEngineExecutionError(
                `Mutation Tool step "${node.id}" input must be an object.`,
                'workflow.tool_input_invalid',
                'validation',
                node.id,
            );
        }
        await this.reserveDynamicUsage(
            definition,
            context,
            stateScope,
            node,
            attempt,
            {...EMPTY_USAGE, toolCalls: 1},
            `${stateScope}:${node.id}:attempt:${attempt.attempt}:tool:${toolDescriptor.toolId}`,
        );
        return this.executeActionSet(
            definition,
            stateScope,
            node,
            attempt,
            synthesizedMutationToolActionSet(node, toolDescriptor),
            context,
            {
                enabled: true,
                ownerKey: `tool:${definition.name}:${node.id}:${stableSha256(stateScope)}`,
                actions: [{request: canonicalRequest, guards: []}],
            },
        );
    }

    private async executeAgentStep(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        step: Extract<WorkflowStep, {agent: string}>,
        expressionScope: Readonly<Record<string, unknown>>,
        context: RuntimeContext,
        preparedData?: Record<string, unknown>,
        evaluateExpression: AsyncWorkflowExpressionEvaluator = (source, scope) =>
            this.withDeadline(context, (signal) => evaluateWorkflowExpressionAsync(
                source, scope, undefined, {signal},
            )),
    ): Promise<StepValue> {
        if (this.agentAdapter === undefined) {
            throw unsupportedStep(node, 'agent adapter is unavailable');
        }
        const data = preparedData ?? await buildWorkflowStepInputAsync(
            step,
            expressionScope,
            undefined,
            evaluateExpression,
        );
        context.budget.assertContext(data, `Step "${node.id}" input`);
        const modelDecision = requiredModelDecision(
            context.snapshot,
            definition.name,
            node.id,
        );
        const outputSchema = requiredContract(context, step.outputSchema, definition);
        const agentSnapshot = requiredAgentSnapshot(
            context.snapshot,
            definition.name,
            step.agent,
        );
        const agentConfig = AgentConfigSchema.parse(agentSnapshot.config);
        const agentLimits = agentConfig.runtime.limits;
        if (
            agentLimits?.maxInputBytes !== undefined
            && canonicalBytes(data) > agentLimits.maxInputBytes
        ) {
            throw new WorkflowEngineExecutionError(
                `Agent step "${node.id}" input exceeds its immutable maxInputBytes limit.`,
                'workflow.agent_input_limit_exhausted',
                'budget',
                node.id,
            );
        }
        return this.withDeadline(context, async (signal) => {
            const budgetFence = this.budgetFence(
                definition,
                stateScope,
                node,
                attempt,
                context,
            );
            const sessionSubjectDigest = await this.resolveAgentSessionSubjectDigest(
                step.session ?? null,
                expressionScope,
                node,
                evaluateExpression,
            );
            const resolvedSession = await this.resolveAgentSession(
                node,
                step.session ?? null,
                expressionScope,
                sessionSubjectDigest,
                modelDecision,
                context,
                evaluateExpression,
            );
            const runtimeMounts = step.mounts === undefined
                ? undefined
                : WorkflowAgentRuntimeMountsSchema.parse(
                    await evaluateExpression(step.mounts, expressionScope),
                );
            const memoryDelivery = step.memoryDelivery === undefined ? undefined
                : MemoryDeliveryArtifactsSchema.parse(await evaluateExpression(step.memoryDelivery, expressionScope));
            if (memoryDelivery !== undefined) context.budget.assertContext(memoryDelivery, `Step "${node.id}" memory delivery`);
            assertSignalActive(signal, node.id);
            const result = await (this.agentAdapter?.execute({
                ...this.adapterContext(definition, node, context, signal),
                stepAttemptId: attempt.id,
                agentName: step.agent,
                data,
                modelDecision,
                agentSnapshot,
                outputSchema,
                continuation: resolvedSession.request,
                continuationBinding: {
                    usage: 'workflow',
                    bindingDigest: sessionSubjectDigest,
                },
                ...(runtimeMounts === undefined ? {} : {runtimeMounts}),
                ...(memoryDelivery === undefined ? {} : {memoryDelivery}),
                ...(step.rooms === undefined ? {} : {
                    communication: {
                        rooms: step.rooms,
                    },
                }),
                ...(step.toolMode === undefined ? {} : {toolMode: step.toolMode}),
                ...(step.delegates === undefined ? {} : {delegates: step.delegates}),
                providerBudget: this.budgetHooks.providerBudget(budgetFence),
                toolBudget: limitToolCalls(
                    this.budgetHooks.toolBudget(
                        budgetFence,
                        new Set(modelDecision.allowedToolNames),
                    ),
                    agentLimits?.maxMcpToolCalls,
                    async () => {
                        assertSignalActive(signal, node.id);
                        await this.reserveAgentMcpToolCall(
                            context,
                            stateScope,
                            node,
                            attempt,
                            agentLimits?.maxMcpToolCalls,
                        );
                        assertSignalActive(signal, node.id);
                    },
                ),
            }) ?? Promise.reject(new Error('Agent adapter disappeared.')));
            assertSignalActive(signal, node.id);
            const output = await this.normalizeContractValue(
                context,
                step.outputSchema,
                definition,
                result.output,
                `Agent step "${node.id}" output`,
                'workflow.output_validation_failed',
                node.id,
            );
            if (
                agentLimits?.maxStructuredOutputBytes !== undefined
                && canonicalBytes(output) > agentLimits.maxStructuredOutputBytes
            ) {
                throw new WorkflowEngineExecutionError(
                    `Agent step "${node.id}" output exceeds its immutable `
                    + 'maxStructuredOutputBytes limit.',
                    'workflow.agent_output_limit_exhausted',
                    'budget',
                    node.id,
                );
            }
            assertSignalActive(signal, node.id);
            const sessionRef = await this.persistAgentSession(
                stateScope,
                node,
                step.session ?? null,
                resolvedSession,
                result.continuation,
                sessionSubjectDigest,
                modelDecision,
                context,
            );
            assertSignalActive(signal, node.id);
            return {output, sessionRef, selectedTargetStepId: null};
        }, agentLimits?.maxWallClockMs);
    }

    private async reserveAgentMcpToolCall(
        context: RuntimeContext,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        maximum: number | undefined,
    ): Promise<void> {
        if (maximum === undefined) return;
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, context.acquired, ['running']);
            const repository = manager.getRepository(WorkflowStepStateEntity);
            const row = await repository.findOneBy({id: attempt.id});
            if (
                row === null
                || row.workflowRunId !== context.acquired.run.id
                || row.workflowName !== stateScope
                || row.stepId !== node.id
                || row.attempt !== attempt.attempt
                || row.status !== 'started'
            ) {
                throw new WorkflowEngineFenceError(
                    `Agent step "${node.id}" has no exact active attempt for its MCP limit.`,
                );
            }
            const metadata = parseStepMetadata(row.metadataJson);
            if (metadata.agentMcpToolCalls >= maximum) {
                throw new WorkflowEngineExecutionError(
                    `Agent step "${node.id}" exhausted its immutable maxMcpToolCalls limit.`,
                    'workflow.agent_tool_limit_exhausted',
                    'budget',
                    node.id,
                );
            }
            const result = await repository.createQueryBuilder().update()
                .set({
                    metadataJson: stableJson({
                        ...metadata,
                        agentMcpToolCalls: metadata.agentMcpToolCalls + 1,
                    }),
                })
                .where('id = :id', {id: attempt.id})
                .andWhere('status = :status', {status: 'started'})
                .andWhere('executionEpoch = :executionEpoch', {
                    executionEpoch: context.acquired.lease.executionEpoch,
                })
                .andWhere('leaseToken = :leaseToken', {
                    leaseToken: context.acquired.lease.leaseToken,
                })
                .andWhere('metadataJson = :metadataJson', {
                    metadataJson: row.metadataJson,
                })
                .execute();
            if (result.affected !== 1) {
                throw new WorkflowEngineFenceError(
                    `Agent step "${node.id}" MCP reservation lost its attempt fence.`,
                );
            }
        });
    }

    private async executeBranch(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        step: Extract<WorkflowStep, {branch: unknown}>,
        parentScope: ExecutionScope,
        context: RuntimeContext,
        preparedInput: Extract<PreparedStepInput, {kind: 'branch'}>,
    ): Promise<StepValue> {
        const value = preparedInput.value;
        const match = step.branch.cases.find((candidate) =>
            stableJson(candidate.value) === stableJson(value)
        );
        const target = match?.target ?? step.branch.default;
        if (target === undefined) {
            throw new WorkflowEngineExecutionError(
                `Branch step "${node.id}" received an unknown value.`,
                'workflow.branch_value_unknown',
                'validation',
                node.id,
            );
        }
        if ('step' in target) {
            return {
                output: requireWorkflowValue({
                    value: requireWorkflowValue(value, `Branch step "${node.id}" value`),
                    targetStepId: target.step,
                }, `Branch step "${node.id}" output`),
                sessionRef: null,
                selectedTargetStepId: target.step,
            };
        }
        const child = requiredDefinition(context.snapshot, target.workflow);
        const childInputs = preparedInput.childInput;
        if (childInputs === undefined) throw preparedStepMismatch(node);
        const childResult = await this.executeChild(
            definition,
            stateScope,
            node,
            attempt,
            child,
            target.execution,
            null,
            childInputs,
            parentScope,
            context,
        );
        return {
            output: requireWorkflowValue({
                value: requireWorkflowValue(value, `Branch step "${node.id}" value`),
                workflow: target.workflow,
                result: childResult.output,
            }, `Branch step "${node.id}" output`),
            sessionRef: null,
            selectedTargetStepId: null,
        };
    }

    private async executeForEach(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        forEach: ForEachDefinition,
        expressionScope: Readonly<Record<string, unknown>>,
        parentScope: ExecutionScope,
        context: RuntimeContext,
        rawItems: unknown,
        evaluateExpression: AsyncWorkflowExpressionEvaluator,
    ): Promise<StepValue> {
        if (!Array.isArray(rawItems)) {
            throw new WorkflowEngineExecutionError(
                `forEach step "${node.id}" items must resolve to an array.`,
                'workflow.foreach_items_invalid',
                'validation',
                node.id,
            );
        }
        const selectedItems: readonly unknown[] = rawItems;
        if (selectedItems.length > forEach.maxItems) {
            throw new WorkflowEngineExecutionError(
                `forEach step "${node.id}" selected ${selectedItems.length} items, limit is `
                + `${forEach.maxItems}.`,
                'workflow.selected_items_exhausted',
                'budget',
                node.id,
            );
        }
        await this.reserveDynamicUsage(
            definition,
            context,
            stateScope,
            node,
            attempt,
            {
                ...EMPTY_USAGE,
                selectedItems: selectedItems.length,
                loopIterations: selectedItems.length,
            },
            `${stateScope}:${node.id}:items`,
        );
        const child = requiredDefinition(context.snapshot, forEach.workflow);
        const items: Array<{
            item: unknown;
            index: number;
            key: string;
            input: Record<string, unknown>;
        }> = [];
        for (const [index, item] of selectedItems.entries()) {
            const itemScope = {
                ...expressionScope,
                item,
                index,
            };
            const key = await evaluateExpression(forEach.key, itemScope);
            if (
                typeof key !== 'string'
                && typeof key !== 'number'
                && typeof key !== 'boolean'
            ) {
                throw new WorkflowEngineExecutionError(
                    `forEach step "${node.id}" key must resolve to a string, number, or boolean.`,
                    'workflow.foreach_key_invalid',
                    'validation',
                    node.id,
                );
            }
            items.push({
                item,
                index,
                key: String(key),
                input: await buildWorkflowStepInputAsync(
                    forEach,
                    itemScope,
                    requiredContract(context, child.graph.inputSchema, child),
                    evaluateExpression,
                ),
            });
        }
        const duplicate = firstDuplicate(items.map(({key}) => key));
        if (duplicate !== null) {
            throw new WorkflowEngineExecutionError(
                `forEach step "${node.id}" produced duplicate key "${duplicate}".`,
                'workflow.foreach_key_duplicate',
                'validation',
                node.id,
            );
        }

        if (forEach.execution === 'persistedChild') {
            return this.executePersistedForEach(
                definition,
                stateScope,
                node,
                attempt,
                forEach,
                child,
                items,
                context,
            );
        }

        const nestedItems: Array<{
            item: unknown;
            index: number;
            key: string;
            input: WorkflowValue;
        }> = [];
        for (const entry of items) {
            nestedItems.push({
                ...entry,
                input: await this.validateNestedChildInputs(
                    child,
                    node,
                    entry.input,
                    context,
                ),
            });
        }
        const completed: Array<{key: string; index: number; output: WorkflowValue}> = [];
        const failures: Array<{key: string; index: number; error: string}> = [];
        const configuredParallelism = context.snapshot.runtimePolicy.limits.parallelSteps;
        const concurrency = configuredParallelism === 0
            ? forEach.maxConcurrency
            : Math.min(forEach.maxConcurrency, configuredParallelism);
        if (concurrency > 1 && definitionMaySuspend(child.name, context.definitions)) {
            throw new WorkflowEngineExecutionError(
                `Nested forEach step "${node.id}" cannot run suspending child workflow `
                + `"${child.name}" concurrently.`,
                'workflow.foreach_concurrent_wait_unsupported',
                'validation',
                node.id,
            );
        }
        const fatal = await runBoundedUntilFailure(
            nestedItems,
            concurrency,
            async (entry) => {
                const nestedScope = workflowNestedStateScope(
                    stateScope,
                    node.id,
                    entry.key,
                    child.name,
                );
                try {
                    const output = await this.executeDefinition(
                        child,
                        nestedScope,
                        {
                            inputs: requireWorkflowValue(
                                entry.input,
                                `forEach step "${node.id}" child input`,
                            ),
                            context: parentScope.context,
                            run: parentScope.run,
                            item: entry.item,
                            index: entry.index,
                        },
                        context,
                    );
                    completed.push({
                        key: entry.key,
                        index: entry.index,
                        output: await this.normalizeContractValue(
                            context,
                            child.graph.outputSchema,
                            child,
                            output,
                            `Child workflow "${child.name}" output`,
                            'workflow.output_validation_failed',
                            node.id,
                        ),
                    });
                } catch (error) {
                    if (
                        error instanceof WorkflowEngineWaitSignal
                        || error instanceof WorkflowEngineRecoverySignal
                        || error instanceof WorkflowEngineCancellationSignal
                        || error instanceof WorkflowEngineFenceError
                        || error instanceof WorkflowEngineExecutionError
                            && (error.category === 'budget' || error.category === 'timeout')
                    ) {
                        throw error;
                    }
                    failures.push({
                        key: entry.key,
                        index: entry.index,
                        error: errorMessage(error),
                    });
                }
            },
        );
        await this.persistForEachCheckpoint(
            context,
            attempt,
            node,
            child,
            items,
            completed,
        );
        if (fatal !== null) throw fatal.error;
        if (failures.length > 0 && forEach.onFailure === 'fail') {
            throw new WorkflowEngineExecutionError(
                `forEach step "${node.id}" child failed: ${failures[0]?.error ?? 'unknown error'}`,
                'workflow.foreach_child_failed',
                'execution',
                node.id,
            );
        }
        const ordered = forEach.ordering === 'input'
            ? [...completed].sort((left, right) => left.index - right.index)
            : completed;
        return {
            output: requireWorkflowValue({
                completed: ordered.map(({key, output}) => ({key, output})),
                missingKeys: failures
                    .sort((left, right) => left.index - right.index)
                    .map(({key}) => key),
            }, `forEach step "${node.id}" output`),
            sessionRef: null,
            selectedTargetStepId: null,
        };
    }

    private async executeRepeat(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        repeat: RepeatDefinition,
        expressionScope: Readonly<Record<string, unknown>>,
        parentScope: ExecutionScope,
        context: RuntimeContext,
        initial: unknown,
        evaluateExpression: AsyncWorkflowExpressionEvaluator,
    ): Promise<StepValue> {
        const child = requiredDefinition(context.snapshot, repeat.workflow);
        let accumulator = await this.normalizeContractValue(
            context,
            child.graph.outputSchema,
            child,
            initial,
            `repeat step "${node.id}" initial accumulator`,
            'workflow.output_validation_failed',
            node.id,
        );
        let completedIterations = 0;
        const initiallyDone = await evaluateExpression(repeat.until, {
            ...expressionScope,
            accumulator,
            iteration: 1,
        });
        if (typeof initiallyDone !== 'boolean') {
            throw new WorkflowEngineExecutionError(
                `repeat step "${node.id}" until must resolve to a boolean.`,
                'workflow.repeat_until_invalid',
                'validation',
                node.id,
            );
        }
        if (initiallyDone) {
            return {
                output: requireWorkflowValue({
                    accumulator,
                    iterations: 0,
                    maxIterationsReached: false,
                }, `repeat step "${node.id}" output`),
                sessionRef: null,
                selectedTargetStepId: null,
            };
        }

        for (let iteration = 1; iteration <= repeat.maxIterations; iteration++) {
            const relation = await findChildRelation(
                this.dataSource,
                context.acquired.run.id,
                workflowRuntimeStepId(stateScope, node.id),
                String(iteration),
            );
            if (relation === null) {
                const iterationScope = {...expressionScope, accumulator, iteration};
                const childInput = await buildWorkflowStepInputAsync(
                    repeat,
                    iterationScope,
                    requiredContract(context, child.graph.inputSchema, child),
                    evaluateExpression,
                );
                await this.createPersistedChild(
                    definition,
                    child,
                    stateScope,
                    node,
                    attempt,
                    String(iteration),
                    childInput,
                    context,
                    1,
                );
                throw new WorkflowEngineWaitSignal(node.id, {
                    kind: 'persisted_child',
                    stepId: node.id,
                    workflowName: child.name,
                });
            }
            const childRun = await this.dataSource.getRepository(WorkflowRunEntity)
                .findOneBy({id: relation.childWorkflowRunId});
            if (childRun === null) {
                throw new WorkflowEngineExecutionError(
                    `Repeat child "${relation.childWorkflowRunId}" is missing.`,
                    'workflow.child_missing',
                    'recovery',
                    node.id,
                );
            }
            if (!isTerminalStatus(childRun.status)) {
                throw new WorkflowEngineWaitSignal(node.id, {
                    kind: 'persisted_child',
                    stepId: node.id,
                    workflowName: child.name,
                });
            }
            await this.markChildRelationTerminal(childRun);
            const childResult = parseTerminalChildResult(childRun);
            if (childResult.status !== 'completed') {
                propagateChildFailure(node.id, childRun, childResult.status);
            }
            accumulator = await this.normalizeContractValue(
                context,
                child.graph.outputSchema,
                child,
                childResult.output,
                `Repeat child workflow "${child.name}" output`,
                'workflow.output_validation_failed',
                node.id,
            );
            completedIterations = iteration;
            const done = await evaluateExpression(repeat.until, {
                ...expressionScope,
                accumulator,
                iteration,
            });
            if (typeof done !== 'boolean') {
                throw new WorkflowEngineExecutionError(
                    `repeat step "${node.id}" until must resolve to a boolean.`,
                    'workflow.repeat_until_invalid',
                    'validation',
                    node.id,
                );
            }
            if (done) {
                await this.closeRepeatThreadBindings(context, stateScope, node);
                return {
                    output: requireWorkflowValue({
                        accumulator,
                        iterations: completedIterations,
                        maxIterationsReached: false,
                    }, `repeat step "${node.id}" output`),
                    sessionRef: null,
                    selectedTargetStepId: null,
                };
            }
        }

        await this.closeRepeatThreadBindings(context, stateScope, node);
        return {
            output: requireWorkflowValue({
                accumulator,
                iterations: completedIterations,
                maxIterationsReached: true,
            }, `repeat step "${node.id}" output`),
            sessionRef: null,
            selectedTargetStepId: null,
        };
    }

    /**
     * A repeat over reply-mode questions owns the thread binding its children
     * opened. Releasing it here, not when a child finishes, keeps replies posted
     * between iterations for the next question.
     */
    private async closeRepeatThreadBindings(
        context: RuntimeContext,
        stateScope: string,
        node: CompiledWorkflowNode,
    ): Promise<void> {
        await this.questions?.closeThreadBindingsForOwner({
            ownerWorkflowRunId: context.acquired.run.id,
            ownerStepId: workflowRuntimeStepId(stateScope, node.id),
        });
    }

    private async executePersistedForEach(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        forEach: ForEachDefinition,
        child: RuntimeExecutableDefinition,
        items: readonly {
            item: unknown;
            index: number;
            key: string;
            input: Record<string, unknown>;
        }[],
        context: RuntimeContext,
    ): Promise<StepValue> {
        const outputs: Array<{
            key: string;
            index: number;
            output: WorkflowValue;
            completionSequence: number;
            completedAt: Date;
            childRunId: string;
        }> = [];
        const missing: Array<{key: string; index: number}> = [];
        const active: string[] = [];
        let terminalExhaustion: WorkflowEngineExecutionError | null = null;
        const relations = await this.dataSource.getRepository(WorkflowRunRelationEntity).find({
            where: {
                parentWorkflowRunId: context.acquired.run.id,
                stepId: workflowRuntimeStepId(stateScope, node.id),
            },
            order: {createdAt: 'ASC'},
        });
        const relationByKey = new Map(relations.map((relation) => [
            relation.itemKey ?? '',
            relation,
        ]));

        for (const entry of items) {
            const relation = relationByKey.get(entry.key);
            if (relation === undefined) continue;
            const childRun = await this.dataSource.getRepository(WorkflowRunEntity)
                .findOneBy({id: relation.childWorkflowRunId});
            if (childRun === null) {
                throw new WorkflowEngineExecutionError(
                    `Persisted child "${relation.childWorkflowRunId}" is missing.`,
                    'workflow.child_missing',
                    'recovery',
                    node.id,
                );
            }
            if (isTerminalStatus(childRun.status)) {
                await this.markChildRelationTerminal(childRun);
                const childResult = parseTerminalChildResult(childRun);
                if (childResult.status === 'completed') {
                    outputs.push({
                        key: entry.key,
                        index: entry.index,
                        output: await this.normalizeContractValue(
                            context,
                            child.graph.outputSchema,
                            child,
                            childResult.output,
                            `Child workflow "${child.name}" output`,
                            'workflow.output_validation_failed',
                            node.id,
                        ),
                        completionSequence: childRun.completionSequence,
                        completedAt: childRun.finishedAt ?? childRun.updatedAt,
                        childRunId: childRun.id,
                    });
                } else if (childResult.status === 'failed') {
                    const failure = childFailureExecutionError(node.id, childRun);
                    if (failure.category === 'budget' || failure.category === 'timeout') {
                        terminalExhaustion ??= failure;
                    } else if (forEach.onFailure === 'retainCompleted') {
                        missing.push({key: entry.key, index: entry.index});
                    } else {
                        throw failure;
                    }
                } else {
                    propagateChildFailure(node.id, childRun, childResult.status);
                }
            } else {
                active.push(childRun.id);
            }
        }

        const completionOrdered = [...outputs].sort((left, right) =>
            left.completedAt.getTime() - right.completedAt.getTime()
            || left.completionSequence - right.completionSequence
            || left.childRunId.localeCompare(right.childRunId)
        );
        if (terminalExhaustion !== null) {
            await this.persistForEachCheckpoint(
                context,
                attempt,
                node,
                child,
                items,
                completionOrdered,
            );
            throw terminalExhaustion;
        }

        const configuredParallelism = context.snapshot.runtimePolicy.limits.parallelSteps;
        const maxActive = persistedChildActiveLimit(
            configuredParallelism,
            forEach.maxConcurrency,
        );
        let available = Math.max(0, maxActive - active.length);
        for (const entry of items) {
            if (relationByKey.has(entry.key) || available === 0) continue;
            await this.createPersistedChild(
                definition,
                child,
                stateScope,
                node,
                attempt,
                entry.key,
                entry.input,
                context,
                maxActive,
            );
            available--;
            active.push(entry.key);
        }

        await this.persistForEachCheckpoint(
            context,
            attempt,
            node,
            child,
            items,
            completionOrdered,
        );

        if (outputs.length + missing.length < items.length) {
            throw new WorkflowEngineWaitSignal(node.id, {
                kind: 'persisted_children',
                stepId: node.id,
                activeChildren: active.length,
                completedChildren: outputs.length,
                totalChildren: items.length,
            });
        }
        const ordered = forEach.ordering === 'input'
            ? [...outputs].sort((left, right) => left.index - right.index)
            : completionOrdered;
        return {
            output: requireWorkflowValue({
                completed: ordered.map(({key, output}) => ({key, output})),
                missingKeys: missing
                    .sort((left, right) => left.index - right.index)
                    .map(({key}) => key),
            }, `forEach step "${node.id}" output`),
            sessionRef: null,
            selectedTargetStepId: null,
        };
    }

    private async executeChild(
        parentDefinition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        child: RuntimeExecutableDefinition,
        execution: 'nested' | 'persistedChild',
        itemKey: string | null,
        childInputs: Record<string, unknown>,
        parentScope: ExecutionScope,
        context: RuntimeContext,
    ): Promise<StepValue> {
        const acceptedChildInputs = execution === 'nested'
            ? await this.validateNestedChildInputs(child, node, childInputs, context)
            : childInputs;
        await this.reserveDynamicUsage(
            parentDefinition,
            context,
            stateScope,
            node,
            attempt,
            {...EMPTY_USAGE, loopIterations: 1},
            `${stateScope}:${node.id}:${itemKey ?? 'single'}:child`,
        );
        if (execution === 'nested') {
            const nestedScope = workflowNestedStateScope(
                stateScope,
                node.id,
                itemKey ?? 'single',
                child.name,
            );
            const output = await this.executeDefinition(
                child,
                nestedScope,
                {
                    inputs: requireWorkflowValue(
                        acceptedChildInputs,
                        `Child workflow "${child.name}" input`,
                    ),
                    context: parentScope.context,
                    run: parentScope.run,
                },
                context,
            );
            return {
                output: await this.normalizeContractValue(
                    context,
                    child.graph.outputSchema,
                    child,
                    output,
                    `Child workflow "${child.name}" output`,
                    'workflow.output_validation_failed',
                    node.id,
                ),
                sessionRef: null,
                selectedTargetStepId: null,
            };
        }

        const stepId = workflowRuntimeStepId(stateScope, node.id);
        const relation = await findChildRelation(
            this.dataSource,
            context.acquired.run.id,
            stepId,
            itemKey,
        );
        if (relation === null) {
            await this.createPersistedChild(
                parentDefinition,
                child,
                stateScope,
                node,
                attempt,
                itemKey,
                childInputs,
                context,
                persistedChildActiveLimit(
                    context.snapshot.runtimePolicy.limits.parallelSteps,
                    10,
                ),
            );
            throw new WorkflowEngineWaitSignal(node.id, {
                kind: 'persisted_child',
                stepId: node.id,
                workflowName: child.name,
            });
        }

        const childRun = await this.dataSource.getRepository(WorkflowRunEntity)
            .findOneBy({id: relation.childWorkflowRunId});
        if (childRun === null) {
            throw new WorkflowEngineRecoverySignal(
                `Persisted child "${relation.childWorkflowRunId}" is missing.`,
                node.id,
                null,
                null,
            );
        }
        if (!isTerminalStatus(childRun.status)) {
            throw new WorkflowEngineWaitSignal(node.id, {
                kind: 'persisted_child',
                stepId: node.id,
                workflowName: child.name,
                childRunId: childRun.id,
            });
        }
        await this.markChildRelationTerminal(childRun);
        const result = parseTerminalChildResult(childRun);
        if (result.status === 'completed') {
            return {
                output: await this.normalizeContractValue(
                    context,
                    child.graph.outputSchema,
                    child,
                    result.output,
                    `Child workflow "${child.name}" output`,
                    'workflow.output_validation_failed',
                    node.id,
                ),
                sessionRef: null,
                selectedTargetStepId: null,
            };
        }
        propagateChildFailure(node.id, childRun, result.status);
    }

    private async validateNestedChildInputs(
        child: RuntimeExecutableDefinition,
        node: CompiledWorkflowNode,
        childInputs: Record<string, unknown>,
        context: RuntimeContext,
    ): Promise<WorkflowValue> {
        const normalizedInputs = await this.normalizeContractValue(
            context,
            child.graph.inputSchema,
            child,
            requireWorkflowValue(
                childInputs,
                `Child workflow "${child.name}" input`,
            ),
            `Child workflow "${child.name}" input`,
            'workflow.input_validation_failed',
            node.id,
        );
        const validatorName = child.graph.inputValidator;
        if (validatorName === null) {
            return normalizedInputs;
        }
        if (this.inputValidators === undefined) {
            throw new WorkflowEngineExecutionError(
                `Child workflow "${child.name}" input validator `
                + `"${validatorName}" is unavailable.`,
                'workflow.input_validation_failed',
                'validation',
                node.id,
            );
        }
        try {
            const validated = await this.inputValidators.validate(
                validatorName,
                normalizedInputs,
                inputValidatorRuntimeBinding(
                    context.snapshot,
                    child.name,
                    validatorName,
                ),
            );
            return await this.normalizeContractValue(
                context,
                child.graph.inputSchema,
                child,
                validated,
                `Child workflow "${child.name}" input`,
                'workflow.input_validation_failed',
                node.id,
            );
        } catch (error) {
            if (isWorkflowInputValidatorFailure(error)) {
                throw new WorkflowEngineExecutionError(
                    error.message,
                    error.code,
                    'validation',
                    node.id,
                );
            }
            throw new WorkflowEngineExecutionError(
                `Child workflow "${child.name}" input validator `
                + `"${validatorName}" failed closed.`,
                'workflow.input_validation_failed',
                'validation',
                node.id,
            );
        }
    }

    private async exactRegistry(context: RuntimeContext): Promise<ZodContractRegistry> {
        if (context.zodRegistry !== undefined) return context.zodRegistry;
        let registryService: WorkflowZodRuntimeRegistryService;
        try {
            registryService = this.moduleRef.get(WorkflowZodRuntimeRegistryService, {
                strict: false,
            });
        } catch (error) {
            throw new WorkflowEngineExecutionError(
                `Exact live Zod runtime is unavailable: ${errorMessage(error)}`,
                'workflow.zod_runtime_unavailable',
                'availability',
            );
        }
        const registry = await registryService.forExecutableSnapshot({
            ...context.snapshot,
            allowPackageFreeSnapshot: context.snapshot.source.type === 'dynamic-v1'
                || context.snapshot.packageModuleArtifacts.length === 0,
        });
        context.zodRegistry = registry;
        return registry;
    }

    private exactContractIdentity(
        context: RuntimeContext,
        contractId: string,
        definition: RuntimeExecutableDefinition,
    ): ZodContractIdentity {
        return {
            contractId,
            schemaDigest: stableSha256(
                rawContractSchema(context, contractId, definition),
            ),
        };
    }

    private async parseExactValue(
        context: RuntimeContext,
        identity: ZodContractIdentity,
        value: unknown,
        label: string,
        code: string,
        stepId?: string,
    ): Promise<WorkflowValue> {
        try {
            return parseWorkflowZodContractValue(
                await this.exactRegistry(context),
                identity,
                value,
                label,
            );
        } catch (error) {
            if (error instanceof WorkflowEngineExecutionError) throw error;
            if (error instanceof WorkflowZodRuntimeRegistryError) {
                throw new WorkflowEngineExecutionError(
                    error.message,
                    code,
                    'validation',
                    stepId,
                );
            }
            throw error;
        }
    }

    private async normalizeContractValue(
        context: RuntimeContext,
        contractId: string,
        definition: RuntimeExecutableDefinition,
        value: unknown,
        label: string,
        code: string,
        stepId?: string,
    ): Promise<WorkflowValue> {
        const validated = validateJsonValue(
            value,
            requiredContract(context, contractId, definition),
            label,
        );
        return this.parseExactValue(
            context,
            this.exactContractIdentity(context, contractId, definition),
            validated,
            label,
            code,
            stepId,
        );
    }

    private async createPersistedChild(
        parentDefinition: RuntimeExecutableDefinition,
        child: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        itemKey: string | null,
        childInputs: Record<string, unknown>,
        context: RuntimeContext,
        maxActiveChildren: number,
    ): Promise<string> {
        const parent = context.acquired.run;
        let launcher: WorkflowEngineLaunchService;
        try {
            launcher = this.moduleRef.get(WorkflowEngineLaunchService, {strict: false});
        } catch (error) {
            throw new WorkflowEngineExecutionError(
                `Persisted-child launch authority is unavailable: ${errorMessage(error)}`,
                'workflow.child_launch_unavailable',
                'availability',
                node.id,
            );
        }
        let launched: {childRunId: string};
        try {
            launched = await launcher.launchPersistedChildFromSnapshot({
                parentWorkflowRunId: parent.id,
                parentExecutionEpoch: context.acquired.lease.executionEpoch,
                parentLeaseToken: context.acquired.lease.leaseToken,
                parentExecutableSnapshot: context.snapshot,
                childWorkflowName: child.name,
                callerWorkflowName: parentDefinition.name,
                callerGraphDigest: parentDefinition.graphDigest,
                inputs: requireWorkflowValue(childInputs, `Child workflow "${child.name}" input`),
                callerStateScope: stateScope,
                callerStepId: node.id,
                parentStepAttemptId: attempt.id,
                parentStepId: workflowRuntimeStepId(stateScope, node.id),
                itemKey,
                connectionBindingsJson: parent.connectionBindingsJson,
                maxActiveChildren,
            });
        } catch (error) {
            if (
                error instanceof WorkflowEngineLaunchError
                && (
                    error.code === 'input_schema_invalid'
                    || error.code === 'input_validation_failed'
                    || WorkflowInputValidatorFailureCodeSchema.safeParse(error.code).success
                )
            ) {
                throw new WorkflowEngineExecutionError(
                    error.message,
                    error.code,
                    'validation',
                    node.id,
                );
            }
            throw error;
        }
        return launched.childRunId;
    }

    private async executeQuestionSet(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        questionSet: Extract<WorkflowStep, {questionSet: unknown}>['questionSet'],
        context: RuntimeContext,
        preparedInput: Extract<PreparedStepInput, {kind: 'questionSet'}>,
    ): Promise<StepValue> {
        if (!preparedInput.enabled) {
            return {output: null, sessionRef: null, selectedTargetStepId: null};
        }
        if (this.questions === undefined) {
            throw unsupportedStep(node, 'question-set service is unavailable');
        }
        if (context.userId === null) {
            throw new WorkflowEngineExecutionError(
                `Question step "${node.id}" has no owning user.`,
                'workflow.question_owner_missing',
                'validation',
                node.id,
            );
        }
        const responderBinding = requiredQuestionResponderBinding(
            context.snapshot,
            definition.name,
            node.id,
        );
        const stepId = workflowRuntimeStepId(stateScope, node.id);
        const existing = await this.dataSource.getRepository(WorkflowQuestionSetEntity)
            .findOneBy({workflowRunId: context.acquired.run.id, stepId});
        if (existing !== null) {
            const state = await this.questions.get({
                questionSetId: existing.id,
                ownerUserId: context.userId,
                teamId: context.teamId,
            });
            if (state.status === 'answered' && state.finalAnswerSet !== null) {
                return {
                    output: requireWorkflowValue(
                        state.finalAnswerSet,
                        `Question step "${node.id}" answer`,
                    ),
                    sessionRef: null,
                    selectedTargetStepId: null,
                };
            }
            if (state.status === 'expired' || state.status === 'cancelled') {
                if (state.status === 'expired' && questionSet.onTimeout === 'return') {
                    return {output: null, sessionRef: null, selectedTargetStepId: null};
                }
                throw new WorkflowEngineExecutionError(
                    `Question step "${node.id}" ${state.status}.`,
                    'workflow.question_set_unanswered',
                    'timeout',
                    node.id,
                );
            }
            throw new WorkflowEngineWaitSignal(node.id, {
                kind: 'question_set',
                questionSetId: state.id,
                questionSetRevision: state.revision,
                waitRequestIds: state.waitRequestIds,
                questions: state.questions,
                expiresAt: state.expiresAt?.toISOString() ?? null,
                ...(state.mode === 'reply' ? {mode: 'reply'} : {}),
            });
        }
        const resolvedQuestions = preparedInput.questions;
        if (!Array.isArray(resolvedQuestions) || resolvedQuestions.length === 0) {
            throw new WorkflowEngineExecutionError(
                `Question step "${node.id}" questions must resolve to a non-empty array.`,
                'workflow.question_set_invalid',
                'validation',
                node.id,
            );
        }
        const questions = resolvedQuestions.map((question, index) =>
            requireWorkflowValue(question, `Question step "${node.id}" question ${index}`)
        );
        const mode = questionSet.mode ?? 'form';
        if (mode === 'reply' && questions.length !== 1) {
            throw new WorkflowEngineExecutionError(
                `Reply-mode question step "${node.id}" must resolve to exactly one question.`,
                'workflow.question_set_invalid',
                'validation',
                node.id,
            );
        }
        const policy = questionSet.policy === 'quorum'
            ? {kind: 'quorum' as const, quorum: questionSet.quorum ?? 1}
            : questionSet.policy === 'all'
                ? {kind: 'all' as const}
                : {kind: 'first' as const};
        const state = await this.questions.open({
            workflowRunId: context.acquired.run.id,
            executionEpoch: context.acquired.lease.executionEpoch,
            leaseToken: context.acquired.lease.leaseToken,
            stepId,
            questions,
            waiters: responderBinding.responders.map(({userId, destination}) => ({
                waitRequestId: randomUUID(),
                responderUserId: userId,
                destination,
            })),
            policy,
            mode,
            expiresAt: new Date(Date.now() + questionSet.timeoutMs),
        });
        if (state.status === 'answered' && state.finalAnswerSet !== null) {
            return {
                output: requireWorkflowValue(
                    state.finalAnswerSet,
                    `Question step "${node.id}" answer`,
                ),
                sessionRef: null,
                selectedTargetStepId: null,
            };
        }
        throw new WorkflowEngineWaitSignal(node.id, {
            kind: 'question_set',
            questionSetId: state.id,
            questionSetRevision: state.revision,
            waitRequestIds: state.waitRequestIds,
            idempotencyKey: requireWorkflowValue(
                preparedInput.idempotencyKey,
                `Question step "${node.id}" idempotency key`,
            ),
            questions: state.questions,
            expiresAt: state.expiresAt?.toISOString() ?? null,
            ...(state.mode === 'reply' ? {mode: 'reply'} : {}),
        });
    }

    private async executeActionSet(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        actionSet: ActionSetDefinition,
        context: RuntimeContext,
        preparedInput: PreparedActionSetInput,
    ): Promise<StepValue> {
        if (!preparedInput.enabled) {
            return {output: null, sessionRef: null, selectedTargetStepId: null};
        }
        if (this.actionSets === undefined) {
            throw unsupportedStep(node, 'action-set service is unavailable');
        }
        const actionAdmissions = actionSet.actions.map((action) =>
            requiredActionBinding(
                context.snapshot,
                definition.name,
                node.id,
                action.id,
                action.operation,
            )
        );
        let currentDynamicBypassDenied = false;
        if (context.snapshot.dynamicApproval !== null) {
            for (const binding of actionAdmissions) {
                if (!this.assertCurrentDynamicActionBindingAdmission(
                    context.snapshot,
                    binding,
                )) currentDynamicBypassDenied = true;
            }
        }
        const dynamicLaunchApprovalSubject = context.snapshot.dynamicLaunchApprovalSubject;
        const dynamicLaunchApprovalAttestation = definition.graph.dynamicApproval === undefined
            || dynamicLaunchApprovalSubject === null
            ? undefined
            : this.parseDynamicLaunchApprovalAttestation(
                context.acquired.run,
                dynamicLaunchApprovalSubject,
            );
        const executionApproval = resolveWorkflowActionSetExecutionApproval({
            compiledWorkflow: definition.graph,
            stepId: node.id,
            rootWorkflowSource: runtimeWorkflowSource(context.acquired.run.workflowSource),
            ...(context.snapshot.dynamicApproval === null
                ? {}
                : {dynamicApproval: context.snapshot.dynamicApproval}),
            ...(dynamicLaunchApprovalSubject === null
                ? {}
                : {dynamicLaunchApprovalSubject}),
            ...(dynamicLaunchApprovalAttestation === undefined
                ? {}
                : {dynamicLaunchApprovalAttestation}),
        });
        if (
            currentDynamicBypassDenied
            && executionApproval.authorization === 'dynamic_launch'
            && dynamicLaunchApprovalAttestation?.authorization.outcome === 'not_required'
        ) {
            throw new WorkflowEngineExecutionError(
                `Dynamic action step "${node.id}" no longer permits approval bypass.`,
                'workflow.dynamic_launch_policy_changed',
                'approval',
                node.id,
            );
        }
        const insufficientApproval = actionAdmissions.find(({requiredApproval}) =>
            !workflowActionApprovalSatisfies(
                executionApproval.approvalLevel,
                requiredApproval,
            )
        );
        if (
            executionApproval.authorization === 'exact_action'
            && insufficientApproval !== undefined
        ) {
            throw new WorkflowEngineExecutionError(
                `Action step "${node.id}" attempts to lower immutable approval floor `
                + `"${insufficientApproval.requiredApproval}".`,
                'workflow.action_approval_insufficient',
                'approval',
                node.id,
            );
        }
        const materializedActionRequests = actionSet.actions.map((action, index) => {
            const request = preparedInput.actions[index].request;
            return {
                request,
                ...resolveActionRequestBinding(
                    actionAdmissions[index],
                    request,
                    node.id,
                    action.id,
                ),
            };
        });
        const executionBindings = requiredActionExecutionBindings(
            context.connectionBindings,
            actionAdmissions.flatMap(({bindingRefs, selectableBindingRefs}) => [
                ...bindingRefs,
                ...selectableBindingRefs,
            ]),
        );
        const stepId = workflowRuntimeStepId(stateScope, node.id);
        let actionSetAuthorization: WorkflowActionSetAuthorization = {
            kind: 'exact_action',
        };
        if (executionApproval.authorization === 'dynamic_launch') {
            const approvalResolution = context.snapshot.dynamicApproval;
            if (
                approvalResolution === null
                || dynamicLaunchApprovalSubject === null
                || dynamicLaunchApprovalAttestation === undefined
            ) {
                throw new WorkflowEngineExecutionError(
                    `Dynamic action step "${node.id}" has no exact launch approval proof.`,
                    'workflow.dynamic_launch_approval_unavailable',
                    'approval',
                    node.id,
                );
            }
            actionSetAuthorization = {
                kind: 'dynamic_launch',
                compiledStepId: node.id,
                approvalResolution,
                launchApprovalSubject: dynamicLaunchApprovalSubject,
                launchApprovalAttestation: dynamicLaunchApprovalAttestation,
            };
        }
        const prepared = await this.actionSets.prepareOrAdoptExact({
            workflowRunId: context.acquired.run.id,
            executionEpoch: context.acquired.lease.executionEpoch,
            leaseToken: context.acquired.lease.leaseToken,
            stepId,
            stepAttemptId: attempt.id,
            ownerKey: node.kind === 'tool'
                ? `tool:${definition.name}:${node.id}:${stableSha256(stateScope)}`
                : scalarString(
                    preparedInput.ownerKey,
                    `Action step "${node.id}" owner key`,
                ),
            approvalLevel: executionApproval.approvalLevel,
            authorization: actionSetAuthorization,
            workflowDigest: definition.graphDigest,
            capabilityDigest: context.acquired.run.launchCapabilityDigest,
            policyDigest: context.snapshot.approval.policyDigest,
            maxApprovalSetStages: actionSet.maxApprovalSetStages,
            maxKnownContinuationAttemptsPerStage:
                actionSet.maxKnownContinuationAttemptsPerStage,
            mutationRetries: 0,
            actions: actionSet.actions.map((action, index) => {
                const admission = actionAdmissions[index];
                const materialized = materializedActionRequests[index];
                return {
                    id: action.id,
                    operation: action.operation,
                    capabilityDigest: admission.capabilityDigest,
                    bindingRefs: materialized.bindingRefs,
                    selectedBindingRef: materialized.selectedBindingRef,
                    ...(admission.engineDescriptor === undefined
                        ? {}
                        : {engineDescriptor: admission.engineDescriptor}),
                    ...(admission.hostToolBinding === undefined
                        ? {}
                        : {hostToolBinding: admission.hostToolBinding}),
                    ...(admission.packageRuntimeBinding === undefined
                        ? {}
                        : {packageRuntimeBinding: admission.packageRuntimeBinding}),
                    requestBytes: Uint8Array.from(Buffer.from(stableJson(
                        materialized.request,
                    ), 'utf8')),
                    guards: action.guards.map((guard, guardIndex) => {
                        const preparedGuard = preparedInput.actions[index].guards[guardIndex];
                        if (preparedGuard.kind !== guard.kind) {
                            throw preparedStepMismatch(node);
                        }
                        if (guard.kind === 'resource_exists') return guard;
                        if (guard.kind === 'provider_version') {
                            if (preparedGuard.kind !== 'provider_version') {
                                throw preparedStepMismatch(node);
                            }
                            return {
                                kind: 'provider_version',
                                expectedVersion: scalarString(
                                    preparedGuard.expectedVersion,
                                    `Action "${action.id}" expected version`,
                                ),
                            };
                        }
                        if (preparedGuard.kind !== 'resource_digest') {
                            throw preparedStepMismatch(node);
                        }
                        return {
                            kind: 'resource_digest',
                            expectedDigest: scalarString(
                                preparedGuard.expectedDigest,
                                `Action "${action.id}" expected digest`,
                            ),
                        };
                    }),
                };
            }),
        }, {
            signal: context.signal,
            timeoutMs: boundedActionTimeoutMs(context.budget.remainingWallClockMs()),
            bindings: executionBindings,
            packageInvocationConfigs: context.snapshot.packageInvocationConfigs,
        });
        const stored = await this.dataSource.getRepository(WorkflowActionSetEntity)
            .findOneByOrFail({id: prepared.id});
        if (stored.status === 'ambiguous') {
            const result = await this.actionSets.readResult({
                workflowRunId: context.acquired.run.id,
                executionEpoch: context.acquired.lease.executionEpoch,
                leaseToken: context.acquired.lease.leaseToken,
                actionSetId: stored.id,
            });
            if (node.kind === 'tool') {
                return this.projectMutationToolResult(
                    definition,
                    node,
                    actionSet,
                    result,
                    context,
                );
            }
            if (actionSet.onFailure === 'fail') {
                const ambiguous = result.actions.find(
                    (action) => action.outcome === 'ambiguous',
                );
                throw new WorkflowEngineRecoverySignal(
                    ambiguousActionRecoveryMessage(
                        ambiguous?.actionId ?? node.id,
                        ambiguous?.evidence ?? null,
                    ),
                    node.id,
                    ambiguous?.actionId ?? null,
                    ambiguous?.authoritativeLookup ?? null,
                );
            }
            return {
                output: requireWorkflowValue(result, `Action step "${node.id}" output`),
                sessionRef: null,
                selectedTargetStepId: null,
            };
        }
        if (stored.status === 'cancelled') {
            throw new WorkflowEngineExecutionError(
                `External action set "${stored.id}" was cancelled.`,
                'workflow.action_set_cancelled',
                'approval',
                node.id,
            );
        }
        if (
            stored.status === 'prepared'
            || stored.status === 'waiting'
            || stored.status === 'approved'
        ) {
            if (stored.approvalLevel !== 'none') {
                let effectiveApprovalPolicy = this.effectiveApprovalPolicy(
                    context.snapshot,
                );
                if (currentDynamicBypassDenied) {
                    effectiveApprovalPolicy = intersectApprovalPolicies(
                        effectiveApprovalPolicy,
                        {
                            mode: 'approvals_for_all',
                            allowedModes: ['approvals_for_all'],
                        },
                    );
                }
                const authorization = await this.actionSets.requestApproval({
                    workflowRunId: context.acquired.run.id,
                    executionEpoch: context.acquired.lease.executionEpoch,
                    leaseToken: context.acquired.lease.leaseToken,
                    actionSetId: stored.id,
                    policy: effectiveApprovalPolicy,
                    requester: context.snapshot.approval.requester,
                    approverConstraints: context.snapshot.approval.approverConstraints,
                    deliveryReference: context.snapshot.approval.deliveryReference ?? undefined,
                });
                if (!authorization.authorized) {
                    if (authorization.terminal === true) {
                        throw new WorkflowEngineExecutionError(
                            authorization.reason,
                            'workflow.action_approval_denied',
                            'approval',
                            node.id,
                        );
                    }
                    throw new WorkflowEngineWaitSignal(node.id, {
                        kind: 'action_set_approval',
                        actionSetId: stored.id,
                        waitRequestId: authorization.waitRequestId,
                    });
                }
                await this.actionSets.consumeApproval({
                    workflowRunId: context.acquired.run.id,
                    executionEpoch: context.acquired.lease.executionEpoch,
                    leaseToken: context.acquired.lease.leaseToken,
                    actionSetId: stored.id,
                    approvalId: authorization.grantId,
                });
            }
        }
        const result = await this.withDeadline(context, (signal) =>
            this.actionSets?.execute({
                workflowRunId: context.acquired.run.id,
                executionEpoch: context.acquired.lease.executionEpoch,
                leaseToken: context.acquired.lease.leaseToken,
                actionSetId: stored.id,
            }, {
                signal,
                timeoutMs: boundedActionTimeoutMs(context.budget.remainingWallClockMs()),
                bindings: executionBindings,
                packageInvocationConfigs: context.snapshot.packageInvocationConfigs,
            }) ?? Promise.reject(new Error('Action-set service disappeared.'))
        );
        if (result.status === 'recovery_required') {
            if (node.kind === 'tool') {
                return this.projectMutationToolResult(
                    definition,
                    node,
                    actionSet,
                    result,
                    context,
                );
            }
            if (actionSet.onFailure === 'return') {
                return {
                    output: requireWorkflowValue(result, `Action step "${node.id}" output`),
                    sessionRef: null,
                    selectedTargetStepId: null,
                };
            }
            const ambiguous = result.actions.find((action) => action.outcome === 'ambiguous');
            throw new WorkflowEngineRecoverySignal(
                ambiguousActionRecoveryMessage(
                    ambiguous?.actionId ?? node.id,
                    ambiguous?.evidence ?? null,
                ),
                node.id,
                ambiguous?.actionId ?? null,
                ambiguous?.authoritativeLookup ?? null,
            );
        }
        if (result.status === 'waiting') {
            if (result.pollAfterMs === null) {
                throw new WorkflowEngineExecutionError(
                    `Action set "${result.actionSetId}" is waiting without a polling interval.`,
                    'workflow.action_poll_interval_missing',
                    'recovery',
                    node.id,
                );
            }
            throw new WorkflowEngineWaitSignal(node.id, {
                kind: 'action_set_pending',
                actionSetId: result.actionSetId,
                pollAfterMs: result.pollAfterMs,
            });
        }
        if (node.kind === 'tool') {
            return this.projectMutationToolResult(
                definition,
                node,
                actionSet,
                result,
                context,
            );
        }
        return {
            output: requireWorkflowValue(result, `Action step "${node.id}" output`),
            sessionRef: null,
            selectedTargetStepId: null,
        };
    }

    private async projectMutationToolResult(
        definition: RuntimeExecutableDefinition,
        node: CompiledWorkflowNode,
        actionSet: ActionSetDefinition,
        result: WorkflowActionSetExecutionResult,
        context: RuntimeContext,
    ): Promise<StepValue> {
        const descriptor = node.toolDescriptor;
        const authoredAction = actionSet.actions[0];
        const action = result.actions[0];
        if (
            descriptor?.effect !== 'mutation'
            || result.actions.length !== 1
            || authoredAction.operation !== descriptor.toolId
            || action.actionId !== 'invoke'
            || action.operation !== descriptor.toolId
        ) {
            throw new WorkflowEngineExecutionError(
                `Mutation Tool step "${node.id}" lost its exact durable action binding.`,
                'workflow.tool_action_binding_invalid',
                'recovery',
                node.id,
            );
        }
        const state = result.status === 'recovery_required' || action.outcome === 'ambiguous'
            ? 'recovery_required'
            : action.outcome === 'not_applied'
                ? 'not_applied'
                : action.outcome === 'applied'
                    ? 'applied'
                    : null;
        if (state === null) {
            throw new WorkflowEngineExecutionError(
                `Mutation Tool step "${node.id}" completed with unexpected outcome `
                + `"${action.outcome}".`,
                'workflow.tool_action_result_invalid',
                'recovery',
                node.id,
                action.actionId,
            );
        }
        const execution = WorkflowToolExecutionSchema.parse({
            state,
            actionRef: {
                actionSetId: result.actionSetId,
                actionId: 'invoke',
                toolId: descriptor.toolId,
                requestDigest: action.requestDigest,
            },
            failure: state === 'not_applied'
                ? {
                    code: workflowActionFailureCode(action.evidence) ?? 'not_applied',
                    message: workflowActionFailureDiagnostic(action.evidence)
                        ?? `Mutation Tool "${descriptor.toolId}" was not applied.`,
                }
                : null,
            recovery: state === 'recovery_required'
                ? {authoritativeLookup: action.authoritativeLookup}
                : null,
        });
        if (state === 'recovery_required' && actionSet.onFailure === 'fail') {
            throw new WorkflowEngineRecoverySignal(
                ambiguousActionRecoveryMessage(action.actionId, action.evidence),
                node.id,
                action.actionId,
                action.authoritativeLookup,
            );
        }
        if (state === 'not_applied' && actionSet.onFailure === 'fail') {
            throw new WorkflowEngineExecutionError(
                notAppliedActionMessage(descriptor.toolId, action.evidence),
                'workflow.tool_not_applied',
                'execution',
                node.id,
                action.actionId,
            );
        }
        if (state !== 'applied') {
            return {
                output: null,
                sessionRef: null,
                selectedTargetStepId: null,
                execution,
            };
        }
        const rawOutput = descriptor.packageRuntimeBinding === null
            ? action.evidence
            : packageToolResultFromEvidence(action.evidence, descriptor.toolId);
        const output = await this.parseExactValue(
            context,
            descriptor.output,
            rawOutput,
            `Mutation Tool "${descriptor.toolId}" output`,
            'workflow.output_validation_failed',
            node.id,
        );
        return {
            output,
            sessionRef: null,
            selectedTargetStepId: null,
            execution,
        };
    }

    private async resolveAgentSession(
        node: CompiledWorkflowNode,
        session: WorkflowSession | null,
        expressionScope: Readonly<Record<string, unknown>>,
        subjectDigest: string | null,
        modelDecision: WorkflowEngineModelDecision,
        context: RuntimeContext,
        evaluateExpression: AsyncWorkflowExpressionEvaluator,
    ): Promise<ResolvedAgentContinuation> {
        if (session === null || session.policy === 'disabled') {
            return {
                request: {kind: 'disabled'},
                parentCheckpointId: null,
            };
        }
        const policy = session.policy ?? 'prefer';
        if (subjectDigest === null) {
            throw new WorkflowEngineExecutionError(
                `Agent step "${node.id}" has no resolved session binding.`,
                'workflow.session_binding_invalid',
                'validation',
                node.id,
            );
        }
        if (this.sessions === undefined) {
            throw unsupportedStep(node, 'session service is unavailable');
        }
        const userId = context.userId;
        if (userId === null) {
            throw new WorkflowEngineExecutionError(
                `Agent step "${node.id}" cannot use a session without a run user.`,
                'workflow.session_subject_missing',
                'validation',
                node.id,
            );
        }
        if (session.strategy === 'fresh') {
            return {
                request: {kind: 'fresh', policy},
                parentCheckpointId: null,
            };
        }
        const source = await evaluateExpression(session.from, expressionScope);
        if (source === null || source === undefined) {
            if (policy === 'required') {
                throw new WorkflowEngineExecutionError(
                    `Agent step "${node.id}" requires a source session checkpoint.`,
                    'workflow.session_source_missing',
                    'validation',
                    node.id,
                );
            }
            return {
                request: {kind: 'fresh', policy},
                parentCheckpointId: null,
            };
        }
        const checkpointId = scalarString(
            source,
            `Agent step "${node.id}" session source`,
        );
        const sessionLaunchExecutableDigest = await this.resolveSessionLaunchExecutableDigest(
            context,
        );
        try {
            const checkpoint = await this.sessions.read({
                checkpointId,
                ownerUserId: userId,
                teamId: context.teamId,
                launchExecutableDigest: sessionLaunchExecutableDigest,
                executableDigest: context.acquired.run.launchCapabilityDigest,
                subjectDigest,
                provider: modelDecision.provider,
                model: modelDecision.model,
            });
            return {
                request: {
                    kind: 'branch',
                    sourceContinuationId: checkpoint.continuationId,
                    policy,
                },
                parentCheckpointId: checkpoint.checkpointId,
            };
        } catch (error) {
            if (
                policy === 'prefer'
                && isUnavailablePreferredSession(error)
            ) {
                return {
                    request: {kind: 'fresh', policy},
                    parentCheckpointId: null,
                };
            }
            throw error;
        }
    }

    private async resolveAgentSessionSubjectDigest(
        session: WorkflowSession | null,
        expressionScope: Readonly<Record<string, unknown>>,
        node: CompiledWorkflowNode,
        evaluateExpression: AsyncWorkflowExpressionEvaluator,
    ): Promise<string | null> {
        if (session === null || session.policy === 'disabled') return null;
        const resolved = await resolveWorkflowValueAsync(
            session.bindTo,
            expressionScope,
            evaluateExpression,
        );
        const binding = WorkflowValueSchema.safeParse(resolved);
        if (!binding.success || binding.data === null) {
            throw new WorkflowEngineExecutionError(
                `Agent step "${node.id}" session binding must resolve to a non-null JSON value.`,
                'workflow.session_binding_invalid',
                'validation',
                node.id,
            );
        }
        return stableSha256({
            kind: 'workflow_session_subject',
            version: 1,
            value: binding.data,
        });
    }

    private async persistAgentSession(
        stateScope: string,
        node: CompiledWorkflowNode,
        session: WorkflowSession | null,
        resolved: ResolvedAgentContinuation,
        outcome: ContinuationOutcome,
        subjectDigest: string | null,
        modelDecision: WorkflowEngineModelDecision,
        context: RuntimeContext,
    ): Promise<string | null> {
        if (session === null || session.policy === 'disabled') {
            if (outcome.kind !== 'none') {
                throw invalidAgentContinuationOutcome(
                    node,
                    'a disabled session unexpectedly returned a continuation',
                );
            }
            return null;
        }
        const policy = session.policy ?? 'prefer';
        if (outcome.kind === 'none') {
            throw new WorkflowEngineExecutionError(
                `Agent step "${node.id}" requires a persisted continuation, but the `
                + 'model runtime did not return one.',
                'workflow.session_continuation_missing',
                'provider',
                node.id,
            );
        }
        if (this.sessions === undefined) {
            throw unsupportedStep(node, 'session service is unavailable');
        }
        if (context.userId === null) {
            throw new WorkflowEngineExecutionError(
                `Agent step "${node.id}" cannot persist a session without a run user.`,
                'workflow.session_subject_missing',
                'validation',
                node.id,
            );
        }
        if (subjectDigest === null) {
            throw invalidAgentContinuationOutcome(node, 'the session binding is missing');
        }
        let strategy: 'fresh' | 'fork';
        let parentCheckpointId: string | null;
        let continuationId: string;
        if (outcome.kind === 'fresh') {
            if (resolved.request.kind === 'branch' && policy === 'required') {
                throw invalidAgentContinuationOutcome(
                    node,
                    'a required branch returned a fresh continuation',
                );
            }
            if (resolved.request.kind === 'disabled') {
                throw invalidAgentContinuationOutcome(
                    node,
                    'a stateless invocation returned a continuation',
                );
            }
            strategy = 'fresh';
            parentCheckpointId = null;
            continuationId = outcome.continuationId;
        } else {
            if (resolved.request.kind !== 'branch') {
                throw invalidAgentContinuationOutcome(
                    node,
                    'a non-branch invocation returned a branched continuation',
                );
            }
            if (
                outcome.sourceContinuationId !== resolved.request.sourceContinuationId
                || outcome.continuationId === outcome.sourceContinuationId
                || resolved.parentCheckpointId === null
            ) {
                throw invalidAgentContinuationOutcome(
                    node,
                    'the returned branch does not descend from the requested continuation',
                );
            }
            strategy = 'fork';
            parentCheckpointId = resolved.parentCheckpointId;
            continuationId = outcome.continuationId;
        }
        const sessionLaunchExecutableDigest = await this.resolveSessionLaunchExecutableDigest(
            context,
        );
        const checkpoint = await this.sessions.create({
            workflowRunId: context.acquired.run.id,
            executionEpoch: context.acquired.lease.executionEpoch,
            leaseToken: context.acquired.lease.leaseToken,
            stepId: workflowRuntimeStepId(stateScope, node.id),
            strategy,
            ownerUserId: context.userId,
            teamId: context.teamId,
            launchExecutableDigest: sessionLaunchExecutableDigest,
            executableDigest: context.acquired.run.launchCapabilityDigest,
            subjectDigest,
            provider: modelDecision.provider,
            model: modelDecision.model,
            parentCheckpointId,
            continuationId,
            expiresAt: new Date(
                Date.now()
                + context.snapshot.runtimePolicy.dependencyWait.postTerminalArtifactRetentionMs,
            ),
        });
        return checkpoint.checkpointId;
    }

    private async resolveSessionLaunchExecutableDigest(context: RuntimeContext): Promise<string> {
        const cached = context.sessionLaunchExecutableDigest;
        if (cached !== undefined) return cached;
        const rootLaunchExecutableDigest = await this.dataSource.transaction(async (manager) => {
            const chain = await this.relations.requireActiveRunChainWithManager(
                manager,
                context.acquired.run.id,
            );
            const rootRunId = chain[0].workflowRunId;
            if (rootRunId === context.acquired.run.id) {
                return context.acquired.run.launchExecutableDigest;
            }
            const rootRun = await manager.getRepository(WorkflowRunEntity).findOneBy({id: rootRunId});
            if (rootRun === null) {
                throw new WorkflowEngineExecutionError(
                    `Workflow run "${context.acquired.run.id}" references a missing root ancestor.`,
                    'workflow.run_ancestor_chain_invalid',
                    'recovery',
                );
            }
            return rootRun.launchExecutableDigest;
        });
        context.sessionLaunchExecutableDigest = rootLaunchExecutableDigest;
        return rootLaunchExecutableDigest;
    }

    private async validateStepOutput(
        output: unknown,
        contractId: string | undefined,
        definition: RuntimeExecutableDefinition,
        context: RuntimeContext,
    ): Promise<WorkflowValue> {
        if (contractId === undefined) {
            return requireWorkflowValue(output, 'Workflow step output');
        }
        return this.normalizeContractValue(
            context,
            contractId,
            definition,
            output,
            `Workflow step output for contract "${contractId}"`,
            'workflow.output_validation_failed',
        );
    }

    private adapterContext(
        definition: RuntimeExecutableDefinition,
        node: CompiledWorkflowNode,
        context: RuntimeContext,
        signal: AbortSignal,
    ): WorkflowEngineAdapterContext {
        return {
            runId: context.acquired.run.id,
            workflowName: definition.name,
            stepId: node.id,
            userId: context.userId,
            teamId: context.teamId,
            context: parseRecord(
                context.acquired.run.callerContextJson,
                'workflow caller context',
            ),
            connectionBindings: context.connectionBindings,
            integrationAliases: workflowStepIntegrationAliases(
                node.definition,
                definition.integrationAliasRouting,
            ),
            executionEpoch: context.acquired.lease.executionEpoch,
            leaseToken: context.acquired.lease.leaseToken,
            stepAttemptId: 0,
            runStartedAt: runStartedAtIso(context.acquired.run.startedAt),
            catalogSnapshotId: context.snapshot.catalogSnapshotId,
            packageModuleArtifacts: context.snapshot.packageModuleArtifacts,
            packageInvocationConfigs: context.snapshot.packageInvocationConfigs,
            workflowDigest: definition.graphDigest,
            capabilityDigest: context.acquired.run.launchCapabilityDigest,
            policyDigest: context.snapshot.approval.policyDigest,
            approvalAdmission: context.snapshot.approval,
            rootWorkflowSource: runtimeWorkflowSource(context.acquired.run.workflowSource),
            signal,
        };
    }

    private budgetFence(
        definition: RuntimeExecutableDefinition,
        stateScope: string,
        node: CompiledWorkflowNode,
        attempt: Attempt,
        context: RuntimeContext,
    ): WorkflowEngineBudgetFence {
        return {
            workflowRunId: context.acquired.run.id,
            executionEpoch: context.acquired.lease.executionEpoch,
            leaseToken: context.acquired.lease.leaseToken,
            workflowName: definition.name,
            stepId: workflowRuntimeStepId(stateScope, node.id),
            stepAttempt: attempt.attempt,
            runtimePolicy: context.snapshot.runtimePolicy,
        };
    }

    private async loadCompletedSteps(
        runId: string,
        stateScope: string,
        graph: CompiledWorkflowGraph,
        context: RuntimeContext,
    ): Promise<Map<string, StepValue>> {
        const rows = await this.dataSource.getRepository(WorkflowStepStateEntity).find({
            where: {
                workflowRunId: runId,
                workflowName: stateScope,
                status: 'completed',
            },
            order: {attempt: 'ASC', id: 'ASC'},
        });
        const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
        const result = new Map<string, StepValue>();
        for (const row of rows) {
            const node = nodes.get(row.stepId);
            if (node === undefined || row.outputJson === null) continue;
            const metadata = parseStepMetadata(row.metadataJson);
            const persistedOutput = this.readPersistedStepOutput(row);
            const sessionRef = metadata.sessionRef ?? null;
            const selectedTargetStepId = metadata.selectedTargetStepId ?? null;
            const runtime = WorkflowStepRuntimeSchema.parse({finishedAt: row.finishedAt?.toISOString() ?? null});
            if (metadata.skipped) {
                const controlledByBranch = graph.edges.some((edge) =>
                    edge.kind === 'branch' && edge.to === node.id
                );
                const selectedTargetIsValid = selectedTargetStepId === null
                    || (
                        'branch' in node.definition
                        && controlledByBranch
                        && selectedTargetStepId === INACTIVE_BRANCH_TARGET
                    );
                if (
                    persistedOutput !== null
                    || row.inputJson !== null
                    || row.waitRequestId !== null
                    || row.subjectDigest !== null
                    || sessionRef !== null
                    || !selectedTargetIsValid
                    || (
                        !controlledByBranch
                        && workflowStepWhenExpressions(node.definition).length === 0
                    )
                ) {
                    throw new WorkflowEngineExecutionError(
                        `Persisted skipped step "${row.stepId}" has conflicting completion state.`,
                        'workflow.skipped_step_state_invalid',
                        'recovery',
                        row.stepId,
                    );
                }
                result.set(row.stepId, {
                    output: null,
                    sessionRef: null,
                    selectedTargetStepId,
                    execution: null,
                    runtime,
                });
                continue;
            }
            let output = persistedOutput;
            if (metadata.handledFailure != null) {
                if (!('onFailure' in node.definition) || node.definition.onFailure !== 'return'
                    || persistedOutput !== null) {
                    throw new WorkflowEngineExecutionError(
                        'Persisted handled failure does not match its step contract.',
                        'workflow.handled_failure_invalid', 'recovery', row.stepId,
                    );
                }
                result.set(row.stepId, {
                    output: null, sessionRef: null, selectedTargetStepId: null,
                    failure: metadata.handledFailure,
                    runtime,
                });
                continue;
            }
            if ('agent' in node.definition) {
                output = await this.normalizeContractValue(
                    context,
                    node.definition.outputSchema,
                    requiredDefinition(context.snapshot, graph.name),
                    persistedOutput,
                    `Persisted agent step "${row.stepId}" output`,
                    'workflow.output_validation_failed',
                    row.stepId,
                );
            } else if (
                ('value' in node.definition || 'select' in node.definition)
                && node.definition.outputSchema !== undefined
            ) {
                output = await this.normalizeContractValue(
                    context,
                    node.definition.outputSchema,
                    requiredDefinition(context.snapshot, graph.name),
                    persistedOutput,
                    `Persisted value step "${row.stepId}" output`,
                    'workflow.output_validation_failed',
                    row.stepId,
                );
            } else if (node.kind === 'tool' && node.toolDescriptor?.effect === 'mutation') {
                const execution = metadata.toolExecution;
                if (execution === undefined || execution === null) {
                    throw new WorkflowEngineExecutionError(
                        `Persisted mutation Tool step "${row.stepId}" has no execution metadata.`,
                        'workflow.tool_execution_invalid',
                        'recovery',
                        row.stepId,
                    );
                }
                if (execution.state === 'applied') {
                    output = await this.parseExactValue(
                        context,
                        node.toolDescriptor.output,
                        persistedOutput,
                        `Persisted mutation Tool step "${row.stepId}" output`,
                        'workflow.output_validation_failed',
                        row.stepId,
                    );
                } else if (persistedOutput !== null) {
                    throw new WorkflowEngineExecutionError(
                        `Persisted ${execution.state} mutation Tool step "${row.stepId}" `
                        + 'must have null output.',
                        'workflow.tool_execution_invalid',
                        'recovery',
                        row.stepId,
                    );
                }
            } else if (node.kind === 'tool') {
                const descriptor = node.toolDescriptor;
                if (descriptor === undefined) {
                    throw new WorkflowEngineExecutionError(
                        `Persisted Tool step "${row.stepId}" has no exact descriptor.`,
                        'workflow.tool_execution_invalid',
                        'recovery',
                        row.stepId,
                    );
                }
                output = await this.normalizeContractValue(
                    context,
                    descriptor.output.contractId,
                    requiredDefinition(context.snapshot, graph.name),
                    persistedOutput,
                    `Persisted Tool step "${row.stepId}" output`,
                    'workflow.output_validation_failed',
                    row.stepId,
                );
            }
            result.set(row.stepId, {
                output,
                sessionRef: this.normalizeSessionCheckpointPointer(
                    sessionRef,
                    row.stepId,
                ),
                selectedTargetStepId,
                execution: metadata.toolExecution ?? null,
                runtime,
            });
        }
        return result;
    }

    private async loadForEachCheckpoints(
        runId: string,
        stateScope: string,
        graph: CompiledWorkflowGraph,
        context: RuntimeContext,
        result: Map<string, StepValue>,
    ): Promise<void> {
        const rows = await this.dataSource.getRepository(WorkflowStepStateEntity).find({
            where: {workflowRunId: runId, workflowName: stateScope},
            order: {attempt: 'DESC', id: 'DESC'},
        });
        const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
        const restored = new Set<string>();
        for (const row of rows) {
            if (result.has(row.stepId) || restored.has(row.stepId)) continue;
            const node = nodes.get(row.stepId);
            if (node === undefined || !('forEach' in node.definition)) continue;
            const checkpoint = parseStepMetadata(row.metadataJson).forEachCheckpoint;
            if (checkpoint === undefined || checkpoint === null) continue;
            const child = requiredDefinition(context.snapshot, node.definition.forEach.workflow);
            const keys = new Set<string>();
            const completed: Array<{
                key: string;
                index: number;
                completionOrdinal: number;
                output: WorkflowValue;
            }> = [];
            for (const entry of checkpoint.completed) {
                if (keys.has(entry.key)) {
                    throw new WorkflowEngineExecutionError(
                        `Persisted forEach checkpoint for step "${row.stepId}" has duplicate keys.`,
                        'workflow.foreach_checkpoint_invalid',
                        'recovery',
                        row.stepId,
                    );
                }
                keys.add(entry.key);
                completed.push({
                    key: entry.key,
                    index: entry.index,
                    completionOrdinal: entry.completionOrdinal,
                    output: await this.normalizeContractValue(
                        context,
                        child.graph.outputSchema,
                        child,
                        entry.output,
                        `Persisted forEach step "${row.stepId}" child output`,
                        'workflow.output_validation_failed',
                        row.stepId,
                    ),
                });
            }
            for (const entry of checkpoint.missing) {
                if (keys.has(entry.key)) {
                    throw new WorkflowEngineExecutionError(
                        `Persisted forEach checkpoint for step "${row.stepId}" overlaps completed and missing keys.`,
                        'workflow.foreach_checkpoint_invalid',
                        'recovery',
                        row.stepId,
                    );
                }
                keys.add(entry.key);
            }
            const ordering = node.definition.forEach.ordering;
            const ordered = ordering === 'input'
                ? [...completed].sort((left, right) => left.index - right.index)
                : [...completed].sort((left, right) =>
                    left.completionOrdinal - right.completionOrdinal
                );
            result.set(row.stepId, {
                output: requireWorkflowValue({
                    completed: ordered.map(({key, output}) => ({key, output})),
                    missingKeys: [...checkpoint.missing]
                        .sort((left, right) => left.index - right.index)
                        .map(({key}) => key),
                }, `Persisted forEach step "${row.stepId}" checkpoint`),
                sessionRef: null,
                selectedTargetStepId: null,
                execution: null,
            });
            restored.add(row.stepId);
        }
    }

    private async startAttempt(
        context: RuntimeContext,
        stateScope: string,
        workflowName: string,
        node: CompiledWorkflowNode,
        usage: AttemptUsage,
        reservationKey: string | null,
    ): Promise<Attempt> {
        const attempt = await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, context.acquired, ['running']);
            const repository = manager.getRepository(WorkflowStepStateEntity);
            const raw = await repository.createQueryBuilder('step')
                .select('MAX(step.attempt)', 'maximum')
                .where('step.workflowRunId = :runId', {runId: context.acquired.run.id})
                .andWhere('step.workflowName = :workflowName', {workflowName: stateScope})
                .andWhere('step.stepId = :stepId', {stepId: node.id})
                .getRawOne<{maximum: number | string | null}>();
            const maximum = raw?.maximum === null || raw?.maximum === undefined
                ? 0
                : Number(raw.maximum);
            if (!Number.isSafeInteger(maximum) || maximum < 0) {
                throw new WorkflowEngineExecutionError(
                    `Step "${node.id}" has an invalid persisted attempt counter.`,
                    'workflow.step_attempt_invalid',
                    'recovery',
                    node.id,
                );
            }
            const startedAt = new Date();
            const entity = repository.create({
                workflowRunId: context.acquired.run.id,
                workflowName: stateScope,
                stepId: node.id,
                stepType: node.kind,
                attempt: maximum + 1,
                status: 'started',
                executionEpoch: context.acquired.lease.executionEpoch,
                leaseToken: context.acquired.lease.leaseToken,
                waitRequestId: null,
                subjectDigest: null,
                executionPhase: 'source',
                idempotencyKey: stableSha256({
                    runId: context.acquired.run.id,
                    workflowName,
                    stateScope,
                    stepId: node.id,
                    attempt: maximum + 1,
                }),
                outputJson: null,
                metadataJson: stableJson({
                    usage,
                    reservations: reservationKey === null
                        ? []
                        : [{key: reservationKey, usage}],
                }),
                error: null,
                durationMs: null,
                startedAt,
                finishedAt: null,
            });
            const saved = await repository.save(entity);
            return {
                id: saved.id,
                attempt: saved.attempt,
                stateScope,
                stepId: node.id,
            };
        });
        this.emitProgress(context.acquired.run, {
            stateScope,
            stepId: node.id,
            stepStatus: 'started',
        });
        return attempt;
    }

    private async completeAttempt(
        context: RuntimeContext,
        attempt: Attempt,
        value: StepValue,
        node: CompiledWorkflowNode,
        completion: Readonly<{skipped?: boolean}> = {},
    ): Promise<StepValue> {
        const stepId = node.id;
        context.budget.assertOutput(value.output, `Step "${stepId}" output`);
        const sessionRef = value.sessionRef === null
            ? null
            : this.normalizeSessionCheckpointPointer(value.sessionRef, stepId);
        const outputJson = stableJson(value.output);
        const runtime = await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, context.acquired, ['running']);
            const repository = manager.getRepository(WorkflowStepStateEntity);
            const row = await repository.findOneBy({id: attempt.id});
            if (row === null) throw new WorkflowEngineFenceError(`Step attempt ${attempt.id} is missing.`);
            const metadata = parseStepMetadata(row.metadataJson);
            const finishedAt = new Date();
            const result = await repository.createQueryBuilder().update()
                .set({
                    status: 'completed',
                    outputJson,
                    metadataJson: stableJson({
                        ...metadata,
                        skipped: completion.skipped ?? false,
                        sessionRef,
                        selectedTargetStepId: value.selectedTargetStepId,
                        toolExecution: value.execution ?? null,
                        handledFailure: value.failure ?? null,
                    }),
                    error: null,
                    durationMs: duration(row.startedAt, finishedAt),
                    finishedAt,
                })
                .where('id = :id', {id: attempt.id})
                .andWhere('status = :status', {status: 'started'})
                .andWhere('executionEpoch = :executionEpoch', {
                    executionEpoch: context.acquired.lease.executionEpoch,
                })
                .andWhere('leaseToken = :leaseToken', {
                    leaseToken: context.acquired.lease.leaseToken,
                })
                .execute();
            if (result.affected !== 1) {
                throw new WorkflowEngineFenceError(
                    `Step "${stepId}" completion was rejected by its execution fence.`,
                );
            }
            return WorkflowStepRuntimeSchema.parse({finishedAt: finishedAt.toISOString()});
        });
        this.emitProgress(context.acquired.run, {
            stateScope: attempt.stateScope,
            stepId: attempt.stepId,
            stepStatus: 'completed',
        });
        return {...value, runtime};
    }

    private async persistAttemptInput(
        context: RuntimeContext,
        attempt: Attempt,
        node: CompiledWorkflowNode,
        input: unknown,
    ): Promise<void> {
        const inputJson = stableJson(input);
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, context.acquired, ['running']);
            const result = await manager.getRepository(WorkflowStepStateEntity)
                .createQueryBuilder().update()
                .set({inputJson})
                .where('id = :id', {id: attempt.id})
                .andWhere('status = :status', {status: 'started'})
                .andWhere('executionEpoch = :executionEpoch', {
                    executionEpoch: context.acquired.lease.executionEpoch,
                })
                .andWhere('leaseToken = :leaseToken', {
                    leaseToken: context.acquired.lease.leaseToken,
                })
                .execute();
            if (result.affected !== 1) {
                throw new WorkflowEngineFenceError(
                    `Step "${attempt.stepId}" input persistence was rejected by its execution fence.`,
                );
            }
        });
    }

    private readPersistedStepOutput(
        row: WorkflowStepStateEntity,
    ): WorkflowValue {
        return parseWorkflowValue(row.outputJson ?? 'null', `Step "${row.stepId}" output`);
    }

    private normalizeSessionCheckpointPointer(
        pointer: string | null,
        stepId: string,
    ): string | null {
        if (pointer === null) return null;
        if (this.sessions === undefined) {
            throw new WorkflowEngineExecutionError(
                `Step "${stepId}" cannot validate its session checkpoint pointer.`,
                'workflow.session_pointer_service_unavailable',
                'availability',
                stepId,
            );
        }
        return this.sessions.normalizeCheckpointPointer(pointer);
    }

    private async waitAttempt(
        context: RuntimeContext,
        attempt: Attempt,
        prompt: WorkflowValue,
        stepId: string,
    ): Promise<string> {
        const subjectDigest = stableSha256(prompt);
        const waitRequestId = waitRequestIdFromPrompt(prompt);
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, context.acquired, ['running', 'waiting']);
            const row = await manager.getRepository(WorkflowStepStateEntity)
                .findOneBy({id: attempt.id});
            if (row === null) throw new WorkflowEngineFenceError(`Step attempt ${attempt.id} is missing.`);
            const finishedAt = new Date();
            const result = await manager.getRepository(WorkflowStepStateEntity)
                .createQueryBuilder().update()
                .set({
                    status: 'waiting',
                    metadataJson: row.metadataJson,
                    waitRequestId,
                    subjectDigest,
                    durationMs: duration(row.startedAt, finishedAt),
                    finishedAt,
                })
                .where('id = :id', {id: attempt.id})
                .andWhere('status = :status', {status: 'started'})
                .andWhere('executionEpoch = :executionEpoch', {
                    executionEpoch: context.acquired.lease.executionEpoch,
                })
                .andWhere('leaseToken = :leaseToken', {
                    leaseToken: context.acquired.lease.leaseToken,
                })
                .execute();
            if (result.affected !== 1) {
                throw new WorkflowEngineFenceError(
                    `Step "${stepId}" waiting state was rejected by its execution fence.`,
                );
            }
        });
        this.emitProgress(context.acquired.run, {
            stateScope: attempt.stateScope,
            stepId: attempt.stepId,
            stepStatus: 'waiting',
        });
        return subjectDigest;
    }

    private async failAttempt(
        context: RuntimeContext,
        attempt: Attempt,
        error: WorkflowRuntimeError,
        stepId: string,
        retryFailure: NonNullable<StoredStepMetadata['retryFailure']>,
    ): Promise<void> {
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, context.acquired, ['running', 'recovery_required']);
            const row = await manager.getRepository(WorkflowStepStateEntity)
                .findOneBy({id: attempt.id});
            if (row === null) throw new WorkflowEngineFenceError(`Step attempt ${attempt.id} is missing.`);
            const metadata = parseStepMetadata(row.metadataJson);
            const finishedAt = new Date();
            const result = await manager.getRepository(WorkflowStepStateEntity)
                .createQueryBuilder().update()
                .set({
                    status: 'failed',
                    metadataJson: stableJson({...metadata, retryFailure}),
                    error: boundedError(error.message),
                    durationMs: duration(row.startedAt, finishedAt),
                    finishedAt,
                })
                .where('id = :id', {id: attempt.id})
                .andWhere('status = :status', {status: 'started'})
                .andWhere('executionEpoch = :executionEpoch', {
                    executionEpoch: context.acquired.lease.executionEpoch,
                })
                .andWhere('leaseToken = :leaseToken', {
                    leaseToken: context.acquired.lease.leaseToken,
                })
                .execute();
            if (result.affected !== 1) {
                throw new WorkflowEngineFenceError(
                    `Step "${stepId}" failure was rejected by its execution fence.`,
                );
            }
        });
        this.emitProgress(context.acquired.run, {
            stateScope: attempt.stateScope,
            stepId: attempt.stepId,
            stepStatus: 'failed',
        });
    }

    private async persistNonTerminalEnvelope(
        acquired: AcquiredRun,
        snapshot: RuntimeExecutableSnapshot,
        status: 'running' | 'waiting' | 'cancelling',
    ): Promise<void> {
        const run = await this.readRun(acquired.run.id);
        if (run === null) throw new WorkflowEngineFenceError(`Workflow run "${acquired.run.id}" is missing.`);
        const envelope = WorkflowResultEnvelopeSchema.parse({
            runId: run.id,
            status,
            output: null,
            error: null,
            recovery: null,
            runtimeMetadata: runtimeMetadata(
                run.id,
                snapshot,
                acquired.lease.executionEpoch,
                run.createdAt,
                run.startedAt,
                null,
            ),
        });
        const result = await this.dataSource.getRepository(WorkflowRunEntity)
            .createQueryBuilder().update()
            .set({resultEnvelopeJson: stableJson(envelope)})
            .where('id = :id', {id: run.id})
            .andWhere('executionEpoch = :executionEpoch', {
                executionEpoch: acquired.lease.executionEpoch,
            })
            .andWhere('leaseToken = :leaseToken', {leaseToken: acquired.lease.leaseToken})
            .andWhere('status = :status', {status})
            .execute();
        if (result.affected !== 1) {
            throw new WorkflowEngineFenceError(
                `Workflow run "${run.id}" non-terminal envelope lost its execution fence.`,
            );
        }
    }

    private async finalizeCompleted(
        context: RuntimeContext,
        output: WorkflowValue,
    ): Promise<WorkflowResultEnvelope<WorkflowValue>> {
        const {acquired, snapshot} = context;
        const finishedAt = new Date();
        const run = await this.readRun(acquired.run.id);
        if (run === null) throw new WorkflowEngineFenceError(`Workflow run "${acquired.run.id}" is missing.`);
        const validatedOutput = await this.normalizeContractValue(
            context,
            snapshot.graph.outputSchema,
            requiredDefinition(snapshot, snapshot.graph.name),
            output,
            `Workflow "${snapshot.graph.name}" output`,
            'workflow.output_validation_failed',
        );
        const envelope = WorkflowResultEnvelopeSchema.parse({
            runId: run.id,
            status: 'completed',
            output: validatedOutput,
            error: null,
            recovery: null,
            runtimeMetadata: runtimeMetadata(
                run.id,
                snapshot,
                acquired.lease.executionEpoch,
                run.createdAt,
                run.startedAt,
                finishedAt,
            ),
        }) as WorkflowResultEnvelope<WorkflowValue>;
        await this.persistTerminal(
            acquired,
            'completed',
            envelope,
            validatedOutput,
            null,
            null,
            finishedAt,
            ['running'],
            snapshot.resultDelivery,
        );
        return envelope;
    }

    private async finalizeWaiting(
        acquired: AcquiredRun,
        snapshot: RuntimeExecutableSnapshot,
        wait: WorkflowEngineWaitSignal,
    ): Promise<WorkflowResultEnvelope<WorkflowValue>> {
        const run = await this.readRun(acquired.run.id);
        if (run === null) throw new WorkflowEngineFenceError(`Workflow run "${acquired.run.id}" is missing.`);
        const identity = wait.requireAttemptIdentity();
        const currentWait = await this.dataSource.getRepository(WorkflowStepStateEntity).findOne({
            where: {
                id: identity.attemptId,
                workflowRunId: run.id,
                workflowName: identity.stateScope,
                stepId: wait.stepId,
                status: 'waiting',
                subjectDigest: identity.subjectDigest,
            },
        });
        if (currentWait === null) {
            throw new WorkflowEngineExecutionError(
                `Workflow wait attempt ${identity.attemptId} is missing or changed.`,
                'workflow.wait_identity_stale',
                'recovery',
                wait.stepId,
            );
        }
        const firstWait = await this.dataSource.getRepository(WorkflowStepStateEntity).findOne({
            where: {
                workflowRunId: run.id,
                workflowName: identity.stateScope,
                stepId: wait.stepId,
                status: 'waiting',
            },
            order: {finishedAt: 'ASC', id: 'ASC'},
        });
        const suspendedAt = firstWait?.finishedAt
            ?? currentWait.finishedAt
            ?? currentWait.createdAt;
        const waitLimit = snapshot.runtimePolicy.dependencyWait.maxSuspendedMs;
        const deadlineAt = waitLimit === 0 ? null : new Date(suspendedAt.getTime() + waitLimit);
        if (deadlineAt !== null && deadlineAt <= new Date()) {
            return this.finalizeFailure(
                acquired,
                snapshot,
                runtimeError(
                    'workflow.dependency_wait_exhausted',
                    'timeout',
                    `Workflow dependency wait at step "${wait.stepId}" exceeded its limit.`,
                    wait.stepId,
                ),
            );
        }
        const pendingPrompt = enrichWaitingPrompt(wait.prompt, suspendedAt, deadlineAt);
        const envelope = WorkflowResultEnvelopeSchema.parse({
            runId: run.id,
            status: 'waiting',
            output: null,
            error: null,
            recovery: null,
            runtimeMetadata: runtimeMetadata(
                run.id,
                snapshot,
                acquired.lease.executionEpoch,
                run.createdAt,
                run.startedAt,
                null,
            ),
        }) as WorkflowResultEnvelope<WorkflowValue>;
        const now = new Date();
        const pollAfterMs = pendingPollAfterMs(wait.prompt);
        const requestedWakeAt = pollAfterMs === null
            ? new Date(now.getTime() + snapshot.runtimePolicy.dependencyWait.wakeIntervalMs)
            : new Date(now.getTime() + pollAfterMs);
        const nextWakeAt = deadlineAt === null
            ? requestedWakeAt
            : new Date(Math.min(deadlineAt.getTime(), requestedWakeAt.getTime()));
        await this.dataSource.transaction(async (manager) => {
            await assertRunFence(manager, acquired, ['running', 'waiting']);
            await stopActiveBudgetSession(manager, acquired, now);
            const result = await manager.getRepository(WorkflowRunEntity)
                .createQueryBuilder().update()
                .set({
                    status: 'waiting',
                    pendingPromptJson: stableJson(pendingPrompt),
                    resultEnvelopeJson: stableJson(envelope),
                    heartbeatAt: now,
                    lockExpiresAt: nextWakeAt,
                    resumeRequestedAt: null,
                })
                .where('id = :id', {id: run.id})
                .andWhere('executionEpoch = :executionEpoch', {
                    executionEpoch: acquired.lease.executionEpoch,
                })
                .andWhere('leaseToken = :leaseToken', {leaseToken: acquired.lease.leaseToken})
                .andWhere('status IN (:...statuses)', {statuses: ['running', 'waiting']})
                .execute();
            if (result.affected !== 1) {
                throw new WorkflowEngineFenceError(
                    `Workflow run "${run.id}" waiting transition lost its execution fence.`,
                );
            }
        });
        this.emitProgress(run, null, {status: 'waiting'});
        this.emitRunWaiting(run, now);
        return envelope;
    }

    /**
     * Publishes the `workflow.run.waiting` lifecycle event.
     *
     * The type has always been declared and subscribed to (schedules, schedule tools) but was
     * never emitted. `pendingPrompt` stays null exactly as the terminal events do: wait prompts
     * carry question text and action requests, and this payload reaches schedule notification
     * rendering. Consumers that need the prompt must read the run.
     */
    private emitRunWaiting(run: WorkflowRunEntity, now: Date): void {
        if (this.events === undefined) return;
        const payload: WorkflowRunEventPayload = {
            type: 'workflow.run.waiting',
            workflowRunId: run.id,
            workflowName: run.workflowName,
            status: 'waiting',
            scope: run.scope,
            ownerUserId: run.ownerUserId,
            direction: run.direction,
            createdByUserId: run.createdByUserId,
            triggerAncestry: Object.freeze(parseTriggerAncestry(run.triggerAncestryJson)),
            startedAt: run.startedAt?.toISOString() ?? null,
            finishedAt: null,
            updatedAt: now.toISOString(),
            output: null,
            error: null,
            pendingPrompt: null,
        };
        try {
            this.events.emit(payload.type, payload);
        } catch (error) {
            this.logger.warn(
                `Workflow waiting event dispatch failed run=${run.id}: ${errorMessage(error)}`,
            );
        }
    }

    private async finalizeFailure(
        acquired: AcquiredRun,
        snapshot: Pick<
            RuntimeExecutableSnapshot,
            'catalogSnapshotHash' | 'graph' | 'outputSchema' | 'resultDelivery'
        >,
        error: WorkflowRuntimeError,
    ): Promise<WorkflowResultEnvelope<WorkflowValue>> {
        const finishedAt = new Date();
        const run = await this.readRun(acquired.run.id);
        if (run === null) throw new WorkflowEngineFenceError(`Workflow run "${acquired.run.id}" is missing.`);
        const envelope = WorkflowResultEnvelopeSchema.parse({
            runId: run.id,
            status: 'failed',
            output: null,
            error,
            recovery: null,
            runtimeMetadata: runtimeMetadata(
                run.id,
                snapshot,
                acquired.lease.executionEpoch,
                run.createdAt,
                run.startedAt ?? finishedAt,
                finishedAt,
            ),
        }) as WorkflowResultEnvelope<WorkflowValue>;
        await this.persistTerminal(
            acquired,
            'failed',
            envelope,
            null,
            error.message,
            null,
            finishedAt,
            ['running', 'waiting'],
            snapshot.resultDelivery,
        );
        return envelope;
    }

    private async finalizeCancelled(
        acquired: AcquiredRun,
        snapshot: RuntimeExecutableSnapshot,
    ): Promise<WorkflowResultEnvelope<WorkflowValue>> {
        await this.relations.requestCancellationCascade({
            parentWorkflowRunId: acquired.run.id,
        });
        const finishedAt = new Date();
        const run = await this.readRun(acquired.run.id);
        if (run === null) throw new WorkflowEngineFenceError(`Workflow run "${acquired.run.id}" is missing.`);
        const error = runtimeError(
            'workflow.cancelled',
            'cancelled',
            'Workflow execution was cancelled.',
        );
        const envelope = WorkflowResultEnvelopeSchema.parse({
            runId: run.id,
            status: 'cancelled',
            output: null,
            error,
            recovery: null,
            runtimeMetadata: runtimeMetadata(
                run.id,
                snapshot,
                acquired.lease.executionEpoch,
                run.createdAt,
                run.startedAt ?? finishedAt,
                finishedAt,
            ),
        }) as WorkflowResultEnvelope<WorkflowValue>;
        await this.persistTerminal(
            acquired,
            'cancelled',
            envelope,
            null,
            error.message,
            null,
            finishedAt,
            ['running', 'waiting', 'cancelling'],
            snapshot.resultDelivery,
        );
        return envelope;
    }

    private async finalizeRecoveryRequired(
        acquired: AcquiredRun,
        snapshot: RuntimeExecutableSnapshot,
        recovery: WorkflowEngineRecoverySignal,
    ): Promise<WorkflowResultEnvelope<WorkflowValue>> {
        const finishedAt = new Date();
        const run = await this.readRun(acquired.run.id);
        if (run === null) throw new WorkflowEngineFenceError(`Workflow run "${acquired.run.id}" is missing.`);
        const error = runtimeError(
            'workflow.external_outcome_ambiguous',
            'recovery',
            recovery.message,
            recovery.stepId,
            recovery.actionId,
        );
        const recoveryDescriptor = {
            reason: recovery.message,
            actionId: recovery.actionId,
            reconciliationRequired: true as const,
            authoritativeLookup: recovery.authoritativeLookup,
        };
        const envelope = WorkflowResultEnvelopeSchema.parse({
            runId: run.id,
            status: 'recovery_required',
            output: null,
            error,
            recovery: recoveryDescriptor,
            runtimeMetadata: runtimeMetadata(
                run.id,
                snapshot,
                acquired.lease.executionEpoch,
                run.createdAt,
                run.startedAt ?? finishedAt,
                finishedAt,
            ),
        }) as WorkflowResultEnvelope<WorkflowValue>;
        await this.persistTerminal(
            acquired,
            'recovery_required',
            envelope,
            null,
            error.message,
            recoveryDescriptor,
            finishedAt,
            ['running', 'recovery_required'],
            snapshot.resultDelivery,
        );
        return envelope;
    }

    private async persistTerminal(
        acquired: AcquiredRun,
        status: 'completed' | 'failed' | 'cancelled' | 'recovery_required',
        envelope: WorkflowResultEnvelope<WorkflowValue>,
        output: WorkflowValue | null,
        error: string | null,
        recovery: WorkflowValue | null,
        finishedAt: Date,
        allowedStatuses: readonly WorkflowRunStatus[],
        resultDelivery: 'channel' | 'none',
    ): Promise<void> {
        const publicationEnvelope = requireWorkflowValue(
            redactWorkflowSensitive(envelope),
            'Redacted workflow result envelope',
        );
        let committedCompletionSequence = acquired.run.completionSequence;
        await this.dataSource.transaction(async (manager) => {
            const current = await assertRunFence(manager, acquired, allowedStatuses);
            await stopActiveBudgetSession(manager, acquired, finishedAt);
            const completionSequence = current.completionSequence + 1;
            if (status !== 'completed') {
                await this.questions?.terminalizeOpenForRunWithManager(manager, {
                    workflowRunId: acquired.run.id,
                    terminalAt: finishedAt,
                });
            }
            await this.questions?.closeThreadBindingsForRunWithManager(manager, {
                workflowRunId: acquired.run.id,
                now: finishedAt,
            });
            const result = await manager.getRepository(WorkflowRunEntity)
                .createQueryBuilder().update()
                .set({
                    status,
                    outputsJson: status === 'completed' ? stableJson(output) : null,
                    error,
                    resultEnvelopeJson: stableJson(publicationEnvelope),
                    recoveryJson: recovery === null ? null : stableJson(recovery),
                    pendingPromptJson: null,
                    completionSequence,
                    finishedAt,
                    heartbeatAt: finishedAt,
                    lockExpiresAt: finishedAt,
                })
                .where('id = :id', {id: acquired.run.id})
                .andWhere('executionEpoch = :executionEpoch', {
                    executionEpoch: acquired.lease.executionEpoch,
                })
                .andWhere('leaseToken = :leaseToken', {
                    leaseToken: acquired.lease.leaseToken,
                })
                .andWhere('status IN (:...statuses)', {statuses: allowedStatuses})
                .execute();
            if (result.affected !== 1) {
                throw new WorkflowEngineFenceError(
                    `Workflow run "${acquired.run.id}" terminal transition lost its execution fence.`,
                );
            }
            if (status !== 'completed') {
                await this.actionSets?.terminalizeOpenApprovalsByRunWithManager(manager, {
                    workflowRunId: acquired.run.id,
                    terminalStatus: status,
                    reason: error ?? status,
                    now: finishedAt,
                });
            }
            await this.attestTerminalChildRelationWithManager(
                manager,
                acquired,
                status,
                completionSequence,
                publicationEnvelope,
                finishedAt,
            );
            await this.outbox.enqueueWithManager(manager, {
                workflowRunId: acquired.run.id,
                completionSequence,
                destination: resultDestination(current, resultDelivery),
                envelope: publicationEnvelope,
            });
            committedCompletionSequence = completionSequence;
        });
        this.emitProgress(acquired.run, null, {
            status,
            completionSequence: committedCompletionSequence,
        });
    }

    private async attestTerminalChildRelationWithManager(
        manager: EntityManager,
        acquired: AcquiredRun,
        status: 'completed' | 'failed' | 'cancelled' | 'recovery_required',
        completionSequence: number,
        envelope: WorkflowValue,
        finishedAt: Date,
    ): Promise<void> {
        const relations = manager.getRepository(WorkflowRunRelationEntity);
        const relation = await relations.findOneBy({
            childWorkflowRunId: acquired.run.id,
        });
        if (relation === null) return;
        if (relation.childExecutionEpoch !== acquired.lease.executionEpoch) {
            throw new WorkflowEngineFenceError(
                `Child workflow relation "${relation.id}" does not match execution epoch `
                + `${acquired.lease.executionEpoch}.`,
            );
        }
        const resultDigest = stableSha256(envelope);
        if (relation.status === 'active' || relation.status === 'cancelling') {
            const updated = await relations.createQueryBuilder().update()
                .set({
                    status,
                    terminalStatus: status,
                    terminalCompletionSequence: completionSequence,
                    terminalResultDigest: resultDigest,
                    terminalAt: finishedAt,
                })
                .where('id = :id', {id: relation.id})
                .andWhere('childExecutionEpoch = :childExecutionEpoch', {
                    childExecutionEpoch: acquired.lease.executionEpoch,
                })
                .andWhere(`status IN ('active', 'cancelling')`)
                .execute();
            if (updated.affected !== 1) {
                throw new WorkflowEngineFenceError(
                    `Child workflow relation "${relation.id}" changed during terminal commit.`,
                );
            }
        } else if (
            relation.status !== status
            || relation.terminalStatus !== status
            || relation.terminalCompletionSequence !== completionSequence
            || relation.terminalResultDigest !== resultDigest
        ) {
            throw new WorkflowEngineStateConflictError(
                `Child workflow relation "${relation.id}" has a conflicting terminal attestation.`,
            );
        }
        await manager.getRepository(WorkflowRunEntity).createQueryBuilder().update()
            .set({
                resumeRequestedAt: finishedAt,
                lockExpiresAt: finishedAt,
            })
            .where('id = :id', {id: relation.parentWorkflowRunId})
            .andWhere(`status = 'waiting'`)
            .andWhere('resumeRequestedAt IS NULL')
            .execute();
    }

    private async loadAndValidateSnapshot(
        run: WorkflowRunEntity,
    ): Promise<RuntimeExecutableSnapshot> {
        let snapshot: RuntimeExecutableSnapshot;
        try {
            snapshot = this.liveExecutables === undefined
                ? RuntimeExecutableSnapshotSchema.parse(
                    WorkflowLiveExecutableRegistryService.get(run.id) ?? (() => {
                        throw new WorkflowEngineExecutionError(
                            'The live workflow definition is unavailable after process restart.',
                            'workflow.definition_unavailable',
                            'availability',
                        );
                    })(),
                )
                : await this.liveExecutables.resolveParsed(
                    run,
                    RuntimeExecutableSnapshotSchema,
                );
            if (!isCurrentCompiledWorkflowGraph(snapshot.graph)) {
                throw new WorkflowEngineExecutionError(
                    'The live workflow uses an unsupported compiled graph version.',
                    'workflow.compiled_graph_unsupported',
                    'validation',
                );
            }
            if (!runMatchesExecutableSource(run, snapshot.source) || run.workflowName !== snapshot.graph.name) {
                throw new WorkflowEngineExecutionError(
                    'The live workflow identity does not match the workflow run.',
                    'workflow.definition_identity_mismatch',
                    'validation',
                );
            }
        } catch (error) {
            if (error instanceof WorkflowEngineExecutionError) throw error;
            throw new WorkflowEngineExecutionError(
                `The live executable registry is unavailable: ${errorMessage(error)}`,
                'workflow.definition_unavailable',
                'availability',
            );
        }
        if (run.launchInputDigest !== snapshot.inputDigest) {
            throw new WorkflowEngineExecutionError(
                'Executable snapshot input does not match the admitted input digest.',
                'workflow.snapshot_input_mismatch',
                'validation',
            );
        }
        if (
            run.launchCapabilityDigest
            !== executableSnapshotCapabilityDigest(snapshot)
        ) {
            throw new WorkflowEngineExecutionError(
                'Executable snapshot capabilities do not match the admitted capability digest.',
                'workflow.snapshot_capability_mismatch',
                'validation',
            );
        }
        if (snapshot.approval.policyDigest !== stableSha256(snapshot.approval.policy)) {
            throw new WorkflowEngineExecutionError(
                'Executable snapshot approval policy digest is inconsistent.',
                'workflow.snapshot_approval_policy_mismatch',
                'validation',
            );
        }
        if (snapshot.source.type === 'dynamic-v1') {
            const subject = snapshot.dynamicLaunchApprovalSubject;
            const teamId = run.scope === 'team' ? run.direction : null;
            if (
                subject === null
                || subject.ownerUserId !== run.createdByUserId
                || subject.ownerTeamId !== teamId
                || subject.policyDigest !== snapshot.approval.policyDigest
                || (
                    subject.workflowName === run.workflowName
                    && (
                        subject.rootWorkflowRunId !== run.id
                        || subject.graphDigest !== snapshot.graph.graphDigest
                        || subject.inputDigest !== snapshot.inputDigest
                        || subject.launchCapabilityDigest !== run.launchCapabilityDigest
                        || subject.requiresApproval !== (
                            subject.requiredApproval === 'none'
                                ? false
                                : requiresApprovalForAction(
                                    snapshot.approval.policy,
                                    subject.requiredApproval,
                                ).requiresApproval
                        )
                    )
                )
            ) {
                throw new WorkflowEngineExecutionError(
                    'Dynamic launch approval subject does not match the workflow run.',
                    'workflow.dynamic_launch_approval_invalid',
                    'validation',
                );
            }
        }
        if (run.launchExecutableDigest !== snapshot.graph.graphDigest) {
            throw new WorkflowEngineExecutionError(
                'Executable snapshot graph does not match the admitted graph digest.',
                'workflow.snapshot_graph_mismatch',
                'validation',
            );
        }
        if (run.launchPolicyDigest !== snapshot.approval.policyDigest) {
            throw new WorkflowEngineExecutionError(
                'Executable snapshot approval policy does not match the admitted policy digest.',
                'workflow.snapshot_approval_policy_mismatch',
                'validation',
            );
        }
        if (snapshot.runtimePolicyDigest !== stableSha256(snapshot.runtimePolicy)) {
            throw new WorkflowEngineExecutionError(
                'Executable snapshot runtime policy digest is inconsistent.',
                'workflow.snapshot_runtime_policy_mismatch',
                'validation',
            );
        }
        const root = requiredDefinition(snapshot, snapshot.graph.name);
        if (
            (snapshot.source.type === 'catalog-v1'
                && root.workflowConfigId !== snapshot.source.workflowConfigId)
            || root.graphDigest !== snapshot.graph.graphDigest
            || stableJson(root.graph) !== stableJson(snapshot.graph)
        ) {
            throw new WorkflowEngineExecutionError(
                'Executable snapshot root definition is inconsistent.',
                'workflow.snapshot_root_mismatch',
                'validation',
            );
        }
        const definitions = new Set<string>();
        for (const definition of snapshot.definitions) {
            if (definitions.has(definition.name)) {
                throw new WorkflowEngineExecutionError(
                    `Executable snapshot repeats workflow "${definition.name}".`,
                    'workflow.snapshot_definition_duplicate',
                    'validation',
                );
            }
            definitions.add(definition.name);
            assertGraphDigest(definition.graph);
            const reachability = requiredRuntimeDefinitionReachability(
                snapshot,
                definition.name,
            );
            for (const childName of [
                ...reachability.reachableChildWorkflowNames,
                ...reachability.dynamicChildWorkflowNames,
            ]) {
                if (!snapshot.definitions.some((candidate) => candidate.name === childName)) {
                    throw new WorkflowEngineExecutionError(
                        `Executable snapshot omits child workflow "${childName}".`,
                        'workflow.snapshot_child_missing',
                        'validation',
                    );
                }
            }
        }
        const expectedModelDecisions = new Set<string>();
        const expectedAgentSnapshots = new Set<string>();
        const expectedActionBindings = new Set<string>();
        const expectedQuestionBindings = new Set<string>();
        for (const definition of snapshot.definitions) {
            const reachability = requiredRuntimeDefinitionReachability(
                snapshot,
                definition.name,
            );
            for (const node of definition.graph.nodes) {
                if (!isWorkflowStepAdmitted(reachability, node.id)) continue;
                if ('agent' in node.definition) {
                    const decision = requiredModelDecision(
                        snapshot,
                        definition.name,
                        node.id,
                    );
                    const agent = requiredAgentSnapshot(
                        snapshot,
                        definition.name,
                        node.definition.agent,
                    );
                    if (
                        decision.agentName !== node.definition.agent
                        || decision.agentConfigDigest !== agent.configDigest
                        || decision.toolCapabilityDigest !== agent.toolCapabilityDigest
                        || stableJson(decision.allowedToolNames)
                            !== stableJson(agent.tools.map(({name}) => name))
                        || new Set(decision.integrationBindingRefs).size
                            !== decision.integrationBindingRefs.length
                    ) {
                        throw new WorkflowEngineExecutionError(
                            `Executable snapshot model decision for `
                            + `"${definition.name}.${node.id}" is inconsistent with its `
                            + 'immutable agent capability envelope.',
                            'workflow.model_decision_invalid',
                            'validation',
                            node.id,
                        );
                    }
                    expectedModelDecisions.add(`${definition.name}\0${node.id}`);
                    expectedAgentSnapshots.add(
                        workflowAgentKey(definition.name, node.definition.agent),
                    );
                }
                const mutationActionBinding = expectedMutationToolBinding(node);
                if (mutationActionBinding !== null) {
                    requiredActionBinding(
                        snapshot,
                        definition.name,
                        node.id,
                        mutationActionBinding.actionId,
                        mutationActionBinding.operation,
                    );
                    expectedActionBindings.add(
                        `${definition.name}\0${node.id}\0${mutationActionBinding.actionId}`,
                    );
                }
                if ('questionSet' in node.definition) {
                    requiredQuestionResponderBinding(snapshot, definition.name, node.id);
                    expectedQuestionBindings.add(`${definition.name}\0${node.id}`);
                }
            }
        }
        if (
            snapshot.modelDecisions.length !== expectedModelDecisions.size
            || snapshot.agentSnapshots.length !== expectedAgentSnapshots.size
            || snapshot.actionBindings.length !== expectedActionBindings.size
            || snapshot.questionResponderBindings.length !== expectedQuestionBindings.size
        ) {
            throw new WorkflowEngineExecutionError(
                'Executable snapshot contains unused or duplicate runtime admission bindings.',
                'workflow.snapshot_admission_binding_mismatch',
                'validation',
            );
        }
        return snapshot;
    }

    private async claimCandidateWithManager(
        manager: EntityManager,
        repository: Repository<WorkflowRunEntity>,
        candidate: WorkflowRunEntity | null,
        workerId: string,
        now: Date,
    ): Promise<AcquiredRun | null> {
        if (candidate === null) return null;
        const leaseToken = randomUUID();
        const leaseTtlMs = runtimePolicyLeaseTtl(candidate.runtimePolicyJson);
        const leaseExpiresAt = new Date(now.getTime() + leaseTtlMs);
        const nextStatus: WorkflowRunStatus =
            candidate.status === 'cancelling' ? 'cancelling' : 'running';
        const executionEpoch = candidate.executionEpoch + 1;
        const startedAt = candidate.startedAt ?? now;
        const acquisitionEnvelope = WorkflowResultEnvelopeSchema.parse({
            runId: candidate.id,
            status: nextStatus,
            output: null,
            error: null,
            recovery: null,
            runtimeMetadata: runtimeMetadata(
                candidate.id,
                fallbackSnapshotMetadata(candidate),
                executionEpoch,
                candidate.createdAt,
                startedAt,
                null,
            ),
        });
        const result = await repository.createQueryBuilder().update()
            .set({
                status: nextStatus,
                leaseOwnerId: workerId,
                leaseToken,
                executionEpoch: () => '"executionEpoch" + 1',
                heartbeatAt: now,
                lockExpiresAt: leaseExpiresAt,
                startedAt,
                resumeRequestedAt: null,
                pendingPromptJson: nextStatus === 'running'
                    ? null
                    : candidate.pendingPromptJson,
                resultEnvelopeJson: stableJson(acquisitionEnvelope),
            })
            .where('id = :id', {id: candidate.id})
            .andWhere('executionEpoch = :executionEpoch', {
                executionEpoch: candidate.executionEpoch,
            })
            .andWhere('leaseToken = :leaseToken', {leaseToken: candidate.leaseToken})
            .andWhere('status = :status', {status: candidate.status})
            .execute();
        if (result.affected !== 1) return null;
        const run = await repository.findOneByOrFail({id: candidate.id});
        await this.relations.adoptChildExecutionEpochWithManager(manager, {
            childWorkflowRunId: run.id,
            previousExecutionEpoch: candidate.executionEpoch,
            executionEpoch: run.executionEpoch,
            leaseToken,
            now,
        });
        await startActiveBudgetSession(
            manager,
            run,
            candidate,
            parseRuntimePolicy(run.runtimePolicyJson),
            leaseToken,
            now,
        );
        return {
            run,
            lease: {
                runId: run.id,
                workerId,
                executionEpoch: run.executionEpoch,
                leaseToken,
                leaseExpiresAt,
            },
        };
    }

    private loadConnectionBindings(run: WorkflowRunEntity): Readonly<Record<string, unknown>> {
        let raw: unknown;
        try {
            raw = JSON.parse(run.connectionBindingsJson) as unknown;
        } catch (error) {
            throw new WorkflowEngineExecutionError(
                `Connection bindings are invalid: ${errorMessage(error)}`,
                'workflow.connection_bindings_invalid',
                'validation',
            );
        }
        return ConnectionBindingsSchema.parse(raw);
    }

    private async assertActiveLease(acquired: AcquiredRun): Promise<WorkflowRunEntity> {
        const run = await this.readRun(acquired.run.id);
        if (
            run === null
            || run.executionEpoch !== acquired.lease.executionEpoch
            || run.leaseToken !== acquired.lease.leaseToken
            || !['running', 'cancelling'].includes(run.status)
        ) {
            throw new WorkflowEngineFenceError(
                `Workflow run "${acquired.run.id}" execution lease is stale.`,
            );
        }
        if (run.status === 'cancelling' || run.cancellationRequestedAt !== null) {
            throw new WorkflowEngineCancellationSignal();
        }
        return run;
    }

    private startLeaseHeartbeat(
        acquired: AcquiredRun,
        policy: WorkflowRuntimePolicy,
        abort: AbortController,
    ): () => void {
        let stopped = false;
        let renewing = false;
        const timer = setInterval(() => {
            if (stopped || renewing) return;
            renewing = true;
            void this.renewLease(acquired, policy)
                .catch((error: unknown) => { abort.abort(new WorkflowEngineFenceError(
                    `Workflow run "${acquired.run.id}" lease renewal failed: `
                    + errorMessage(error),
                )); })
                .finally(() => {
                    renewing = false;
                });
        }, policy.dependencyWait.leaseRenewalIntervalMs);
        timer.unref();
        return () => {
            stopped = true;
            clearInterval(timer);
        };
    }

    private async withDeadline<T>(
        context: RuntimeContext,
        execute: (signal: AbortSignal) => Promise<T>,
        localLimitMs?: number,
    ): Promise<T> {
        context.budget.assertWallClock();
        const remaining = workflowActionDeadlineMs(
            context.budget.remainingWallClockMs(),
            localLimitMs,
        );
        const abort = new AbortController();
        let rejectControl: ((reason: Error) => void) | null = null;
        const control = new Promise<never>((_resolve, reject) => {
            rejectControl = reject;
        });
        const forwardAbort = () => {
            const reason = abortReason(
                context.signal.reason,
                `Workflow run "${context.acquired.run.id}" execution was aborted.`,
            );
            abort.abort(reason);
            rejectControl?.(reason);
        };
        if (context.signal.aborted) {
            forwardAbort();
        } else {
            context.signal.addEventListener('abort', forwardAbort, {once: true});
        }
        const timer = setTimeout(() => {
            const error = new WorkflowEngineExecutionError(
                'Workflow active wall-clock limit is exhausted.',
                'workflow.wall_clock_exhausted',
                'timeout',
            );
            abort.abort(error);
            rejectControl?.(error);
        }, remaining);
        try {
            return await Promise.race([
                Promise.resolve().then(() => execute(abort.signal)),
                control,
            ]);
        } finally {
            clearTimeout(timer);
            context.signal.removeEventListener('abort', forwardAbort);
            rejectControl = null;
        }
    }

    private async readRun(runId: string): Promise<WorkflowRunEntity | null> {
        return this.dataSource.getRepository(WorkflowRunEntity).findOneBy({id: runId});
    }

    private async markChildRelationTerminal(child: WorkflowRunEntity): Promise<void> {
        const relation = await this.dataSource.getRepository(WorkflowRunRelationEntity)
            .findOneBy({childWorkflowRunId: child.id});
        if (
            relation === null
            || (relation.status !== 'active' && relation.status !== 'cancelling')
        ) return;
        await this.relations.markChildTerminal({childWorkflowRunId: child.id});
    }

}

function ambiguousActionRecoveryMessage(
    actionId: string,
    evidence: WorkflowValue,
): string {
    const diagnostic = workflowActionDispatchFailureDiagnostic(evidence);
    const summary = `External action "${actionId}" has an ambiguous outcome.`;
    return diagnostic === null
        ? summary
        : `${summary} Dispatch failure: ${diagnostic}`;
}

function notAppliedActionMessage(
    toolId: string,
    evidence: WorkflowValue,
): string {
    const diagnostic = workflowActionFailureDiagnostic(evidence);
    const summary = `Mutation Tool "${toolId}" was not applied.`;
    return diagnostic === null ? summary : `${summary} Cause: ${diagnostic}`;
}

function isWorkflowInputValidatorFailure(
    error: unknown,
): error is WorkflowInputValidatorFailureError {
    return error instanceof WorkflowInputValidatorFailureError
        || (
            typeof error === 'object'
            && error !== null
            && 'name' in error
            && 'code' in error
            && 'message' in error
            && (error as {name: unknown}).name === 'WorkflowInputValidatorFailureError'
            && typeof (error as {code: unknown}).code === 'string'
            && typeof (error as {message: unknown}).message === 'string'
        );
}

class RuntimeBudget {
    private agentCalls = 0;
    private toolCalls = 0;
    private selectedItems = 0;
    private loopIterations = 0;
    private readonly reservationKeys = new Set<string>();

    private constructor(
        private readonly policy: WorkflowRuntimePolicy,
        private readonly activeWallClockMs: number,
        private readonly activeSessionStartedAt: Date,
    ) {}

    static async load(
        dataSource: DataSource,
        runId: string,
        policy: WorkflowRuntimePolicy,
        leaseToken: string,
    ): Promise<RuntimeBudget> {
        const account = await dataSource.getRepository(WorkflowBudgetAccountEntity)
            .findOneBy({workflowRunId: runId});
        if (
            account === null
            || account.activeSessionStartedAt === null
            || account.activeSessionToken !== leaseToken
        ) {
            throw new WorkflowEngineExecutionError(
                'Workflow active-time budget session is missing or fenced.',
                'workflow.active_budget_missing',
                'recovery',
            );
        }
        const budget = new RuntimeBudget(
            policy,
            account.activeWallClockMs,
            account.activeSessionStartedAt,
        );
        const rows = await dataSource.getRepository(WorkflowStepStateEntity).find({
            where: {workflowRunId: runId},
            order: {id: 'ASC'},
        });
        const persistedReservations = new Map<string, AttemptUsage>();
        for (const row of rows) {
            const metadata = parseStepMetadata(row.metadataJson);
            const reservations = metadata.reservations.length > 0
                ? metadata.reservations
                : metadata.reservationKey === undefined || metadata.reservationKey === null
                    ? []
                    : [{key: metadata.reservationKey, usage: metadata.usage}];
            if (reservations.length === 0) {
                budget.agentCalls += metadata.usage.agentCalls;
                budget.toolCalls += metadata.usage.toolCalls;
                budget.selectedItems += metadata.usage.selectedItems;
                budget.loopIterations += metadata.usage.loopIterations;
                continue;
            }
            for (const reservation of reservations) {
                const existing = persistedReservations.get(reservation.key);
                if (existing !== undefined) {
                    if (stableJson(existing) !== stableJson(reservation.usage)) {
                        throw new WorkflowEngineExecutionError(
                            `Workflow budget reservation "${reservation.key}" has conflicting `
                            + 'persisted usage.',
                            'workflow.budget_reservation_conflict',
                            'recovery',
                        );
                    }
                    continue;
                }
                persistedReservations.set(reservation.key, reservation.usage);
                budget.reservationKeys.add(reservation.key);
                budget.agentCalls += reservation.usage.agentCalls;
                budget.toolCalls += reservation.usage.toolCalls;
                budget.selectedItems += reservation.usage.selectedItems;
                budget.loopIterations += reservation.usage.loopIterations;
            }
        }
        budget.assertCurrent();
        return budget;
    }

    reserve(usage: AttemptUsage, reservationKey: string): boolean {
        return this.reserveOnce(usage, reservationKey);
    }

    reserveOnce(usage: AttemptUsage, reservationKey: string): boolean {
        if (this.reservationKeys.has(reservationKey)) return false;
        this.agentCalls += usage.agentCalls;
        this.toolCalls += usage.toolCalls;
        this.selectedItems += usage.selectedItems;
        this.loopIterations += usage.loopIterations;
        this.assertCurrent();
        this.reservationKeys.add(reservationKey);
        return true;
    }

    assertContext(value: unknown, label: string): void {
        const bytes = Buffer.byteLength(stableJson(value), 'utf8');
        if (exceedsWorkflowRuntimeLimit(bytes, this.policy.limits.contextBytes)) {
            throw new WorkflowEngineExecutionError(
                `${label} is ${bytes} bytes, context limit is ${this.policy.limits.contextBytes}.`,
                'workflow.context_bytes_exhausted',
                'budget',
            );
        }
    }

    assertOutput(value: unknown, label: string): void {
        const bytes = Buffer.byteLength(stableJson(value), 'utf8');
        if (exceedsWorkflowRuntimeLimit(bytes, this.policy.limits.outputBytes)) {
            throw new WorkflowEngineExecutionError(
                `${label} is ${bytes} bytes, output limit is ${this.policy.limits.outputBytes}.`,
                'workflow.output_bytes_exhausted',
                'budget',
            );
        }
    }

    assertWallClock(): void {
        if (this.remainingWallClockMs() <= 0) {
            throw new WorkflowEngineExecutionError(
                'Workflow active wall-clock limit is exhausted.',
                'workflow.wall_clock_exhausted',
                'timeout',
            );
        }
    }

    remainingWallClockMs(): number {
        if (isUnlimitedWorkflowRuntimeLimit(this.policy.limits.wallClockMs)) {
            return Number.POSITIVE_INFINITY;
        }
        return Math.max(
            0,
            this.policy.limits.wallClockMs
            - this.activeWallClockMs
            - Math.max(0, Date.now() - this.activeSessionStartedAt.getTime()),
        );
    }

    private assertCurrent(): void {
        const limits = this.policy.limits;
        if (exceedsWorkflowRuntimeLimit(this.agentCalls, limits.agentCalls)) {
            throw budgetExceeded('agent calls', limits.agentCalls);
        }
        if (exceedsWorkflowRuntimeLimit(this.toolCalls, limits.toolCalls)) {
            throw budgetExceeded('tool calls', limits.toolCalls);
        }
        if (exceedsWorkflowRuntimeLimit(this.selectedItems, limits.selectedItems)) {
            throw budgetExceeded('selected items', limits.selectedItems);
        }
        if (exceedsWorkflowRuntimeLimit(this.loopIterations, limits.loopIterations)) {
            throw budgetExceeded('loop iterations', limits.loopIterations);
        }
        this.assertWallClock();
    }
}

function requiredDefinition(
    snapshot: Pick<RuntimeExecutableSnapshot, 'definitions'>,
    name: string,
): RuntimeExecutableDefinition {
    const definition = snapshot.definitions.find((candidate) => candidate.name === name);
    if (definition === undefined) {
        throw new WorkflowEngineExecutionError(
            `Executable snapshot has no workflow definition "${name}".`,
            'workflow.snapshot_definition_missing',
            'validation',
        );
    }
    return definition;
}

function requiredRuntimeDefinitionReachability(
    snapshot: Pick<RuntimeExecutableSnapshot, 'reachability'>,
    workflowName: string,
): RuntimeExecutableSnapshot['reachability']['definitions'][number] {
    const reachability = snapshot.reachability.definitions.find((candidate) =>
        candidate.workflowName === workflowName
    );
    if (reachability === undefined) {
        throw new WorkflowEngineExecutionError(
            `Executable snapshot has no reachability attestation for "${workflowName}".`,
            'workflow.snapshot_reachability_missing',
            'validation',
        );
    }
    return reachability;
}

function isRuntimeStepAdmitted(
    snapshot: Pick<RuntimeExecutableSnapshot, 'reachability'>,
    workflowName: string,
    stepId: string,
): boolean {
    return isWorkflowStepAdmitted(
        requiredRuntimeDefinitionReachability(snapshot, workflowName),
        stepId,
    );
}

function nodeMaySuspend(
    node: CompiledWorkflowNode,
    definitions: ReadonlyMap<string, RuntimeExecutableDefinition>,
    visiting: ReadonlySet<string> = new Set(),
): boolean {
    if (isMutationToolNode(node)) return true;
    return stepMaySuspend(node.definition, definitions, visiting);
}

function definitionMaySuspend(
    workflowName: string,
    definitions: ReadonlyMap<string, RuntimeExecutableDefinition>,
    visiting = new Set<string>(),
): boolean {
    if (visiting.has(workflowName)) return true;
    const definition = definitions.get(workflowName);
    if (definition === undefined) return true;
    const next = new Set(visiting);
    next.add(workflowName);
    return definition.graph.nodes.some((node) =>
        nodeMaySuspend(node, definitions, next)
    );
}

function stepMaySuspend(
    step: WorkflowStep,
    definitions: ReadonlyMap<string, RuntimeExecutableDefinition>,
    visiting: ReadonlySet<string>,
): boolean {
    if ('questionSet' in step) return true;
    if ('workflow' in step) {
        return step.execution === 'persistedChild'
            || definitionMaySuspend(step.workflow, definitions, new Set(visiting));
    }
    if ('forEach' in step) {
        return step.forEach.execution === 'persistedChild'
            || definitionMaySuspend(step.forEach.workflow, definitions, new Set(visiting));
    }
    if ('repeat' in step) return true;
    if ('branch' in step) {
        const targets = [
            ...step.branch.cases.map(({target}) => target),
            ...(step.branch.default === undefined ? [] : [step.branch.default]),
        ];
        return targets.some((target) =>
            'workflow' in target
            && (
                target.execution === 'persistedChild'
                || definitionMaySuspend(target.workflow, definitions, new Set(visiting))
            )
        );
    }
    return false;
}

function requiredContract(
    context: RuntimeContext,
    contractId: string,
    definition: RuntimeExecutableDefinition,
): Readonly<Record<string, unknown>> {
    const cacheKey = `${definition.graphDigest}:${contractId}`;
    const cached = context.contractBundles.get(cacheKey);
    if (cached !== undefined) return cached;
    if (Object.prototype.hasOwnProperty.call(context.contracts, contractId)) {
        const bundled = bundleContractSchema(contractId, context.contracts);
        context.contractBundles.set(cacheKey, bundled);
        return bundled;
    }
    if (definition.graph.inputSchema === contractId) {
        const bundled = bundleContractSchema(contractId, {
            ...context.contracts,
            [contractId]: definition.inputSchema,
        });
        context.contractBundles.set(cacheKey, bundled);
        return bundled;
    }
    if (definition.graph.outputSchema === contractId) {
        const bundled = bundleContractSchema(contractId, {
            ...context.contracts,
            [contractId]: definition.outputSchema,
        });
        context.contractBundles.set(cacheKey, bundled);
        return bundled;
    }
    throw new WorkflowEngineExecutionError(
        `Executable snapshot has no contract "${contractId}".`,
        'workflow.snapshot_contract_missing',
        'validation',
    );
}

function rawContractSchema(
    context: RuntimeContext,
    contractId: string,
    definition: RuntimeExecutableDefinition,
): Readonly<Record<string, unknown>> {
    if (Object.prototype.hasOwnProperty.call(context.contracts, contractId)) {
        return context.contracts[contractId];
    }
    if (definition.graph.inputSchema === contractId) {
        return definition.inputSchema;
    }
    if (definition.graph.outputSchema === contractId) {
        return definition.outputSchema;
    }
    throw new WorkflowEngineExecutionError(
        `Executable snapshot has no contract "${contractId}".`,
        'workflow.snapshot_contract_missing',
        'validation',
    );
}

function requiredModelDecision(
    snapshot: Pick<RuntimeExecutableSnapshot, 'modelDecisions'>,
    workflowName: string,
    stepId: string,
): WorkflowEngineModelDecision {
    const candidates = snapshot.modelDecisions.filter((decision) =>
        decision.workflowName === workflowName && decision.stepId === stepId
    );
    if (candidates.length !== 1) {
        throw new WorkflowEngineExecutionError(
            `Executable snapshot requires exactly one model decision for `
            + `"${workflowName}.${stepId}", found ${candidates.length}.`,
            'workflow.model_decision_invalid',
            'validation',
            stepId,
        );
    }
    return candidates[0];
}

function requiredActionBinding(
    snapshot: Pick<RuntimeExecutableSnapshot, 'actionBindings'>,
    workflowName: string,
    stepId: string,
    actionId: string,
    operation: string,
): RuntimeExecutableSnapshot['actionBindings'][number] {
    const candidates = snapshot.actionBindings.filter((binding) =>
        binding.workflowName === workflowName
        && binding.stepId === stepId
        && binding.actionId === actionId
        && binding.operation === operation
    );
    if (candidates.length !== 1) {
        throw new WorkflowEngineExecutionError(
            `Executable snapshot requires exactly one action binding for `
            + `"${workflowName}.${stepId}.${actionId}", found ${candidates.length}.`,
            'workflow.action_admission_invalid',
            'validation',
            stepId,
            actionId,
        );
    }
    return candidates[0];
}

function inputValidatorRuntimeBinding(
    snapshot: Pick<RuntimeExecutableSnapshot, 'inputValidatorBindings'>,
    workflowName: string,
    validatorName: string,
): RuntimeExecutableSnapshot[
    'inputValidatorBindings'
][number]['packageRuntimeBinding'] | undefined {
    const rawBindings = (
        snapshot as {inputValidatorBindings?: RuntimeExecutableSnapshot['inputValidatorBindings']}
    ).inputValidatorBindings;
    const bindings = Array.isArray(rawBindings) ? rawBindings : [];
    const candidates = bindings.filter((binding) =>
        binding.workflowName === workflowName
        && binding.validatorName === validatorName
    );
    if (candidates.length === 0) return undefined;
    if (candidates.length !== 1) {
        throw new WorkflowEngineExecutionError(
            `Executable snapshot has duplicate package bindings for input validator `
            + `"${workflowName}.${validatorName}".`,
            'workflow.input_validator_binding_invalid',
            'validation',
        );
    }
    return candidates[0].packageRuntimeBinding;
}

function resolveActionRequestBinding(
    admission: RuntimeExecutableSnapshot['actionBindings'][number],
    request: Readonly<Record<string, unknown>>,
    stepId: string,
    actionId: string,
): {bindingRefs: string[]; selectedBindingRef: string | null} {
    const policy = admission.requestBindingRef;
    if (policy === null) {
        return {
            bindingRefs: [...admission.bindingRefs],
            selectedBindingRef: null,
        };
    }
    let selected: unknown = request;
    for (const segment of policy.path) {
        if (!isRecord(selected)) {
            selected = undefined;
            break;
        }
        selected = selected[segment];
    }
    if (selected === undefined || selected === null || selected === '') {
        if (policy.required) {
            throw new WorkflowEngineExecutionError(
                `Action "${actionId}" has no required opaque connection binding ref.`,
                'workflow.action_binding_invalid',
                'validation',
                stepId,
                actionId,
            );
        }
        return {
            bindingRefs: [...admission.bindingRefs],
            selectedBindingRef: null,
        };
    }
    const bindingRef = WorkflowEngineBindingRefSchema.safeParse(selected);
    if (
        !bindingRef.success
        || !admission.selectableBindingRefs.includes(bindingRef.data)
    ) {
        throw new WorkflowEngineExecutionError(
            `Action "${actionId}" connection binding ref is not part of its immutable admission.`,
            'workflow.action_binding_invalid',
            'validation',
            stepId,
            actionId,
        );
    }
    return {
        bindingRefs: [...new Set([...admission.bindingRefs, bindingRef.data])].sort(),
        selectedBindingRef: bindingRef.data,
    };
}

function requiredQuestionResponderBinding(
    snapshot: Pick<RuntimeExecutableSnapshot, 'questionResponderBindings'>,
    workflowName: string,
    stepId: string,
): RuntimeExecutableSnapshot['questionResponderBindings'][number] {
    const candidates = snapshot.questionResponderBindings.filter((binding) =>
        binding.workflowName === workflowName && binding.stepId === stepId
    );
    if (candidates.length !== 1) {
        throw new WorkflowEngineExecutionError(
            `Executable snapshot requires exactly one responder binding for `
            + `"${workflowName}.${stepId}", found ${candidates.length}.`,
            'workflow.question_responder_binding_invalid',
            'validation',
            stepId,
        );
    }
    return candidates[0];
}

function workflowStepIntegrationAliases(
    definition: CompiledWorkflowNode['definition'],
    routing: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
    const mappings = 'integrations' in definition && definition.integrations !== undefined
        ? definition.integrations
        : {};
    return Object.fromEntries(Object.entries(mappings).map(([provider, alias]) => [
        provider,
        routing[alias] ?? alias,
    ]));
}

function requiredActionExecutionBindings(
    connectionBindings: Readonly<Record<string, unknown>>,
    bindingRefs: readonly string[],
): WorkflowEngineIntegrationCredentialBinding[] {
    const rawBindings = connectionBindings.integrations;
    if (!Array.isArray(rawBindings)) {
        throw new WorkflowEngineExecutionError(
            'Immutable integration bindings are missing from the workflow run.',
            'workflow.action_bindings_missing',
            'validation',
        );
    }
    const parsed = rawBindings.map((binding) =>
        WorkflowEngineIntegrationCredentialBindingSchema.parse(binding)
    );
    return [...new Set(bindingRefs)].sort().map((bindingRef) => {
        const matches = parsed.filter((binding) => binding.bindingRef === bindingRef);
        if (matches.length !== 1) {
            throw new WorkflowEngineExecutionError(
                `Workflow action binding "${bindingRef}" resolved to ${matches.length} `
                + 'persisted credentials.',
                'workflow.action_binding_invalid',
                'validation',
            );
        }
        return matches[0];
    });
}

function requiredAgentSnapshot(
    snapshot: Pick<RuntimeExecutableSnapshot, 'agentSnapshots'>,
    workflowName: string,
    agentName: string,
): RuntimeExecutableSnapshot['agentSnapshots'][number] {
    const candidates = snapshot.agentSnapshots.filter((agent) =>
        agent.workflowName === workflowName && agent.name === agentName
    );
    if (candidates.length !== 1) {
        throw new WorkflowEngineExecutionError(
            `Executable snapshot requires exactly one agent snapshot for `
            + `"${workflowName}.${agentName}", `
            + `found ${candidates.length}.`,
            'workflow.agent_snapshot_invalid',
            'validation',
        );
    }
    return candidates[0];
}

function agentRetryLimit(
    definition: RuntimeExecutableDefinition,
    node: CompiledWorkflowNode,
    snapshot: RuntimeExecutableSnapshot,
): number | null {
    if (!('agent' in node.definition)) return 0;
    const agentSnapshot = requiredAgentSnapshot(
        snapshot,
        definition.name,
        node.definition.agent,
    );
    const maxAttempts = AgentConfigSchema.parse(agentSnapshot.config).runtime.limits?.maxAttempts;
    return maxAttempts === undefined ? null : maxAttempts - 1;
}

function isRetryableStepError(
    node: CompiledWorkflowNode,
    error: unknown,
): boolean {
    if (
        error instanceof WorkflowEngineExecutionError
        && (
            error.category === 'budget'
            || error.category === 'timeout'
            || error.category === 'approval'
            || error.category === 'recovery'
            || error.category === 'cancelled'
        )
    ) {
        return false;
    }
    if (error instanceof WorkflowZodRuntimeRegistryError) return false;
    if (node.kind === 'tool' && node.toolDescriptor?.effect === 'read') {
        return !isSproutWorkflowFailureError(error)
            || isRetryableWorkflowFailure(error);
    }
    if (node.kind !== 'agent') return false;
    if (error instanceof WorkflowEngineAgentRetryableError) return true;
    if (
        error instanceof WorkflowEngineExecutionError
        && error.code === 'workflow.output_validation_failed'
    ) {
        return true;
    }
    return isSproutWorkflowFailureError(error)
        && isRetryableWorkflowFailure(error);
}

function isRetryableWorkflowFailure(error: SproutWorkflowFailureError): boolean {
    return error.workflowFailure.retryable
        && (
            error.workflowFailure.sideEffectState === 'none'
            || error.workflowFailure.sideEffectState === 'reconciled'
        );
}

// The allowance is only spent by failures that were judged retryable, so without
// the last one the terminal error names the budget and never the defect that
// consumed it.
function stepRetriesExhausted(
    stepId: string,
    lastFailure?: WorkflowRuntimeError | null,
): WorkflowEngineExecutionError {
    const cause = lastFailure ? ` Last failure: ${lastFailure.message}` : '';
    return new WorkflowEngineExecutionError(
        `Step "${stepId}" exhausted its durable retry allowance.${cause}`,
        'workflow.step_retries_exhausted',
        'budget',
        stepId,
    );
}

function runtimeFailureFromStepError(
    error: unknown,
    stepId: string,
): WorkflowRuntimeError {
    if (error instanceof WorkflowEngineExecutionError) {
        return runtimeError(
            error.code,
            error.category,
            error.message,
            error.stepId ?? stepId,
            error.actionId,
        );
    }
    if (error instanceof WorkflowEngineAgentRetryableError) {
        return runtimeError(
            'workflow.agent_structured_output_invalid',
            'validation',
            error.message,
            stepId,
        );
    }
    if (isSproutWorkflowFailureError(error)) {
        return runtimeError(
            'workflow.agent_typed_failure',
            typedFailureCategory(error),
            error.message,
            stepId,
        );
    }
    return runtimeError(
        'workflow.execution_failed',
        'execution',
        errorMessage(error),
        stepId,
    );
}

function typedFailureCategory(
    error: SproutWorkflowFailureError,
): WorkflowRuntimeError['category'] {
    switch (error.workflowFailure.kind) {
        case 'budget':
        case 'provider_quota':
            return 'budget';
        case 'timeout':
        case 'lease_expired':
            return 'timeout';
        case 'provider_transient':
            return 'provider';
        case 'credentials':
        case 'runtime_resource':
            return 'availability';
        case 'approval':
            return 'approval';
        case 'cancelled':
            return 'cancelled';
        case 'schema_validation':
        case 'input_validation':
            return 'validation';
        default:
            return 'execution';
    }
}

function executionErrorFromRuntimeFailure(
    failure: WorkflowRuntimeError,
): WorkflowEngineExecutionError {
    return new WorkflowEngineExecutionError(
        failure.message,
        failure.code,
        failure.category,
        failure.stepId,
        failure.actionId,
    );
}

function limitToolCalls(
    budget: McpRuntimeToolBudgetHooks,
    maximum: number | undefined,
    reserveDurably: () => Promise<void>,
): McpRuntimeToolBudgetHooks {
    if (maximum === undefined) return budget;
    return {
        reserve: async (input) => {
            await reserveDurably();
            return budget.reserve(input);
        },
        settle: async (reservationId, output) => budget.settle(reservationId, output),
        chargeUnknown: async (reservationId, error) =>
            budget.chargeUnknown(reservationId, error),
    };
}

function assertSignalActive(signal: AbortSignal, stepId: string): void {
    if (!signal.aborted) return;
    throw abortReason(
        signal.reason,
        `Agent step "${stepId}" execution was aborted.`,
    );
}

function workflowAgentKey(workflowName: string, agentName: string): string {
    return `${workflowName}\0${agentName}`;
}

function buildExpressionScope(
    scope: ExecutionScope,
    completed: ReadonlyMap<string, StepValue>,
): Readonly<Record<string, unknown>> {
    return {
        inputs: scope.inputs,
        context: scope.context,
        run: scope.run,
        steps: Object.fromEntries([...completed].map(([id, value]) => [
            id,
            (() => {
                const execution = value.execution ?? null;
                return {
                    output: value.output,
                    sessionRef: value.sessionRef,
                    runtime: value.runtime ?? {finishedAt: null},
                    execution,
                    outcome: {
                        output: value.output,
                        execution,
                        failure: value.failure == null ? null : {
                            code: value.failure.code,
                            message: value.failure.message,
                        },
                    },
                    report: projectWorkflowMutationReport(execution),
                };
            })(),
        ])),
        ...(scope.item === undefined ? {} : {item: scope.item}),
        ...(scope.index === undefined ? {} : {index: scope.index}),
        ...(scope.session === undefined ? {} : {session: scope.session}),
    };
}

function canHandleStepFailure(node: CompiledWorkflowNode, error: unknown): boolean {
    if (!('onFailure' in node.definition) || node.definition.onFailure !== 'return') return false;
    if (node.kind !== 'workflow' && !(node.kind === 'tool' && node.toolDescriptor?.effect === 'read')) {
        return false;
    }
    return !(error instanceof WorkflowEngineExecutionError)
        || error.category === 'execution'
        || error.category === 'provider'
        || error.category === 'availability';
}

function workflowRunExpressionContext(
    run: WorkflowRunEntity,
): ExecutionScope['run'] {
    if (run.startedAt === null) {
        throw new WorkflowEngineExecutionError(
            `Workflow run "${run.id}" has no immutable start timestamp.`,
            'workflow.run_start_missing',
            'validation',
        );
    }
    return Object.freeze({
        id: run.id,
        workflowName: run.workflowName,
        startedAt: run.startedAt.toISOString(),
    });
}

async function shouldExecuteStepAsync(
    step: WorkflowStep,
    scope: WorkflowExpressionScope,
    evaluateExpression: AsyncWorkflowExpressionEvaluator,
): Promise<boolean> {
    for (const when of workflowStepWhenExpressions(step)) {
        if (!requireBoolean(
            await evaluateExpression(when, scope),
            `Step "${step.id}" when`,
        )) return false;
    }
    return true;
}

export async function assertWorkflowAssertions(
    assertions: readonly Readonly<{message: string; items: readonly string[]}>[],
    scope: WorkflowExpressionScope,
    evaluateExpression: AsyncWorkflowExpressionEvaluator,
    workflowName: string,
    stepId: string | null,
): Promise<void> {
    for (const assertion of assertions) {
        if (await workflowAssertionHolds(assertion.items, scope, evaluateExpression)) continue;
        const message = await workflowAssertionMessage(
            assertion.message,
            scope,
            evaluateExpression,
        );
        throw new WorkflowEngineExecutionError(
            `Workflow assertion failed for "${workflowName}"${stepId === null ? '' : ` step "${stepId}"`}: ${message}`,
            stepId === null ? 'workflow.input_assertion_failed' : 'workflow.assertion_failed',
            'validation',
            stepId,
        );
    }
}

async function workflowAssertionHolds(
    items: readonly string[],
    scope: WorkflowExpressionScope,
    evaluateExpression: AsyncWorkflowExpressionEvaluator,
): Promise<boolean> {
    try {
        for (const source of items) {
            if (requireBoolean(await evaluateExpression(source, scope), 'Workflow assertion')) {
                continue;
            }
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

/**
 * The diagnostic one failed assertion carries. A literal message is used as
 * authored; a `${...}` message is evaluated here — only now, after the
 * predicates already failed — so naming the offending data costs nothing on the
 * success path. An evaluation that throws or yields a non-string must never
 * replace the assertion failure with an expression failure: the fixed fallback
 * keeps the reason visible and appends what went wrong evaluating the message.
 */
async function workflowAssertionMessage(
    message: string,
    scope: WorkflowExpressionScope,
    evaluateExpression: AsyncWorkflowExpressionEvaluator,
): Promise<string> {
    const source = workflowAssertionMessageExpression(message);
    if (source === null) return message;
    try {
        const evaluated = await evaluateExpression(source, scope);
        if (typeof evaluated !== 'string' || evaluated.trim().length === 0) {
            return `${source} (message expression did not evaluate to a non-empty string)`;
        }
        return truncateWorkflowAssertionMessage(evaluated);
    } catch (error) {
        return `${source} (message expression failed: ${errorMessage(error)})`;
    }
}

function truncateWorkflowAssertionMessage(value: string): string {
    if (value.length <= WORKFLOW_ASSERTION_MESSAGE_MAX_LENGTH) return value;
    return `${value.slice(0, WORKFLOW_ASSERTION_MESSAGE_MAX_LENGTH - 1)}…`;
}

function preparedStepAggregateValue(prepared: PreparedStepInput): unknown {
    switch (prepared.kind) {
        case 'code':
        case 'tool':
        case 'agent':
        case 'workflow':
            return prepared.data;
        case 'branch':
            return {
                value: prepared.value,
                ...(prepared.childInput === undefined
                    ? {}
                    : {childInput: prepared.childInput}),
            };
        case 'forEach':
            return {items: prepared.items};
        case 'repeat':
            return {initial: prepared.initial};
        case 'questionSet':
            return {
                idempotencyKey: prepared.idempotencyKey,
                questions: prepared.questions,
            };
        case 'value':
            return prepared.value;
    }
}

function isMutationToolNode(node: CompiledWorkflowNode): boolean {
    return node.kind === 'tool' && node.toolDescriptor?.effect === 'mutation';
}

function expectedMutationToolBinding(
    node: CompiledWorkflowNode,
): {actionId: 'invoke'; operation: string} | null {
    const descriptor = node.toolDescriptor;
    if (node.kind !== 'tool' || descriptor?.effect !== 'mutation') return null;
    return {actionId: 'invoke', operation: descriptor.toolId};
}

function requiredMutationToolConfig(
    node: CompiledWorkflowNode,
): MutationToolConfig {
    if (!('tool' in node.definition)) {
        throw preparedStepMismatch(node);
    }
    const mutation = node.definition.mutation;
    const toolId = node.toolDescriptor?.toolId;
    if (
        mutation === null
        || toolId === undefined
    ) {
        throw new WorkflowEngineExecutionError(
            `Mutation Tool step "${node.id}" lost its exact durable action binding.`,
            'workflow.tool_action_binding_invalid',
            'recovery',
            node.id,
        );
    }
    return MutationToolConfigSchema.parse({
        approval: mutation.executionApproval,
        onFailure: mutation.onFailure,
        maxApprovalSetStages: mutation.maxApprovalSetStages,
        maxKnownContinuationAttemptsPerStage:
            mutation.maxKnownContinuationAttemptsPerStage,
    });
}

function synthesizedMutationToolActionSet(
    node: CompiledWorkflowNode,
    descriptor: NonNullable<CompiledWorkflowNode['toolDescriptor']>,
): ActionSetDefinition {
    const config = requiredMutationToolConfig(node);
    return {
        ownerKey: `tool:${node.id}`,
        approval: config.approval,
        onFailure: config.onFailure,
        maxApprovalSetStages: config.maxApprovalSetStages,
        maxKnownContinuationAttemptsPerStage: config.maxKnownContinuationAttemptsPerStage,
        actions: [{
            id: 'invoke',
            operation: descriptor.toolId,
            effect: 'external_mutation',
            request: {},
            guards: [],
        }],
    };
}

function preparedStepMismatch(node: CompiledWorkflowNode): WorkflowEngineExecutionError {
    return new WorkflowEngineExecutionError(
        `Step "${node.id}" prepared expression input does not match its compiled kind.`,
        'workflow.prepared_input_invalid',
        'recovery',
        node.id,
    );
}

function requiredExpressionProgram(
    graph: CompiledWorkflowGraph,
    source: string,
    stepId: string,
): CompiledWorkflowGraph['expressionPrograms'][number] {
    const candidates = graph.expressionPrograms.filter((program) =>
        program.source === source
    );
    if (candidates.length !== 1) {
        throw new WorkflowEngineExecutionError(
            `Step "${stepId}" has no exact JavaScript program identity for its expression.`,
            'workflow.expression_program_invalid',
            'validation',
            stepId,
        );
    }
    return candidates[0];
}

export function branchControlSources(graph: CompiledWorkflowGraph): Map<string, string[]> {
    const result = new Map<string, string[]>();
    for (const edge of graph.edges) {
        if (edge.kind !== 'branch') continue;
        const current = result.get(edge.to) ?? [];
        current.push(edge.from);
        result.set(edge.to, current);
    }
    return result;
}

export function shouldSkipBranchTarget(
    stepId: string,
    controlSources: ReadonlyMap<string, readonly string[]>,
    completed: ReadonlyMap<string, {selectedTargetStepId: string | null}>,
): boolean {
    const branches = controlSources.get(stepId) ?? [];
    if (branches.length === 0) return false;
    const applicable = branches
        .map((branchId) => completed.get(branchId)?.selectedTargetStepId)
        .filter((selected) => selected !== INACTIVE_BRANCH_TARGET);
    return applicable.length === 0 || applicable.some((selected) => selected !== stepId);
}

export function isWorkflowBranchValueAllowed(
    allowedValues: readonly WorkflowValue[] | undefined,
    value: unknown,
): boolean {
    return allowedValues === undefined || allowedValues.some((allowed) =>
        stableJson(allowed) === stableJson(value)
    );
}

function addUsage(left: AttemptUsage, right: AttemptUsage): AttemptUsage {
    return {
        agentCalls: left.agentCalls + right.agentCalls,
        toolCalls: left.toolCalls + right.toolCalls,
        selectedItems: left.selectedItems + right.selectedItems,
        loopIterations: left.loopIterations + right.loopIterations,
    };
}

function canonicalBytes(value: unknown): number {
    return Buffer.byteLength(stableJson(value), 'utf8');
}

function validateJsonValue(
    value: unknown,
    schema: Readonly<Record<string, unknown>>,
    label: string,
): WorkflowValue {
    let validator: CompiledWorkflowJsonSchema;
    try {
        validator = compileWorkflowJsonSchema(schema);
    } catch (error) {
        throw new WorkflowEngineExecutionError(
            `${label} schema cannot be compiled: ${errorMessage(error)}`,
            'workflow.output_schema_invalid',
            'validation',
        );
    }
    const result = validator.safeParse(value);
    if (!result.success) {
        throw new WorkflowEngineExecutionError(
            `${label} does not match its schema: `
            + formatWorkflowJsonSchemaValidationError(result.error),
            'workflow.output_validation_failed',
            'validation',
        );
    }
    return requireWorkflowValue(result.data, label);
}

function requireWorkflowValue(value: unknown, label: string): WorkflowValue {
    const result = WorkflowValueSchema.safeParse(value);
    if (!result.success) {
        throw new WorkflowEngineExecutionError(
            `${label} is not a JSON workflow value.`,
            'workflow.non_json_value',
            'validation',
        );
    }
    return result.data;
}

function parseWorkflowValue(value: string, label: string): WorkflowValue {
    let parsed: unknown;
    try {
        parsed = JSON.parse(value) as unknown;
    } catch {
        throw new WorkflowEngineExecutionError(
            `${label} contains invalid JSON.`,
            'workflow.persisted_json_invalid',
            'validation',
        );
    }
    return requireWorkflowValue(parsed, label);
}

/**
 * The persisted run start is the one clock a step may observe: it does not move
 * between attempts, so a value derived from it stays canonical across retries
 * and replay.
 */
function runStartedAtIso(startedAt: Date | null | undefined): string | null {
    if (!(startedAt instanceof Date)) return null;
    const time = startedAt.getTime();
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function parseRecord(value: string, label: string): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(value) as unknown;
    } catch {
        throw new WorkflowEngineExecutionError(
            `${label} contains invalid JSON.`,
            'workflow.persisted_json_invalid',
            'validation',
        );
    }
    if (!isRecord(parsed)) {
        throw new WorkflowEngineExecutionError(
            `${label} must contain an object.`,
            'workflow.persisted_context_invalid',
            'validation',
        );
    }
    return parsed;
}

function parseStepMetadata(value: string | null): StoredStepMetadata {
    if (value === null) return StoredStepMetadataSchema.parse({});
    try {
        return StoredStepMetadataSchema.parse(JSON.parse(value) as unknown);
    } catch {
        throw new WorkflowEngineExecutionError(
            'Persisted workflow step metadata is invalid.',
            'workflow.step_metadata_invalid',
            'recovery',
        );
    }
}

async function assertRunFence(
    manager: EntityManager,
    acquired: AcquiredRun,
    allowedStatuses: readonly WorkflowRunStatus[],
): Promise<WorkflowRunEntity> {
    const run = await manager.getRepository(WorkflowRunEntity)
        .findOneBy({id: acquired.run.id});
    if (
        run === null
        || run.executionEpoch !== acquired.lease.executionEpoch
        || run.leaseToken !== acquired.lease.leaseToken
        || !allowedStatuses.includes(run.status)
    ) {
        throw new WorkflowEngineFenceError(
            `Workflow run "${acquired.run.id}" write was rejected by its execution fence.`,
        );
    }
    return run;
}

function runtimeMetadata(
    _runId: string,
    snapshot: Pick<RuntimeExecutableSnapshot, 'catalogSnapshotHash' | 'graph'>,
    executionEpoch: number,
    createdAt: Date,
    startedAt: Date | null,
    finishedAt: Date | null,
) {
    const effectiveStartedAt = finishedAt !== null && startedAt === null
        ? finishedAt
        : startedAt;
    return {
        catalogSnapshotHash: snapshot.catalogSnapshotHash,
        workflowGraphHash: snapshot.graph.graphDigest,
        executionEpoch,
        createdAt: createdAt.toISOString(),
        startedAt: effectiveStartedAt?.toISOString() ?? null,
        finishedAt: finishedAt?.toISOString() ?? null,
        durationMs: effectiveStartedAt !== null && finishedAt !== null
            ? Math.max(0, finishedAt.getTime() - effectiveStartedAt.getTime())
            : null,
    };
}

function runtimeWorkflowSource(
    source: WorkflowRunSource,
): WorkflowEngineAdapterContext['rootWorkflowSource'] {
    return source === 'dynamic' ? 'dynamic-v1' : 'catalog-v1';
}

function dynamicLaunchApprovalDisplay(
    subject: NonNullable<RuntimeExecutableSnapshot['dynamicLaunchApprovalSubject']>,
    resolution: RuntimeExecutableSnapshot['dynamicApproval'],
    workflowDisplayName: string | null,
    // No run exists yet at launch-approval time, so the approver can only be shown the static
    // plan. Bounded because the display payload is persisted into the wait prompt.
    nodes: readonly CompiledWorkflowNode[] = [],
): Record<string, unknown> {
    const maxActionSummaries = 32;
    const maxStepSummaries = 64;
    const summarizedSteps = [...nodes]
        .sort((left, right) => left.ordinal - right.ordinal)
        .slice(0, maxStepSummaries);
    const inheritedActions = resolution?.inheritedActions ?? [];
    const summarizedActions = inheritedActions.slice(0, maxActionSummaries);
    return {
        actionName: subject.source === 'dynamic-v1'
            ? 'workflow.run.dynamic'
            : 'workflow.run.catalog',
        args: {
            workflowName: workflowDisplayName ?? subject.workflowName,
            executableWorkflowName: subject.workflowName,
            definitionId: subject.definitionId,
            definitionDigest: subject.definitionDigest,
            graphDigest: subject.graphDigest,
            inputDigest: subject.inputDigest,
            capabilityDigest: subject.launchCapabilityDigest,
            approvalBindingDigest: subject.approvalBindingDigest,
            inheritedActionCount: inheritedActions.length,
            inheritedActionsTruncated:
                summarizedActions.length !== inheritedActions.length,
            inheritedActions: summarizedActions.map((action) => ({
                stepId: action.stepId,
                actionId: action.actionId,
                operation: action.operation,
                effectiveFloor: action.effectiveFloor,
            })),
            stepCount: nodes.length,
            stepsTruncated: summarizedSteps.length !== nodes.length,
            steps: summarizedSteps.map((node) => ({
                stepId: node.id,
                ordinal: node.ordinal,
                kind: node.kind,
            })),
        },
        level: subject.requiredApproval,
    };
}

function dynamicLaunchApprovalPendingPrompt(
    subject: RuntimeExecutableSnapshot['dynamicLaunchApprovalSubject'],
    waitRequestId: string,
): WorkflowValue {
    if (subject === null) {
        throw new WorkflowEngineExecutionError(
            'Dynamic workflow launch approval subject is unavailable.',
            'workflow.dynamic_launch_approval_invalid',
            'validation',
        );
    }
    return WorkflowValueSchema.parse({
        kind: subject.source === 'dynamic-v1'
            ? 'dynamic_workflow_launch_approval'
            : 'catalog_workflow_launch_approval',
        waitRequestId,
        workflowName: subject.workflowName,
        requiredApproval: subject.requiredApproval,
        definitionId: subject.definitionId,
        subjectDigest: subject.subjectDigest,
    });
}

function runtimeModuleId(capability: string): string {
    const first = capability.split('.')[0]?.trim();
    return first && first.length > 0 ? first : capability;
}

function runMatchesExecutableSource(
    run: WorkflowRunEntity,
    source: WorkflowEngineExecutableSource,
): boolean {
    if (source.type === 'catalog-v1') {
        return run.workflowSource === 'catalog'
            && run.dynamicWorkflowDefinitionId === null;
    }
    return run.workflowSource === 'dynamic'
        && run.dynamicWorkflowDefinitionId === source.definitionId;
}

function fallbackSnapshotMetadata(run: WorkflowRunEntity): Pick<
    RuntimeExecutableSnapshot,
    'catalogSnapshotHash' | 'graph' | 'outputSchema' | 'resultDelivery'
> {
    let config: unknown;
    try {
        config = JSON.parse(run.workflowConfigJson) as unknown;
    } catch {
        config = {};
    }
    const catalogSnapshotHash = isRecord(config)
        && typeof config.catalogSnapshotHash === 'string'
        && /^sha256:[a-f0-9]{64}$/u.test(config.catalogSnapshotHash)
        ? config.catalogSnapshotHash
        : stableSha256({workflowName: run.workflowName});
    const graphDigest = /^sha256:[a-f0-9]{64}$/u.test(run.launchExecutableDigest)
        ? run.launchExecutableDigest
        : stableSha256({workflowName: run.workflowName});
    return {
        catalogSnapshotHash,
        graph: {
            contractId: 'sprout://contracts/compiled-workflow-graph',
            compiledVersion: COMPILED_WORKFLOW_GRAPH_VERSION,
            codePrograms: [],
            name: run.workflowName,
            entrypoint: false,
            description: 'Fallback metadata for an unavailable workflow snapshot.',
            goal: 'Expose bounded recovery metadata without executing this graph.',
            assistantGuide: null,
            integrations: {},
            inputSchema: 'sprout://contracts/fallback-input',
            inputValidator: null,
            preflight: {assert: []},
            outputSchema: 'sprout://contracts/fallback-output',
            definitionDigest: stableSha256({workflowName: run.workflowName, kind: 'definition'}),
            graphDigest,
            nodes: [{
                id: 'invalidSnapshot',
                ordinal: 0,
                kind: 'value',
                dependencies: [],
                childWorkflowNames: [],
                effectKinds: [],
                definition: {id: 'invalidSnapshot', value: null, report: 'visible'},
            }],
            edges: [],
            effects: [],
            literalChildWorkflowNames: [],
            expressionPrograms: [],
            limits: {
                agentCalls: 1,
                toolCalls: 1,
                wallClockMs: 1,
                contextBytes: 1,
                outputBytes: 1,
                payloadReadBytesPerItem: 1,
                totalPayloadReadBytes: 1,
                evidenceItems: 1,
                parallelSteps: 1,
                loopIterations: 1,
                selectedItems: 1,
            },
            runtimePolicy: {
                limits: {
                    agentCalls: 1,
                    toolCalls: 1,
                    wallClockMs: 1,
                    contextBytes: 1,
                    outputBytes: 1,
                    payloadReadBytesPerItem: 1,
                    totalPayloadReadBytes: 1,
                    evidenceItems: 1,
                    parallelSteps: 1,
                    loopIterations: 1,
                    selectedItems: 1,
                },
                retry: {
                    readOnlyRetries: 0,
                    agentOutputRetries: 0,
                    mutationRetries: 0,
                    initialBackoffMs: 0,
                    maxBackoffMs: 0,
                    multiplier: 1,
                },
                dependencyWait: {
                    maxSuspendedMs: 1,
                    wakeIntervalMs: 5_000,
                    leaseTtlMs: 30_000,
                    leaseRenewalIntervalMs: 5_000,
                    postTerminalArtifactRetentionMs: 1,
                },
                exhaustion: 'fail',
            },
            partialOutcome: null,
            returns: null,
        },
        outputSchema: {},
        resultDelivery: 'none',
    };
}

const RUNTIME_ERROR_MESSAGE_LIMIT = 2_000;
const RUNTIME_ERROR_MESSAGE_HEAD = 600;

// A runtime CLI failure states its kind first and its cause last, with the
// process output in between, so keeping only the head would drop the part that
// explains the failure. Both ends survive and the middle is elided instead.
function boundRuntimeErrorMessage(message: string): string {
    if (message.length <= RUNTIME_ERROR_MESSAGE_LIMIT) return message;
    const elision = '\n[... elided ...]\n';
    const tail = RUNTIME_ERROR_MESSAGE_LIMIT - RUNTIME_ERROR_MESSAGE_HEAD - elision.length;
    return message.slice(0, RUNTIME_ERROR_MESSAGE_HEAD) + elision + message.slice(-tail);
}

// The action option schema demands a whole millisecond count of at least one,
// while the shared deadline helper may legitimately reach zero for an expired
// budget and yields the hard cap for an unlimited wall clock.
export function boundedActionTimeoutMs(remainingWallClockMs: number): number {
    return Math.max(1, Math.floor(workflowActionDeadlineMs(remainingWallClockMs)));
}

function runtimeError(
    code: string,
    category: WorkflowRuntimeError['category'],
    message: string,
    stepId: string | null = null,
    actionId: string | null = null,
): WorkflowRuntimeError {
    return {
        code,
        category,
        message: boundRuntimeErrorMessage(message) || 'Workflow execution failed.',
        stepId,
        actionId,
    };
}

function resultDestination(
    run: WorkflowRunEntity,
    resultDelivery: 'channel' | 'none',
): WorkflowChannelDeliveryDestination | null {
    if (resultDelivery !== 'channel') return null;
    const destination = workflowRunLaunchDestination(run, workflowRunUserId(run));
    if (destination === null) {
        throw new WorkflowEngineExecutionError(
            `Workflow run "${run.id}" selected channel result delivery without a complete `
            + 'persisted destination.',
            'workflow.result_delivery_invalid',
            'validation',
        );
    }
    return destination;
}

function workflowRunUserId(run: WorkflowRunEntity): string | null {
    return run.scope === 'team'
        ? run.createdByUserId
        : run.ownerUserId ?? run.createdByUserId;
}

function runtimePolicyLeaseTtl(value: string | null): number {
    if (value === null) return 120_000;
    try {
        const parsed = JSON.parse(value) as unknown;
        if (
            isRecord(parsed)
            && isRecord(parsed.dependencyWait)
            && typeof parsed.dependencyWait.leaseTtlMs === 'number'
            && Number.isInteger(parsed.dependencyWait.leaseTtlMs)
            && parsed.dependencyWait.leaseTtlMs >= 30_000
            && parsed.dependencyWait.leaseTtlMs <= 600_000
        ) {
            return parsed.dependencyWait.leaseTtlMs;
        }
    } catch {
        return 120_000;
    }
    return 120_000;
}

function retryDelay(policy: WorkflowRuntimePolicy, retryIndex: number): number {
    return Math.min(
        policy.retry.maxBackoffMs,
        Math.round(
            policy.retry.initialBackoffMs
            * Math.pow(policy.retry.multiplier, Math.max(0, retryIndex - 1)),
        ),
    );
}

async function delayUntil(
    retryNotBefore: string,
    signal: AbortSignal,
): Promise<void> {
    await delayWithAbort(
        Math.max(0, Date.parse(retryNotBefore) - Date.now()),
        signal,
    );
}

async function delayWithAbort(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (milliseconds <= 0) return;
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, milliseconds);
        const abort = () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
        };
        if (signal.aborted) {
            abort();
            return;
        }
        signal.addEventListener('abort', abort, {once: true});
        timer.unref();
    });
}

function duration(startedAt: Date | null, finishedAt: Date): number | null {
    return startedAt === null ? null : Math.max(0, finishedAt.getTime() - startedAt.getTime());
}

function boundedError(error: unknown): string {
    return errorMessage(error).slice(0, 16_384) || 'Workflow step failed.';
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function parseTriggerAncestry(triggerAncestryJson: string): string[] {
    try {
        const parsed: unknown = JSON.parse(triggerAncestryJson);
        return Array.isArray(parsed)
            ? parsed.filter((entry): entry is string => typeof entry === 'string')
            : [];
    } catch {
        return [];
    }
}

function abortReason(reason: unknown, fallback: string): Error {
    return reason instanceof Error ? reason : new WorkflowEngineFenceError(fallback);
}

function isAbortError(error: unknown): boolean {
    return error instanceof DOMException && error.name === 'AbortError';
}

function isUnavailablePreferredSession(error: unknown): boolean {
    if (error instanceof WorkflowEngineStateNotFoundError) return true;
    return error instanceof WorkflowSessionCheckpointUnavailableError;
}

function invalidAgentContinuationOutcome(
    node: CompiledWorkflowNode,
    detail: string,
): WorkflowEngineExecutionError {
    return new WorkflowEngineExecutionError(
        `Agent step "${node.id}" returned an invalid continuation outcome: ${detail}.`,
        'workflow.session_outcome_invalid',
        'provider',
        node.id,
    );
}

function throwWorkflowValueSelectRuntimeError(
    error: unknown,
    stepId: string | null = null,
): never {
    if (!(error instanceof WorkflowValueSelectError)) throw error;
    throw new WorkflowEngineExecutionError(
        error.message,
        error.kind === 'condition'
            ? 'workflow.condition_invalid'
            : 'workflow.value_select_invalid',
        'validation',
        stepId,
    );
}

function requireBoolean(value: unknown, label: string): boolean {
    if (typeof value !== 'boolean') {
        throw new WorkflowEngineExecutionError(
            `${label} must resolve to a boolean.`,
            'workflow.condition_invalid',
            'validation',
        );
    }
    return value;
}

function scalarString(value: unknown, label: string): string {
    if (
        typeof value !== 'string'
        && typeof value !== 'number'
        && typeof value !== 'boolean'
    ) {
        throw new WorkflowEngineExecutionError(
            `${label} must resolve to a scalar value.`,
            'workflow.scalar_invalid',
            'validation',
        );
    }
    const result = String(value);
    if (result.length === 0 || result.length > 512) {
        throw new WorkflowEngineExecutionError(
            `${label} must contain between 1 and 512 characters.`,
            'workflow.scalar_invalid',
            'validation',
        );
    }
    return result;
}

function waitRequestIdFromPrompt(prompt: WorkflowValue): string | null {
    if (!isRecord(prompt)) return null;
    const direct = prompt.waitRequestId;
    if (typeof direct === 'string' && direct.length > 0) return direct;
    const collection = prompt.waitRequestIds;
    if (
        Array.isArray(collection)
        && collection.length === 1
        && typeof collection[0] === 'string'
        && collection[0].length > 0
    ) {
        return collection[0];
    }
    return null;
}

function pendingPollAfterMs(prompt: WorkflowValue): number | null {
    if (!isRecord(prompt)) return null;
    const value = prompt.pollAfterMs;
    return typeof value === 'number'
        && Number.isSafeInteger(value)
        && value > 0
        ? value
        : null;
}

function readSimpleJsonPath(value: unknown, path: string): unknown {
    let segments: ReturnType<typeof parseWorkflowPartialOutcomeJsonPath>;
    try {
        segments = parseWorkflowPartialOutcomeJsonPath(path);
    } catch {
        return undefined;
    }
    let current: unknown[] = [value];
    let projected = false;
    for (const segment of segments) {
        const next: unknown[] = [];
        for (const entry of current) {
            if (
                !isRecord(entry)
                || !Object.prototype.hasOwnProperty.call(entry, segment.property)
            ) {
                continue;
            }
            const nested = entry[segment.property];
            if (segment.wildcard) {
                if (!Array.isArray(nested)) return undefined;
                const nestedItems: readonly unknown[] = nested;
                next.push(...nestedItems);
                projected = true;
            } else {
                next.push(nested);
            }
        }
        current = next;
    }
    if (projected || current.length !== 1) return current;
    return current[0];
}

function firstDuplicate(values: readonly string[]): string | null {
    const seen = new Set<string>();
    for (const value of values) {
        if (seen.has(value)) return value;
        seen.add(value);
    }
    return null;
}

async function runBoundedUntilFailure<T>(
    items: readonly T[],
    maxConcurrency: number,
    execute: (item: T) => Promise<void>,
): Promise<{error: unknown} | null> {
    let cursor = 0;
    let failure: {error: unknown} | null = null;
    const workers = Array.from(
        {length: Math.min(maxConcurrency, Math.max(1, items.length))},
        async () => {
            for (;;) {
                if (failure !== null) return;
                const index = cursor;
                cursor++;
                const item = items[index];
                if (item === undefined) return;
                try {
                    await execute(item);
                } catch (error) {
                    failure ??= {error};
                    return;
                }
            }
        },
    );
    await Promise.all(workers);
    return failure;
}

async function findChildRelation(
    dataSource: DataSource,
    parentWorkflowRunId: string,
    stepId: string,
    itemKey: string | null,
): Promise<WorkflowRunRelationEntity | null> {
    const builder = dataSource.getRepository(WorkflowRunRelationEntity)
        .createQueryBuilder('relation')
        .where('relation.parentWorkflowRunId = :parentWorkflowRunId', {
            parentWorkflowRunId,
        })
        .andWhere('relation.stepId = :stepId', {stepId});
    if (itemKey === null) {
        builder.andWhere('relation.itemKey IS NULL');
    } else {
        builder.andWhere('relation.itemKey = :itemKey', {itemKey});
    }
    return builder.getOne();
}

function parseTerminalChildResult(
    childRun: WorkflowRunEntity,
):
    | {status: 'completed'; output: WorkflowValue}
    | {status: 'failed' | 'cancelled' | 'recovery_required'; output: null} {
    if (childRun.status === 'completed') {
        if (childRun.outputsJson === null) {
            throw new WorkflowEngineExecutionError(
                `Completed child workflow "${childRun.id}" has no output.`,
                'workflow.child_output_missing',
                'recovery',
            );
        }
        return {
            status: 'completed',
            output: parseWorkflowValue(childRun.outputsJson, `Child workflow "${childRun.id}" output`),
        };
    }
    if (
        childRun.status !== 'failed'
        && childRun.status !== 'cancelled'
        && childRun.status !== 'recovery_required'
    ) {
        throw new WorkflowEngineExecutionError(
            `Child workflow "${childRun.id}" is not terminal.`,
            'workflow.child_not_terminal',
            'recovery',
        );
    }
    return {status: childRun.status, output: null};
}

function propagateChildFailure(
    stepId: string,
    childRun: WorkflowRunEntity,
    status: 'failed' | 'cancelled' | 'recovery_required',
): never {
    if (status === 'cancelled') throw new WorkflowEngineCancellationSignal();
    if (status === 'recovery_required') {
        throw new WorkflowEngineRecoverySignal(
            `Child workflow "${childRun.workflowName}" requires recovery.`,
            stepId,
            null,
            null,
        );
    }
    throw childFailureExecutionError(stepId, childRun);
}

function childFailureExecutionError(
    stepId: string,
    childRun: WorkflowRunEntity,
): WorkflowEngineExecutionError {
    let envelope: unknown;
    try {
        envelope = JSON.parse(childRun.resultEnvelopeJson) as unknown;
    } catch {
        envelope = null;
    }
    const parsed = WorkflowResultEnvelopeSchema.safeParse(envelope);
    const error = parsed.success && parsed.data.status === 'failed'
        ? parsed.data.error
        : null;
    return new WorkflowEngineExecutionError(
        error?.message ?? childRun.error ?? `Child workflow "${childRun.workflowName}" failed.`,
        error?.code ?? 'workflow.child_failed',
        error?.category ?? 'execution',
        stepId,
        error?.actionId ?? null,
    );
}

function isTerminalStatus(status: WorkflowRunStatus): boolean {
    return ['completed', 'failed', 'cancelled', 'recovery_required'].includes(status);
}

function unsupportedStep(
    node: CompiledWorkflowNode,
    reason: string,
): WorkflowEngineExecutionError {
    return new WorkflowEngineExecutionError(
        `Step "${node.id}" cannot execute safely: ${reason}.`,
        'workflow.capability_unavailable',
        'availability',
        node.id,
    );
}

function assertGraphDigest(graph: CompiledWorkflowGraph): void {
    const {graphDigest, ...body} = graph;
    if (stableSha256(body) !== graphDigest) {
        throw new WorkflowEngineExecutionError(
            `Workflow graph "${graph.name}" digest is invalid.`,
            'workflow.graph_digest_invalid',
            'validation',
        );
    }
}

function budgetExceeded(name: string, limit: number): WorkflowEngineExecutionError {
    return new WorkflowEngineExecutionError(
        `Workflow ${name} limit ${limit} is exhausted.`,
        `workflow.${name.replace(/ /gu, '_')}_exhausted`,
        'budget',
    );
}

function enrichWaitingPrompt(
    prompt: WorkflowValue,
    suspendedAt: Date,
    deadlineAt: Date | null,
): WorkflowValue {
    const base = isRecord(prompt) ? prompt : {value: prompt};
    return requireWorkflowValue({
        ...base,
        suspendedAt: suspendedAt.toISOString(),
        deadlineAt: deadlineAt?.toISOString() ?? null,
    }, 'Workflow waiting prompt');
}

function parseRuntimePolicy(value: string | null): WorkflowRuntimePolicy {
    if (value === null) {
        throw new WorkflowEngineExecutionError(
            'Workflow run has no persisted runtime policy.',
            'workflow.runtime_policy_missing',
            'validation',
        );
    }
    try {
        return WorkflowRuntimePolicySchema.parse(JSON.parse(value) as unknown);
    } catch (error) {
        throw new WorkflowEngineExecutionError(
            `Workflow runtime policy is invalid: ${errorMessage(error)}`,
            'workflow.runtime_policy_invalid',
            'validation',
        );
    }
}

async function startActiveBudgetSession(
    manager: EntityManager,
    run: WorkflowRunEntity,
    previous: WorkflowRunEntity,
    policy: WorkflowRuntimePolicy,
    leaseToken: string,
    now: Date,
): Promise<void> {
    const repository = manager.getRepository(WorkflowBudgetAccountEntity);
    const existing = await repository.findOneBy({
        workflowRunId: run.id,
    });
    if (existing === null) {
        await repository.save(repository.create({
            id: randomUUID(),
            workflowRunId: run.id,
            maxTokens: 0,
            usedTokens: 0,
            reservedTokens: 0,
            maxCostNanoUsd: 0,
            usedCostNanoUsd: 0,
            reservedCostNanoUsd: 0,
            maxActiveWallClockMs: policy.limits.wallClockMs,
            activeWallClockMs: 0,
            activeSessionStartedAt: now,
            activeSessionToken: leaseToken,
            maxCalendarAgeMs: policy.dependencyWait.maxSuspendedMs,
            maxLlmTurns: policy.limits.agentCalls,
            llmTurns: 0,
            maxToolCalls: policy.limits.toolCalls,
            toolCalls: 0,
            maxAgentCalls: policy.limits.agentCalls,
            agentCalls: 0,
            maxSelectedItems: policy.limits.selectedItems,
            selectedItems: 0,
            maxLoopIterations: policy.limits.loopIterations,
            loopIterations: 0,
            maxInputBytes: policy.limits.contextBytes,
            inputBytes: 0,
            maxOutputBytes: policy.limits.outputBytes,
            outputBytes: 0,
            exhaustedDimension: null,
        }));
        return;
    }
    let activeWallClockMs = existing.activeWallClockMs;
    if (existing.activeSessionStartedAt !== null) {
        const previousEnd = previous.lockExpiresAt < now ? previous.lockExpiresAt : now;
        activeWallClockMs += Math.max(
            0,
            previousEnd.getTime() - existing.activeSessionStartedAt.getTime(),
        );
    }
    if (
        !isUnlimitedWorkflowRuntimeLimit(policy.limits.wallClockMs)
        && activeWallClockMs >= policy.limits.wallClockMs
    ) {
        existing.exhaustedDimension = 'active_wall_clock';
    }
    existing.maxActiveWallClockMs = reduceWorkflowRuntimeLimit(
        existing.maxActiveWallClockMs,
        policy.limits.wallClockMs,
    );
    existing.activeWallClockMs = activeWallClockMs;
    existing.activeSessionStartedAt = now;
    existing.activeSessionToken = leaseToken;
    await repository.save(existing);
}

async function stopActiveBudgetSession(
    manager: EntityManager,
    acquired: AcquiredRun,
    now: Date,
): Promise<void> {
    const repository = manager.getRepository(WorkflowBudgetAccountEntity);
    const account = await repository.findOneBy({
        workflowRunId: acquired.run.id,
    });
    if (
        account === null
        || account.activeSessionStartedAt === null
        || account.activeSessionToken !== acquired.lease.leaseToken
    ) {
        throw new WorkflowEngineFenceError(
            `Workflow run "${acquired.run.id}" active-time budget session is stale.`,
        );
    }
    const elapsedMs = Math.max(
        0,
        now.getTime() - account.activeSessionStartedAt.getTime(),
    );
    const accounts = await runtimeAncestorBudgetAccounts(manager, acquired.run.id);
    for (const candidate of accounts) {
        const update = repository.createQueryBuilder().update()
            .set({
                activeWallClockMs: () =>
                    `CASE WHEN "maxActiveWallClockMs" = 0 THEN "activeWallClockMs" + ${elapsedMs} `
                    + `ELSE MIN("maxActiveWallClockMs", "activeWallClockMs" + ${elapsedMs}) END`,
                exhaustedDimension: () =>
                    `CASE WHEN "maxActiveWallClockMs" != 0 AND "activeWallClockMs" + ${elapsedMs} `
                    + '>= "maxActiveWallClockMs" '
                    + 'THEN COALESCE("exhaustedDimension", \'active_wall_clock\') '
                    + 'ELSE "exhaustedDimension" END',
                ...(candidate.workflowRunId === acquired.run.id
                    ? {
                        activeSessionStartedAt: null,
                        activeSessionToken: null,
                    }
                    : {}),
            })
            .where('id = :id', {id: candidate.id});
        if (candidate.workflowRunId === acquired.run.id) {
            update.andWhere('activeSessionToken = :activeSessionToken', {
                activeSessionToken: acquired.lease.leaseToken,
            });
        }
        const result = await update.execute();
        if (result.affected !== 1) {
            throw new WorkflowEngineFenceError(
                `Workflow run "${candidate.workflowRunId}" active-time budget lost its fence.`,
            );
        }
    }
}

async function runtimeAncestorBudgetAccounts(
    manager: EntityManager,
    workflowRunId: string,
): Promise<WorkflowBudgetAccountEntity[]> {
    const runIds: string[] = [];
    const visited = new Set<string>();
    let currentId: string | null = workflowRunId;
    while (currentId !== null) {
        if (visited.has(currentId) || visited.size >= 50) {
            throw new WorkflowEngineExecutionError(
                `Workflow run "${workflowRunId}" has an invalid budget ancestor chain.`,
                'workflow.budget_ancestor_chain_invalid',
                'recovery',
            );
        }
        visited.add(currentId);
        runIds.push(currentId);
        const relation = await manager.getRepository(WorkflowRunRelationEntity)
            .findOneBy({childWorkflowRunId: currentId});
        currentId = relation?.parentWorkflowRunId ?? null;
    }
    const accounts: WorkflowBudgetAccountEntity[] = [];
    for (const runId of [...runIds].reverse()) {
        const account = await manager.getRepository(WorkflowBudgetAccountEntity).findOneBy({
            workflowRunId: runId,
        });
        if (account === null) {
            throw new WorkflowEngineExecutionError(
                `Workflow run "${runId}" has no source budget account.`,
                'workflow.budget_account_missing',
                'recovery',
            );
        }
        accounts.push(account);
    }
    return accounts;
}

function packageToolResultFromEvidence(
    evidence: WorkflowValue,
    toolId: string,
): unknown {
    if (!isRecord(evidence)) {
        throw new WorkflowEngineExecutionError(
            `Package mutation Tool "${toolId}" returned invalid durable evidence.`,
            'workflow.tool_action_result_invalid',
            'recovery',
        );
    }
    if (Object.prototype.hasOwnProperty.call(evidence, 'packageToolResult')) {
        return evidence.packageToolResult;
    }
    if (Object.prototype.hasOwnProperty.call(evidence, 'packageFunctionResult')) {
        return evidence.packageFunctionResult;
    }
    throw new WorkflowEngineExecutionError(
        `Package mutation Tool "${toolId}" durable evidence has no Tool result.`,
        'workflow.tool_action_result_invalid',
        'recovery',
    );
}
import {MemoryDeliveryArtifactsSchema} from '../../../../shared/contracts/memory-delivery';
