import {randomUUID} from 'node:crypto';
import {
    Injectable,
    Logger,
    Optional,
    type OnApplicationBootstrap,
    type OnModuleDestroy,
} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import {DataSource, type EntityManager, type Repository} from 'typeorm';
import {AppConfig} from '../../../platform/config/app.config';
import {RunEntity} from '../../../platform/persistence/entities/run.entity';
import {
    AgentRunCompletionOutboxService,
} from '../../agents/runtime/agent-run-completion-outbox.service';
import {
    AGENT_RUN_COMPLETED_EVENT,
    type AgentRunCompletedEvent,
} from '../../agents/runtime/agent-run-lifecycle';
import {agentRunCompletionKey} from '../../agents/runtime/agent-run-completed-admission';
import {compileMemoryCandidateContract} from '../memory-candidate-compiler';
import {MemoryEntityRegistryService} from '../memory-entity-registry.service';
import {
    hasModelWritableMemoryEntity,
    restrictMemoryGraphDefinitions,
} from '../memory-graph-definitions';
import {
    evaluateMemoryFormationAdmission,
    type MemoryFormationAdmissionReason,
} from './memory-formation-admission';
import {
    isMemoryFormationUniqueConflict,
    MemoryFormationJobRepository,
} from './memory-formation-job.repository';
import {MemoryFormationMetricsService} from './memory-formation-metrics.service';
import {
    MEMORY_CURATOR_AGENT_NAME,
    MEMORY_CURATOR_VERSION,
    MemoryFormationSourceBindingSchema,
    type MemoryFormationSourceBinding,
} from './memory-formation.contracts';
import {buildMemoryFormationSourceMaterial} from './memory-formation-material';
import {memoryFormationConversationKey} from './memory-formation-conversation';
import {
    recordMemoryFormationAdmission,
    type MemoryFormationAdmissionTelemetry,
} from '../telemetry/memory-run-telemetry';

export type MemoryFormationAdmissionResult =
    'queued' | 'deferred' | 'duplicate' | 'skipped' | 'failure';

/** Why a completed run produced no job, when it was not a text or cap rule. */
type StructuralSkipReason =
    | 'no_entities'
    | 'no_writable_entities'
    | 'agent_not_admitted'
    | 'subagent_runs_disabled'
    | 'workflow_runs_disabled'
    | 'team_required';

type SkipReason = StructuralSkipReason | MemoryFormationAdmissionReason;

type AcceptedAdmission = Readonly<{
    status: 'queued';
    telemetry: MemoryFormationAdmissionTelemetry;
}>;

type EnqueueResult = AcceptedAdmission | 'duplicate' | SkipReason;

class MemoryFormationCatalogUnavailableError extends Error {
    readonly code = 'memory_formation_catalog_unavailable';

    constructor() {
        super('Memory formation entity catalogue is not ready.');
        this.name = 'MemoryFormationCatalogUnavailableError';
    }
}

