import {randomUUID} from 'node:crypto';
import {Injectable, Logger, Optional} from '@nestjs/common';
import {z} from 'zod';
import {toLlmProvider} from '../features/identity/auth/auth-provider.utils';
import {UserService} from '../features/identity/users/user.service';
import {
    WorkflowNameSchema,
    WorkflowValueSchema,
} from '../features/workflows/engine/common';
import type {WorkflowResultEnvelope} from '../features/workflows/engine/result-envelope';
import {
    WORKFLOW_ENGINE_EVALUATION_LAUNCH_AUTHORITY,
    WorkflowEngineLaunchError,
    WorkflowEngineLaunchService,
    type WorkflowEngineLaunchErrorCode,
    type WorkflowEngineLaunchRecord,
} from '../features/workflows/engine/workflow-engine-launch.service';
import {WorkflowRunService} from '../features/workflows/runtime/workflow-run.service';
import {
    EvalApprovalScriptSchema as ApprovalScriptSchema,
    EvalApprovalScriptService,
} from './eval-approval.gateway';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository} from 'typeorm';
import {UserIdentityEntity} from '../features/identity/users/entities/user-identity.entity';
import {ApprovalService} from '../features/approvals/approval.service';
import {
    WorkflowChannelDeliveryDestinationSchema,
} from '../features/channels/core/workflow-question-delivery';
import {WaitRequestEntity} from '../features/workflows/entities/wait-request.entity';
import {
    EvalTraceRepository,
    type EvalWorkflowAgentRunTelemetry,
} from './eval-trace.repository';
import {
    EvalCredentialReferenceFields,
    type EvalRuntimeMode,
    validateEvalCredentialReferenceCompatibility,
} from './eval-request-contracts';
import {EvalLlmCredentialService} from './eval-llm-credential.service';
import {EvalWorkflowStorageRetentionService} from './eval-workflow-storage-retention.service';
import {EvalWorkflowEvidenceService} from './eval-workflow-evidence.service';
import {
    EvalScriptedAgentOutputsSchema,
    EvalScriptedAgentRegistry,
} from './eval-scripted-agent.service';

import {EvalWorkflowCheckpointService} from './eval-workflow-checkpoint.service';
import {EvalWorkflowCheckpointSpecSchema, type EvalWorkflowCheckpointObservation, type EvalWorkflowCheckpointResult, type EvalWorkflowCheckpointSpec} from './eval-workflow-checkpoint.schemas';

const WORKFLOW_POLL_INTERVAL_MS = 100;
const WorkflowInputsSchema = z.record(z.string().min(1), WorkflowValueSchema);
const MAX_EVAL_PENDING_APPROVALS = 500;
const EVAL_WORKFLOW_APPROVAL_SUBJECT_KINDS = new Set([
    'catalog_workflow_launch',
    'workflow_action_set',
]);
export const EVAL_WORKFLOW_TEAM_ID = 'eval';

export const EvalWorkflowRunRequestSchema = z.object({
    workflowName: WorkflowNameSchema,
    inputs: WorkflowInputsSchema,
    ...EvalCredentialReferenceFields,
    userId: z.string().min(1).max(256).optional(),
    teamId: z.string().min(6).max(256).regex(/^eval:/u).optional(),
    runId: z.uuid().optional(),
    approvals: ApprovalScriptSchema.optional(),
    retainWorkflowStorages: z.boolean().optional(),
    checkpoint: EvalWorkflowCheckpointSpecSchema.optional(),
    /**
     * Structured answers for the run's local agents, keyed by agent name. An
     * agent named here never reaches a provider; everything else does.
     */
    agentOutputs: EvalScriptedAgentOutputsSchema.optional(),
    initialAgentOutputs: EvalScriptedAgentOutputsSchema.optional(),
}).strict().superRefine(validateEvalCredentialReferenceCompatibility).superRefine((request, ctx) => {
    if (Object.keys(request.initialAgentOutputs ?? {}).some((agent) => agent in (request.agentOutputs ?? {}))) {
        ctx.addIssue({code: 'custom', path: ['initialAgentOutputs'], message: 'agentOutputs and initialAgentOutputs must not overlap.'});
    }
});

export type EvalWorkflowRunRequest = z.infer<typeof EvalWorkflowRunRequestSchema>;

