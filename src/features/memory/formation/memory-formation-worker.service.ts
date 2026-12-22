import {hostname} from 'node:os';
import {randomUUID} from 'node:crypto';
import {
    Injectable,
    Logger,
    type OnApplicationBootstrap,
    type OnModuleDestroy,
} from '@nestjs/common';
import {AppConfig} from '../../../platform/config/app.config';
import {redactWorkflowSensitiveString} from '../../workflows/runtime/workflow-redaction';
import {
    MEMORY_FORMATION_CLAIM_BATCH_SIZE,
    MEMORY_FORMATION_CLEANUP_BATCH_SIZE,
    MEMORY_FORMATION_LEASE_MS,
    MEMORY_FORMATION_RENEW_MS,
    MEMORY_CURATOR_VERSION,
    type ClaimedMemoryFormationJob,
} from './memory-formation.contracts';
import {
    MemoryFormationFenceError,
    MemoryFormationJobRepository,
} from './memory-formation-job.repository';
import {
    MemoryFormationCuratorService,
    MemoryFormationPermanentError,
    isPermanentMemoryFormationError,
} from './memory-formation-curator.service';
import {MemoryFormationReconcilerService} from './memory-formation-reconciler.service';
import {MemoryFormationPublisherService} from './memory-formation-publisher.service';
import {MemoryFormationMetricsService} from './memory-formation-metrics.service';
import {
    attachMemoryFormationFailedModelUsage,
    MemoryFormationModelOutputError,
    memoryFormationFailedModelError,
    memoryFormationFailedModelUsage,
} from './memory-formation-model-output';
import {curatorValidationDiagnostic, curatorValidationIssues} from './memory-formation-curator-repair';
import {MemoryCandidateBatchEnvelopeSchema} from '../memory-candidate';
import {recordMemoryFormationPhase} from '../telemetry/memory-run-telemetry';
import {
    MemoryFormationPublicationPlanSchema,
    parseMemoryFormationPublicationPlan,
    parseMemoryFormationPublicationReceipt,
    serializeMemoryFormationPublicationPlan,
    serializeMemoryFormationPublicationReceipt,
    type MemoryFormationPublicationPlan,
    type MemoryFormationPublicationReceipt,
} from './memory-formation-publication';
import {
    MemoryFormationPhaseTelemetrySchema,
    MemoryFormationPhaseTelemetryError,
    safeMemoryFormationPhaseErrorCode,
    type MemoryFormationPhase,
    type MemoryFormationPhaseSettlementInput,
    type MemoryFormationPhaseTelemetry,
} from './memory-formation-phase-telemetry';

const POLL_INTERVAL_MS = 1_000;
const CLEANUP_INTERVAL_MS = 60_000;
const MAX_ERROR_MESSAGE_LENGTH = 2_000;

