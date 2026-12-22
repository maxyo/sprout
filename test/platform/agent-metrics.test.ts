import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AgentMetricsService} from '../../src/platform/metrics/agent-metrics.service';
import type {
  MetricMeasurementEvent,
  MetricOperationEvent,
  MetricsSink,
} from '../../src/platform/metrics/metrics-sink';

void test('AgentMetricsService sends semantic metrics to its required sink with deterministic workflow labels', () => {
  const operations: MetricOperationEvent[] = [];
  const measurements: MetricMeasurementEvent[] = [];
  const sink: MetricsSink = {
    recordOperation: (event) => operations.push(event),
    recordMeasurement: (event) => measurements.push(event),
  };
  const service = new AgentMetricsService(sink);
  service.configureWorkflowNames(['zeta', 'alpha', 'alpha'], 1);

  service.recordLlmRequest({
    agentName: 'assistant',
    provider: 'codex',
    model: 'gpt-5',
    mode: 'direct',
    teamId: 'acme',
    slackTeamId: 'T1',
    scopeSource: 'slack',
    credentialSource: 'team',
    status: 'success',
  });
  service.recordLlmTokenUsage({
    agentName: 'assistant',
    provider: 'codex',
    model: 'gpt-5',
    mode: 'direct',
    tokenUsage: {
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 5,
      cachedInputStatus: 'actual',
    },
  });
  service.recordToolCall({
    agentName: 'assistant',
    toolName: 'ask_jira',
    teamId: 'acme',
    slackTeamId: 'T1',
    status: 'success',
  });
  service.recordWorkflowOperational(
    'workflow.tool.call',
    'alpha',
    {execution_phase: 'source', status: 'success', risk: 'read_only'},
  );
  service.recordWorkflowOperational(
    'workflow.tool.call',
    'inline-user-title',
    {execution_phase: 'source', status: 'success', risk: 'read_only'},
    1,
    {workflowSource: 'inline'},
  );
  service.recordWorkflowOperational(
    'workflow.tool.call',
    'zeta',
    {execution_phase: 'source', status: 'success', risk: 'read_only'},
  );

  const llmRequest = findOperation(operations, 'llm.request');
  assert.equal(llmRequest.attributes['agent.name'], 'assistant');
  assert.equal(llmRequest.attributes['team.id'], 'acme');
  assert.equal(llmRequest.attributes.provider, 'codex');
  assert.equal(llmRequest.attributes['credential.source'], 'team');
  assert.equal(llmRequest.status, 'success');
  assert.equal(llmRequest.outcome, 'success');

  const toolCall = findOperation(operations, 'tool.call');
  assert.equal(toolCall.attributes['tool.name'], 'ask_jira');
  assert.equal(toolCall.status, 'success');
  assert.equal(toolCall.outcome, 'success');

  assert.deepEqual(
    measurements
      .filter((event) => event.name === 'llm.tokens')
      .map((event) => ({type: event.attributes['token.type'], value: event.value})),
    [
      {type: 'input', value: 10},
      {type: 'cached_input', value: 2},
      {type: 'output', value: 5},
    ],
  );
  assert.deepEqual(
    measurements
      .filter((event) => event.name === 'workflow.tool.call')
      .map((event) => event.attributes.workflow_name),
    ['alpha', '__dynamic__', '__overflow__'],
  );
  assert.deepEqual(
    measurements
      .filter((event) => event.name === 'workflow_metric_name_projection_total')
      .map((event) => event.attributes.projection),
    ['exact', 'dynamic', 'overflow'],
  );
});

function findOperation(
  operations: readonly MetricOperationEvent[],
  name: string,
): MetricOperationEvent {
  const event = operations.find((candidate) => candidate.name === name);
  assert.ok(event, `Expected ${name} metric operation.`);
  return event;
}