type EvalTerminalWorkflowResultEnvelope = Extract<
    WorkflowResultEnvelope<unknown>,
    {status: 'completed' | 'failed' | 'cancelled' | 'recovery_required'}
>;

type EvalWorkflowTerminalResponse = {
    kind: 'terminal';
    workflowName: string;
    workflowConfigId: string;
    catalogSnapshotId: string;
    catalogSnapshotHash: string;
    workflowGraphHash: string;
    requestedRuntimeMode: EvalRuntimeMode;
    envelope: EvalTerminalWorkflowResultEnvelope;
    agentRuns: EvalWorkflowAgentRunTelemetry[];
    agentRunsTruncated: boolean;
    /** How often each scripted agent answered, so an unused script fails loudly. */
    scriptedAgentUses: Record<string, number>;
};

type EvalWorkflowCheckpointResponse = Omit<EvalWorkflowTerminalResponse, 'kind' | 'envelope'> & {
    kind: 'checkpoint';
    envelope: WorkflowResultEnvelope<unknown> & {status: 'waiting'};
    checkpoint: EvalWorkflowCheckpointResult;
};

type EvalWorkflowLaunchErrorResponse = {
    kind: 'launch_error';
    workflowName: string;
    requestedRuntimeMode: EvalRuntimeMode;
    error: {
        code: WorkflowEngineLaunchErrorCode;
        message: string;
    };
    agentRuns: EvalWorkflowAgentRunTelemetry[];
    agentRunsTruncated: boolean;
    scriptedAgentUses: Record<string, number>;
};

export type EvalWorkflowRunResponse =
    | EvalWorkflowTerminalResponse
    | EvalWorkflowCheckpointResponse
    | EvalWorkflowLaunchErrorResponse;

@Injectable()
export class EvalWorkflowRunner {
    private readonly logger = new Logger(EvalWorkflowRunner.name);

    constructor(
        private readonly launches: WorkflowEngineLaunchService,
        private readonly workflowRuns: WorkflowRunService,
        private readonly credentials: EvalLlmCredentialService,
        private readonly users: UserService,
        private readonly traces: EvalTraceRepository,
        private readonly approvalScripts: EvalApprovalScriptService,
        private readonly scriptedAgents: EvalScriptedAgentRegistry,
        private readonly workflowStorageRetention: EvalWorkflowStorageRetentionService,
        @InjectRepository(UserIdentityEntity)
        private readonly identities: Repository<UserIdentityEntity>,
        @InjectRepository(WaitRequestEntity)
        private readonly waits: Repository<WaitRequestEntity>,
        private readonly approvals: ApprovalService,
        @Optional() private readonly checkpoints?: EvalWorkflowCheckpointService,
        @Optional() private readonly workflowEvidence?: EvalWorkflowEvidenceService,
    ) {}

    /**
     * A persisted child is its own workflow run and its launch approval records
     * that child as its own root, so a query by the launching run id cannot see
     * the card at all — which used to deadlock any case whose flow fans out into
     * persisted children until the trial timed out.
     *
     * The fence is the delivery thread instead of the run id: the approval script
     * id is minted per run, inherited by every descendant's card, and carried in
     * the card's own delivery reference, so it identifies this run tree exactly
     * while the eval user check keeps a foreign run's card out.
     */
    private async answerPendingApprovals(
        userId: string,
        approvalScriptId: string,
    ): Promise<void> {
        const pending = await this.waits.find({
            where: {type: 'approval', status: 'active'},
            take: MAX_EVAL_PENDING_APPROVALS,
        });
        for (const wait of pending) {
            if (!isEvalWorkflowApprovalWait(wait, userId, approvalScriptId)) continue;
            const decision = this.approvalScripts.consume(approvalScriptId);
            await this.approvals.resolve(
                wait.id,
                decision.action === 'approved' ? 'approve' : 'reject',
                userId,
                `eval-approval-${wait.id}`,
            );
        }
    }

    // A launch destination must belong to the launching user, so the eval user needs
    // the channel identity the scripted approvals are delivered through.
    private async ensureApprovalIdentity(evalUserId: string): Promise<void> {
        await this.identities
            .createQueryBuilder()
            .insert()
            .into(UserIdentityEntity)
            .values({channel: 'telegram', externalId: evalUserId, userId: evalUserId})
            .orIgnore()
            .execute();
    }