@Injectable()
export class MemoryFormationWorkerService
implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(MemoryFormationWorkerService.name);
    private readonly workerId = `${hostname()}:${process.pid}:${randomUUID()}`;
    private readonly shutdown = new AbortController();
    private readonly activeAttempts = new Map<string, AbortController>();
    private readonly activeWork = new Set<Promise<unknown>>();
    private timer: NodeJS.Timeout | null = null;
    private activePoll: Promise<void> | null = null;
    private lastCleanupAt = 0;
    private stopped = false;

    constructor(
        private readonly config: AppConfig,
        private readonly jobs: MemoryFormationJobRepository,
        private readonly curator: MemoryFormationCuratorService,
        private readonly metrics: MemoryFormationMetricsService,
        private readonly reconciler: MemoryFormationReconcilerService,
        private readonly publisher: MemoryFormationPublisherService,
    ) {}

    onApplicationBootstrap(): void {
        if (!this.config.memoryEnabled) {
            this.logger.log('Memory formation worker disabled.');
            return;
        }
        this.stopped = false;
        this.startPoll();
        const interval = this.enabled() ? POLL_INTERVAL_MS : CLEANUP_INTERVAL_MS;
        this.timer = setInterval(() => {
            this.startPoll();
        }, interval);
        this.timer.unref();
        this.logger.log(
            this.enabled()
                ? `Memory formation worker started in ${this.config.memoryFormationMode} mode.`
                : 'Memory formation processing is off; expired-job cleanup remains active.',
        );
    }

    async onModuleDestroy(): Promise<void> {
        this.stopped = true;
        this.shutdown.abort(new Error('Memory formation worker is stopping.'));
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
        for (const controller of this.activeAttempts.values()) {
            controller.abort(new Error('Memory formation worker is stopping.'));
        }
        await Promise.allSettled([
            ...(this.activePoll === null ? [] : [this.activePoll]),
            ...this.activeWork,
        ]);
    }

    pollOnce(now = new Date()): Promise<Readonly<{
        claimed: number;
        completed: number;
        failed: number;
    }>> {
        if (this.stopped) {
            return Promise.resolve({claimed: 0, completed: 0, failed: 0});
        }
        return this.trackWork(this.runPoll(now, true));
    }

    private async runPoll(now: Date, drain: boolean): Promise<Readonly<{
        claimed: number;
        completed: number;
        failed: number;
    }>> {
        if (!this.config.memoryEnabled) {
            return {claimed: 0, completed: 0, failed: 0};
        }
        const capacity = Math.max(
            0,
            MEMORY_FORMATION_CLAIM_BATCH_SIZE - this.activeAttempts.size,
        );
        const claimed = this.enabled() && capacity > 0
            ? await this.jobs.claimBatch({
                leaseOwnerId: this.workerId,
                now,
                limit: capacity,
                leaseMs: MEMORY_FORMATION_LEASE_MS,
            })
            : [];
        const attempts = claimed.map((entry) => this.trackWork(this.process(entry)));
        const settled = drain ? await Promise.allSettled(attempts) : [];
        const outcomes = settled.flatMap((outcome) => {
            if (outcome.status === 'fulfilled') return [outcome.value];
            this.logger.warn(
                `Memory formation attempt settlement failed and will recover after lease expiry: `
                + safeErrorMessage(outcome.reason),
            );
            return ['failed' as const];
        });
        if (now.getTime() - this.lastCleanupAt >= CLEANUP_INTERVAL_MS) {
            this.lastCleanupAt = now.getTime();
            await this.cleanup(now);
        }
        return {
            claimed: claimed.length,
            completed: outcomes.filter((status) => status === 'completed').length,
            failed: outcomes.filter((status) => status !== 'completed').length,
        };
    }

    private startPoll(): void {
        if (this.stopped || this.activePoll !== null) return;
        const poll = this.poll();
        this.activePoll = poll;
        void poll.finally(() => {
            if (this.activePoll === poll) this.activePoll = null;
        });
    }

    private async poll(): Promise<void> {
        try {
            await this.runPoll(new Date(), false);
        } catch (error) {
            if (this.stopped) return;
            this.logger.warn(
                `Memory formation poll failed and will retry: ${safeErrorMessage(error)}`,
            );
        }
    }

    private async process(
        claimed: ClaimedMemoryFormationJob,
    ): Promise<'completed' | 'retry' | 'failed' | 'fenced'> {
        const startedAt = Date.now();
        const controller = new AbortController();
        this.activeAttempts.set(claimed.job.id, controller);
        const onShutdown = (): void => {
            controller.abort(this.shutdown.signal.reason);
        };
        if (this.shutdown.signal.aborted) {
            onShutdown();
        } else {
            this.shutdown.signal.addEventListener('abort', onShutdown, {once: true});
        }
        const timeoutMs = this.config.memoryFormationTimeoutMs;
        const timeout = setTimeout(() => {
            controller.abort(new MemoryFormationTimeoutError(timeoutMs));
        }, timeoutMs);
        timeout.unref();
        let lease = claimed.lease;
        let renewal: Promise<void> | null = null;
        const renew = setInterval(() => {
            if (renewal !== null) return;
            renewal = this.jobs.renewLease(lease, new Date(), MEMORY_FORMATION_LEASE_MS)
                .then((renewed) => {
                    lease = renewed;
                })
                .catch((error: unknown) => {
                    controller.abort(error);
                })
                .finally(() => {
                    renewal = null;
                });
        }, MEMORY_FORMATION_RENEW_MS);
        renew.unref();
        try {
            throwIfAborted(controller.signal);
            if (
                claimed.job.curatorVersion !== MEMORY_CURATOR_VERSION
                && claimed.job.publicationPlanJson === null
            ) {
                const memoryDefinitionDigest = this.curator.currentDefinitionDigest(claimed.job);
                clearInterval(renew);
                await waitForRenewal(renewal);
                throwIfAborted(controller.signal);
                const replacement = await this.jobs.reissueForCuratorVersion(lease, {
                    curatorVersion: MEMORY_CURATOR_VERSION,
                    memoryDefinitionDigest,
                    now: new Date(),
                });
                this.metrics.recordAttempt({
                    status: 'retry',
                    provider: claimed.job.source.provider,
                    errorCode: 'curator_version_superseded',
                    durationMs: Date.now() - startedAt,
                });
                this.logger.warn(
                    `Memory formation job superseded id=${claimed.job.id} `
                    + `replacement=${replacement.replacementJobId} `
                    + `curator=${MEMORY_CURATOR_VERSION}.`,
                );
                return 'retry';
            }
            const auto = claimed.job.publicationPlanJson !== null
                || this.config.memoryFormationMode === 'auto';
            const result = auto
                ? await this.processAutoPublication(claimed, () => lease, controller.signal)
                : await this.processShadow(claimed, () => lease, controller.signal);
            clearInterval(renew);
            await waitForRenewal(renewal);
            if (result.kind === 'auto') {
                await this.jobs.completeStagedPublication(
                    lease,
                    result.planJson,
                    result.receiptJson,
                    new Date(),
                );
            } else {
                throwIfAborted(controller.signal);
                await this.jobs.complete(lease, result.completion, new Date());
            }
            this.metrics.recordAttempt({
                status: 'completed',
                provider: claimed.job.source.provider,
                durationMs: Date.now() - startedAt,
                candidateCount: result.candidateCount,
                droppedCandidateCount: result.droppedCandidateCount,
            });
            this.logger.log(
                `Memory formation job completed id=${claimed.job.id} `
                + `kind=${claimed.job.jobKind} attempt=${claimed.lease.attempt} `
                + `candidates=${result.candidateCount} `
                + `dropped=${result.droppedCandidateCount} `
                + `published=${result.publishedEntryCount ?? 'none'}.`,
            );
            return 'completed';
        } catch (error) {
            clearInterval(renew);
            await waitForRenewal(renewal);
            const failureError = memoryFormationFailedModelError(error);
            if (failureError instanceof MemoryFormationFenceError) {
                this.metrics.recordAttempt({
                    status: 'fenced',
                    provider: claimed.job.source.provider,
                    errorCode: failureError.code,
                    durationMs: Date.now() - startedAt,
                });
                return 'fenced';
            }
            const metadata = formationErrorMetadata(failureError);
            const failedModel = memoryFormationFailedModelUsage(error);
            const phaseSettlementFallback = failedModel === null
                ? undefined
                : phaseSettlement(
                    failedModel.phase === 'reconciliation'
                        ? 'reconciliation'
                        : extractionPhase(claimed.job.jobKind),
                    'failed',
                    failedModel,
                    failureError,
                );
            try {
                const status = await this.jobs.fail(lease, {
                    ...metadata,
                    retryable: !isPermanentMemoryFormationError(failureError)
                        && !(failureError instanceof MemoryFormationPhaseTelemetryError),
                }, new Date(), phaseSettlementFallback);
                const metricStatus = status === 'deferred' ? 'retry' : 'failed';
                this.metrics.recordAttempt({
                    status: metricStatus,
                    provider: claimed.job.source.provider,
                    errorCode: metadata.code,
                    durationMs: Date.now() - startedAt,
                });
                this.logger.warn(
                    `Memory formation job ${metricStatus} id=${claimed.job.id} `
                    + `attempt=${claimed.lease.attempt} error=${metadata.code}`
                    + formatFailureDetailsForLog(failureError),
                );
                return metricStatus;
            } catch (settlementError) {
                if (settlementError instanceof MemoryFormationFenceError) {
                    this.metrics.recordAttempt({
                        status: 'fenced',
                        provider: claimed.job.source.provider,
                        errorCode: settlementError.code,
                        durationMs: Date.now() - startedAt,
                    });
                    return 'fenced';
                }
                throw settlementError;
            }
        } finally {
            clearTimeout(timeout);
            clearInterval(renew);
            this.shutdown.signal.removeEventListener('abort', onShutdown);
            this.activeAttempts.delete(claimed.job.id);
        }
    }

    private enabled(): boolean {
        return this.config.memoryEnabled && this.config.memoryFormationMode !== 'off';
    }

    private trackWork<T>(work: Promise<T>): Promise<T> {
        this.activeWork.add(work);
        void work.then(
            () => this.activeWork.delete(work),
            () => this.activeWork.delete(work),
        );
        return work;
    }

    private async processShadow(
        claimed: ClaimedMemoryFormationJob,
        currentLease: () => ClaimedMemoryFormationJob['lease'],
        signal: AbortSignal,
    ): Promise<Readonly<{
        kind: 'shadow';
        completion: {
            candidatesJson: string;
            decisionsJson: null;
            publishedEntryCount: null;
        };
        candidateCount: number;
        droppedCandidateCount: number;
        publishedEntryCount: number | null;
    }>> {
        throwIfAborted(signal);
        const curated = await this.runAuditedModelPhase(
            claimed,
            currentLease,
            extractionPhase(claimed.job.jobKind),
            claimed.job.extractionModel,
            signal,
            () => this.curator.curate(
                claimed.job,
                claimed.lease.attempt,
                signal,
            ),
        );
        throwIfAborted(signal);
        return {
            kind: 'shadow',
            completion: {
                candidatesJson: curated.candidatesJson,
                decisionsJson: null,
                publishedEntryCount: null,
            },
            candidateCount: curated.candidateCount,
            droppedCandidateCount: curated.droppedCandidateCount,
            publishedEntryCount: null,
        };
    }

    private async processAutoPublication(
        claimed: ClaimedMemoryFormationJob,
        currentLease: () => ClaimedMemoryFormationJob['lease'],
        signal: AbortSignal,
    ): Promise<Readonly<{
        kind: 'auto';
        planJson: string;
        receiptJson: string;
        candidateCount: number;
        droppedCandidateCount: number;
        publishedEntryCount: number;
    }>> {
        const plan = claimed.job.publicationPlanJson === null
            ? await this.preparePublicationPlan(claimed, currentLease, signal)
            : parseStagedPlan(claimed.job.publicationPlanJson);
        const planJson = claimed.job.publicationPlanJson
            ?? serializeMemoryFormationPublicationPlan(plan);
        if (claimed.job.publicationPlanJson === null) {
            throwIfAborted(signal);
            await this.jobs.stagePublication(currentLease(), plan, new Date());
        }

        let receipt: MemoryFormationPublicationReceipt;
        let receiptJson: string;
        if (claimed.job.publicationReceiptJson !== null) {
            receiptJson = claimed.job.publicationReceiptJson;
            receipt = parseStagedReceipt(receiptJson);
        } else {
            throwIfAborted(signal);
            const published = await this.publisher.publishPrepared(
                claimed.job,
                plan.execution,
                signal,
            );
            receipt = published.receipt ?? {
                version: 1,
                entryCount: published.entryCount,
                invalidatedCount: published.invalidatedCount,
                blockedCount: published.blockedCount,
            };
            receiptJson = serializeMemoryFormationPublicationReceipt(receipt);
            await this.jobs.recordPublicationReceipt(currentLease(), receipt, new Date());
            const provider = claimed.job.source.provider;
            for (const counted of countRecords(published.records)) {
                this.metrics.recordDecision({provider, ...counted});
            }
            this.metrics.recordPublication({
                provider,
                entries: published.entryCount,
                invalidated: published.invalidatedCount,
                blocked: published.blockedCount,
            });
        }
        return {
            kind: 'auto',
            planJson,
            receiptJson,
            candidateCount: plan.candidateCount,
            droppedCandidateCount: plan.droppedCandidateCount,
            publishedEntryCount: receipt.entryCount,
        };
    }

    private async preparePublicationPlan(
        claimed: ClaimedMemoryFormationJob,
        currentLease: () => ClaimedMemoryFormationJob['lease'],
        signal: AbortSignal,
    ): Promise<MemoryFormationPublicationPlan> {
        const curated = await this.runAuditedModelPhase(
            claimed,
            currentLease,
            extractionPhase(claimed.job.jobKind),
            claimed.job.extractionModel,
            signal,
            () => this.curator.curate(
                claimed.job,
                claimed.lease.attempt,
                signal,
            ),
        );
        throwIfAborted(signal);
        const extracted = MemoryCandidateBatchEnvelopeSchema.parse(
            JSON.parse(curated.candidatesJson) as unknown,
        );
        const claims = extracted.candidates;
        const snapshots = await this.publisher.recallExisting(claimed.job, claims);
        const existing = snapshots.map(({entry}) => entry);
        throwIfAborted(signal);
        const reconciled = await this.runAuditedModelPhase(
            claimed,
            currentLease,
            'reconciliation',
            effectiveReconciliationModel(claimed.job),
            signal,
            () => this.reconciler.reconcile({
                job: claimed.job,
                attempt: claimed.lease.attempt,
                claims,
                existing,
                targetEligibility: new Map(snapshots.map((snapshot) => [
                    `${snapshot.entry.entity}\u0000${snapshot.entry.id}`,
                    {candidateRefs: snapshot.candidateRefs, sameSlotCandidateRefs: snapshot.sameSlotCandidateRefs,
                        claimSlotDigest: snapshot.claimSlotDigest},
                ])),
                signal,
            }),
        );
        throwIfAborted(signal);
        const execution = this.publisher.preparePublication({
            job: claimed.job,
            claims,
            decisions: reconciled.decisions,
            existing: snapshots,
        });
        return MemoryFormationPublicationPlanSchema.parse({
            version: 2,
            extracted,
            decisions: {decisions: reconciled.decisions},
            candidateCount: curated.candidateCount,
            droppedCandidateCount: curated.droppedCandidateCount,
            execution,
        });
    }

    private async runAuditedModelPhase<T extends AuditedModelPhaseResult>(
        claimed: ClaimedMemoryFormationJob,
        currentLease: () => ClaimedMemoryFormationJob['lease'],
        phase: MemoryFormationPhase,
        model: string,
        signal: AbortSignal,
        operation: () => Promise<T>,
    ): Promise<T> {
        throwIfAborted(signal);
        const started = await this.jobs.startPhase(currentLease(), {
            phase,
            provider: claimed.job.source.provider,
            model,
        }, new Date());
        let result: T;
        try {
            result = await operation();
        } catch (error) {
            const failed = memoryFormationFailedModelUsage(error);
            const settlement = failed === null
                ? failedPhaseSettlement(phase, error)
                : phaseSettlement(phase, 'failed', failed, error);
            await this.settleAuditedModelPhase(
                claimed,
                currentLease,
                started,
                settlement,
                failed?.tokenUsage ?? null,
            );
            throw error;
        }
        if (signal.aborted) {
            const error = signal.reason instanceof Error
                ? signal.reason
                : new Error('Memory formation model phase was aborted.');
            await this.settleAuditedModelPhase(
                claimed,
                currentLease,
                started,
                phaseSettlement(phase, 'failed', result, error),
                result.tokenUsage,
            );
            throw error;
        }
        await this.settleAuditedModelPhase(
            claimed,
            currentLease,
            started,
            phaseSettlement(phase, 'completed', result, null),
            result.tokenUsage,
        );
        return result;
    }

    private async settleAuditedModelPhase(
        claimed: ClaimedMemoryFormationJob,
        currentLease: () => ClaimedMemoryFormationJob['lease'],
        started: MemoryFormationPhaseTelemetry,
        settlement: MemoryFormationPhaseSettlementInput,
        tokenUsage: AuditedModelPhaseResult['tokenUsage'],
    ): Promise<void> {
        const settledAt = new Date();
        try {
            const entry = await this.jobs.settlePhase(
                currentLease(),
                settlement,
                settledAt,
            );
            this.recordPhaseTelemetry(claimed, entry, tokenUsage);
        } catch (error) {
            const entry = MemoryFormationPhaseTelemetrySchema.parse({
                ...started,
                ...settlement,
                finishedAt: settledAt.toISOString(),
                durationMs: Math.max(
                    0,
                    settledAt.getTime() - Date.parse(started.startedAt),
                ),
            });
            this.recordPhaseTelemetry(claimed, entry, tokenUsage);
            throw attachMemoryFormationFailedModelUsage(
                memoryFormationFailedModelError(error),
                settlement.phase === 'reconciliation' ? 'reconciliation' : 'curator',
                tokenUsage,
                settlement.tokenUsageComplete,
                settlement.modelCallCount,
                settlement.repairCount,
                settlement.modelCallCountComplete,
            );
        }
    }

    private recordPhaseTelemetry(
        claimed: ClaimedMemoryFormationJob,
        entry: MemoryFormationPhaseTelemetry,
        tokenUsage: AuditedModelPhaseResult['tokenUsage'],
    ): void {
        this.metrics.recordTokenUsage({
            provider: claimed.job.source.provider,
            phase: entry.phase,
            tokenUsage,
            tokenUsageComplete: entry.tokenUsageComplete,
        });
        if (claimed.job.jobKind !== 'turn' || entry.durationMs === null) return;
        recordMemoryFormationPhase(claimed.job.sourceRunId, {
            phase: entry.phase,
            provider: entry.provider,
            model: entry.model,
            tokens: entry.tokens,
            tokenUsageComplete: entry.tokenUsageComplete,
            modelCallCount: entry.modelCallCount,
            modelCallCountComplete: entry.modelCallCountComplete,
            repairCount: entry.repairCount,
            durationMs: entry.durationMs,
        });
    }

    private async cleanup(now: Date): Promise<void> {
        const jobs = await this.jobs.cleanupExpired(
            now,
            MEMORY_FORMATION_CLEANUP_BATCH_SIZE,
        );
        this.metrics.recordCleanup(jobs);
        if (jobs > 0) {
            this.logger.log(
                `Memory formation cleanup jobs=${jobs}.`,
            );
        }
    }
}

