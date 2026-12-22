import {Inject, Injectable, Logger} from '@nestjs/common';
import {collectDefaultMetrics, Counter, Gauge, Histogram, Registry} from 'prom-client';
import type {WorkflowNameProjection} from './workflow-name-projector';
import {
    LocalMetricsSnapshotInputSchema,
    LocalMetricsSnapshotSchema,
    type LocalMetricsSnapshot,
    type LocalMetricsSnapshotInput,
} from './local-metrics.types';
import type {
    MetricMeasurementEvent,
    MetricOperationEvent,
    MetricsSink,
    MetricStatus,
} from './metrics-sink';

export type LocalMetricOperation =
    | 'llm.request'
    | 'llm.token_usage_coverage'
    | 'tool.call'
    | 'workflow.run'
    | 'workflow.step'
    | 'trigger.dispatch'
    | 'schedule.run'
    | 'channel.delivery'
    | 'db.error'
    | 'worker.error'
    | 'memory.formation.enqueue'
    | 'memory.formation.attempt'
    | 'memory.embedding.request'
    | 'memory.retention.tick'
    | 'memory.projection.write'
    | 'conversation.turn.enqueue'
    | 'conversation.turn.attempt';

export type LocalTokenType = 'input' | 'cached_input' | 'output';

export const LOCAL_METRICS_REGISTRY = Symbol('LOCAL_METRICS_REGISTRY');

const PROMETHEUS_OPERATION_NAMES = new Set<LocalMetricOperation>([
    'llm.request',
    'llm.token_usage_coverage',
    'tool.call',
    'workflow.run',
    'workflow.step',
    'trigger.dispatch',
    'schedule.run',
    'channel.delivery',
    'db.error',
    'worker.error',
    'memory.formation.enqueue',
    'memory.formation.attempt',
    'memory.embedding.request',
    'memory.retention.tick',
    'memory.projection.write',
    'conversation.turn.enqueue',
    'conversation.turn.attempt',
]);
const WORKFLOW_NAME_PROJECTION_METRIC = 'workflow_metric_name_projection_total';
const LLM_TOKENS_METRIC = 'llm.tokens';
const PROMETHEUS_TOKEN_TYPES = new Set<LocalTokenType>(['input', 'cached_input', 'output']);

@Injectable()
export class LocalMetricsRegistryService implements MetricsSink {
    private readonly logger = new Logger(LocalMetricsRegistryService.name);
    private readonly warnedNames = new Set<string>();
    private readonly registry: Registry;
    private readonly operations: Counter<'operation' | 'status'>;
    private readonly llmTokens: Counter<'type'>;
    private readonly workflowNameProjections: Counter<'projection'>;
    private readonly workflowRuns: Counter<'workflow_name' | 'status'>;
    private readonly operationalCounters = new Map<string, Counter>();
    private readonly operationalHistograms = new Map<string, Histogram>();
    private readonly operationalGauges = new Map<string, Gauge>();

    constructor(@Inject(LOCAL_METRICS_REGISTRY) registry: Registry) {
        this.registry = registry;
        this.operations = new Counter({
            name: 'sprout_operations_total',
            help: 'Application operations partitioned by bounded operation and result status.',
            labelNames: ['operation', 'status'] as const,
            registers: [this.registry],
        });
        this.llmTokens = new Counter({
            name: 'sprout_llm_tokens_total',
            help: 'LLM tokens reported by providers, partitioned by token type.',
            labelNames: ['type'] as const,
            registers: [this.registry],
        });
        this.workflowNameProjections = new Counter({name: 'workflow_metric_name_projection_total', help: 'Workflow metric name projection decisions.', labelNames: ['projection'] as const, registers: [this.registry]});
        this.workflowRuns = new Counter({name: 'workflow_run_status_total', help: 'Workflow runs by bounded root workflow name and runtime status.', labelNames: ['workflow_name', 'status'] as const, registers: [this.registry]});
        collectDefaultMetrics({register: this.registry});
    }

