import {Inject, Injectable} from '@nestjs/common';
import {
    METRICS_SINK,
    type MetricsSink,
} from '../../../platform/metrics/metrics-sink';

export type MemoryEmbeddingOutcome = 'success' | 'failure' | 'cached' | 'disabled';

/**
 * Embedding is the one part of memory that talks to a network, so it is the one
 * part whose failures are invisible by construction: the service degrades to
 * lexical retrieval and returns a result either way. These counters are the only
 * evidence that the vector leg is actually running.
 *
 * Every name here is registered in `local-metrics-registry.service.ts`; an
 * unregistered name is dropped before Prometheus without an error.
 */
@Injectable()
export class MemoryEmbeddingMetricsService {
    constructor(@Inject(METRICS_SINK) private readonly sink: MetricsSink) {}

    record(input: Readonly<{
        outcome: MemoryEmbeddingOutcome;
        kind: 'query' | 'document';
        textCount: number;
        durationMs: number;
        errorType?: string | null;
    }>): void {
        this.sink.recordOperation({
            name: 'memory.embedding.request',
            status: input.outcome === 'success'
                ? 'success'
                : input.outcome === 'failure' ? 'failure' : 'skipped',
            outcome: input.outcome === 'failure' ? 'failure' : 'success',
            attributes: {
                kind: input.kind,
                'result.status': input.outcome,
                'error.type': boundedLabel(input.errorType),
            },
        });
        this.sink.recordMeasurement({
            name: 'memory.embedding.texts',
            value: Math.max(0, input.textCount),
            attributes: {kind: input.kind, 'result.status': input.outcome},
        });
        // A cache hit costs no network time, so timing it would drag the
        // distribution toward zero and hide how slow the provider actually is.
        if (input.outcome === 'cached' || input.outcome === 'disabled') return;
        this.sink.recordMeasurement({
            name: 'memory.embedding.duration',
            value: Math.max(0, input.durationMs) / 1_000,
            attributes: {kind: input.kind, 'result.status': input.outcome},
        });
    }
}

function boundedLabel(value: string | null | undefined): string {
    const normalized = value?.trim();
    return normalized ? normalized.slice(0, 128) : 'none';
}
