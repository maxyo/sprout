import assert from 'node:assert/strict';
import type {ServerResponse} from 'node:http';
import {test} from 'node:test';
import {Histogram, Registry} from 'prom-client';
import type {AppConfig} from '../../src/platform/config/app.config';
import {AgentMetricsService} from '../../src/platform/metrics/agent-metrics.service';
import {LocalMetricsRegistryService} from '../../src/platform/metrics/local-metrics-registry.service';
import {MetricsController} from '../../src/platform/metrics/metrics.controller';

void test('AgentMetricsService records bounded local operation and token metrics', async () => {
    const registry = new LocalMetricsRegistryService(new Registry());
    const service = new AgentMetricsService(registry);

    service.recordLlmRequest({
        agentName: 'sensitive-agent-name',
        provider: 'codex',
        teamId: 'sensitive-team',
        status: 'success',
    });
    service.recordToolCall({
        agentName: 'sensitive-agent-name',
        toolName: 'sensitive-tool-name',
        teamId: 'sensitive-team',
        status: 'denied',
    });
    service.recordLlmTokenUsage({
        agentName: 'sensitive-agent-name',
        tokenUsage: {inputTokens: 10, cachedInputTokens: 2, outputTokens: 5},
    });
    service.recordLlmTokenUsage({
        agentName: 'sensitive-agent-name',
        tokenUsage: null,
    });
    service.recordLlmTokenUsage({
        agentName: 'sensitive-agent-name',
        tokenUsage: {inputTokens: null, cachedInputTokens: 0, outputTokens: 5},
    });
    registry.recordOperation({
        name: 'unregistered.operation',
        status: 'success',
        outcome: 'success',
        attributes: {'user.id': 'sensitive-user'},
    });
    registry.recordMeasurement({
        name: 'llm.tokens',
        value: 100,
        attributes: {'token.type': 'unregistered-type'},
    });

    const snapshot = await registry.snapshot({
        names: ['sprout_operations_total', 'sprout_llm_tokens_total'],
    });
    assert.equal(snapshot.truncated, false);
    assert.ok(snapshot.metrics.flatMap((metric) => metric.samples).some((sample) =>
        sample.labels.operation === 'llm.request' && sample.labels.status === 'success' && sample.value === 1,
    ));
    assert.ok(snapshot.metrics.flatMap((metric) => metric.samples).some((sample) =>
        sample.labels.operation === 'tool.call' && sample.labels.status === 'denied' && sample.value === 1,
    ));
    assert.ok(snapshot.metrics.flatMap((metric) => metric.samples).some((sample) =>
        sample.labels.type === 'input' && sample.value === 10,
    ));
    assert.ok(snapshot.metrics.flatMap((metric) => metric.samples).some((sample) =>
        sample.labels.operation === 'llm.token_usage_coverage'
        && sample.labels.status === 'unavailable'
        && sample.value === 1,
    ));
    assert.ok(snapshot.metrics.flatMap((metric) => metric.samples).some((sample) =>
        sample.labels.operation === 'llm.token_usage_coverage'
        && sample.labels.status === 'partial'
        && sample.value === 1,
    ));
    assert.ok(snapshot.metrics.flatMap((metric) => metric.samples).every((sample) =>
        !Object.values(sample.labels).some((value) => value.startsWith('sensitive-')),
    ));
    assert.ok(snapshot.metrics.flatMap((metric) => metric.samples).every((sample) =>
        sample.labels.operation !== 'unregistered.operation' && sample.labels.type !== 'unregistered-type',
    ));

    const limited = await registry.snapshot({
        names: ['sprout_operations_total', 'sprout_llm_tokens_total'],
        sampleLimit: 1,
    });
    assert.equal(limited.sampleCount, 1);
    assert.equal(limited.truncated, true);

    const unfiltered = await registry.snapshot({names: []});
    assert.ok(unfiltered.metrics.some((metric) => metric.name === 'sprout_operations_total'));
    assert.ok(unfiltered.sampleCount > 0);

    await assert.rejects(() => registry.snapshot({sampleLimit: 501}));
});

void test('LocalMetricsRegistryService preserves histogram bucket, sum, and count sample names', async () => {
    const promRegistry = new Registry();
    const registry = new LocalMetricsRegistryService(promRegistry);
    const histogram = new Histogram({
        name: 'sprout_test_duration_seconds',
        help: 'Test histogram.',
        buckets: [1, 5],
        registers: [promRegistry],
    });
    histogram.observe(2);

    const snapshot = await registry.snapshot({
        names: ['sprout_test_duration_seconds'],
        sampleLimit: 10,
    });
    const names = new Set(snapshot.metrics.flatMap((metric) => metric.samples.map((sample) => sample.name)));
    assert.deepEqual(names, new Set([
        'sprout_test_duration_seconds_bucket',
        'sprout_test_duration_seconds_sum',
        'sprout_test_duration_seconds_count',
    ]));
});