/** Decision records folded into one measurement per (decision, outcome) pair. */
function countRecords(
    records: readonly Readonly<{action: string; outcome: string}>[],
): readonly Readonly<{action: string; outcome: string; count: number}>[] {
    const counts = new Map<string, {action: string; outcome: string; count: number}>();
    for (const record of records) {
        const key = `${record.action}\u0000${record.outcome}`;
        const existing = counts.get(key);
        if (existing === undefined) {
            counts.set(key, {action: record.action, outcome: record.outcome, count: 1});
            continue;
        }
        existing.count += 1;
    }
    return [...counts.values()];
}

function phaseTokens(
    usage: Readonly<{
        inputTokens?: number | null;
        cachedInputTokens?: number | null;
        outputTokens?: number | null;
    }> | null,
    modelCallCount: number,
    modelCallCountComplete: boolean,
): Readonly<{input: number | null; cachedInput: number | null; output: number | null}> {
    if (modelCallCount === 0 && modelCallCountComplete) {
        return {input: 0, cachedInput: 0, output: 0};
    }
    return {
        input: reportedTokenCount(usage?.inputTokens),
        cachedInput: reportedTokenCount(usage?.cachedInputTokens),
        output: reportedTokenCount(usage?.outputTokens),
    };
}

function reportedTokenCount(value: number | null | undefined): number | null {
    if (
        typeof value !== 'number'
        || !Number.isSafeInteger(value)
        || value < 0
        || value > 1_000_000_000
    ) return null;
    return value;
}