    /**
     * The scripted agent outputs live for exactly one run: they are keyed by the
     * eval user, which the runner mints per trial, and released whatever the run
     * does, so no script can leak into another case.
     */
    async run(
        request: EvalWorkflowRunRequest,
        signal?: AbortSignal,
    ): Promise<EvalWorkflowRunResponse> {
        if (request.checkpoint !== undefined && this.checkpoints === undefined) {
            throw new Error('Workflow checkpoint service is unavailable.');
        }
        const evalUserId = request.userId ?? `eval:workflow:${randomUUID()}`;
        const hasScriptedOutputs = request.agentOutputs !== undefined || request.initialAgentOutputs !== undefined;
        if (hasScriptedOutputs) {
            this.scriptedAgents.register(evalUserId, request.agentOutputs ?? {}, request.initialAgentOutputs);
        }
        try {
            return await this.execute(request, evalUserId, signal);
        } finally {
            if (hasScriptedOutputs) this.scriptedAgents.release(evalUserId);
        }
    }

    private async execute(
        request: EvalWorkflowRunRequest,
        evalUserId: string,
        signal?: AbortSignal,
    ): Promise<EvalWorkflowRunResponse> {
        throwIfAborted(signal);
        const llmProvider = toLlmProvider(request.provider);
        const teamId = request.teamId ?? EVAL_WORKFLOW_TEAM_ID;
        if (request.retainWorkflowStorages === true) {
            if (request.runId === undefined) {
                throw new Error('Eval workflow storage retention requires a preallocated run id.');
            }
            this.workflowStorageRetention.register(evalUserId, request.runId);
        }
        try {
            await this.credentials.preparePrincipal({
                provider: request.provider,
                runtimeMode: request.runtimeMode,
                credentialKind: request.credentialKind,
            }, evalUserId, teamId);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
                kind: 'launch_error',
                workflowName: request.workflowName,
                requestedRuntimeMode: request.runtimeMode,
                error: {
                    code: 'llm_credentials_unavailable',
                    message,
                },
                agentRuns: [],
                agentRunsTruncated: false,
                scriptedAgentUses: this.scriptedAgents.uses(evalUserId),
            };
        }
        const evalUser = await this.users.getOrCreateCanonical(
            evalUserId,
            undefined,
            teamId,
        );
        throwIfAborted(signal);