    recordOperation(event: MetricOperationEvent): void {
        if (event.name === 'workflow.run') this.workflowRuns.inc({workflow_name: event.attributes.workflow_name || '__none__', status: event.status});
        const labels = projectOperationLabels(event);
        if (!labels) {
            this.warnUnregistered('operation', event.name);
            return;
        }
        this.operations.inc(labels);
    }

    recordMeasurement(event: MetricMeasurementEvent): void {
        if (!isRegisteredMetricName(event.name)) {
            this.warnUnregistered('measurement', event.name);
            return;
        }
        if (event.name === WORKFLOW_NAME_PROJECTION_METRIC) {
            if (isProjection(event.attributes.projection) && Number.isFinite(event.value) && event.value > 0) {
                this.workflowNameProjections.inc({projection: event.attributes.projection}, event.value);
            }
            return;
        }
        const gaugeDefinition = OPERATIONAL_GAUGE_DEFINITIONS[event.name];
        if (gaugeDefinition) {
            if (Number.isFinite(event.value) && event.value >= 0) {
                let gauge = this.operationalGauges.get(event.name);
                if (!gauge) {
                    gauge = new Gauge({name: gaugeDefinition.prometheusName, help: gaugeDefinition.help, labelNames: prometheusLabelNames(gaugeDefinition), registers: [this.registry]});
                    this.operationalGauges.set(event.name, gauge);
                }
                gauge.set(prometheusLabels(gaugeDefinition, event), event.value);
            }
            return;
        }
        const counterDefinition = OPERATIONAL_COUNTER_DEFINITIONS[event.name];
        if (counterDefinition) {
            if (Number.isFinite(event.value) && event.value >= 0) {
                let counter = this.operationalCounters.get(event.name);
                if (!counter) {
                    counter = new Counter({name: counterDefinition.prometheusName, help: counterDefinition.help, labelNames: prometheusLabelNames(counterDefinition), registers: [this.registry]});
                    this.operationalCounters.set(event.name, counter);
                }
                counter.inc(prometheusLabels(counterDefinition, event), event.value);
            }
            return;
        }
        const histogramDefinition = OPERATIONAL_HISTOGRAM_DEFINITIONS[event.name];
        if (histogramDefinition) {
            if (Number.isFinite(event.value) && event.value >= 0) {
                let histogram = this.operationalHistograms.get(event.name);
                if (!histogram) {
                    histogram = new Histogram({
                        name: histogramDefinition.prometheusName,
                        help: histogramDefinition.help,
                        labelNames: prometheusLabelNames(histogramDefinition),
                        registers: [this.registry],
                        ...(histogramDefinition.buckets === undefined ? {} : {buckets: [...histogramDefinition.buckets]}),
                    });
                    this.operationalHistograms.set(event.name, histogram);
                }
                histogram.observe(prometheusLabels(histogramDefinition, event), event.value);
            }
            return;
        }
        if (!Number.isFinite(event.value) || event.value <= 0) return;
        const tokenType = event.attributes['token.type'];
        if (!isLocalTokenType(tokenType)) return;
        this.llmTokens.inc({type: tokenType}, event.value);
    }

    private warnUnregistered(kind: 'operation' | 'measurement', name: string): void {
        if (this.warnedNames.has(name)) return;
        this.warnedNames.add(name);
        this.logger.warn(`Dropping ${kind} metric "${name}": the name is not registered in LocalMetricsRegistryService, so it never reaches Prometheus. Register it in local-metrics-registry.service.ts.`);
    }

    contentType(): string {
        return this.registry.contentType;
    }

    async exposition(): Promise<string> {
        return this.registry.metrics();
    }

