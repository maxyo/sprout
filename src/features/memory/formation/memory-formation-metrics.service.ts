import {Inject, Injectable} from '@nestjs/common';
import {
    METRICS_SINK,
    type MetricStatus,
    type MetricsSink,
} from '../../../platform/metrics/metrics-sink';
import type {RunTokenUsage} from '../../../shared/contracts/app.types';

const NONE = 'none';

@Injectable()
export class MemoryFormationMetricsService {
    constructor(@Inject(METRICS_SINK) private readonly sink: MetricsSink) {}

    recordEnqueue(input: Readonly<{
        status: 'queued' | 'deferred' | 'duplicate' | 'skipped' | 'failure';
        provider?: string | null;
        reason?: string | null;
    }>): void {
        this.sink.recordOperation({
            name: 'memory.formation.enqueue',
            status: metricStatus(input.status),
            outcome: input.status === 'failure' ? 'failure' : 'success',
            attributes: {
                provider: boundedLabel(input.provider),
                'result.status': input.status,
                'error.type': boundedLabel(input.reason),
            },
        });
    }

    recordSourceMaterial(input: Readonly<{
        originalBytes: number;
        storedBytes: number;
        truncated: boolean;
    }>): void {
        for (const measurement of [
            {type: 'original_bytes', value: input.originalBytes},
            {type: 'stored_bytes', value: input.storedBytes},
        ] as const) {
            this.sink.recordMeasurement({
                name: 'memory.formation.source_material',
                value: Math.max(0, measurement.value),
                attributes: {
                    type: measurement.type,
                    truncated: String(input.truncated),
                },
            });
        }
    }

    recordAttempt(input: Readonly<{
        status: 'completed' | 'retry' | 'failed' | 'fenced';
        provider: string;
        errorCode?: string | null;
        durationMs: number;
        candidateCount?: number;
        droppedCandidateCount?: number;
    }>): void {
        const success = input.status === 'completed';
        this.sink.recordOperation({
            name: 'memory.formation.attempt',
            status: success ? 'success' : input.status === 'retry' ? 'waiting' : 'failure',
            outcome: success ? 'success' : 'failure',
            attributes: {
                provider: boundedLabel(input.provider),
                'result.status': input.status,
                'error.type': boundedLabel(input.errorCode),
            },
        });
        this.sink.recordMeasurement({
            name: 'memory.formation.duration',
            value: Math.max(0, input.durationMs) / 1_000,
            attributes: {
                provider: boundedLabel(input.provider),
                'result.status': input.status,
            },
        });
        if (input.candidateCount !== undefined) {
            this.sink.recordMeasurement({
                name: 'memory.formation.candidates',
                value: Math.max(0, input.candidateCount),
                attributes: {provider: boundedLabel(input.provider)},
            });
        }
        if (input.droppedCandidateCount !== undefined) {
            this.sink.recordMeasurement({
                name: 'memory.formation.candidates_dropped',
                value: Math.max(0, input.droppedCandidateCount),
                attributes: {provider: boundedLabel(input.provider)},
            });
        }
    }

    recordTokenUsage(input: Readonly<{
        provider: string;
        phase: 'extraction' | 'reconciliation' | 'consolidation';
        tokenUsage: RunTokenUsage | null;
        tokenUsageComplete: boolean;
    }>): void {
        const values = [
            {type: 'input', value: input.tokenUsage?.inputTokens ?? null},
            {type: 'cached_input', value: input.tokenUsage?.cachedInputTokens ?? null},
            {type: 'output', value: input.tokenUsage?.outputTokens ?? null},
        ] as const;
        for (const item of values) {
            if (item.value === null || !Number.isFinite(item.value) || item.value <= 0) continue;
            this.sink.recordMeasurement({
                name: 'memory.formation.tokens',
                value: item.value,
                attributes: {
                    provider: boundedLabel(input.provider),
                    phase: input.phase,
                    type: item.type,
                },
            });
        }
        if (!input.tokenUsageComplete) {
            this.sink.recordMeasurement({
                name: 'memory.formation.token_usage_incomplete',
                value: 1,
                attributes: {
                    provider: boundedLabel(input.provider),
                    phase: input.phase,
                },
            });
        }
    }

    /**
     * One admission rejection, with the rule that rejected it.
     *
     * It rides the enqueue metric rather than a metric of its own because a
     * rejection *is* an enqueue outcome — the `result.status` stays `skipped`
     * and `error.type` carries the reason, so the funnel from completed turn to
     * queued job reads off one series.
     */
    recordAdmissionRejection(input: Readonly<{provider: string; reason: string}>): void {
        this.recordEnqueue({status: 'skipped', provider: input.provider, reason: input.reason});
    }

    /**
     * The reconciliation outcome distribution.
     *
     * The share of `noop` is the health signal for `auto`: a curator that never
     * says NOOP is inventing facts, and a curator that only says NOOP is
     * costing tokens for nothing. `blocked_foreign` is the one that must stay
     * near zero — it counts the times the engine had to stop the curator from
     * writing over knowledge it does not own.
     */
    recordDecision(input: Readonly<{
        provider: string;
        action: string;
        outcome: string;
        count: number;
    }>): void {
        if (input.count <= 0) return;
        this.sink.recordMeasurement({
            name: 'memory.formation.decision',
            value: input.count,
            attributes: {
                provider: boundedLabel(input.provider),
                decision: boundedLabel(input.action),
                outcome: boundedLabel(input.outcome),
            },
        });
    }

    recordPublication(input: Readonly<{
        provider: string;
        entries: number;
        invalidated: number;
        blocked: number;
    }>): void {
        this.sink.recordMeasurement({
            name: 'memory.formation.published',
            value: Math.max(0, input.entries),
            attributes: {provider: boundedLabel(input.provider), type: 'entries'},
        });
        this.sink.recordMeasurement({
            name: 'memory.formation.published',
            value: Math.max(0, input.invalidated),
            attributes: {provider: boundedLabel(input.provider), type: 'invalidated'},
        });
        this.sink.recordMeasurement({
            name: 'memory.formation.published',
            value: Math.max(0, input.blocked),
            attributes: {provider: boundedLabel(input.provider), type: 'blocked'},
        });
    }

    recordCleanup(jobs: number): void {
        this.sink.recordMeasurement({
            name: 'memory.formation.cleanup',
            value: Math.max(0, jobs),
            attributes: {type: 'jobs'},
        });
    }
}

function metricStatus(
    status: 'queued' | 'deferred' | 'duplicate' | 'skipped' | 'failure',
): MetricStatus {
    if (status === 'failure') return 'failure';
    if (status === 'skipped' || status === 'duplicate') return 'skipped';
    return 'waiting';
}

function boundedLabel(value: string | null | undefined): string {
    const normalized = value?.trim();
    return normalized ? normalized.slice(0, 128) : NONE;
}
