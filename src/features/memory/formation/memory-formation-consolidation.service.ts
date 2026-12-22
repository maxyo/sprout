import {randomUUID} from 'node:crypto';
import {
    Injectable,
    Logger,
    type OnApplicationBootstrap,
    type OnModuleDestroy,
} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import {DataSource} from 'typeorm';
import {AppConfig} from '../../../platform/config/app.config';
import {
    LLM_SESSION_CLEARED_EVENT,
    type LlmSessionClearedEvent,
} from '../../agents/llm/llm-session.service';
import {compileMemoryCandidateContract} from '../memory-candidate-compiler';
import {MemoryEntityRegistryService} from '../memory-entity-registry.service';
import {
    hasModelWritableMemoryEntity,
    restrictMemoryGraphDefinitions,
} from '../memory-graph-definitions';
import {buildMemoryFormationConsolidationMaterial} from './memory-formation-consolidation-material';
import {
    memoryFormationConsolidationObservationKey,
    memoryFormationConversationKey,
} from './memory-formation-conversation';
import {
    isMemoryFormationUniqueConflict,
    MemoryFormationJobRepository,
} from './memory-formation-job.repository';
import {MemoryFormationMetricsService} from './memory-formation-metrics.service';
import {intersectMemoryFormationPolicies} from './memory-formation-policy';
import {
    MEMORY_CURATOR_VERSION,
    MEMORY_FORMATION_CONSOLIDATION_MAX_TURNS,
    MEMORY_FORMATION_CONSOLIDATION_SCAN_BATCH_SIZE,
    MEMORY_FORMATION_CONSOLIDATION_SCAN_INTERVAL_MS,
    type MemoryFormationJob,
    type MemoryFormationSourceBinding,
} from './memory-formation.contracts';

const DEFAULT_INACTIVITY_MS = 15 * 60 * 1_000;

type EnqueueOutcome = 'queued' | 'duplicate' | 'not_ready' | 'not_admitted';
type TransactionOutcome = Exclude<EnqueueOutcome, 'queued'> | Readonly<{
    status: 'queued';
    provider: string;
    sourceRunId: number;
    sourceTurnCount: number;
    sourceMaterial: Readonly<{
        originalBytes: number;
        storedBytes: number;
        truncated: boolean;
    }>;
}>;