        this.logger.log(
            `eval workflow="${request.workflowName}" provider=${request.provider}`,
        );
        let launch: WorkflowEngineLaunchRecord;
        // A workflow that mutates anything waits for approval, so a case that scripts
        // them needs the script to outlive the launch and answer during the run.
        let approvalScriptId: string | null = null;
        try {
            if (request.approvals) await this.ensureApprovalIdentity(evalUserId);
            approvalScriptId = request.approvals
                ? this.approvalScripts.register({
                    default: request.approvals.default,
                    ...(request.approvals.sequence === undefined
                        ? {}
                        : {sequence: request.approvals.sequence}),
                })
                : null;
            launch = await this.launches.launchEvaluationWorkflow({
                workflowName: request.workflowName,
                userId: evalUserId,
                teamId,
                inputs: request.inputs,
                ...(request.runId === undefined ? {} : {runId: request.runId}),
                ...(approvalScriptId === null ? {} : {destination: {
                    channel: 'telegram' as const,
                    context: {
                        channel: 'telegram' as const,
                        channelId: 'eval',
                        threadId: approvalScriptId,
                        externalUserId: evalUserId,
                        userId: evalUserId,
                        tenantId: null,
                        isDirectMessage: true,
                    },
                }}),
            }, WORKFLOW_ENGINE_EVALUATION_LAUNCH_AUTHORITY, {
                requiredModelProvider: llmProvider,
                ...(request.runtimeMode === 'agent'
                    ? {requiredRuntimeMode: 'agent' as const}
                    : {}),
                signal,
            });
        } catch (error) {
            if (error instanceof WorkflowEngineLaunchError) {
                return {
                    kind: 'launch_error',
                    workflowName: request.workflowName,
                    requestedRuntimeMode: request.runtimeMode,
                    error: {
                        code: error.code,
                        message: error.message,
                    },
                    agentRuns: [],
                    agentRunsTruncated: false,
                    scriptedAgentUses: this.scriptedAgents.uses(evalUserId),
                };
            }
            throw error;
        }
        const runId = launch.envelope.runId;
        const cancel = async (): Promise<string | null> => {
            await this.captureDiagnostics(runId, evalUserId, 'before_cleanup');
            try {
                const result = await this.workflowRuns.cancelAccessibleRun(evalUser, runId);
                if (!result.ok && result.error !== 'not_running') {
                    this.logger.warn(
                        `could not cancel eval workflow run="${runId}": ${result.error}`,
                    );
                    return result.error;
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.logger.warn(`could not cancel eval workflow run="${runId}": ${message}`);
                return message.slice(0, 2000);
            }
            return null;
        };

        if (
            launch.modelDecisions.length === 0
            || launch.modelDecisions.some((decision) => decision.provider !== llmProvider)
        ) {
            await cancel();
            const chosen = [...new Set(launch.modelDecisions.map((decision) => decision.provider))]
                .sort()
                .join(', ');
            throw new Error(
                `Workflow "${request.workflowName}" selected provider(s) `
                + `${chosen || '(none)'} for ${request.provider} eval cell; expected ${llmProvider}.`,
            );
        }
        if (
            request.runtimeMode === 'agent'
            && launch.modelDecisions.some((decision) => decision.runtimeMode !== 'agent')
        ) {
            await cancel();
            const chosen = [...new Set(
                launch.modelDecisions.map((decision) => decision.runtimeMode),
            )].sort().join(', ');
            throw new Error(
                `Workflow "${request.workflowName}" selected runtime mode(s) `
                + `${chosen || '(none)'} for an agent-runtime eval cell; expected agent.`,
            );
        }
        if (launch.workflowConfigId === null) {
            await cancel();
            throw new Error(
                `Workflow "${request.workflowName}" launched without a catalog workflow config id.`,
            );
        }
        const workflowConfigId = launch.workflowConfigId;

        try {
            const observed = await this.waitForOutcome(
                runId,
                evalUserId,
                approvalScriptId,
                request.checkpoint,
                signal,
            );
            const envelope = observed.envelope;
            if (observed.kind === 'terminal' && envelope.status !== 'completed') {
                await this.captureDiagnostics(runId, evalUserId, 'terminal');
            }
            const checkpoint = observed.kind === 'checkpoint'
                ? {observation: observed.observation, cleanup: await this.cleanupCheckpoint(observed.observation, cancel)}
                : null;
            const telemetry = await this.traces.getWorkflowAgentRuns(
                runId,
                request.runtimeMode,
            );
            if (
                request.runtimeMode === 'agent'
                && telemetry.agentRuns.some((run) => run.actualRuntimeMode !== 'agent')
            ) {
                throw new Error(
                    `Workflow "${request.workflowName}" requested agent runtime but persisted `
                    + 'at least one workflow agent run with a different or missing runtime mode.',
                );
            }
            const common = {
                workflowName: launch.workflowName,
                requestedRuntimeMode: request.runtimeMode,
                workflowConfigId,
                catalogSnapshotId: launch.catalogSnapshotId,
                catalogSnapshotHash: envelope.runtimeMetadata.catalogSnapshotHash,
                workflowGraphHash: envelope.runtimeMetadata.workflowGraphHash,
                agentRuns: telemetry.agentRuns,
                agentRunsTruncated: telemetry.truncated,
                scriptedAgentUses: this.scriptedAgents.uses(evalUserId),
            };
            if (observed.kind === 'checkpoint' && checkpoint !== null) {
                return {...common, kind: 'checkpoint', envelope: observed.envelope, checkpoint};
            }
            if (observed.kind !== 'terminal') throw new Error('Checkpoint result was not captured.');
            return {...common, kind: 'terminal', envelope: observed.envelope};
        } catch (error) {
            await cancel();
            throw error;
        }
    }

    private async captureDiagnostics(runId: string, userId: string, phase: 'before_cleanup' | 'terminal'): Promise<void> {
        try {
            await this.workflowEvidence?.captureDiagnostics({runId, userId}, phase);
        } catch {
            this.logger.warn(`could not capture eval workflow diagnostics run="${runId}"`);
        }
    }