@Injectable()
export class MemoryFormationCoordinatorService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(MemoryFormationCoordinatorService.name);
    private reconcileTimer: ReturnType<typeof setInterval> | null = null;
    private activeReconciliation: Promise<void> | null = null;

    constructor(
        private readonly config: AppConfig,
        private readonly dataSource: DataSource,
        private readonly jobs: MemoryFormationJobRepository,
        private readonly definitions: MemoryEntityRegistryService,
        private readonly metrics: MemoryFormationMetricsService,
        @Optional() private readonly completionOutbox?: AgentRunCompletionOutboxService,
    ) {}

    onApplicationBootstrap(): void {
        if (
            this.completionOutbox === undefined
            || !this.config.memoryEnabled
            || this.config.memoryFormationMode === 'off'
        ) return;
        this.triggerReconciliation();
        this.reconcileTimer = setInterval(() => {
            this.triggerReconciliation();
        }, 1_000);
        this.reconcileTimer.unref();
    }

    async onModuleDestroy(): Promise<void> {
        if (this.reconcileTimer !== null) clearInterval(this.reconcileTimer);
        this.reconcileTimer = null;
        await this.activeReconciliation;
    }

    @OnEvent(AGENT_RUN_COMPLETED_EVENT)
    async onAgentRunCompleted(event: AgentRunCompletedEvent): Promise<void> {
        if (!this.config.memoryEnabled || this.config.memoryFormationMode === 'off') {
            const reason = this.config.memoryEnabled ? 'off' : 'memory_disabled';
            this.metrics.recordEnqueue({
                status: 'skipped',
                provider: event.provider,
                reason,
            });
            const telemetry = recordSkippedAdmission(event.runId, reason);
            await this.persistAdmission(event.runId, telemetry);
            return;
        }
        try {
            const result = await this.enqueue(event);
            if (typeof result === 'object') {
                recordMemoryFormationAdmission(event.runId, result.telemetry);
                this.metrics.recordEnqueue({
                    status: result.status,
                    provider: event.provider,
                    reason: result.telemetry.reason,
                });
                this.logger.log(
                    `Memory formation job ${result.status} sourceRunId=${event.runId} `
                    + `provider=${event.provider} jobKind=turn.`,
                );
                await this.settleOutbox(event.runId);
                return;
            }
            if (result === 'duplicate') {
                this.metrics.recordEnqueue({status: 'duplicate', provider: event.provider});
                recordAdmittedAdmission(event.runId, 'duplicate');
                this.logger.debug(
                    `Memory formation completion already admitted sourceRunId=${event.runId}.`,
                );
                await this.settleOutbox(event.runId);
                return;
            }
            this.metrics.recordAdmissionRejection({provider: event.provider, reason: result});
            const telemetry = recordSkippedAdmission(event.runId, result);
            await this.persistAdmission(event.runId, telemetry);
            this.logger.debug(
                `Memory formation admission rejected sourceRunId=${event.runId} reason=${result}.`,
            );
            await this.settleOutbox(event.runId);
        } catch (error) {
            if (isMemoryFormationUniqueConflict(error)) {
                this.metrics.recordEnqueue({status: 'duplicate', provider: event.provider});
                await this.clearPersistedAdmission(event.runId);
                recordAdmittedAdmission(event.runId, 'duplicate');
                this.logger.debug(
                    `Memory formation completion already admitted sourceRunId=${event.runId}.`,
                );
                await this.settleOutbox(event.runId);
                return;
            }
            const reason = safeErrorCode(error);
            this.metrics.recordEnqueue({
                status: 'failure',
                provider: event.provider,
                reason,
            });
            this.logger.warn(
                `Memory formation admission failed sourceRunId=${event.runId} error=${reason}.`,
            );
            await this.deferOutbox(event.runId, error);
        }
    }

    async reconcilePendingOnce(now = new Date()): Promise<number> {
        if (
            this.completionOutbox === undefined
            || !this.config.memoryEnabled
            || this.config.memoryFormationMode === 'off'
        ) return 0;
        const entries = await this.completionOutbox.listPending(now);
        for (const entry of entries) {
            try {
                await this.onAgentRunCompleted(this.completionOutbox.parse(entry));
            } catch (error) {
                const reason = safeErrorCode(error);
                this.logger.warn(
                    `Memory formation outbox decode failed sourceRunId=${entry.runId} `
                    + `error=${reason}.`,
                );
                await this.deferOutbox(entry.runId, error, now);
            }
        }
        return entries.length;
    }

    private triggerReconciliation(): void {
        if (this.activeReconciliation !== null) return;
        this.activeReconciliation = this.reconcilePendingOnce()
            .then(() => undefined)
            .catch((error: unknown) => {
                this.logger.warn(
                    `Memory formation outbox reconciliation failed: ${safeErrorCode(error)}.`,
                );
            })
            .finally(() => {
                this.activeReconciliation = null;
            });
    }

    private async deferOutbox(runId: number, error: unknown, now = new Date()): Promise<void> {
        const completionOutbox = this.completionOutbox;
        if (completionOutbox === undefined) return;
        try {
            const outcome = await this.dataSource.transaction(async (manager) => {
                const job = await this.jobs.findAdmissionStateBySourceRunId(runId, manager);
                if (job !== null) {
                    await this.clearPersistedAdmission(runId, manager);
                    return Object.freeze({kind: 'admitted' as const});
                }
                const availableAt = await completionOutbox.recordFailure(
                    runId,
                    error,
                    now,
                    manager,
                );
                if (availableAt === null) return Object.freeze({kind: 'missing' as const});
                const telemetry = Object.freeze({
                    status: 'deferred' as const,
                    reason: 'formation_retry',
                    recordedAt: now.toISOString(),
                    availableAt: availableAt.toISOString(),
                });
                await this.persistAdmission(runId, telemetry, manager);
                return Object.freeze({kind: 'deferred' as const, telemetry});
            });
            if (outcome.kind === 'admitted') {
                recordAdmittedAdmission(runId, 'duplicate');
                await this.settleOutbox(runId);
                return;
            }
            if (outcome.kind === 'deferred') {
                recordMemoryFormationAdmission(runId, outcome.telemetry);
            }
        } catch (recordError) {
            this.logger.warn(
                `Failed to defer memory formation outbox sourceRunId=${runId} `
                + `error=${safeErrorCode(recordError)}.`,
            );
        }
    }

    private async settleOutbox(runId: number): Promise<void> {
        try {
            await this.completionOutbox?.remove(runId);
        } catch (error) {
            this.logger.warn(
                `Failed to settle memory formation outbox sourceRunId=${runId} `
                + `error=${safeErrorCode(error)}.`,
            );
            await this.rescheduleOutboxDelivery(runId, error);
        }
    }

    private async rescheduleOutboxDelivery(runId: number, error: unknown): Promise<void> {
        try {
            await this.completionOutbox?.recordFailure(runId, error);
        } catch (recordError) {
            this.logger.warn(
                `Failed to reschedule memory formation outbox settlement sourceRunId=${runId} `
                + `error=${safeErrorCode(recordError)}.`,
            );
        }
    }

    private async persistAdmission(
        runId: number,
        admission: MemoryFormationAdmissionTelemetry,
        manager?: EntityManager,
    ): Promise<void> {
        const runs = this.runRepository(manager);
        if (runs === null) return;
        await runs.update(
            {id: runId},
            {
                memoryFormationAdmissionStatus: admission.status,
                memoryFormationAdmissionReason: admission.reason,
                memoryFormationAdmissionRecordedAt: new Date(admission.recordedAt),
                memoryFormationAdmissionAvailableAt: admission.availableAt === null
                    ? null
                    : new Date(admission.availableAt),
            },
        );
    }

    private async clearPersistedAdmission(
        runId: number,
        manager?: EntityManager,
    ): Promise<void> {
        const runs = this.runRepository(manager);
        if (runs === null) return;
        await runs
            .createQueryBuilder()
            .update(RunEntity)
            .set({
                memoryFormationAdmissionStatus: null,
                memoryFormationAdmissionReason: null,
                memoryFormationAdmissionRecordedAt: null,
                memoryFormationAdmissionAvailableAt: null,
            })
            .where('id = :runId', {runId})
            .andWhere('memoryFormationAdmissionStatus IS NOT NULL')
            .execute();
    }

    private runRepository(manager?: EntityManager): Repository<RunEntity> | null {
        if (
            typeof this.dataSource.hasMetadata !== 'function'
            || !this.dataSource.hasMetadata(RunEntity)
        ) return null;
        return manager?.getRepository(RunEntity) ?? this.dataSource.getRepository(RunEntity);
    }

    /**
     * Which completed runs formation is willing to look at.
     *
     * Historically this was "the assistant, at the top level, from a channel".
     * It is now three independent switches, because the three cases fail for
     * different reasons and an operator needs to be able to enable them
     * separately: a delegated run has no channel observation and fans out, a
     * workflow run has no channel observation at all, and everything else is
     * governed by the agent's own memory declaration.
     */
    private structuralSkip(event: AgentRunCompletedEvent): StructuralSkipReason | null {
        if (event.agentName === MEMORY_CURATOR_AGENT_NAME) return 'agent_not_admitted';
        if (event.teamId === null) return 'team_required';
        if (event.workflowRunId !== null && !this.config.memoryFormationWorkflowRuns) {
            return 'workflow_runs_disabled';
        }
        if (event.parentRunId !== null && !this.config.memoryFormationSubagentRuns) {
            return 'subagent_runs_disabled';
        }
        return null;
    }

    private async enqueue(
        event: AgentRunCompletedEvent,
    ): Promise<EnqueueResult> {
        const structural = this.structuralSkip(event);
        if (structural !== null) return structural;
        const teamId = event.teamId;
        if (teamId === null) return 'team_required';
        const memoryPolicy = event.formationPolicy;
        if (!memoryPolicy.enabled) return 'agent_not_admitted';
        const collected = this.definitions.collect();
        if (collected.entities.size === 0) {
            throw new MemoryFormationCatalogUnavailableError();
        }
        const definitions = restrictMemoryGraphDefinitions(
            collected,
            memoryPolicy.entities ?? undefined,
        );
        if (definitions.entities.size === 0) return 'no_entities';
        if (!hasModelWritableMemoryEntity(definitions)) return 'no_writable_entities';

        const admission = evaluateMemoryFormationAdmission(event.turn);
        if (!admission.admitted) return admission.reason;
        const sourceMaterial = buildMemoryFormationSourceMaterial(
            event.turn,
            event.evidenceRegistry,
        );
        if (sourceMaterial === null) return 'empty_turn';
        this.metrics.recordSourceMaterial(sourceMaterial);

        const now = new Date();
        const source = MemoryFormationSourceBindingSchema.parse({
            provider: event.provider,
            model: event.model,
            reasoningEffort: event.reasoningEffort,
            llmParameters: event.llmParameters,
        });
        const contract = compileMemoryCandidateContract(definitions);
        const jobId = randomUUID();
        const reconcileModel = this.resolveReconcileModel(source);
        const extractionModel = this.resolveExtractionModel(source);
        const observationKey = agentRunCompletionKey(event);

        return this.dataSource.transaction(async (manager) => {
            const existing = await this.jobs.findByObservation(
                observationKey,
                MEMORY_CURATOR_VERSION,
                manager,
            );
            if (existing !== null) {
                await this.clearPersistedAdmission(event.runId, manager);
                return 'duplicate';
            }

            await this.jobs.insertQueued({
                id: jobId,
                jobKind: 'turn',
                observationKey,
                curatorVersion: MEMORY_CURATOR_VERSION,
                extractionModel,
                reconcileModel,
                sourceRunId: event.runId,
                sourceAgentName: event.agentName,
                formationPolicy: memoryPolicy,
                teamId,
                conversationKey: event.completionObservation === null
                    ? null
                    : memoryFormationConversationKey({
                        teamId,
                        agentName: event.agentName,
                        scopeSource: event.scopeSource,
                        scopeId: event.scopeId,
                    }),
                sourceTurnJobIds: [],
                sourceWorkflowRunId: event.workflowRunId,
                sourceWorkflowNodeId: event.workflowNodeId ?? null,
                sourceWorkflowStepAttemptId: event.workflowStepAttemptId ?? null,
                sourceMaterial,
                ...(event.evidenceRegistry === undefined
                    ? {}
                    : {evidenceRegistry: event.evidenceRegistry}),
                source,
                requestingUserId: event.principalUserId,
                credentialOwnerUserId: event.llmCredentialOwnerUserId,
                credentialSource: event.llmCredentialSource,
                memoryDefinitionDigest: contract.memoryDefinitionDigest,
                status: 'queued',
                availableAt: now,
            }, manager);
            await this.clearPersistedAdmission(event.runId, manager);
            const telemetry: MemoryFormationAdmissionTelemetry = {
                status: 'admitted',
                reason: null,
                recordedAt: now.toISOString(),
                availableAt: null,
            };
            return Object.freeze({status: 'queued', telemetry: Object.freeze(telemetry)});
        });
    }

    /** Empty configuration means the conversation's own model. */
    private resolveReconcileModel(source: MemoryFormationSourceBinding): string {
        const configured = source.provider === 'openai'
            ? this.config.memoryFormationReconcileModelOpenai
            : this.config.memoryFormationReconcileModelAnthropic;
        const trimmed = configured.trim();
        return trimmed.length > 0 ? trimmed : source.model;
    }

    private resolveExtractionModel(source: MemoryFormationSourceBinding): string {
        const configured = source.provider === 'openai'
            ? this.config.memoryFormationExtractionModelOpenai
            : this.config.memoryFormationExtractionModelAnthropic;
        const trimmed = configured.trim();
        return trimmed.length > 0 ? trimmed : source.model;
    }
}

function recordSkippedAdmission(
    runId: number,
    reason: string,
): MemoryFormationAdmissionTelemetry {
    const telemetry = Object.freeze({
        status: 'skipped',
        reason,
        recordedAt: new Date().toISOString(),
        availableAt: null,
    });
    recordMemoryFormationAdmission(runId, telemetry);
    return telemetry;
}

function recordAdmittedAdmission(runId: number, reason: string | null): void {
    recordMemoryFormationAdmission(runId, {
        status: 'admitted',
        reason,
        recordedAt: new Date().toISOString(),
        availableAt: null,
    });
}

function safeErrorCode(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'code' in error) {
        const code = String(error.code).trim();
        if (code) return code.slice(0, 128);
    }
    if (error instanceof Error && error.name.trim()) return error.name.slice(0, 128);
    return 'memory_formation_admission_error';
}
