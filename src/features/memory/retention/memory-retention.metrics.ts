import {Inject, Injectable} from '@nestjs/common';
import {METRICS_SINK, type MetricsSink} from '../../../platform/metrics/metrics-sink';
import type {
    MemoryContradictionOutcome,
    MemoryRetentionPass,
    MemoryRetentionPassReport,
} from './memory-retention.contracts';

/**
 * Retention runs unattended and its whole job is to remove things, so these
 * counters are the only way anyone finds out that it stopped working — or that
 * it started working too well. Two are worth watching in particular:
 * `memory.retention.contradiction{outcome="tie"}` rising means the ranking
 * signals stopped discriminating and conflicts are piling up unresolved, and a
 * pass whose `examined` sits exactly at its budget every tick is falling behind
 * rather than keeping up.
 *
 * Every name here is registered in `local-metrics-registry.service.ts`; an
 * unregistered name is dropped before Prometheus without an error.
 */
@Injectable()
export class MemoryRetentionMetricsService {
    constructor(@Inject(METRICS_SINK) private readonly sink: MetricsSink) {}

    recordTick(input: Readonly<{
        outcome: 'success' | 'failure' | 'skipped';
        durationMs: number;
    }>): void {
        this.sink.recordOperation({
            name: 'memory.retention.tick',
            status: input.outcome,
            outcome: input.outcome === 'failure' ? 'failure' : 'success',
            attributes: {'result.status': input.outcome},
        });
        if (input.outcome === 'skipped') return;
        this.sink.recordMeasurement({
            name: 'memory.retention.duration',
            value: Math.max(0, input.durationMs) / 1_000,
            attributes: {'result.status': input.outcome},
        });
    }

    recordPass(report: MemoryRetentionPassReport): void {
        this.sink.recordMeasurement({
            name: 'memory.retention.examined',
            value: Math.max(0, report.examined),
            attributes: {pass: report.pass},
        });
    }

    recordInvalidated(pass: MemoryRetentionPass, entity: string, count = 1): void {
        if (count <= 0) return;
        this.sink.recordMeasurement({
            name: 'memory.retention.invalidated',
            value: count,
            attributes: {pass, entity},
        });
    }

    recordContradiction(outcome: MemoryContradictionOutcome, count = 1): void {
        if (count <= 0) return;
        this.sink.recordMeasurement({
            name: 'memory.retention.contradiction',
            value: count,
            attributes: {outcome},
        });
    }
}