@Injectable()
export class MemoryFormationConsolidationService
implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(MemoryFormationConsolidationService.name);
    private timer: ReturnType<typeof setInterval> | null = null;
    private activeScan: Promise<void> | null = null;

    constructor(
        private readonly config: AppConfig,
        private readonly dataSource: DataSource,
        private readonly jobs: MemoryFormationJobRepository,
        private readonly definitions: MemoryEntityRegistryService,
        private readonly metrics: MemoryFormationMetricsService,
    ) {}

    onApplicationBootstrap(): void {
        if (!this.enabled()) return;
        this.triggerScan();
        this.timer = setInterval(() => {
            this.triggerScan();
        }, this.scanIntervalMs());
        this.timer.unref();
    }

    async onModuleDestroy(): Promise<void> {
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
        await this.activeScan;
    }

    async enqueueInactiveOnce(now = new Date()): Promise<number> {
        if (!this.enabled()) return 0;
        const inactiveBefore = new Date(now.getTime() - this.inactivityMs());
        const conversationKeys = await this.jobs.listInactiveConversationKeys(
            inactiveBefore,
            MEMORY_FORMATION_CONSOLIDATION_SCAN_BATCH_SIZE,
        );
        let queued = 0;
        for (const conversationKey of conversationKeys) {
            try {
                const outcome = await this.enqueueConversation(
                    conversationKey,
                    now,
                    inactiveBefore,
                );
                if (outcome === 'queued') queued += 1;
            } catch (error) {
                if (isMemoryFormationUniqueConflict(error)) continue;
                this.metrics.recordEnqueue({
                    status: 'failure',
                    reason: safeErrorCode(error),
                });
                this.logger.warn(
                    `Memory consolidation admission failed conversation=${conversationKey} `
                    + `error=${safeErrorCode(error)}.`,
                );
            }
        }
        return queued;
    }

    @OnEvent(LLM_SESSION_CLEARED_EVENT)
    async onSessionCleared(event: LlmSessionClearedEvent): Promise<void> {
        if (!this.enabled() || event.teamId === null || event.scopeSource === null) return;
        const conversationKey = memoryFormationConversationKey({
            teamId: event.teamId,
            agentName: event.agentName,
            scopeSource: event.scopeSource,
            scopeId: event.scopeId,
        });
        try {
            await this.enqueueConversation(conversationKey, new Date(), null);
        } catch (error) {
            if (isMemoryFormationUniqueConflict(error)) return;
            this.metrics.recordEnqueue({
                status: 'failure',
                reason: safeErrorCode(error),
            });
            this.logger.warn(
                `Memory consolidation close-trigger failed conversation=${conversationKey} `
                + `error=${safeErrorCode(error)}.`,
            );
        }
    }

    private triggerScan(): void {
        if (this.activeScan !== null) return;
        this.activeScan = this.enqueueInactiveOnce()
            .then(() => undefined)
            .catch((error: unknown) => {
                this.logger.warn(
                    `Memory consolidation scan failed: ${safeErrorCode(error)}.`,
                );
            })
            .finally(() => {
                this.activeScan = null;
            });
    }

    private async enqueueConversation(
        conversationKey: string,
        now: Date,
        inactiveBefore: Date | null,
    ): Promise<EnqueueOutcome> {
        const result = await this.dataSource.transaction(async (manager): Promise<TransactionOutcome> => {
            const turns = await this.jobs.listConversationTurns(
                conversationKey,
                MEMORY_FORMATION_CONSOLIDATION_MAX_TURNS,
                manager,
            );
            if (!eligibleTurns(turns, inactiveBefore)) return 'not_ready';
            const consolidated = buildMemoryFormationConsolidationMaterial(turns);
            if (consolidated === null) return 'not_ready';
            const source = requireLatestSourceJob(turns, consolidated.sourceJobIds);
            const included = new Set(consolidated.sourceJobIds);
            const memoryPolicy = intersectMemoryFormationPolicies(
                turns.filter((turn) => included.has(turn.id)).map((turn) => turn.formationPolicy),
            );
            if (!memoryPolicy.enabled) return 'not_admitted';
            const definitions = restrictMemoryGraphDefinitions(
                this.definitions.collect(),
                memoryPolicy.entities ?? undefined,
            );
            if (
                definitions.entities.size === 0
                || !hasModelWritableMemoryEntity(definitions)
            ) return 'not_admitted';
            const contract = compileMemoryCandidateContract(definitions);
            const observationKey = memoryFormationConsolidationObservationKey(
                conversationKey,
                consolidated.sourceJobIds,
            );
            if (await this.jobs.hasConsolidationCovering(
                conversationKey,
                consolidated.sourceJobIds,
                manager,
            )) {
                return 'duplicate';
            }
            if (await this.jobs.findByObservation(
                observationKey,
                MEMORY_CURATOR_VERSION,
                manager,
            ) !== null) {
                return 'duplicate';
            }
            await this.jobs.insertQueued({
                id: randomUUID(),
                jobKind: 'consolidation',
                observationKey,
                curatorVersion: MEMORY_CURATOR_VERSION,
                extractionModel: this.resolveConsolidationModel(source.source),
                reconcileModel: this.resolveReconcileModel(source.source),
                sourceRunId: source.sourceRunId,
                sourceAgentName: source.sourceAgentName,
                formationPolicy: memoryPolicy,
                teamId: source.teamId,
                conversationKey,
                sourceTurnJobIds: [...consolidated.sourceJobIds],
                sourceWorkflowRunId: null,
                sourceWorkflowNodeId: null,
                sourceWorkflowStepAttemptId: null,
                sourceMaterial: consolidated.sourceMaterial,
                evidenceRegistry: consolidated.evidenceRegistry,
                source: source.source,
                requestingUserId: source.requestingUserId,
                credentialOwnerUserId: source.credentialOwnerUserId,
                credentialSource: source.credentialSource,
                memoryDefinitionDigest: contract.memoryDefinitionDigest,
                status: 'queued',
                availableAt: now,
            }, manager);
            return Object.freeze({
                status: 'queued' as const,
                provider: source.source.provider,
                sourceRunId: source.sourceRunId,
                sourceTurnCount: consolidated.sourceJobIds.length,
                sourceMaterial: Object.freeze({
                    originalBytes: consolidated.sourceMaterial.originalBytes,
                    storedBytes: consolidated.sourceMaterial.storedBytes,
                    truncated: consolidated.sourceMaterial.truncated,
                }),
            });
        });
        if (typeof result === 'string') return result;
        this.metrics.recordSourceMaterial(result.sourceMaterial);
        this.metrics.recordEnqueue({
            status: 'queued',
            provider: result.provider,
            reason: 'consolidation',
        });
        this.logger.log(
            `Memory consolidation job queued sourceRunId=${result.sourceRunId} `
            + `turns=${result.sourceTurnCount}.`,
        );
        return result.status;
    }

    private resolveConsolidationModel(source: MemoryFormationSourceBinding): string {
        const configured = source.provider === 'openai'
            ? this.config.memoryFormationConsolidationModelOpenai
            : this.config.memoryFormationConsolidationModelAnthropic;
        const trimmed = configured.trim();
        return trimmed.length > 0 ? trimmed : this.resolveReconcileModel(source);
    }

    private resolveReconcileModel(source: MemoryFormationSourceBinding): string {
        const configured = source.provider === 'openai'
            ? this.config.memoryFormationReconcileModelOpenai
            : this.config.memoryFormationReconcileModelAnthropic;
        const trimmed = configured.trim();
        return trimmed.length > 0 ? trimmed : source.model;
    }

    private inactivityMs(): number {
        const configured = this.config.memoryFormationConsolidationInactivityMs;
        return Number.isSafeInteger(configured) && configured >= 1_000
            ? configured
            : DEFAULT_INACTIVITY_MS;
    }

    private scanIntervalMs(): number {
        return Math.max(1_000, Math.min(
            MEMORY_FORMATION_CONSOLIDATION_SCAN_INTERVAL_MS,
            this.inactivityMs(),
        ));
    }

    private enabled(): boolean {
        return this.config.memoryEnabled && this.config.memoryFormationMode !== 'off';
    }
}

function eligibleTurns(
    newestFirst: readonly MemoryFormationJob[],
    inactiveBefore: Date | null,
): boolean {
    if (newestFirst.length < 2) return false;
    if (inactiveBefore === null) return true;
    const newest = newestFirst[0];
    if (newest.createdAt > inactiveBefore) return false;
    return newestFirst.every((job) => job.status === 'completed' || job.status === 'failed');
}

function requireLatestSourceJob(
    newestFirst: readonly MemoryFormationJob[],
    sourceJobIds: readonly string[],
): MemoryFormationJob {
    const included = new Set(sourceJobIds);
    const source = newestFirst.find((job) => included.has(job.id));
    if (source === undefined) {
        throw new Error('Consolidation material has no source formation job.');
    }
    return source;
}

function safeErrorCode(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'code' in error) {
        const code = String(error.code).trim();
        if (code.length > 0) return code.slice(0, 128);
    }
    if (error instanceof Error && error.name.trim().length > 0) {
        return error.name.slice(0, 128);
    }
    return 'memory_consolidation_error';
}