    async snapshot(input: LocalMetricsSnapshotInput = {}): Promise<LocalMetricsSnapshot> {
        const parsed = LocalMetricsSnapshotInputSchema.parse(input);
        const requestedNames = parsed.names === undefined || parsed.names.length === 0
            ? null
            : new Set(parsed.names);
        const metrics = (await this.registry.getMetricsAsJSON())
            .filter((metric) => requestedNames === null || requestedNames.has(metric.name));
        const availableSampleCount = metrics.reduce((count, metric) => count + metric.values.length, 0);
        let remaining = parsed.sampleLimit;
        const output = [];

        for (const metric of metrics) {
            if (remaining === 0) break;
            const samples = metric.values
                .slice(0, remaining)
                .map((sample) => ({
                    name: sampleMetricName(sample, metric.name),
                    labels: Object.fromEntries(
                        Object.entries(sample.labels).map(([key, value]) => [key, String(value)]),
                    ),
                    value: sample.value,
                }))
                .filter((sample) => Number.isFinite(sample.value));
            remaining -= samples.length;
            if (samples.length === 0) continue;
            output.push({
                name: metric.name,
                help: metric.help,
                type: metric.type,
                samples,
            });
        }

        const sampleCount = parsed.sampleLimit - remaining;
        return LocalMetricsSnapshotSchema.parse({
            generatedAt: new Date().toISOString(),
            sampleCount,
            truncated: availableSampleCount > sampleCount,
            metrics: output,
        });
    }
}

function isProjection(value: string | undefined): value is WorkflowNameProjection {
    return value === 'exact' || value === 'dynamic' || value === 'overflow' || value === 'none';
}