function extractionPhase(
    jobKind: ClaimedMemoryFormationJob['job']['jobKind'],
): 'extraction' | 'consolidation' {
    return jobKind === 'consolidation' ? 'consolidation' : 'extraction';
}

type AuditedModelPhaseResult = Readonly<{
    tokenUsage: Readonly<{
        inputTokens: number | null;
        cachedInputTokens: number | null;
        outputTokens: number | null;
    }> | null;
    tokenUsageComplete: boolean;
    modelCallCount: number;
    modelCallCountComplete: boolean;
    repairCount: number;
}>;

function phaseSettlement(
    phase: MemoryFormationPhase,
    status: 'completed' | 'failed',
    result: AuditedModelPhaseResult,
    error: unknown,
): MemoryFormationPhaseSettlementInput {
    const modelCallCount = boundedPhaseCounter(result.modelCallCount);
    const repairCount = boundedRepairCount(result.repairCount);
    const modelCallCountComplete = result.modelCallCountComplete
        && modelCallCount === result.modelCallCount;
    const tokens = phaseTokens(
        result.tokenUsage,
        modelCallCount,
        modelCallCountComplete,
    );
    const tokenUsageComplete = result.tokenUsageComplete
        && Object.values(tokens).every((value) => value !== null);
    const validationIssues = status === 'failed' ? curatorValidationIssues(memoryFormationFailedModelError(error)) : undefined;
    return {
        phase,
        status,
        tokens,
        tokenUsageComplete,
        modelCallCount,
        modelCallCountComplete,
        repairCount,
        errorCode: status === 'failed'
            ? safeMemoryFormationPhaseErrorCode(memoryFormationFailedModelError(error))
            : null,
        ...(validationIssues === undefined ? {} : {validationIssues}),
    };
}

