import {Inject, Injectable} from '@nestjs/common';
import {METRICS_SINK, type MetricsSink} from '../../../platform/metrics/metrics-sink';
import type {MemorySaveResult} from '../memory.contracts';
import type {
    MemoryProjectionListener,
    MemoryProjectionSkipReason,
} from './memory-projection.contracts';

/**
 * The only way anyone finds out what the taps are doing.
 *
 * A projection listener may never throw into the emitter, so a broken one is
 * silent by construction — these counters are what replaces the exception.
 * Two are worth watching. `memory.projection.write{status="failure"}` rising
 * means the graph stopped accepting what a listener writes, most often because
 * a package that declares the kind stopped being loaded. And
 * `memory.projection.entry{action="created"}` staying high while `updated`
 * stays low means convergence is not happening: a natural key that should be
 * landing on one node is minting a new one every time.
 *
 * Every name here is registered in `local-metrics-registry.service.ts`; an
 * unregistered name is dropped before Prometheus without an error.
 */
@Injectable()
export class MemoryProjectionMetricsService {
    constructor(@Inject(METRICS_SINK) private readonly sink: MetricsSink) {}

    recordWrite(input: Readonly<{
        listener: MemoryProjectionListener;
        outcome: 'success' | 'failure';
    }>): void {
        this.sink.recordOperation({
            name: 'memory.projection.write',
            status: input.outcome,
            outcome: input.outcome,
            attributes: {listener: input.listener, 'result.status': input.outcome},
        });
    }

    recordEntries(
        listener: MemoryProjectionListener,
        entries: readonly MemorySaveResult[],
    ): void {
        for (const entry of entries) {
            this.sink.recordMeasurement({
                name: 'memory.projection.entry',
                value: 1,
                attributes: {listener, entity: entry.entity, action: entry.action},
            });
        }
    }

    recordSkipped(
        listener: MemoryProjectionListener,
        reason: MemoryProjectionSkipReason,
    ): void {
        this.sink.recordMeasurement({
            name: 'memory.projection.skipped',
            value: 1,
            attributes: {listener, reason},
        });
    }
}