type OperationalMetricDefinition = {prometheusName: string; help: string; labels: string[]; buckets?: readonly number[]};
const OPERATIONAL_COUNTER_DEFINITIONS: Partial<Record<string, OperationalMetricDefinition>> = {
    'workflow.recovery.incident': {prometheusName: 'workflow_recovery_incidents_total', help: 'Durable workflow recovery incidents.', labels: ['workflow_name', 'problem_type']},
    'workflow.recovery.attempt': {prometheusName: 'workflow_recovery_attempts_total', help: 'Durable workflow recovery attempts.', labels: ['workflow_name', 'strategy', 'outcome']},
    'workflow.recovery.budget_exhaustion': {prometheusName: 'workflow_recovery_budget_exhaustions_total', help: 'Recovery budget exhaustion events.', labels: ['workflow_name', 'dimension']},
    'workflow.llm.tokens': {prometheusName: 'workflow_llm_tokens_total', help: 'Workflow LLM tokens by execution phase.', labels: ['workflow_name', 'execution_phase', 'type']},
    'workflow.llm.cost': {prometheusName: 'workflow_llm_estimated_cost_usd_total', help: 'Estimated workflow LLM spend.', labels: ['workflow_name', 'execution_phase', 'pricing_status']},
    'workflow.tool.call': {prometheusName: 'workflow_tool_calls_total', help: 'Workflow tool calls.', labels: ['workflow_name', 'execution_phase', 'status', 'risk']},
    'approval.request': {prometheusName: 'approval_requests_total', help: 'Persistent approval requests.', labels: ['workflow_name', 'origin', 'status', 'level']},
    'approval.grant.consumption': {prometheusName: 'approval_grant_consumptions_total', help: 'Approval grant consumption outcomes.', labels: ['workflow_name', 'origin', 'outcome']},
    'workflow.run.completion': {prometheusName: 'workflow_runs_total', help: 'Workflow runs by completion mode.', labels: ['workflow_name', 'completion_mode']},
    'workflow.learning.analysis': {prometheusName: 'workflow_learning_analysis_total', help: 'Workflow self-analysis funnel outcomes.', labels: ['workflow_name', 'outcome']},
    'workflow.learning.improvement_request': {prometheusName: 'workflow_learning_improvement_requests_total', help: 'Workflow improvement request funnel outcomes.', labels: ['workflow_name', 'outcome']},
    'workflow.learning.improvement': {prometheusName: 'workflow_learning_improvements_total', help: 'Workflow improvement execution funnel outcomes.', labels: ['workflow_name', 'outcome']},
    'memory.formation.candidates': {prometheusName: 'memory_formation_candidates_total', help: 'Memory formation candidates produced by completed attempts.', labels: ['provider']},
    'memory.formation.candidates_dropped': {prometheusName: 'memory_formation_candidates_dropped_total', help: 'Memory formation candidates dropped before persistence.', labels: ['provider']},
    'memory.formation.cleanup': {prometheusName: 'memory_formation_cleanup_total', help: 'Memory formation rows removed by retention cleanup, partitioned by row type.', labels: ['type']},
    'memory.formation.decision': {prometheusName: 'memory_formation_decisions_total', help: 'Memory formation reconciliation decisions, partitioned by decision and applied outcome.', labels: ['provider', 'decision', 'outcome']},
    'memory.formation.published': {prometheusName: 'memory_formation_published_total', help: 'Memory entries written, retired or refused by automatic formation.', labels: ['provider', 'type']},
    'memory.formation.tokens': {prometheusName: 'memory_formation_tokens_total', help: 'LLM tokens consumed by automatic memory formation.', labels: ['provider', 'phase', 'type']},
    'memory.formation.token_usage_incomplete': {
        prometheusName: 'memory_formation_token_usage_incomplete_total',
        help: 'Automatic memory formation model phases with incomplete provider token usage.',
        labels: ['provider', 'phase'],
    },
    'memory.embedding.texts': {prometheusName: 'memory_embedding_texts_total', help: 'Texts submitted for embedding, partitioned by call kind and outcome.', labels: ['kind', 'result.status']},
    'memory.retention.examined': {prometheusName: 'memory_retention_examined_total', help: 'Memory entries read by a retention pass, partitioned by pass.', labels: ['pass']},
    'memory.retention.invalidated': {prometheusName: 'memory_retention_invalidated_total', help: 'Memory entries retired by a retention pass, partitioned by pass and entity kind.', labels: ['pass', 'entity']},
    'memory.retention.contradiction': {prometheusName: 'memory_retention_contradictions_total', help: 'Recorded contradictions seen by retention, partitioned by how they were resolved or why they were left standing.', labels: ['outcome']},
    'memory.projection.entry': {prometheusName: 'memory_projection_entries_total', help: 'Memory entries written by an event-driven projection listener, partitioned by listener, entity kind and whether the natural key converged on an existing entry.', labels: ['listener', 'entity', 'action']},
    'memory.projection.skipped': {prometheusName: 'memory_projection_skipped_total', help: 'Projections that declined to write, partitioned by listener and bounded reason.', labels: ['listener', 'reason']},
    'conversation.turn.cleanup': {prometheusName: 'conversation_turn_cleanup_total', help: 'Conversation turn queue rows removed by retention cleanup, partitioned by row type.', labels: ['type']},
};
const OPERATIONAL_HISTOGRAM_DEFINITIONS: Partial<Record<string, OperationalMetricDefinition>> = {
    'workflow.recovery.duration': {prometheusName: 'workflow_recovery_duration_seconds', help: 'Workflow recovery duration.', labels: ['workflow_name', 'outcome']},
    'approval.wait.duration': {prometheusName: 'approval_wait_duration_seconds', help: 'Approval wait duration.', labels: ['workflow_name', 'origin', 'outcome']},
    'memory.embedding.duration': {prometheusName: 'memory_embedding_duration_seconds', help: 'Memory embedding provider call duration in seconds.', labels: ['kind', 'result.status'], buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60]},
    'memory.formation.duration': {prometheusName: 'memory_formation_duration_seconds', help: 'Memory formation attempt duration in seconds.', labels: ['provider', 'result.status'], buckets: [0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600]},
    'memory.formation.source_material': {prometheusName: 'memory_formation_source_material_bytes', help: 'Original and retained byte size of bounded memory formation source material.', labels: ['type', 'truncated'], buckets: [128, 512, 1024, 4096, 16384, 32768, 65536]},
    'memory.retention.duration': {prometheusName: 'memory_retention_duration_seconds', help: 'Memory retention tick duration in seconds.', labels: ['result.status'], buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60, 300]},
    'conversation.turn.duration': {prometheusName: 'conversation_turn_duration_seconds', help: 'Conversation turn queue attempt duration in seconds.', labels: ['channel', 'kind', 'result.status'], buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300]},
    'conversation.turn.batch_size': {prometheusName: 'conversation_turn_batch_size', help: 'Conversation turns coalesced into a single processed batch.', labels: ['channel', 'kind'], buckets: [1, 2, 3, 5, 8, 13, 21, 50]},
};
const OPERATIONAL_GAUGE_DEFINITIONS: Partial<Record<string, OperationalMetricDefinition>> = {
    'conversation.turn.backlog': {prometheusName: 'conversation_turn_backlog', help: 'Conversation turn queue depth, partitioned by row status.', labels: ['result.status']},
    'conversation.turn.backlog_age': {prometheusName: 'conversation_turn_backlog_age_seconds', help: 'Age in seconds of the oldest conversation turn queue row, partitioned by row status.', labels: ['result.status']},
};