    private async waitForOutcome(
        runId: string,
        userId: string,
        approvalScriptId: string | null,
        checkpoint: EvalWorkflowCheckpointSpec | undefined,
        signal?: AbortSignal,
    ): Promise<
        | {kind: 'terminal'; envelope: EvalTerminalWorkflowResultEnvelope}
        | {kind: 'checkpoint'; envelope: WorkflowResultEnvelope<unknown> & {status: 'waiting'}; observation: EvalWorkflowCheckpointObservation}
    > {
        let envelope = await this.launches.getResultEnvelope(runId, userId);
        while (
            envelope !== null
            && ['queued', 'running', 'waiting', 'cancelling'].includes(envelope.status)
        ) {
            if (envelope.status === 'waiting' && checkpoint !== undefined) {
                const observation = await this.checkpoints?.observe(runId, userId, checkpoint);
                if (observation != null) {
                    const current = await this.launches.getResultEnvelope(runId, userId);
                    if (current?.status === 'waiting') {
                        return {kind: 'checkpoint', envelope: {...current, status: 'waiting'}, observation};
                    }
                    envelope = current;
                    continue;
                }
            }
            if (approvalScriptId !== null) {
                await this.answerPendingApprovals(userId, approvalScriptId);
            }
            await waitForPoll(signal);
            envelope = await this.launches.getResultEnvelope(runId, userId);
        }
        if (envelope === null) {
            throw new Error(`Workflow run "${runId}" is no longer accessible.`);
        }
        if (!isTerminalEnvelope(envelope)) {
            throw new Error(
                `Workflow run "${runId}" returned unexpected status "${envelope.status}".`,
            );
        }
        return {kind: 'terminal', envelope};
    }

    private async cleanupCheckpoint(observation: EvalWorkflowCheckpointObservation, cancel: () => Promise<string | null>): Promise<EvalWorkflowCheckpointResult['cleanup']> {
        const error = await cancel();
        if (this.checkpoints === undefined) throw new Error('Checkpoint service is unavailable.');
        let cleanup = await this.checkpoints.cleanupState(observation);
        const deadline = Date.now() + 10_000;
        while (error === null && !cleanup.ok && Date.now() < deadline
            && cleanup.runs.every(({status}) => status !== 'failed' && status !== 'recovery_required')) {
            await waitForPoll();
            cleanup = await this.checkpoints.cleanupState(observation);
        }
        return error === null ? cleanup : {...cleanup, ok: false, error};
    }

}

function isEvalWorkflowApprovalWait(
    wait: WaitRequestEntity,
    userId: string,
    approvalScriptId: string,
): boolean {
    if (
        wait.type !== 'approval'
        || !EVAL_WORKFLOW_APPROVAL_SUBJECT_KINDS.has(wait.subjectKind)
        || wait.deliveryReferenceJson === null
    ) return false;
    let delivery: unknown;
    try {
        delivery = JSON.parse(wait.deliveryReferenceJson);
    } catch {
        return false;
    }
    const parsed = WorkflowChannelDeliveryDestinationSchema.safeParse(delivery);
    return parsed.success
        && parsed.data.channel === 'telegram'
        && parsed.data.context.threadId === approvalScriptId
        && parsed.data.context.userId === userId
        && parsed.data.context.externalUserId === userId;
}

function isTerminalEnvelope(
    envelope: WorkflowResultEnvelope<unknown>,
): envelope is EvalTerminalWorkflowResultEnvelope {
    return ['completed', 'failed', 'cancelled', 'recovery_required'].includes(envelope.status);
}

async function waitForPoll(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortReason(signal);
    await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, WORKFLOW_POLL_INTERVAL_MS);
        const onAbort = (): void => {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', onAbort);
            reject(abortReason(signal));
        };
        signal?.addEventListener('abort', onAbort, {once: true});
        if (signal?.aborted) onAbort();
    });
}

function abortReason(signal: AbortSignal | undefined): Error {
    return signal?.reason instanceof Error
        ? signal.reason
        : new Error('Workflow eval request was aborted.');
}

function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) throw abortReason(signal);
}
