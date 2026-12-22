import {Inject, Injectable} from '@nestjs/common';
import {
    METRICS_SINK,
    type MetricStatus,
    type MetricsSink,
} from '../../../../platform/metrics/metrics-sink';
import type {ConversationTurnKind} from './conversation-turn-queue.contracts';

const NONE = 'none';

export type ConversationTurnEnqueueStatus = 'queued' | 'duplicate' | 'failure';
export type ConversationTurnAttemptStatus = 'completed' | 'failed' | 'fenced' | 'abandoned';

@Injectable()
export class ConversationTurnQueueMetricsService {
    constructor(@Inject(METRICS_SINK) private readonly sink: MetricsSink) {}

    recordEnqueue(input: Readonly<{
        status: ConversationTurnEnqueueStatus;
        channel: string;
        kind: ConversationTurnKind;
        errorCode?: string | null;
    }>): void {
        this.sink.recordOperation({
            name: 'conversation.turn.enqueue',
            status: enqueueMetricStatus(input.status),
            outcome: input.status === 'failure' ? 'failure' : 'success',
            attributes: {
                channel: boundedLabel(input.channel),
                kind: input.kind,
                'result.status': input.status,
                'error.type': boundedLabel(input.errorCode),
            },
        });
    }

    recordAttempt(input: Readonly<{
        status: ConversationTurnAttemptStatus;
        channel: string;
        kind: ConversationTurnKind;
        batchSize: number;
        durationMs: number;
        recovered: boolean;
        errorCode?: string | null;
    }>): void {
        const success = input.status === 'completed';
        this.sink.recordOperation({
            name: 'conversation.turn.attempt',
            status: attemptMetricStatus(input.status),
            outcome: success ? 'success' : 'failure',
            attributes: {
                channel: boundedLabel(input.channel),
                kind: input.kind,
                'result.status': input.status,
                recovered: input.recovered ? 'true' : 'false',
                'error.type': boundedLabel(input.errorCode),
            },
        });
        this.sink.recordMeasurement({
            name: 'conversation.turn.duration',
            value: Math.max(0, input.durationMs) / 1_000,
            attributes: {
                channel: boundedLabel(input.channel),
                kind: input.kind,
                'result.status': input.status,
            },
        });
        this.sink.recordMeasurement({
            name: 'conversation.turn.batch_size',
            value: Math.max(0, input.batchSize),
            attributes: {channel: boundedLabel(input.channel), kind: input.kind},
        });
    }

    recordBacklog(input: Readonly<{
        pending: number;
        processing: number;
        oldestPendingAgeMs: number;
    }>): void {
        this.sink.recordMeasurement({
            name: 'conversation.turn.backlog',
            value: Math.max(0, input.pending),
            attributes: {'result.status': 'pending'},
        });
        this.sink.recordMeasurement({
            name: 'conversation.turn.backlog',
            value: Math.max(0, input.processing),
            attributes: {'result.status': 'processing'},
        });
        this.sink.recordMeasurement({
            name: 'conversation.turn.backlog_age',
            value: Math.max(0, input.oldestPendingAgeMs) / 1_000,
            attributes: {'result.status': 'pending'},
        });
    }

    recordCleanup(deleted: number): void {
        this.sink.recordMeasurement({
            name: 'conversation.turn.cleanup',
            value: Math.max(0, deleted),
            attributes: {type: 'entries'},
        });
    }
}

function enqueueMetricStatus(status: ConversationTurnEnqueueStatus): MetricStatus {
    if (status === 'failure') return 'failure';
    if (status === 'duplicate') return 'skipped';
    return 'waiting';
}

function attemptMetricStatus(status: ConversationTurnAttemptStatus): MetricStatus {
    if (status === 'completed') return 'success';
    if (status === 'abandoned') return 'cancelled';
    if (status === 'fenced') return 'skipped';
    return 'failure';
}

function boundedLabel(value: string | null | undefined): string {
    const normalized = value?.trim();
    return normalized ? normalized.slice(0, 128) : NONE;
}