function failedPhaseSettlement(
    phase: MemoryFormationPhase,
    error: unknown,
): MemoryFormationPhaseSettlementInput {
    const validationIssues = curatorValidationIssues(memoryFormationFailedModelError(error));
    return {
        phase,
        status: 'failed',
        tokens: {input: null, cachedInput: null, output: null},
        tokenUsageComplete: false,
        modelCallCount: 0,
        modelCallCountComplete: false,
        repairCount: 0,
        errorCode: safeMemoryFormationPhaseErrorCode(memoryFormationFailedModelError(error)),
        ...(validationIssues === undefined ? {} : {validationIssues}),
    };
}

function boundedPhaseCounter(value: number): number {
    return Number.isSafeInteger(value) && value >= 0
        ? Math.min(value, 1_000_000_000)
        : 0;
}

function boundedRepairCount(value: number): number {
    return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 1) : 0;
}

function effectiveReconciliationModel(
    job: ClaimedMemoryFormationJob['job'],
): string {
    return job.reconcileModel.trim().length > 0
        ? job.reconcileModel
        : job.source.model;
}

function parseStagedPlan(value: string): MemoryFormationPublicationPlan {
    try {
        return parseMemoryFormationPublicationPlan(value);
    } catch {
        throw new MemoryFormationPermanentError(
            'publication_plan_invalid',
            'The staged memory formation publication plan is invalid.',
        );
    }
}