void test('LocalMetricsRegistryService exports bounded formation source material sizes', async () => {
    const registry = new LocalMetricsRegistryService(new Registry());
    registry.recordMeasurement({
        name: 'memory.formation.source_material',
        value: 4_096,
        attributes: {type: 'stored_bytes', truncated: 'true'},
    });

    const snapshot = await registry.snapshot({
        names: ['memory_formation_source_material_bytes'],
    });
    const samples = snapshot.metrics.flatMap((metric) => metric.samples);
    assert.ok(samples.some((sample) => (
        sample.name === 'memory_formation_source_material_bytes_count'
        && sample.labels.type === 'stored_bytes'
        && sample.labels.truncated === 'true'
        && sample.value === 1
    )));
    assert.ok(samples.some((sample) => (
        sample.name === 'memory_formation_source_material_bytes_sum'
        && sample.value === 4_096
    )));
});

void test('LocalMetricsRegistryService exposes Prometheus text and default process metrics', async () => {
    const registry = new LocalMetricsRegistryService(new Registry());
    const exposition = await registry.exposition();
    assert.match(registry.contentType(), /^text\/plain/u);
    assert.match(exposition, /# HELP process_cpu_user_seconds_total/u);
    assert.match(exposition, /# HELP nodejs_eventloop_lag_seconds/u);
});

void test('workflow operational metrics project names and reject unbounded label values', async () => {
    const registry = new LocalMetricsRegistryService(new Registry());
    const service = new AgentMetricsService(registry);
    service.configureWorkflowNames(['registered-flow', 'custom-flow'], 2);

    service.recordWorkflowOperational(
        'workflow.tool.call',
        'inline-user-title',
        {execution_phase: 'recovery_replay', status: 'success', risk: 'read_only'},
        1,
        {workflowSource: 'inline'},
    );
    service.recordWorkflowOperational(
        'workflow.learning.analysis',
        'custom-flow',
        {outcome: 'completed'},
        1,
        {workflowSource: 'saved'},
    );
    service.recordWorkflowOperational(
        'workflow.learning.analysis',
        'overflow-flow',
        {outcome: 'incident-id-that-must-not-be-a-label'},
        1,
        {workflowSource: 'saved'},
    );
    service.recordWorkflowOperational(
        'workflow.recovery.budget_exhaustion',
        'registered-flow',
        {dimension: 'agent_calls'},
    );

    const snapshot = await registry.snapshot({
        names: ['workflow_tool_calls_total', 'workflow_learning_analysis_total', 'workflow_recovery_budget_exhaustions_total', 'workflow_metric_name_projection_total'],
    });
    const samples = snapshot.metrics.flatMap((metric) => metric.samples);
    assert.ok(samples.some((sample) => sample.labels.workflow_name === '__dynamic__'
        && sample.labels.execution_phase === 'recovery_replay'
        && sample.labels.status === 'success'
        && sample.labels.risk === 'read_only'));
    assert.ok(samples.some((sample) => sample.labels.workflow_name === 'custom-flow' && sample.labels.outcome === 'completed'));
    assert.ok(samples.some((sample) => sample.labels.workflow_name === '__overflow__' && sample.labels.outcome === 'other'));
    assert.ok(samples.some((sample) => sample.labels.workflow_name === 'registered-flow' && sample.labels.dimension === 'agent_calls'));
    const exposition = await registry.exposition();
    assert.doesNotMatch(exposition, /incident-id-that-must-not-be-a-label/u);
    assert.ok(samples.some((sample) => sample.labels.projection === 'dynamic' && sample.value === 1));
    assert.ok(samples.some((sample) => sample.labels.projection === 'overflow' && sample.value === 1));
});

void test('MetricsController returns 404 while disabled and exposition while enabled', async () => {
    const registry = new LocalMetricsRegistryService(new Registry());
    registry.recordOperation({
        name: 'workflow.run',
        status: 'success',
        outcome: 'success',
        attributes: {'workflow.name': 'ignored-high-cardinality-value'},
    });

    const disabledResponse = responseCapture();
    await new MetricsController(
        {metricsPrometheusEndpointEnabled: false} as AppConfig,
        registry,
    ).getMetrics(disabledResponse.response);
    assert.equal(disabledResponse.statusCode(), 404);
    assert.equal(disabledResponse.body(), 'Not Found');

    const enabledResponse = responseCapture();
    await new MetricsController(
        {metricsPrometheusEndpointEnabled: true} as AppConfig,
        registry,
    ).getMetrics(enabledResponse.response);
    assert.equal(enabledResponse.statusCode(), 200);
    assert.match(enabledResponse.contentType(), /^text\/plain/u);
    assert.match(enabledResponse.body(), /sprout_operations_total\{operation="workflow.run",status="success"\} 1/u);
});

function responseCapture(): {
    response: ServerResponse;
    statusCode: () => number;
    contentType: () => string;
    body: () => string;
} {
    let statusCode = 0;
    let contentType = '';
    let body = '';
    const response = {
        get statusCode(): number {
            return statusCode;
        },
        set statusCode(value: number) {
            statusCode = value;
        },
        setHeader(name: string, value: string): void {
            if (name.toLowerCase() === 'content-type') contentType = value;
        },
        end(value?: string): void {
            body = value ?? '';
        },
    } as unknown as ServerResponse;
    return {
        response,
        statusCode: () => statusCode,
        contentType: () => contentType,
        body: () => body,
    };
}