assertDisjointOperationalDefinitions();

export function isRegisteredMetricName(name: string): boolean {
    return PROMETHEUS_OPERATION_NAMES.has(name as LocalMetricOperation)
        || name === LLM_TOKENS_METRIC
        || name === WORKFLOW_NAME_PROJECTION_METRIC
        || OPERATIONAL_COUNTER_DEFINITIONS[name] !== undefined
        || OPERATIONAL_HISTOGRAM_DEFINITIONS[name] !== undefined
        || OPERATIONAL_GAUGE_DEFINITIONS[name] !== undefined;
}

function assertDisjointOperationalDefinitions(): void {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const definitions of [OPERATIONAL_COUNTER_DEFINITIONS, OPERATIONAL_HISTOGRAM_DEFINITIONS, OPERATIONAL_GAUGE_DEFINITIONS]) {
        for (const name of Object.keys(definitions)) {
            if (seen.has(name)) duplicates.add(name);
            seen.add(name);
        }
    }
    if (duplicates.size > 0) {
        throw new Error(`Operational metric names must belong to exactly one definition map; duplicated: ${[...duplicates].sort().join(', ')}.`);
    }
}

function prometheusLabelNames(definition: OperationalMetricDefinition): string[] {
    return definition.labels.map(prometheusLabelName);
}

function prometheusLabels(definition: OperationalMetricDefinition, event: MetricMeasurementEvent): Record<string, string> {
    return Object.fromEntries(definition.labels.map((label) => [prometheusLabelName(label), event.attributes[label] ?? 'unknown']));
}

function prometheusLabelName(attributeKey: string): string {
    return attributeKey.replace(/[^a-zA-Z0-9_]/gu, '_');
}
function projectOperationLabels(
    event: MetricOperationEvent,
): {operation: LocalMetricOperation; status: MetricStatus} | null {
    if (!isLocalMetricOperation(event.name)) return null;
    return {operation: event.name, status: event.status};
}

function isLocalMetricOperation(value: string): value is LocalMetricOperation {
    return PROMETHEUS_OPERATION_NAMES.has(value as LocalMetricOperation);
}

function isLocalTokenType(value: string | undefined): value is LocalTokenType {
    return value !== undefined && PROMETHEUS_TOKEN_TYPES.has(value as LocalTokenType);
}

function sampleMetricName(sample: object, fallback: string): string {
    if (!('metricName' in sample)) return fallback;
    return typeof sample.metricName === 'string' && sample.metricName.length > 0
        ? sample.metricName
        : fallback;
}