function parseStagedReceipt(value: string): MemoryFormationPublicationReceipt {
    try {
        return parseMemoryFormationPublicationReceipt(value);
    } catch {
        throw new MemoryFormationPermanentError(
            'publication_receipt_invalid',
            'The staged memory formation publication receipt is invalid.',
        );
    }
}

async function waitForRenewal(renewal: Promise<void> | null): Promise<void> {
    if (renewal !== null) await renewal;
}

export class MemoryFormationTimeoutError extends Error {
    readonly code = 'memory_formation_timeout' as const;

    constructor(timeoutMs = 90_000) {
        super(`Memory formation attempt exceeded ${timeoutMs}ms.`);
        this.name = 'MemoryFormationTimeoutError';
    }
}

function throwIfAborted(signal: AbortSignal): void {
    if (!signal.aborted) return;
    throw signal.reason instanceof Error ? signal.reason : new Error('Memory formation aborted.');
}

/**
 * What the job row records about a failure. This is the only durable account of why five
 * attempts burned, so it carries the message and not just the code: for an ordinary `Error`
 * the code falls back to the class name, and `Memory formation attempt failed (Error).` makes
 * a provider rejection and a contract parse failure indistinguishable. The message goes
 * through the same redaction as the poll path.
 */
function formationErrorMetadata(error: unknown): Readonly<{code: string; message: string}> {
    const code = errorCode(error);
    const detail = safeErrorMessage(error).trim();
    const diagnostic = curatorValidationDiagnostic(error);
    const detailWithDiagnostic = [
        ...(detail.length > 0 ? [detail] : []),
        ...(diagnostic === null ? [] : [`validationIssues=${diagnostic}`]),
    ].join(' ');
    const message = detailWithDiagnostic.length > 0
        ? `Memory formation attempt failed (${code}): ${detailWithDiagnostic}`
        : `Memory formation attempt failed (${code}).`;
    return {code, message: message.slice(0, MAX_ERROR_MESSAGE_LENGTH)};
}

function errorCode(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'code' in error) {
        const code = String(error.code).trim();
        if (code.length > 0) return code.slice(0, 128);
    }
    if (error instanceof Error && error.name.trim().length > 0) {
        return error.name.slice(0, 128);
    }
    return 'memory_formation_error';
}

function safeErrorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return redactWorkflowSensitiveString(message);
}

function formatFailureDetailsForLog(error: unknown): string {
    const details: string[] = [];
    if (error instanceof MemoryFormationModelOutputError && error.originalCause !== undefined) {
        const causeType = error.originalCause instanceof Error
            ? error.originalCause.name.replace(/[^A-Za-z0-9_.-]/gu, '').slice(0, 80) || 'Error'
            : 'non_error';
        details.push(`causeType=${causeType}`);
    }
    const diagnostic = curatorValidationDiagnostic(error);
    if (diagnostic !== null) details.push(`validationIssues=${diagnostic}`);
    return details.length === 0 ? '.' : ` ${details.join(' ')}.`;
}
