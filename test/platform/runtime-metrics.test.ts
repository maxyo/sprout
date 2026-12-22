import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AgentMetricsService} from '../../src/platform/metrics/agent-metrics.service';
import type {
  MetricMeasurementEvent,
  MetricOperationEvent,
  MetricsSink,
} from '../../src/platform/metrics/metrics-sink';
import {ChannelRegistryService} from '../../src/features/channels/core/channel-registry.service';
import type {ChannelDeliveryMetric} from '../../src/platform/metrics/agent-metrics.service';

type RecordedCall = {
  kind: 'operation';
  event: MetricOperationEvent;
} | {
  kind: 'measurement';
  event: MetricMeasurementEvent;
};

void test('AgentMetricsService records runtime SLI operations with bounded labels', () => {
  const calls: RecordedCall[] = [];
  const service = new AgentMetricsService({
    recordOperation: (event) => calls.push({kind: 'operation', event}),
    recordMeasurement: (event) => calls.push({kind: 'measurement', event}),
  });
  service.configureWorkflowNames(['delivery'], 128);

  service.recordWorkflowRun({workflowName: 'delivery', workflowSource: 'built-in', status: 'failure', errorType: 'WorkflowNodeError'});
  service.recordWorkflowStep({workflowName: 'delivery', stepType: 'agent', status: 'success'});
  service.recordTriggerDispatch({provider: 'jira', type: 'issue.created', status: 'failed', errorType: 'trigger_dispatch_error'});
  service.recordScheduleRun({scheduleKind: 'cron', status: 'success'});
  service.recordChannelDelivery({channel: 'slack', deliveryType: 'reply', status: 'failure', errorType: 'WebApiError'});
  service.recordRuntimeError({area: 'db', errorType: 'QueryFailedError'});
  service.recordRuntimeError({area: 'worker', errorType: 'docker_pull_failed'});

  assertCall(calls, 'workflow.run', 'failure', 'failure', {
    'workflow.name': 'delivery',
    'workflow.source': 'built-in',
    'error.type': 'WorkflowNodeError',
  });
  assertCall(calls, 'workflow.step', 'success', 'success', {
    'workflow.step.type': 'agent',
  });
  assert.equal(JSON.stringify(calls).includes('task text'), false);
  assertCall(calls, 'trigger.dispatch', 'failure', 'failure', {
    'trigger.provider': 'jira',
    'trigger.type': 'issue.created',
    'trigger.status': 'failed',
  });
  assertCall(calls, 'schedule.run', 'success', 'success', {
    'schedule.kind': 'cron',
  });
  assertCall(calls, 'channel.delivery', 'failure', 'failure', {
    'channel.kind': 'slack',
    'delivery.type': 'reply',
  });
  assertCall(calls, 'db.error', 'failure', 'failure', {'runtime.area': 'db'});
  assertCall(calls, 'worker.error', 'failure', 'failure', {'runtime.area': 'worker'});
});

void test('AgentMetricsService maps token usage once into sink-neutral operation and measurements', () => {
  const operations: MetricOperationEvent[] = [];
  const measurements: MetricMeasurementEvent[] = [];
  const sink: MetricsSink = {
    recordOperation: (event) => operations.push(event),
    recordMeasurement: (event) => measurements.push(event),
  };
  const service = new AgentMetricsService(sink);

  service.recordLlmTokenUsage({
    agentName: 'assistant',
    provider: 'codex',
    tokenUsage: {inputTokens: 10, cachedInputTokens: null, outputTokens: 5},
  });

  assert.equal(operations.length, 1);
  assert.equal(operations[0]?.name, 'llm.token_usage_coverage');
  assert.equal(operations[0]?.status, 'success');
  assert.equal(operations[0]?.outcome, 'success');
  assert.deepEqual(measurements.map((event) => ({
    name: event.name,
    value: event.value,
    type: event.attributes['token.type'],
  })), [
    {name: 'llm.tokens', value: 10, type: 'input'},
    {name: 'llm.tokens', value: 5, type: 'output'},
  ]);
});

void test('ChannelRegistryService records channel delivery metrics around registered adapters', async () => {
  const deliveries: ChannelDeliveryMetric[] = [];
  const metrics = {
    recordChannelDelivery: (metric: ChannelDeliveryMetric) => deliveries.push(metric),
  } as unknown as AgentMetricsService;
  const registry = new ChannelRegistryService(metrics);
  registry.register({
    kind: 'slack',
    client: {
      postReply: () => Promise.resolve({messageId: '123.45'}),
      postPrivate: () => Promise.resolve({messageId: null}),
      updateMessage: () => Promise.reject(new Error('update failed')),
      resolveUserProfile: () => Promise.resolve({}),
    },
    interaction: {
      askChoice: () => Promise.resolve(null),
      askText: () => Promise.resolve(null),
      askForm: () => Promise.resolve(null),
    },
    approval: {
      requestApproval: () => Promise.resolve({action: 'denied'}),
    },
  });

  const client = registry.get('slack').client;
  await client.postReply(chatContext(), {text: 'hello'});
  await assert.rejects(() => client.updateMessage('C1', '123.45', {text: 'edit'}), /update failed/);

  assert.deepEqual(deliveries.map((delivery) => ({
    channel: delivery.channel,
    deliveryType: delivery.deliveryType,
    status: delivery.status,
    errorType: delivery.errorType,
  })), [
    {channel: 'slack', deliveryType: 'reply', status: 'success', errorType: undefined},
    {channel: 'slack', deliveryType: 'update', status: 'failure', errorType: 'Error'},
  ]);
});

function assertCall(
  calls: RecordedCall[],
  operation: string,
  expectedStatus: MetricOperationEvent['status'],
  expectedOutcome: 'success' | 'failure',
  expectedTags: Record<string, string>,
): void {
  assert.ok(
    calls.some((call) =>
      call.kind === 'operation'
      && call.event.name === operation
      && call.event.status === expectedStatus
      && call.event.outcome === expectedOutcome
      && Object.entries(expectedTags).every(([key, value]) => call.event.attributes[key] === value),
    ),
    `Expected metric operation ${operation} with tags ${JSON.stringify(expectedTags)}`,
  );
}

function chatContext() {
  return {
    channel: 'slack' as const,
    channelId: 'C1',
    threadId: null,
    externalUserId: 'U1',
    userId: 'U1',
    tenantId: 'T1',
    isDirectMessage: false,
  };
}
