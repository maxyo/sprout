export type MetricAttributes = Readonly<Record<string, string>>;

export type MetricStatus =
    | 'success'
    | 'failure'
    | 'denied'
    | 'commented'
    | 'unavailable'
    | 'partial'
    | 'skipped'
    | 'running'
    | 'waiting'
    | 'cancelled'
    | 'recovery_required';

export type MetricOutcome = 'success' | 'failure';

export interface MetricOperationEvent {
    readonly name: string;
    readonly status: MetricStatus;
    readonly outcome: MetricOutcome;
    readonly attributes: MetricAttributes;
}

export interface MetricMeasurementEvent {
    readonly name: string;
    readonly value: number;
    readonly attributes: MetricAttributes;
}

export interface MetricsSink {
    recordOperation(event: MetricOperationEvent): void;
    recordMeasurement(event: MetricMeasurementEvent): void;
}

export const METRICS_SINK = Symbol('METRICS_SINK');
