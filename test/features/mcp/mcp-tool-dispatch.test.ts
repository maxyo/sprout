import {DataSource} from 'typeorm';
import {IntegrationInvocationService} from '../../../src/features/integrations/audit/integration-invocation.service';
import {initializeConnectionHistory} from '../../helpers/connection-history.helper';
import {createHarness as createMemoryHarness} from '../memory/memory-harness';
import {createModulePolicyFixture} from '../../helpers/team-module-policy.helper';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Logger} from '@nestjs/common';
import {z} from 'zod';
import type {AgentMetricsService, ToolCallMetric} from '../../../src/platform/metrics/agent-metrics.service';
import type {ToolCallLogRecord} from '../../../src/platform/persistence/repositories/tool-call-log.repository';
import type {ToolCallLogService} from '../../../src/platform/persistence/tool-call-log.service';
import type {McpApprovalService, ApprovalDecision} from '../../../src/features/mcp/approvals/mcp-approval.service';
import type {
  ApprovalLevel,
  McpAgentConfig,
  McpToolPolicy,
  McpToolContext,
  McpToolDefinition,
  McpToolGrant,
} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {userContext} from '../../../src/features/identity/auth/user-context';
import {dispatchTool, type ToolDispatchDeps} from '../../../src/features/mcp/server/mcp-tool-dispatch';
import {withToolTurnDirective} from '../../../src/features/mcp/server/tool-turn-directive';
import {requiresApprovalForAction, type ApprovalPolicyConfig} from '../../../src/features/approvals/approval-policy';
import {DelegateRunInputSchema} from '../../../src/features/mcp/tools/groups/subagent-tools.group';
import {TeamModulePolicyService} from '../../../src/features/modules';
import {
  WorkflowDurableActionOutcomeError,
  WorkflowSuspendedError,
} from '../../../src/features/workflows/runtime/workflow-recovery-required.error';
import type {
  LlmRawTraceAppendInput,
  LlmRawTraceEventService,
} from '../../../src/features/agents/llm/raw-trace';
import {
  attachExternalMcpRawError,
  attachExternalMcpRawResult,
} from '../../../src/features/mcp/external/external-mcp-result-carrier';

type ApprovalCall = {
  toolName: string;
  args: unknown;
  displayArgs?: unknown;
  level: ApprovalLevel;
  context: McpToolContext;
  policy?: ApprovalPolicyConfig;
  capabilityEnvelope?: unknown;
};

type DispatchFixture = {
  deps: ToolDispatchDeps;
  metrics: ToolCallMetric[];
  workflowMetrics: Array<{name: string; workflowName: string | null | undefined; attributes: Record<string, string>; value: number; workflowSource?: string | null}>;
  records: ToolCallLogRecord[];
  approvals: ApprovalCall[];
  logs: string[];
  rawTraceEvents: LlmRawTraceAppendInput[];
};

const CONTEXT: McpToolContext = {
  agentName: 'assistant',
  userId: 'U1',
  teamId: 'team-a',
  parentRunId: 42,
};

void test('dispatchTool executes an available tool and records success', async () => {
  const fixture = createFixture();
  let handlerUserId: string | null = null;
  const config = configWithTools([
    createTool('echo', async (input, context) => {
      handlerUserId = userContext.userId();
      return {input, parentRunId: context.parentRunId};
    }),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'echo',
    args: {message: 'hello'},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, false);
  assert.equal(result.status, 'success');
  assert.deepEqual(parseContent(result.content), {input: {message: 'hello'}, parentRunId: 42});
  assert.equal(handlerUserId, 'U1');
  assert.deepEqual(fixture.approvals, []);
  assert.equal(fixture.metrics[0]?.status, 'success');
  assert.equal(fixture.metrics[0]?.teamId, 'team-a');
  assert.equal(fixture.records[0]?.status, 'success');
  assert.equal(fixture.records[0]?.workflowRunId, null);
  assert.equal(fixture.records[0]?.params, '{"message":"hello"}');
  assert.equal(fixture.rawTraceEvents.length, 2);
  assert.equal(fixture.rawTraceEvents[0]?.kind, 'tool_request');
  assert.equal(fixture.rawTraceEvents[1]?.kind, 'tool_response');
  assert.equal(fixture.rawTraceEvents[0]?.runId, 42);
  assert.equal(fixture.rawTraceEvents[0]?.workflowRunId, null);
  assert.equal(fixture.rawTraceEvents[0]?.exchangeId, fixture.rawTraceEvents[1]?.exchangeId);
  assert.match(fixture.rawTraceEvents[0]?.exchangeId ?? '', /^[0-9a-f-]{36}$/u);
  assert.deepEqual(rawTracePayload(fixture, 0), {
    agentName: 'assistant',
    toolName: 'echo',
    actionInstanceId: null,
    modelArgs: {message: 'hello'},
    effectiveArgs: {message: 'hello'},
  });
  assert.deepEqual(rawTracePayload(fixture, 1), {
    agentName: 'assistant',
    toolName: 'echo',
    actionInstanceId: null,
    rawResult: {input: {message: 'hello'}, parentRunId: 42},
    rawCaptureAvailability: 'complete',
    rawCaptureReason: null,
    content: result.content,
    status: 'success',
    operationCompleted: true,
  });
});

void test('native MCP dispatch starts durable invocation before the handler and retains the exact approval actor', async () => {
  const db = new DataSource({type: 'better-sqlite3', database: ':memory:', entities: []});
  await db.initialize();
  try {
    await initializeConnectionHistory(db);
    await db.query('CREATE TABLE resume_events (id TEXT, waitRequestId TEXT, sequence INTEGER, type TEXT, action TEXT, actorUserId TEXT, payloadJson TEXT)');
    await db.query("INSERT INTO resume_events VALUES ('decision-1','grant-1',1,'wait_request.resumed','approve','actual-owner','{}')");
    const history = new IntegrationInvocationService(db);
    const fixture = createFixture({action: 'approved', grantId: 'grant-1'});
    fixture.deps.integrationInvocations = history;
    const tool = createTool('native_write', async () => {
      const item = (await history.list('team-a', {})).items[0];
      assert.equal(item?.status, 'running');
      assert.equal(item?.actorUserId, 'U1');
      assert.equal(item?.approverUserId, 'actual-owner');
      return {ok: true};
    }, 'normal');
    assert.equal((await history.list('team-a', {})).total, 0);
    const result = await dispatchTool({agentName: 'assistant', config: configWithTools([tool]), toolName: tool.name,
      args: {}, context: CONTEXT, deps: fixture.deps});
    assert.equal(result.isError, false);
    const item = (await history.list('team-a', {})).items[0];
    assert.equal(item?.status, 'success');
    assert.equal(item?.approvalGrantId, 'grant-1');
    assert.equal(item?.approvalDecisionEventId, 'decision-1');
    assert.equal(item?.agentRunId, '42');
  } finally {await db.destroy();}
});

void test('dispatchTool commits only the exact final redacted memory delivery and excludes oversized results', async (t) => {
  const memory = await createMemoryHarness();
  t.after(memory.close);
  const fixture = createFixture();
  fixture.deps.memoryHistory = memory.history;
  fixture.deps.resolveTeamId = async () => 'T1';
  fixture.deps.toolResultMaxBytes = 800;
  const context = {...CONTEXT, teamId: 'T1', actionInstanceId: 'delivered-memory-1'};
  const recall = createTool('memory_recall', async () => ({
    hits: [{entity: 'Note', id: 'delivered-note', data: {title: 'Exact final title', accessToken: 'secret-memory-token'}}],
    internalField: 'private-memory-field',
  }));
  recall.redaction = {output: ['internalField']};
  const dispatch = () => dispatchTool({agentName: 'assistant', config: configWithTools([recall]),
    toolName: recall.name, args: {}, context, deps: fixture.deps});
  const delivered = await dispatch();
  await dispatch();
  assert.equal(delivered.isError, false);
  assert.equal(delivered.content.includes('secret-memory-token'), false);
  assert.equal(delivered.content.includes('private-memory-field'), false);
  const history = await memory.history.listEvents({teamId: 'T1', operation: 'used'});
  assert.equal(history.total, 1);
  assert.equal(history.items[0].recordId, 'delivered-note');
  const snapshot = await memory.history.getSnapshot('T1', history.items[0].snapshotId ?? '');
  assert.equal(snapshot.status, 'available');
  if (snapshot.status === 'available') assert.equal(snapshot.payload, delivered.content);
  const ciphertext: unknown = await memory.appDataSource.query('SELECT ciphertext FROM memory_history_snapshots');
  assert.equal(JSON.stringify(ciphertext).includes('Exact final title'), false);
  recall.handler = async () => ({hits: [{entity: 'Note', id: 'never-delivered', data: {title: 'x'.repeat(2_000)}}]});
  const oversized = await dispatch();
  assert.equal(oversized.content.includes('never-delivered'), false);
  assert.equal((await memory.history.listEvents({teamId: 'T1', operation: 'used'})).total, 1);
});

void test('dispatchTool rejects a workflow-only package Tool on the agent surface', async () => {
  const fixture = createFixture();
  let handled = false;
  const tool: McpToolDefinition = {
    ...createTool('workflow_only_package_tool', async () => {
      handled = true;
      return {ok: true};
    }),
    effect: 'read',
    idempotent: true,
    surfaces: ['workflow'],
    packageRuntime: {
      toolBinding: {
        packageName: '@sprout/test',
        packageVersion: '1.0.0',
        artifactDigest: `sha256:${'a'.repeat(64)}`,
        kind: 'tool',
        id: 'workflow_only_package_tool',
        descriptorDigest: `sha256:${'b'.repeat(64)}`,
        handlerDigest: `sha256:${'c'.repeat(64)}`,
      },
      surfaces: ['workflow'],
      parseInput: (input) => input,
      parseOutput: (output) => output,
    },
  };

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([tool]),
    toolName: tool.name,
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'unavailable');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {
    error: 'Tool "workflow_only_package_tool" not available.',
  });
});

void test('dispatchTool carries a hidden turn directive without changing tool content', async () => {
  const fixture = createFixture();
  const config = configWithTools([
    createTool('silent', async () => withToolTurnDirective(
      {success: true, runId: 'run-1'},
      'suppress_reply_on_success',
    )),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'silent',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.turnDirective, 'suppress_reply_on_success');
  assert.deepEqual(parseContent(result.content), {success: true, runId: 'run-1'});
});

void test('dispatchTool keeps a mutating success when terminal raw-trace persistence fails', async () => {
  const fixture = createFixture();
  const order: string[] = [];
  fixture.deps.rawTraceEvents = {
    async append(event: LlmRawTraceAppendInput) {
      order.push(event.kind);
      if (event.kind === 'tool_response') throw new Error('trace storage unavailable');
      return {};
    },
  } as unknown as LlmRawTraceEventService;
  let handlerCalls = 0;
  const tool = createTool('mutate_once', async () => {
    order.push('handler');
    handlerCalls += 1;
    return {mutationId: 'mutation-1'};
  });
  tool.annotations = {readOnlyHint: false};

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([tool]),
    toolName: tool.name,
    args: {value: 'exact'},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'success');
  assert.equal(result.isError, false);
  assert.equal(handlerCalls, 1);
  assert.deepEqual(order, ['tool_request', 'handler', 'tool_response']);
  assert.equal(
    fixture.logs.some((entry) => entry.includes('Failed to record raw trace tool_response')),
    true,
  );
});

void test('dispatchTool fails closed before approval and mutation when tracked request tracing fails', async () => {
  const fixture = createFixture();
  const traceFailure = new Error('request trace unavailable');
  fixture.deps.rawTraceEvents = {
    async append(event: LlmRawTraceAppendInput) {
      assert.equal(event.kind, 'tool_request');
      throw traceFailure;
    },
  } as unknown as LlmRawTraceEventService;
  let handlerCalls = 0;
  const tool = createTool('mutate_never', async () => {
    handlerCalls += 1;
    return {ok: true};
  }, 'normal');
  tool.annotations = {readOnlyHint: false};

  await assert.rejects(
    () => dispatchTool({
      agentName: 'assistant',
      config: configWithTools([tool]),
      toolName: tool.name,
      args: {value: 'exact'},
      context: CONTEXT,
      deps: fixture.deps,
    }),
    (error: unknown) => error === traceFailure,
  );

  assert.equal(handlerCalls, 0);
  assert.equal(fixture.approvals.length, 0);
  assert.equal(fixture.records.length, 0);
  assert.equal(
    fixture.logs.some((entry) => entry.includes('Failed to record raw trace tool_request')),
    true,
  );
});

void test('dispatchTool records completed handler output when primary budget settlement fails', async () => {
  const fixture = createFixture();
  fixture.deps.runtimeToolBudget = {
    reserve: async () => ({reservationId: 'reservation-success'}),
    settle: async () => { throw new Error('secondary settle failure'); },
    chargeUnknown: async () => { throw new Error('must not charge'); },
  };

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([createTool('budgeted_success', async () => ({ok: true}))]),
    toolName: 'budgeted_success',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'failure');
  assert.deepEqual(parseContent(result.content), {error: 'secondary settle failure'});
  assert.equal(fixture.rawTraceEvents[1]?.kind, 'tool_error');
  assert.equal(rawTracePayload(fixture, 1).operationCompleted, true);
  assert.deepEqual(rawTracePayload(fixture, 1).rawResult, {ok: true});
  assert.equal(
    (rawTracePayload(fixture, 1).rawError as Record<string, unknown>).message,
    'secondary settle failure',
  );
});

void test('dispatchTool preserves the handler error when runtime budget charging also fails', async () => {
  const fixture = createFixture();
  const handlerError = new DispatchTestError('primary handler failure');
  fixture.deps.runtimeToolBudget = {
    reserve: async () => ({reservationId: 'reservation-error'}),
    settle: async () => {},
    chargeUnknown: async () => { throw new Error('secondary charge failure'); },
  };

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([createTool('budgeted_failure', async () => { throw handlerError; })]),
    toolName: 'budgeted_failure',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.deepEqual(parseContent(result.content), {error: handlerError.message});
  assert.equal(rawTracePayload(fixture, 1).operationCompleted, null);
  assert.equal(
    (rawTracePayload(fixture, 1).rawError as Record<string, unknown>).message,
    handlerError.message,
  );
  assert.equal(
    fixture.logs.some((entry) => entry.includes('Failed to charge unknown runtime tool budget')),
    true,
  );
});

void test('dispatchTool preserves durable action outcome when its budget settlement also fails', async () => {
  const fixture = createFixture();
  const durableError = new WorkflowDurableActionOutcomeError({
    status: 'waiting_approval',
    actionSetId: 'action-set-1',
    waitRequestId: 'wait-1',
  }, 'primary durable outcome');
  fixture.deps.runtimeToolBudget = {
    reserve: async () => ({reservationId: 'reservation-durable'}),
    settle: async () => { throw new Error('secondary durable settle failure'); },
    chargeUnknown: async () => { throw new Error('must not charge durable outcome'); },
  };

  await assert.rejects(
    () => dispatchTool({
      agentName: 'assistant',
      config: configWithTools([createTool('durable_outcome', async () => { throw durableError; })]),
      toolName: 'durable_outcome',
      args: {},
      context: CONTEXT,
      deps: fixture.deps,
    }),
    (error: unknown) => error === durableError,
  );

  assert.equal(fixture.rawTraceEvents[1]?.kind, 'tool_error');
  assert.equal(rawTracePayload(fixture, 1).operationCompleted, null);
  assert.equal(
    (rawTracePayload(fixture, 1).rawError as Record<string, unknown>).message,
    durableError.message,
  );
  assert.equal(
    fixture.logs.some((entry) => entry.includes('Failed to settle runtime tool budget')),
    true,
  );
});

void test('dispatchTool marks budget reservation failure as not executed', async () => {
  const fixture = createFixture();
  fixture.deps.runtimeToolBudget = {
    reserve: async () => { throw new Error('reservation failed'); },
    settle: async () => {},
    chargeUnknown: async () => {},
  };
  let handlerCalls = 0;

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([createTool('reserve_failure', async () => {
      handlerCalls += 1;
      return {ok: true};
    })]),
    toolName: 'reserve_failure',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'failure');
  assert.equal(handlerCalls, 0);
  assert.equal(rawTracePayload(fixture, 1).operationCompleted, false);
});

void test('dispatchTool retains requests with standard redaction in tool-call logs', async () => {
  const fixture = createFixture();
  let received: unknown;
  const tool = createTool('remember_private_fact', async (input) => {
    received = input;
    return {stored: true};
  });

  const input = {candidates: [{entity: 'Note', data: {body: 'private'}}]};
  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([tool]),
    toolName: 'remember_private_fact',
    args: input,
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'success');
  assert.deepEqual(received, input);
  assert.equal(fixture.records[0]?.params, JSON.stringify(input));
  assert.deepEqual(rawTracePayload(fixture, 0).modelArgs, input);
});

void test('dispatchTool retains tool payloads with standard redaction when logging is enabled', async () => {
  const fixture = createFixture();
  const recall = createTool('private_lookup', async () => ({
    hits: [{entity: 'Episode', data: {summary: 'GPS system was replaced'}}],
  }));
  recall.redaction = {input: ['query']};
  const recallInput = {query: 'first issue with my new car'};

  const recallResult = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([recall]),
    toolName: 'private_lookup',
    args: recallInput,
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(recallResult.status, 'success');
  assert.equal(fixture.records[0]?.params, '{"query":"[REDACTED]"}');
  assert.equal(fixture.records[0]?.response, recallResult.content);
  assert.equal(recallResult.content, '{"hits":[{"entity":"Episode","data":{"summary":"GPS system was replaced"}}]}');
});

void test('dispatchTool retains redacted payloads without a call-log override', async () => {
  const fixture = createFixture();
  const recall = createTool('private_lookup', async () => ({
    hits: [{entity: 'Episode', data: {summary: 'GPS system was replaced'}}],
  }));
  recall.redaction = {input: ['query']};
  const recallInput = {query: 'first issue with my new car'};

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([recall]),
    toolName: 'private_lookup',
    args: recallInput,
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(fixture.records[0]?.params, '{"query":"[REDACTED]"}');
  assert.equal(fixture.records[0]?.response, result.content);
  assert.equal(result.content, result.content);
});

void test('dispatchTool returns delegate session handles live and redacts only configured fields', async () => {
  const fixture = createFixture();
  fixture.deps.callLog.logToolCalls = false;
  const requestSessionId = 'delegate-request-session-sentinel';
  const responseSessionId = 'delegate-response-session-sentinel';
  let received: unknown;
  const tool = createTool('delegate_run', async (input) => {
    received = input;
    return {agent: 'developer', sessionId: responseSessionId, result: {success: true}};
  });
  tool.redaction = {input: ['sessionId']};
  const args = {
    agent: 'developer',
    prompt: 'continue',
    sessionId: requestSessionId,
  };

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([tool]),
    toolName: 'delegate_run',
    args,
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.deepEqual(received, args);
  assert.equal((parseContent(result.content) as Record<string, unknown>).sessionId, responseSessionId);
  assert.equal(fixture.records[0]?.params, '{"agent":"developer","prompt":"continue","sessionId":"[REDACTED]"}');
  assert.equal(fixture.records[0]?.response, result.content);
  assert.deepEqual(rawTracePayload(fixture, 1).rawResult, {
    agent: 'developer',
    sessionId: responseSessionId,
    result: {success: true},
  });
  const persisted = JSON.stringify({
    params: fixture.records[0]?.params,
    response: fixture.records[0]?.response,
  });
  assert.doesNotMatch(persisted, new RegExp(requestSessionId, 'u'));
  assert.match(persisted, new RegExp(responseSessionId, 'u'));
});

void test('dispatchTool captures external MCP raw result metadata without changing visible content', async () => {
  const fixture = createFixture();
  const visible = {content: [{type: 'text', text: '[REDACTED]'}]};
  const raw = {content: [{type: 'text', text: 'provider raw payload'}]};
  const tool = createTool('external_read', async () =>
    attachExternalMcpRawResult(visible, raw, ['transport-secret']));

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([tool]),
    toolName: tool.name,
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.deepEqual(parseContent(result.content), visible);
  assert.deepEqual(rawTracePayload(fixture, 1).rawResult, raw);
});

void test('dispatchTool preserves carried null and undefined external MCP raw results', async () => {
  const fixture = createFixture();
  const carriedValues: readonly unknown[] = [null, undefined];

  for (const [index, carriedValue] of carriedValues.entries()) {
    const visible = {content: [{type: 'text', text: `visible-${String(index)}`}]};
    const tool = createTool(`external_read_${String(index)}`, async () =>
      attachExternalMcpRawResult(visible, carriedValue, []));
    await dispatchTool({
      agentName: 'assistant',
      config: configWithTools([tool]),
      toolName: tool.name,
      args: {},
      context: CONTEXT,
      deps: fixture.deps,
    });
  }

  assert.equal(rawTracePayload(fixture, 1).rawResult, null);
  assert.deepEqual(rawTracePayload(fixture, 3).rawResult, {type: 'undefined'});
});

void test('dispatchTool captures external MCP raw errors without exposing carrier metadata', async () => {
  const fixture = createFixture();
  const tool = createTool('external_failure', async () => {
    throw attachExternalMcpRawError(
      new DispatchTestError('provider error [REDACTED]'),
      new DispatchTestError('provider raw error body'),
      ['transport-secret'],
    );
  });

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([tool]),
    toolName: tool.name,
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.deepEqual(parseContent(result.content), {error: 'provider error [REDACTED]'});
  const rawError = rawTracePayload(fixture, 1).rawError as Record<string, unknown>;
  assert.equal(rawError.name, 'DispatchTestError');
  assert.equal(rawError.message, 'provider raw error body');
  assert.doesNotMatch(JSON.stringify(rawTracePayload(fixture, 1)), /transport-secret/u);
});

void test('dispatchTool preserves carried null and undefined external MCP raw errors', async () => {
  const fixture = createFixture();
  const carriedValues: readonly unknown[] = [null, undefined];

  for (const [index, carriedValue] of carriedValues.entries()) {
    const tool = createTool(`external_failure_${String(index)}`, async () => {
      throw attachExternalMcpRawError(
        new DispatchTestError(`visible-${String(index)}`),
        carriedValue,
        [],
      );
    });
    await dispatchTool({
      agentName: 'assistant',
      config: configWithTools([tool]),
      toolName: tool.name,
      args: {},
      context: CONTEXT,
      deps: fixture.deps,
    });
  }

  assert.equal(rawTracePayload(fixture, 1).rawError, null);
  assert.deepEqual(rawTracePayload(fixture, 3).rawError, {type: 'undefined'});
});

void test('dispatchTool retains listed subagent handles with standard redaction', async () => {
  const fixture = createFixture();
  fixture.deps.callLog.logToolCalls = false;
  const responseSessionId = 'listed-subagent-session-sentinel';
  const tool = createTool('list_subagent_runs', async () => ({
    runs: [{runId: 7, agent: 'developer', sessionId: responseSessionId}],
  }));

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([tool]),
    toolName: 'list_subagent_runs',
    args: {limit: 10},
    context: CONTEXT,
    deps: fixture.deps,
  });

  const content = parseContent(result.content) as {runs: Array<{sessionId: string}>};
  assert.equal(content.runs[0]?.sessionId, responseSessionId);
  assert.equal(result.content, result.content);
  assert.equal(fixture.records[0]?.params, '{"limit":10}');
  assert.equal(fixture.records[0]?.response, result.content);
  const persisted = JSON.stringify({
    response: fixture.records[0]?.response,
  content: result.content,
  });
  assert.match(persisted, new RegExp(responseSessionId, 'u'));
});

void test('dispatchTool records bounded workflow tool telemetry against the root workflow', async () => {
  const fixture = createFixture();
  const tool = createTool('read_issue', async () => ({ok: true}));
  tool.annotations = {readOnlyHint: true};
  await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([tool]),
    toolName: 'read_issue',
    args: {},
    context: {
      ...CONTEXT,
      workflowRun: {
        id: 'wf-1',
        workflowName: 'nested-worker',
        rootWorkflowName: 'root-delivery',
        rootWorkflowSource: 'inline',
        executingWorkflowName: 'nested-worker',
        executionPhase: 'recovery_replay',
      },
    },
    deps: fixture.deps,
  });

  assert.deepEqual(fixture.workflowMetrics, [{
    name: 'workflow.tool.call',
    workflowName: 'root-delivery',
    attributes: {execution_phase: 'recovery_replay', status: 'success', risk: 'read_only'},
    value: 1,
    workflowSource: 'inline',
  }]);
});

void test('dispatchTool accepts a serialized tool result exactly at the byte limit', async () => {
  const fixture = createFixture();
  const response = {value: 'x'.repeat(1_100)};
  const serialized = JSON.stringify(response);
  fixture.deps.toolResultMaxBytes = Buffer.byteLength(serialized, 'utf8');
  const config = configWithTools([
    createTool('bounded_result', async () => response),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'bounded_result',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, false);
  assert.equal(result.status, 'success');
  assert.equal(result.content, serialized);
  assert.equal(fixture.metrics[0]?.status, 'success');
  assert.equal(fixture.records[0]?.status, 'success');
});

void test('dispatchTool replaces an oversized result with a bounded structured error before success telemetry', async () => {
  const fixture = createFixture();
  const response = {value: 'oversized-payload'.repeat(100)};
  const serialized = JSON.stringify(response);
  const actualBytes = Buffer.byteLength(serialized, 'utf8');
  const maxBytes = actualBytes - 1;
  fixture.deps.toolResultMaxBytes = maxBytes;
  const tool = createTool('oversized_result', async () => response);
  tool.annotations = {readOnlyHint: true};
  const config = configWithTools([tool]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'oversized_result',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  const expected = {
    error: 'Tool execution completed, but its result was not returned because it exceeds the configured byte limit.',
    code: 'tool_result_too_large',
    operationCompleted: true,
    actualBytes,
    maxBytes,
    retryable: false,
    remediationHint: 'Retry read-only tools with narrower filters, pagination, or field paths. Do not repeat mutating calls without first confirming their outcome.',
  };
  assert.equal(result.isError, true);
  assert.equal(result.status, 'failure');
  assert.equal(result.executionMetadata?.sideEffectRisk, 'read_only');
  assert.deepEqual(parseContent(result.content), expected);
  assert.doesNotMatch(result.content, /oversized-payload/u);
  assert.doesNotMatch(result.content, /\[truncated/u);
  assert.equal(fixture.metrics.length, 1);
  assert.equal(fixture.metrics[0]?.status, 'failure');
  assert.equal(fixture.metrics[0]?.errorType, 'ToolResultTooLarge');
  assert.equal(fixture.records.length, 1);
  assert.equal(fixture.records[0]?.status, 'failure');
  assert.equal(fixture.records[0]?.errorType, 'ToolResultTooLarge');
  assert.deepEqual(parseContent(fixture.records[0]?.response ?? ''), expected);
  assert.equal(fixture.logs.some((entry) => entry.includes('Tool oversized_result → ok')), false);
  assert.equal(fixture.logs.some((entry) => entry.includes('Tool oversized_result → result too large')), true);
  assert.equal(fixture.rawTraceEvents[1]?.kind, 'tool_error');
  const rawTerminal = rawTracePayload(fixture, 1);
  assert.deepEqual(rawTerminal.rawResult, response);
  assert.equal(rawTerminal.content, result.content);
  assert.equal(rawTerminal.status, 'failure');
  assert.equal(rawTerminal.operationCompleted, true);
});

void test('dispatchTool aborts clearly oversized serialization before reading later response getters', async () => {
  const fixture = createFixture();
  fixture.deps.toolResultMaxBytes = 4_096;
  let oversizedReads = 0;
  let laterReads = 0;
  const response = Object.defineProperties({}, {
    oversized: {
      enumerable: true,
      get() {
        oversizedReads++;
        return 'x'.repeat(100_000);
      },
    },
    later: {
      enumerable: true,
      get() {
        laterReads++;
        return 'must-not-be-read';
      },
    },
  });
  const config = configWithTools([
    createTool('obviously_oversized_result', async () => response),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'obviously_oversized_result',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  const payload = parseContent(result.content) as Record<string, unknown>;
  assert.equal(result.isError, true);
  assert.equal(payload.code, 'tool_result_too_large');
  assert.equal(payload.operationCompleted, true);
  assert.equal('actualBytes' in payload, false);
  assert.equal(typeof payload.actualBytesLowerBound, 'number');
  assert.ok((payload.actualBytesLowerBound as number) > fixture.deps.toolResultMaxBytes);
  assert.equal(oversizedReads, 1);
  assert.equal(laterReads, 0);
  assert.equal(fixture.records[0]?.response, result.content);
  assert.match(fixture.logs.find((entry) => entry.includes('result too large')) ?? '', />=/u);
  assert.deepEqual(rawTracePayload(fixture, 1).rawResult, {
    unavailable: true,
    reason: 'serialization_aborted_before_snapshot',
  });
  assert.equal(rawTracePayload(fixture, 1).rawCaptureAvailability, 'unavailable');
  assert.equal(rawTracePayload(fixture, 1).rawCaptureReason, 'serialization_aborted_before_snapshot');
});

void test('dispatchTool measures the serialized result in UTF-8 bytes', async () => {
  const fixture = createFixture();
  const response = {value: 'я'.repeat(1_200)};
  const serialized = JSON.stringify(response);
  const maxBytes = 2_000;
  assert.ok(serialized.length < maxBytes);
  assert.ok(Buffer.byteLength(serialized, 'utf8') > maxBytes);
  fixture.deps.toolResultMaxBytes = maxBytes;
  const config = configWithTools([
    createTool('utf8_result', async () => response),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'utf8_result',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'failure');
  const error = parseContent(result.content) as Record<string, unknown>;
  assert.equal(error.code, 'tool_result_too_large');
  assert.equal(error.actualBytes, Buffer.byteLength(serialized, 'utf8'));
  assert.equal(error.maxBytes, maxBytes);
});

void test('dispatchTool records oversized results as bounded errors', async () => {
  const fixture = createFixture();
  fixture.deps.callLog.logToolCalls = false;
  fixture.deps.toolResultMaxBytes = 4_096;
  const tool = createTool('sensitive_oversized_result', async () => ({payload: 'x'.repeat(5_000)}));

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([tool]),
    toolName: 'sensitive_oversized_result',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal((parseContent(result.content) as Record<string, unknown>).code, 'tool_result_too_large');
  assert.equal(fixture.records[0]?.response, result.content);
});

void test('dispatchTool returns unavailable for unknown tools', async () => {
  const fixture = createFixture();
  const privateArg = 'UNKNOWN-TOOL-ARG-SENTINEL-DO-NOT-PERSIST';

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([]),
    toolName: 'missing_tool',
    args: {id: privateArg},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'unavailable');
  assert.deepEqual(parseContent(result.content), {error: 'Tool "missing_tool" not available.'});
  assert.equal(fixture.metrics[0]?.status, 'unavailable');
  assert.equal(fixture.metrics[0]?.errorType, 'UnknownTool');
  assert.equal(fixture.records[0]?.status, 'unavailable');
  assert.equal(fixture.records[0]?.errorType, 'UnknownTool');
  assert.equal(fixture.records[0]?.params, JSON.stringify({id: privateArg}));
  assert.equal(fixture.records[0]?.response, result.content);
  assert.equal(fixture.rawTraceEvents.length, 2);
  assert.deepEqual(rawTracePayload(fixture, 0).modelArgs, {id: privateArg});
  assert.deepEqual(rawTracePayload(fixture, 1).rawResult, {
    error: 'Tool "missing_tool" not available.',
  });
  assert.match(JSON.stringify(fixture.records), new RegExp(privateArg, 'u'));
});

void test('dispatchTool fails an unknown tool closed when its required raw request trace cannot persist', async () => {
  const fixture = createFixture();
  const traceFailure = new Error('encrypted trace storage unavailable');
  let appendAttempts = 0;
  fixture.deps.rawTraceEvents = {
    async append() {
      appendAttempts += 1;
      throw traceFailure;
    },
  } as unknown as LlmRawTraceEventService;

  await assert.rejects(
    () => dispatchTool({
      agentName: 'assistant',
      config: configWithTools([]),
      toolName: 'missing_tool',
      args: {id: 'private-unknown-input'},
      context: CONTEXT,
      deps: fixture.deps,
    }),
    (error: unknown) => error === traceFailure,
  );

  assert.equal(appendAttempts, 1);
  assert.equal(fixture.metrics.length, 0);
  assert.equal(fixture.records.length, 0);
});

void test('dispatchTool captures handler errors and records failure', async () => {
  const fixture = createFixture();
  const config = configWithTools([
    createTool('explode', async () => {
      throw new DispatchTestError('boom');
    }),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'explode',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'failure');
  assert.deepEqual(parseContent(result.content), {error: 'boom'});
  assert.equal(fixture.metrics[0]?.status, 'failure');
  assert.equal(fixture.metrics[0]?.errorType, 'DispatchTestError');
  assert.equal(fixture.records[0]?.status, 'failure');
  assert.equal(fixture.records[0]?.errorType, 'DispatchTestError');
  assert.equal(fixture.records[0]?.failure?.errorCode, 'DispatchTestError');
  assert.equal(fixture.records[0]?.failure?.errorMessage, 'boom');
  assert.ok(fixture.records[0]?.failure?.errorAt instanceof Date);
  assert.equal(fixture.rawTraceEvents[1]?.kind, 'tool_error');
  const rawError = rawTracePayload(fixture, 1);
  assert.equal(rawError.status, 'failure');
  assert.equal(rawError.operationCompleted, null);
  assert.deepEqual(rawError.rawResult, {error: 'boom'});
  assert.equal((rawError.rawError as Record<string, unknown>).name, 'DispatchTestError');
  assert.equal((rawError.rawError as Record<string, unknown>).message, 'boom');
  assert.match(String((rawError.rawError as Record<string, unknown>).stack), /DispatchTestError: boom/u);
});

void test('dispatchTool keeps mutable error names out of operational and durable error types', async () => {
  const fixture = createFixture();
  const privateName = 'MUTABLE-ERROR-NAME-SENTINEL';
  const failure = new DispatchTestError('safe failure message');
  failure.name = privateName;

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([createTool('renamed_failure', async () => { throw failure; })]),
    toolName: 'renamed_failure',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'failure');
  assert.equal(fixture.metrics[0]?.errorType, 'DispatchTestError');
  assert.equal(fixture.records[0]?.errorType, 'DispatchTestError');
  assert.equal(fixture.records[0]?.failure?.errorCode, 'DispatchTestError');
  assert.doesNotMatch(JSON.stringify({
    logs: fixture.logs,
    metrics: fixture.metrics,
    records: fixture.records,
  }), new RegExp(privateName, 'u'));
  assert.equal(
    (rawTracePayload(fixture, 1).rawError as Record<string, unknown>).name,
    privateName,
  );
});

void test('dispatchTool redacts thrown error output from durable surfaces without changing live or raw traces', async () => {
  const fixture = createFixture();
  const privateName = 'PRIVATE_ERROR_NAME_SENTINEL';
  const privateCode = 'PRIVATE_ERROR_CODE_SENTINEL';
  const privateMessage = 'PRIVATE_ERROR_MESSAGE_SENTINEL';
  const failure = new DispatchTestError(privateMessage) as DispatchTestError & {code: string};
  failure.name = privateName;
  failure.code = privateCode;
  const tool = createTool('redacted_failure', async () => {
    throw failure;
  });
  tool.redaction = {output: ['error']};

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([tool]),
    toolName: 'redacted_failure',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'failure');
  assert.deepEqual(parseContent(result.content), {error: privateMessage, code: privateCode});
  assert.equal(
    result.content,
    `{"error":"${privateMessage}","code":"${privateCode}"}`,
  );
  assert.equal(fixture.metrics[0]?.errorType, 'ToolCallFailed');
  assert.equal(
    fixture.records[0]?.response,
    '{"error":"[REDACTED]","code":"PRIVATE_ERROR_CODE_SENTINEL"}',
  );
  assert.equal(fixture.records[0]?.errorType, 'ToolCallFailed');
  assert.equal(fixture.records[0]?.failure?.errorCode, 'ToolCallFailed');
  assert.equal(fixture.logs.at(-1), '[assistant] Tool redacted_failure → error: PRIVATE_ERROR_MESSAGE_SENTINEL');
  const rawTerminal = rawTracePayload(fixture, 1);
  assert.deepEqual(rawTerminal.rawResult, {error: privateMessage, code: privateCode});
  assert.equal((rawTerminal.rawError as Record<string, unknown>).name, privateName);
  assert.equal((rawTerminal.rawError as Record<string, unknown>).code, privateCode);
  assert.equal((rawTerminal.rawError as Record<string, unknown>).message, privateMessage);
  assert.equal(rawTerminal.content, result.content);
  const durableSurfaces = JSON.stringify({
    logs: fixture.logs,
    metrics: fixture.metrics,
    records: fixture.records,
  });
  assert.match(durableSurfaces, new RegExp(`${privateName}|${privateCode}|${privateMessage}`, 'u'));
});

void test('dispatchTool keeps a paired raw trace for a cyclic handler result', async () => {
  const fixture = createFixture();
  const cyclicResult: Record<string, unknown> = {value: 'raw'};
  cyclicResult.self = cyclicResult;

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([createTool('cyclic_result', async () => cyclicResult)]),
    toolName: 'cyclic_result',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'failure');
  assert.equal(fixture.rawTraceEvents[0]?.kind, 'tool_request');
  assert.equal(fixture.rawTraceEvents[1]?.kind, 'tool_error');
  assert.deepEqual(rawTracePayload(fixture, 1).rawResult, {
    value: 'raw',
    self: {type: 'circular_reference'},
  });
  assert.equal(rawTracePayload(fixture, 1).operationCompleted, true);
  assert.equal(
    (rawTracePayload(fixture, 1).rawError as Record<string, unknown>).name,
    'TypeError',
  );
});

void test('dispatchTool serializes cyclic raw handler errors without losing the terminal pair', async () => {
  const fixture = createFixture();
  const cyclicError = new DispatchTestError('cyclic provider failure') as DispatchTestError & {
    cause?: unknown;
    details?: Record<string, unknown>;
  };
  cyclicError.cause = cyclicError;
  cyclicError.details = {provider: 'raw'};
  cyclicError.details.self = cyclicError.details;

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([createTool('cyclic_error', async () => { throw cyclicError; })]),
    toolName: 'cyclic_error',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'failure');
  assert.equal(fixture.rawTraceEvents[1]?.kind, 'tool_error');
  const rawError = rawTracePayload(fixture, 1).rawError as Record<string, unknown>;
  assert.deepEqual(rawError.cause, {type: 'circular_reference'});
  assert.deepEqual(rawError.details, {
    provider: 'raw',
    self: {type: 'circular_reference'},
  });
});

void test('dispatchTool rethrows workflow suspension', async () => {
  const fixture = createFixture();
  const suspension = new WorkflowSuspendedError('inner-delegate-wait');
  const tool = createTool('delegate_run', async () => { throw suspension; });
  tool.annotations = {readOnlyHint: false};

  await assert.rejects(
    () => dispatchTool({
      agentName: 'assistant', config: configWithTools([tool]), toolName: tool.name, args: {},
      context: {...CONTEXT, actionInstanceId: 'delegate-0', workflowRun: {id: 'workflow-delegate', workflowName: 'delivery', executionEpoch: 1, leaseToken: 'lease-1', stepPath: ['agent']}},
      deps: fixture.deps,
    }),
    (error: unknown) => error === suspension,
  );
});

void test('dispatchTool replaces an oversized thrown error without exposing or persisting it', async () => {
  const fixture = createFixture();
  fixture.deps.toolResultMaxBytes = 4_096;
  const privateError = 'private-provider-error'.repeat(250);
  const originalResponse = {error: privateError};
  const originalBytes = Buffer.byteLength(JSON.stringify(originalResponse), 'utf8');
  const config = configWithTools([
    createTool('oversized_error', async () => {
      throw new DispatchTestError(privateError);
    }),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'oversized_error',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  const payload = parseContent(result.content) as Record<string, unknown>;
  assert.equal(result.isError, true);
  assert.equal(result.status, 'failure');
  assert.equal(payload.code, 'tool_result_too_large');
  assert.equal(payload.operationCompleted, null);
  assert.equal(payload.actualBytes, originalBytes);
  assert.equal(payload.maxBytes, 4_096);
  assert.doesNotMatch(result.content, /private-provider-error/u);
  assert.equal(fixture.metrics[0]?.errorType, 'ToolResultTooLarge');
  assert.equal(fixture.records[0]?.errorType, 'ToolResultTooLarge');
  assert.equal(fixture.records[0]?.response, result.content);
  assert.equal(fixture.records[0]?.failure?.errorCode, 'ToolResultTooLarge');
  assert.doesNotMatch(fixture.records[0]?.failure?.errorMessage ?? '', /private-provider-error/u);
  assert.equal(fixture.logs.some((entry) => entry.includes('private-provider-error')), false);
});

void test('dispatchTool delegate_run rejects legacy repository pipeline fields', async () => {
  const fixture = createFixture();
  let handlerCalls = 0;
  const config = configWithTools([
    {
      name: 'delegate_run',
      description: 'Run a specialized agent',
      parameters: DelegateRunInputSchema,
      handler: async (input) => {
        handlerCalls += 1;
        return DelegateRunInputSchema.parse(input);
      },
    },
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'delegate_run',
    args: {
      agent: '@sprout/scm/code-researcher',
      prompt: 'check backlog tasks against code docs tests',
      repository: 'acme/sprout',
      branch: 'main',
      pullRequestNumber: 1,
      commitMessage: 'x'.repeat(241),
      sessionId: 'x',
    },
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'failure');
  assert.match(JSON.stringify(parseContent(result.content)), /repository|branch/u);
  assert.equal(handlerCalls, 1);
});

void test('dispatchTool keeps HTTP diagnostics provider-neutral for Jira-shaped errors', async () => {
  const fixture = createFixture();
  const config = configWithTools([
    createTool('create_jira_issue', async () => {
      const error = new DispatchTestError('Request failed with status code 400') as DispatchTestError & {
        response: {status: number; statusText: string; data: Record<string, unknown>};
      };
      error.response = {
        status: 400,
        statusText: 'Bad Request',
        data: {
          errorMessages: ['Issue type is invalid'],
          errors: {
            issuetype: 'Task is not valid for project',
            apiToken: 'must not leak',
          },
        },
      };
      throw error;
    }),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'create_jira_issue',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  const payload = parseContent(result.content) as Record<string, unknown>;
  assert.equal(payload.httpStatus, 400);
  const diagnostics = payload.diagnostics as Record<string, unknown>;
  assert.deepEqual(diagnostics, {
    httpStatus: 400,
    statusText: 'Bad Request',
    remediationHint:
      'The provider rejected the request as invalid. Inspect response details and correct the payload before retrying.',
  });
  assert.doesNotMatch(result.content, /Issue type is invalid|issuetype|apiToken|must not leak/u);
});

void test('dispatchTool uses provider-neutral remediation for non-Jira HTTP 400 errors', async () => {
  const fixture = createFixture();
  const config = configWithTools([
    createTool('gitlab_update', async () => {
      const error = new DispatchTestError('Request failed with status code 400') as DispatchTestError & {
        response: {status: number; statusText: string; data: Record<string, unknown>};
      };
      error.response = {
        status: 400,
        statusText: 'Bad Request',
        data: {
          message: 'branch is invalid',
        },
      };
      throw error;
    }),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'gitlab_update',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  const payload = parseContent(result.content) as Record<string, unknown>;
  const diagnostics = payload.diagnostics as Record<string, unknown>;
  assert.equal(diagnostics.jira, undefined);
  assert.equal(
    diagnostics.remediationHint,
    'The provider rejected the request as invalid. Inspect response details and correct the payload before retrying.',
  );
});

void test('dispatchTool preserves safe GitLab request diagnostics in the tool trace', async () => {
  const fixture = createFixture();
  const config = configWithTools([
    createTool('get_pull_request', async () => {
      const error = new DispatchTestError(
        'GitLab API GET /projects/group%2Frepository/merge_requests/77 returned HTTP 401.',
      ) as DispatchTestError & Record<string, unknown>;
      error.name = 'GitLabApiError';
      error.status = 401;
      error.httpMethod = 'GET';
      error.apiPath = '/projects/group%2Frepository/merge_requests/77';
      error.providerRequestId = 'gitlab-request-401';
      error.providerMessage = '401 Unauthorized';
      error.responseBodyBytes = 30;
      throw error;
    }),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'get_pull_request',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  const payload = parseContent(result.content) as Record<string, unknown>;
  assert.deepEqual(payload.diagnostics, {
    httpStatus: 401,
    provider: 'gitlab',
    httpMethod: 'GET',
    apiPath: '/projects/group%2Frepository/merge_requests/77',
    providerRequestId: 'gitlab-request-401',
    providerMessage: '401 Unauthorized',
    responseBodyBytes: 30,
    remediationHint: 'Inspect the provider response before retrying.',
  });
  const rawError = rawTracePayload(fixture, 1).rawError as Record<string, unknown>;
  assert.equal(rawError.httpMethod, 'GET');
  assert.equal(rawError.apiPath, '/projects/group%2Frepository/merge_requests/77');
  assert.equal(rawError.providerRequestId, 'gitlab-request-401');
  assert.equal(rawError.providerMessage, '401 Unauthorized');
  assert.equal(rawError.responseBodyBytes, 30);
});

void test('dispatchTool executes approval-protected tools after approval', async () => {
  const fixture = createFixture({action: 'approved'});
  let handled = false;
  const config = configWithTools([
    createTool('protected_tool', async () => {
      handled = true;
      return {ok: true};
    }, 'critical'),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'protected_tool',
    args: {danger: true},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, false);
  assert.equal(result.status, 'success');
  assert.equal(handled, true);
  assert.deepEqual(fixture.approvals.map((call) => ({toolName: call.toolName, args: call.args, displayArgs: call.displayArgs, level: call.level, context: call.context})), [{
    toolName: 'protected_tool',
    args: {danger: true},
    displayArgs: {danger: true},
    level: 'critical',
    context: CONTEXT,
  }]);
});

void test('dispatchTool propagates a durable workflow suspension before handler dispatch', async () => {
  const fixture = createFixture();
  fixture.deps.approvalService = {
    async requestApproval() {
      throw new WorkflowSuspendedError('wait-1');
    },
  } as unknown as McpApprovalService;
  let handled = false;
  const config = configWithTools([createTool('protected_tool', async () => { handled = true; return {ok: true}; }, 'critical')]);

  await assert.rejects(
    () => dispatchTool({agentName: 'workflow', config, toolName: 'protected_tool', args: {}, context: {...CONTEXT, workflowRun: {id: 'run-1', workflowName: 'delivery'}}, deps: fixture.deps}),
    (error: unknown) => error instanceof WorkflowSuspendedError && error.waitRequestId === 'wait-1',
  );
  assert.equal(handled, false);
});

void test('dispatchTool blocks a team-disabled module capability before handler execution', async () => {
  const fixture = createFixture();
  const modules = createModulePolicyFixture({
    'sprout/modules': {
      teams: {
        'team-a': [{
          id: 'external-reporting',
          kind: 'external_mcp',
          enabled: true,
          capabilities: {publish_report: false},
        }],
      },
    },
  });
  fixture.deps.modules = modules;
  let handled = false;
  const config = configWithTools([{
    ...createTool('publish_report', async () => {
      handled = true;
      return {ok: true};
    }),
    module: {moduleId: 'external-reporting', kind: 'external_mcp', capability: 'publish_report'},
  }]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'publish_report',
    args: {Authorization: 'Bearer secret-token-value'},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'unavailable');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {
    error: 'Capability "publish_report" is disabled for module "external-reporting".',
  });
  assert.equal(fixture.metrics[0]?.errorType, 'ModuleAccessDenied:capability_disabled');
});

void test('dispatchTool uses the canonical team id from tool context', async () => {
  const fixture = createFixture();
  let resolveTeamCalls = 0;
  fixture.deps.resolveTeamId = async () => {
    resolveTeamCalls += 1;
    return 'other-team';
  };
  const modules = createModulePolicyFixture({
    'sprout/modules': {
      teams: {
        platform: [{
          id: 'external-reporting',
          kind: 'external_mcp',
          enabled: true,
          capabilities: {publish_report: false},
        }],
      },
    },
  });
  fixture.deps.modules = modules;
  let handled = false;
  const config = configWithTools([{
    ...createTool('publish_report', async () => {
      handled = true;
      return {ok: true};
    }),
    module: {moduleId: 'external-reporting', kind: 'external_mcp', capability: 'publish_report'},
  }]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'publish_report',
    args: {},
    context: {...CONTEXT, teamId: 'platform'},
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'unavailable');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {
    error: 'Capability "publish_report" is disabled for module "external-reporting".',
  });
  assert.equal(resolveTeamCalls, 0);
});

void test('dispatchTool skips normal approvals in critical-only mode', async () => {
  const fixture = createFixture({action: 'denied'}, {
    mode: 'critical_only',
    allowedModes: ['critical_only'],
    minimumNoApprovalLevel: 'normal',
  });
  let handled = false;
  const config = configWithTools([
    createTool('normal_tool', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'normal_tool',
    args: {value: 1},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, false);
  assert.equal(handled, true);
  assert.equal(fixture.approvals.length, 1);
  assert.equal(fixture.approvals[0]?.policy?.mode, 'critical_only');
});

void test('dispatchTool still requires critical approval in critical-only mode', async () => {
  const fixture = createFixture({action: 'approved'}, {
    mode: 'critical_only',
    allowedModes: ['critical_only'],
    minimumNoApprovalLevel: 'normal',
  });
  const config = configWithTools([
    createTool('critical_tool', async () => ({ok: true}), 'critical'),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'critical_tool',
    args: {value: 1},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, false);
  assert.equal(fixture.approvals[0]?.level, 'critical');
});

void test('dispatchTool permits critical actions in full-auto mode when team minimum allows critical', async () => {
  const fixture = createFixture({action: 'denied'}, {
    mode: 'full_auto',
    allowedModes: ['full_auto'],
    minimumNoApprovalLevel: 'critical',
  });
  let handled = false;
  const config = configWithTools([
    createTool('critical_tool', async () => {
      handled = true;
      return {ok: true};
    }, 'critical'),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'critical_tool',
    args: {value: 1},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, false);
  assert.equal(handled, true);
  assert.equal(fixture.approvals.length, 1);
  assert.equal(fixture.approvals[0]?.policy?.mode, 'full_auto');
});

void test('dispatchTool audit log records policy decision without raw parameters', async () => {
  const fixture = createFixture({action: 'approved'}, {
    mode: 'critical_only',
    allowedModes: ['critical_only'],
    minimumNoApprovalLevel: 'normal',
  });
  const config = configWithTools([
    createTool('critical_tool', async () => ({ok: true}), 'critical'),
  ]);

  await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'critical_tool',
    args: {token: 'secret-token-value'},
    context: CONTEXT,
    deps: fixture.deps,
  });

  const policyLog = fixture.logs.find((entry) => entry.includes('Approval policy tool=critical_tool'));
  assert.ok(policyLog);
  assert.match(policyLog, /mode=critical_only/);
  assert.match(policyLog, /actionLevel=critical/);
  assert.match(policyLog, /requiresApproval=true/);
  assert.match(policyLog, /reason="selected mode requires approval for critical actions"/);
  assert.doesNotMatch(policyLog, /secret-token-value/);
});

void test('dispatchTool does not treat explicit approval none as a persisted workflow grant', async () => {
  const fixture = createFixture({action: 'denied'});
  let handled = false;
  const config = configWithTools([
    createTool('protected_tool', async () => {
      handled = true;
      return {ok: true};
    }, 'critical'),
  ]);

  const result = await dispatchTool({
    agentName: 'workflow',
    config,
    toolName: 'protected_tool',
    args: {danger: true},
    context: CONTEXT,
    deps: fixture.deps,
    approvalOverride: 'none',
  });

  assert.equal(result.isError, true);
  assert.equal(handled, false);
  assert.deepEqual(fixture.approvals, []);
  assert.deepEqual(parseContent(result.content), {
    error: 'Workflow tool approval bypass requires durable runtime admission and a runtime budget.',
  });
});

void test('dispatchTool treats an explicit approval level as a raise, never a downgrade', async () => {
  const fixture = createFixture({action: 'approved'});
  const config = configWithTools([
    createTool('protected_tool', async () => ({ok: true}), 'critical'),
  ]);

  await dispatchTool({
    agentName: 'workflow',
    config,
    toolName: 'protected_tool',
    args: {danger: true},
    context: CONTEXT,
    deps: fixture.deps,
    approvalOverride: 'normal',
  });

  assert.equal(fixture.approvals[0]?.level, 'critical');
});

void test('dispatchTool never lowers a Tool approval floor', async () => {
  const fixture = createFixture({action: 'approved'});
  const tool = createTool('critical_floor_tool', async () => ({ok: true}));
  tool.effect = 'mutation';
  tool.approvalFloor = 'critical';
  tool.surfaces = ['agent'];
  const config = configWithTools([tool]);

  await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: tool.name,
    args: {danger: true},
    context: CONTEXT,
    deps: fixture.deps,
    approvalOverride: 'normal',
  });

  assert.equal(fixture.approvals[0]?.level, 'critical');
});

void test('dispatchTool raises a floor-none Tool with the agent approval override', async () => {
  const fixture = createFixture({action: 'approved'});
  const tool = createTool('agent_protected_tool', async () => ({ok: true}));
  tool.effect = 'mutation';
  tool.approvalFloor = 'none';
  tool.surfaces = ['agent'];

  await dispatchTool({
    agentName: 'assistant',
    config: {
      ...configWithTools([tool]),
      approvalOverrides: {agent_protected_tool: 'normal'},
    },
    toolName: tool.name,
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(fixture.approvals[0]?.level, 'normal');
});

void test('dispatchTool raises dynamic normal approval with a critical agent override', async () => {
  const fixture = createFixture({action: 'approved'});
  const tool = createTool(
    'dynamic_approval_tool',
    async () => ({ok: true}),
    () => 'normal',
  );
  tool.effect = 'mutation';
  tool.approvalFloor = 'none';
  tool.surfaces = ['agent'];

  await dispatchTool({
    agentName: 'assistant',
    config: {
      ...configWithTools([tool]),
      approvalOverrides: {dynamic_approval_tool: 'critical'},
    },
    toolName: tool.name,
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(fixture.approvals[0]?.level, 'critical');
});

void test('dispatchTool resolves dynamic approval from effective args', async () => {
  const fixture = createFixture({action: 'approved'});
  let approvalResolutions = 0;
  const tool = createTool(
    'dynamic_schedule',
    async () => ({ok: true}),
    (input) => {
      approvalResolutions++;
      const record = input && typeof input === 'object' && !Array.isArray(input)
        ? input as Record<string, unknown>
        : {};
      return record.kind === 'once' ? undefined : 'critical';
    },
  );
  tool.annotations = {readOnlyHint: true};
  const config = configWithTools([tool]);

  const readOnlyResult = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'dynamic_schedule',
    args: {kind: 'once'},
    context: CONTEXT,
    deps: fixture.deps,
  });
  const mutatingResult = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'dynamic_schedule',
    args: {kind: 'cron'},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(approvalResolutions, 2);
  assert.equal(readOnlyResult.executionMetadata?.sideEffectRisk, 'read_only');
  assert.equal(mutatingResult.executionMetadata?.sideEffectRisk, 'mutating');
  assert.equal(fixture.approvals.length, 1);
  const approval = fixture.approvals[0];
  assert.ok(approval);
  assert.deepEqual({toolName: approval.toolName, args: approval.args, displayArgs: approval.displayArgs, level: approval.level, context: approval.context}, {
    toolName: 'dynamic_schedule',
    args: {kind: 'cron'},
    displayArgs: {kind: 'cron'},
    level: 'critical',
    context: CONTEXT,
  });
});

void test('dispatchTool resolves side-effect risk fail-safe across hints and approval overrides', async () => {
  const fixture = createFixture({action: 'approved'});
  const explicitRead = createTool('explicit_read', async () => ({ok: true}));
  explicitRead.annotations = {readOnlyHint: true};
  const conflictingApproval = createTool('conflicting_read', async () => ({ok: true}), 'normal');
  conflictingApproval.annotations = {readOnlyHint: true};
  const misleadingMutation = createTool('fetch_and_delete', async () => ({ok: true}));
  misleadingMutation.annotations = {readOnlyHint: false};
  const unknown = createTool('unknown_tool', async () => ({ok: true}));
  const config = configWithTools([explicitRead, conflictingApproval, misleadingMutation, unknown]);

  const readResult = await dispatchTool({
    agentName: 'workflow',
    config,
    toolName: explicitRead.name,
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });
  const overrideResult = await dispatchTool({
    agentName: 'workflow',
    config,
    toolName: explicitRead.name,
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
    approvalOverride: 'normal',
  });
  const conflictResult = await dispatchTool({
    agentName: 'workflow',
    config,
    toolName: conflictingApproval.name,
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
    approvalOverride: 'none',
  });
  const mutationResult = await dispatchTool({
    agentName: 'workflow',
    config,
    toolName: misleadingMutation.name,
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });
  const unknownResult = await dispatchTool({
    agentName: 'workflow',
    config,
    toolName: unknown.name,
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(readResult.executionMetadata?.sideEffectRisk, 'read_only');
  assert.equal(overrideResult.executionMetadata?.sideEffectRisk, 'mutating');
  assert.equal(conflictResult.executionMetadata?.sideEffectRisk, 'mutating');
  assert.equal(mutationResult.executionMetadata?.sideEffectRisk, 'mutating');
  assert.equal(unknownResult.executionMetadata?.sideEffectRisk, 'unknown');
});

void test('dispatchTool keeps exact input for authorization and redacts persisted audit data', async () => {
  const fixture = createFixture({action: 'approved'});
  const config = configWithTools([
    createTool(
      'sensitive_tool',
      async (input) => ({input, key: 'one-time-token'}),
      'normal',
      {input: ['payload.settings'], output: ['key', 'input.payload.settings']},
    ),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'sensitive_tool',
    args: {
      payload: {
        name: 'contact',
        settings: {url: 'https://hooks.example.com/secret'},
        secureJsonData: {password: 'secret'},
      },
    },
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, false);
  assert.doesNotMatch(result.content, /one-time-token/);
  assert.doesNotMatch(result.content, /https:\/\/hooks\.example\.com\/secret/);
  assert.deepEqual(parseContent(result.content), {
    input: {
      payload: {
        name: 'contact',
        settings: '[REDACTED]',
        secureJsonData: '[REDACTED]',
      },
    },
    key: '[REDACTED]',
  });
  assert.deepEqual(fixture.approvals[0]?.args, {
    payload: {
      name: 'contact',
      settings: {url: 'https://hooks.example.com/secret'},
      secureJsonData: {password: 'secret'},
    },
  });
  assert.deepEqual(fixture.approvals[0]?.displayArgs, {
    payload: {
      name: 'contact',
      settings: '[REDACTED]',
      secureJsonData: '[REDACTED]',
    },
  });
  assert.equal(
    fixture.records[0]?.params,
    '{"payload":{"name":"contact","settings":"[REDACTED]","secureJsonData":"[REDACTED]"}}',
  );
  assert.equal(
    fixture.records[0]?.response,
    '{"input":{"payload":{"name":"contact","settings":"[REDACTED]","secureJsonData":"[REDACTED]"}},"key":"[REDACTED]"}',
  );
  const rawRequest = rawTracePayload(fixture, 0);
  const rawResponse = rawTracePayload(fixture, 1);
  assert.deepEqual(rawRequest.modelArgs, {
    payload: {
      name: 'contact',
      settings: {url: 'https://hooks.example.com/secret'},
      secureJsonData: {password: 'secret'},
    },
  });
  assert.deepEqual(rawResponse.rawResult, {
    input: rawRequest.modelArgs,
    key: 'one-time-token',
  });
  assert.equal(rawResponse.content, result.content);
});

void test('dispatchTool applies workflow args grants but still requires persisted authorization', async () => {
  const fixture = createFixture({action: 'denied'});
  let handledArgs: unknown = null;
  const config = configWithTools([
    createTool('protected_tool', async (input) => {
      handledArgs = input;
      return {ok: true, input};
    }, 'normal'),
  ], [{
    name: 'protected_tool',
    approval: 'none',
    lockedArgs: {repository: 'platform/sprout', pullRequestNumber: 42},
  }]);

  const result = await dispatchTool({
    agentName: 'workflow-publisher',
    config,
    toolName: 'protected_tool',
    args: {body: 'review finding'},
    context: {
      ...CONTEXT,
      workflowRun: {id: 'wf-1', workflowName: 'review-work-item-change'},
    },
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'failure');
  assert.equal(handledArgs, null);
  assert.deepEqual(fixture.approvals, []);
  assert.equal(fixture.records[0]?.workflowRunId, 'wf-1');
  assert.equal(fixture.records[0]?.params, '{"body":"review finding","repository":"platform/sprout","pullRequestNumber":42}');
  assert.deepEqual(rawTracePayload(fixture, 0), {
    agentName: 'workflow-publisher',
    toolName: 'protected_tool',
    actionInstanceId: null,
    modelArgs: {body: 'review finding'},
    effectiveArgs: {
      body: 'review finding',
      repository: 'platform/sprout',
      pullRequestNumber: 42,
    },
  });
});

void test('dispatchTool enforces an explicit module approval-bypass denial for approval-protected tools', async () => {
  const fixture = createFixture();
  const modules = createModulePolicyFixture({
    'sprout/modules': {
      defaults: [{
        id: 'mcp-tools',
        kind: 'tool',
        permissions: {
          approvals: {
            allowApprovalBypass: false,
          },
        },
      }],
    },
  });
  fixture.deps.modules = modules;
  let handled = false;
  const config = configWithTools([{
    ...createTool('protected_tool', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
    module: {moduleId: 'mcp-tools', kind: 'tool', capability: 'protected_tool'},
  }], [{
    name: 'protected_tool',
    approval: 'none',
    lockedArgs: {},
  }]);

  const result = await dispatchTool({
    agentName: 'workflow-effectiveness-analyst',
    config,
    toolName: 'protected_tool',
    args: {},
    context: {
      ...CONTEXT,
      workflowRun: {id: 'wf-analysis-1', workflowName: 'analyze-workflow-runs'},
    },
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'unavailable');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {
    error: 'Approval bypass is not allowed for module "mcp-tools".',
  });
  assert.equal(fixture.metrics[0]?.errorType, 'ModuleAccessDenied:approval_denied');
});

for (const rootWorkflowSource of ['catalog-v1', 'dynamic-v1'] as const) void test(
  `dispatchTool accepts read-only ${rootWorkflowSource} grants with a durable runtime budget`,
  async () => {
  const fixture = createFixture();
  fixture.deps.runtimeToolBudget = {
    async reserve() {
      return {reservationId: 'tool-budget-1'};
    },
    async settle() {},
    async chargeUnknown() {},
  };
  const modules = createModulePolicyFixture({});
  fixture.deps.modules = modules;
  let handled = 0;
  const tool: McpToolDefinition = {
    ...createTool('protected_tool', async () => {
      handled += 1;
      return {ok: true};
    }, 'normal'),
    module: {moduleId: 'mcp-tools', kind: 'tool', capability: 'protected_tool'},
    annotations: {readOnlyHint: true},
  };
  const config = configWithTools([tool], [{
    name: 'protected_tool',
    approval: 'none',
    lockedArgs: {},
  }]);

  const result = await dispatchTool({
    agentName: 'workflow-effectiveness-analyst',
    config,
    toolName: 'protected_tool',
    args: {},
    context: {
      ...CONTEXT,
      workflowRun: {
        id: `wf-analysis-${rootWorkflowSource}`,
        workflowName: 'analyze-workflow-runs',
        rootWorkflowSource,
      },
    },
    deps: fixture.deps,
  });

  assert.equal(result.isError, false);
  assert.equal(result.status, 'success');
  assert.deepEqual(parseContent(result.content), {ok: true});
  assert.equal(handled, 1);
  assert.deepEqual(fixture.approvals, []);
  },
);

void test('dispatchTool rejects a non-read-only dynamic runtime tool outside actionSet', async () => {
  const fixture = createFixture();
  fixture.deps.runtimeToolBudget = {
    async reserve() {
      return {reservationId: 'tool-budget-1'};
    },
    async settle() {},
    async chargeUnknown() {},
  };
  let handled = 0;
  const tool = createTool('mutating_tool', async () => {
    handled += 1;
    return {ok: true};
  }, 'normal');

  await assert.rejects(
    dispatchTool({
      agentName: 'workflow-effectiveness-analyst',
      config: configWithTools([{...tool, annotations: {readOnlyHint: false}}]),
      toolName: tool.name,
      args: {},
      context: {
        ...CONTEXT,
        workflowRun: {
          id: 'wf-analysis-dynamic-v1',
          workflowName: 'dynamic-analysis',
          rootWorkflowSource: 'dynamic-v1',
        },
      },
      deps: fixture.deps,
    }),
    /Durable workflow tool "mutating_tool" is not explicitly read-only; mutations require actionSet\./,
  );
  assert.equal(handled, 0);
});

void test('dispatchTool admits the exact workflow-local send_message mutation with DSL membership', async () => {
  const fixture = createFixture();
  fixture.deps.runtimeToolBudget = {
    async reserve() {
      return {reservationId: 'tool-budget-communication'};
    },
    async settle() {},
    async chargeUnknown() {},
  };
  let handled = 0;
  const tool = {
    ...createTool('send_message', async () => {
      handled += 1;
      return {ok: true};
    }),
    annotations: {readOnlyHint: false},
  };
  const result = await dispatchTool({
    agentName: 'debater',
    config: configWithTools([tool], [{
      name: 'send_message',
      approval: 'none',
      lockedArgs: {},
    }]),
    toolName: 'send_message',
    args: {room: 'debate', message: 'hello'},
    context: {
      ...CONTEXT,
      workflowRun: {
        id: 'wf-debate',
        workflowName: 'debate',
        nodeId: 'debater-step',
        rootWorkflowSource: 'catalog-v1',
        communication: {rooms: ['debate']},
      },
    },
    deps: fixture.deps,
  });

  assert.equal(result.isError, false);
  assert.equal(result.status, 'success');
  assert.equal(handled, 1);
  assert.deepEqual(fixture.approvals, []);
});

void test('dispatchTool prefers the workflow module team over user team resolution', async () => {
  const fixture = createFixture();
  fixture.deps.resolveTeamId = async () => 'current-user-team';
  const modules = createModulePolicyFixture({
    'sprout/modules': {
      teams: {
        'workflow-team': [{
          id: 'mcp-tools',
          kind: 'tool',
          permissions: {
            approvals: {
              allowApprovalBypass: false,
            },
          },
        }],
      },
    },
  });
  fixture.deps.modules = modules;
  let handled = false;
  const config = configWithTools([{
    ...createTool('protected_tool', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
    module: {moduleId: 'mcp-tools', kind: 'tool', capability: 'protected_tool'},
  }]);
  const context: McpToolContext = {
    ...CONTEXT,
    teamId: 'workflow-team',
    workflowRun: {id: 'wf-authoritative-team', workflowName: 'implement-repository-work-item'},
  };

  const result = await dispatchTool({
    agentName: 'workflow',
    config,
    toolName: 'protected_tool',
    args: {},
    context,
    deps: fixture.deps,
    approvalOverride: 'none',
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'unavailable');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {
    error: 'Approval bypass is not allowed for module "mcp-tools".',
  });
});

void test('dispatchTool persists workflowRunId for workflow tool calls without parent agent run', async () => {
  const fixture = createFixture();
  const config = configWithTools([
    createTool('workflow_tool', async () => ({ok: true})),
  ]);

  const result = await dispatchTool({
    agentName: 'workflow',
    config,
    toolName: 'workflow_tool',
    args: {id: 1},
    context: {
      agentName: 'workflow',
      workflowRun: {id: 'nested-wf-run', rootWorkflowRunId: 'persisted-wf-run', workflowName: 'audit-flow'},
    },
    deps: fixture.deps,
  });

  assert.equal(result.status, 'success');
  assert.equal(fixture.records[0]?.runId, null);
  assert.equal(fixture.records[0]?.workflowRunId, 'persisted-wf-run');
  assert.equal(fixture.rawTraceEvents[0]?.runId, null);
  assert.equal(fixture.rawTraceEvents[0]?.workflowRunId, 'persisted-wf-run');
  assert.equal(fixture.rawTraceEvents[1]?.workflowRunId, 'persisted-wf-run');
});

void test('dispatchTool rejects workflow grant calls that override locked args', async () => {
  const fixture = createFixture();
  let handled = false;
  const config = configWithTools([
    createTool('protected_tool', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
  ], [{
    name: 'protected_tool',
    approval: 'none',
    lockedArgs: {repository: 'platform/sprout', pullRequestNumber: 42},
  }]);

  const result = await dispatchTool({
    agentName: 'workflow-publisher',
    config,
    toolName: 'protected_tool',
    args: {repository: 'evil/repo', pullRequestNumber: 42},
    context: {
      ...CONTEXT,
      workflowRun: {id: 'wf-1', workflowName: 'review-work-item-change'},
    },
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'failure');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {error: 'Tool call violates workflow locked arg "repository".'});
  assert.deepEqual(fixture.approvals, []);
  assert.equal(fixture.metrics[0]?.errorType, 'WorkflowToolGrantViolation');
});

void test('dispatchTool rejects workflow grant calls that pass forbidden args', async () => {
  const fixture = createFixture();
  let handled = false;
  const config = configWithTools([
    createTool('delegate_run', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
  ], [{
    name: 'delegate_run',
    approval: 'none',
    lockedArgs: {agent: '@sprout/scm/code-researcher'},
    forbiddenArgs: {repository: 'platform/sprout'},
  }]);

  const result = await dispatchTool({
    agentName: 'task-context-collector',
    config,
    toolName: 'delegate_run',
    args: {agent: '@sprout/scm/code-researcher', repository: 'https://gitlab.example/platform/sprout.git', prompt: 'inspect target repo'},
    context: {
      ...CONTEXT,
      workflowRun: {id: 'wf-1', workflowName: 'implement-jira-work-item'},
    },
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'failure');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {error: 'Tool call violates workflow forbidden arg "repository".'});
  assert.deepEqual(fixture.approvals, []);
  assert.equal(fixture.metrics[0]?.errorType, 'WorkflowToolGrantViolation');
});

void test('dispatchTool rejects calls that violate configured arg policies', async () => {
  const fixture = createFixture({action: 'approved'});
  let handled = false;
  const config = configWithTools([
    createTool('delegate_run', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
  ], undefined, [{
    name: 'delegate_run',
    args: {
      agent: {const: '@sprout/scm/code-researcher'},
      repository: {notRegex: '^platform/sprout$'},
    },
  }]);

  const result = await dispatchTool({
    agentName: 'task-context-collector',
    config,
    toolName: 'delegate_run',
    args: {
      agent: '@sprout/scm/code-researcher',
      repository: 'https://gitlab.example/platform/sprout.git',
      prompt: 'inspect target repo',
    },
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'failure');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {error: 'Tool call violates configured arg policy for "repository".'});
  assert.deepEqual(fixture.approvals, []);
  assert.equal(fixture.metrics[0]?.errorType, 'ToolArgPolicyViolation');
});

void test('dispatchTool applies repository arg policies to GitLab web URLs', async () => {
  const fixture = createFixture({action: 'approved'});
  let handled = false;
  const config = configWithTools([
    createTool('delegate_run', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
  ], undefined, [{
    name: 'delegate_run',
    args: {
      repository: {notRegex: '^platform/sprout$'},
    },
  }]);

  const result = await dispatchTool({
    agentName: 'task-context-collector',
    config,
    toolName: 'delegate_run',
    args: {
      agent: '@sprout/scm/code-researcher',
      repository: 'https://gitlab.example/platform/sprout/-/merge_requests/42',
      prompt: 'inspect target repo',
    },
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'failure');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {error: 'Tool call violates configured arg policy for "repository".'});
  assert.deepEqual(fixture.approvals, []);
  assert.equal(fixture.metrics[0]?.errorType, 'ToolArgPolicyViolation');
});

void test('dispatchTool resolves identity placeholders in an arg policy', async () => {
  const fixture = createFixture({action: 'approved'});
  let handled = false;
  const config = configWithTools([
    createTool('memory_search', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
  ], undefined, [{
    name: 'memory_search',
    args: {'filter.userId': {const: '${userId}', required: true}},
  }]);

  const allowed = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'memory_search',
    args: {query: 'x', filter: {userId: 'U1'}},
    context: CONTEXT,
    deps: fixture.deps,
  });
  assert.equal(handled, true);
  assert.equal(allowed.isError, false);

  const denied = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'memory_search',
    args: {query: 'x', filter: {userId: 'U-someone-else'}},
    context: CONTEXT,
    deps: fixture.deps,
  });
  assert.equal(denied.isError, true);
  assert.deepEqual(
    parseContent(denied.content),
    {error: 'Tool call violates configured arg policy for "filter.userId".'},
  );
});

void test('dispatchTool fails an arg policy closed when a placeholder is unresolvable', async () => {
  const fixture = createFixture({action: 'approved'});
  const config = configWithTools([
    createTool('memory_search', async () => ({ok: true}), 'normal'),
  ], undefined, [{
    name: 'memory_search',
    args: {'filter.sessionId': {const: '${sessionId}'}},
  }]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'memory_search',
    args: {filter: {sessionId: 'S1'}},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.deepEqual(
    parseContent(result.content),
    {error: 'Tool call arg policy for "filter.sessionId" cannot be resolved.'},
  );
});

void test('dispatchTool requires a present argument when a rule declares it required', async () => {
  const fixture = createFixture({action: 'approved'});
  const config = configWithTools([
    createTool('memory_search', async () => ({ok: true}), 'normal'),
  ], undefined, [{
    name: 'memory_search',
    args: {'filter.teamId': {notRegex: '^other$', required: true}},
  }]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'memory_search',
    args: {query: 'x'},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.deepEqual(
    parseContent(result.content),
    {error: 'Tool call is missing the required argument "filter.teamId".'},
  );
});

void test('dispatchTool strips host-forbidden arguments before dispatch', async () => {
  const fixture = createFixture({action: 'approved'});
  const handledArgs: unknown[] = [];
  const config = configWithTools([
    createTool('list_commits', async (args) => {
      handledArgs.push(args);
      return {ok: true};
    }, 'normal'),
  ], undefined, [{
    name: 'list_commits',
    args: {
      since: {forbidden: true},
      'filters.author': {forbidden: true},
    },
  }]);

  const allowed = await dispatchTool({
    agentName: 'commit-reader',
    config,
    toolName: 'list_commits',
    args: {repository: 'platform/sprout'},
    context: CONTEXT,
    deps: fixture.deps,
  });
  assert.equal(allowed.isError, false);
  assert.deepEqual(handledArgs, [{repository: 'platform/sprout'}]);

  for (const args of [
    {repository: 'platform/sprout', since: ''},
    {repository: 'platform/sprout', filters: {author: 'alice'}},
    {repository: 'platform/sprout', since: 'yesterday', filters: {author: 'alice'}},
  ]) {
    const sanitized = await dispatchTool({
      agentName: 'commit-reader',
      config,
      toolName: 'list_commits',
      args,
      context: CONTEXT,
      deps: fixture.deps,
    });
    assert.equal(sanitized.isError, false);
  }
  assert.deepEqual(handledArgs, [
    {repository: 'platform/sprout'},
    {repository: 'platform/sprout'},
    {repository: 'platform/sprout'},
    {repository: 'platform/sprout'},
  ]);
});

void test('dispatchTool applies arg policies to workflow-granted effective arguments', async () => {
  const fixture = createFixture();
  fixture.deps.runtimeToolBudget = {
    async reserve() {
      return {reservationId: 'tool-budget-policy-grant'};
    },
    async settle() {},
    async chargeUnknown() {},
  };
  let handledArgs: unknown = null;
  const tool = {
    ...createTool('scoped_search', async (args) => {
      handledArgs = args;
      return {ok: true};
    }),
    annotations: {readOnlyHint: true},
  };
  const config = configWithTools([tool], [{
    name: 'scoped_search',
    approval: 'none',
    lockedArgs: {repository: 'platform/sprout'},
  }], [{
    name: 'scoped_search',
    args: {
      repository: {const: 'platform/sprout', required: true},
      since: {forbidden: true},
    },
  }]);

  const result = await dispatchTool({
    agentName: 'workflow-searcher',
    config,
    toolName: 'scoped_search',
    args: {query: 'workflow engine', since: 'yesterday'},
    context: {
      ...CONTEXT,
      workflowRun: {
        id: 'wf-policy-grant',
        workflowName: 'search-repository',
        rootWorkflowSource: 'dynamic-v1',
      },
    },
    deps: fixture.deps,
  });

  assert.equal(result.isError, false);
  assert.deepEqual(handledArgs, {
    query: 'workflow engine',
    repository: 'platform/sprout',
  });
  assert.deepEqual(rawTracePayload(fixture, 0).effectiveArgs, handledArgs);
});

void test('dispatchTool fails closed when an arg policy removes a workflow locked argument', async () => {
  const fixture = createFixture();
  let handled = false;
  const config = configWithTools([
    createTool('scoped_search', async () => {
      handled = true;
      return {ok: true};
    }),
  ], [{
    name: 'scoped_search',
    approval: 'none',
    lockedArgs: {repository: 'platform/sprout'},
  }], [{
    name: 'scoped_search',
    args: {repository: {forbidden: true}},
  }]);

  const result = await dispatchTool({
    agentName: 'workflow-searcher',
    config,
    toolName: 'scoped_search',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {
    error: 'Tool arg policy conflicts with workflow locked arg "repository".',
  });
  assert.equal(fixture.metrics[0]?.errorType, 'ToolArgPolicyViolation');
});

void test('dispatchTool rejects unsafe arg policy paths at runtime', async () => {
  for (const path of [
    '__proto__',
    'filter.__proto__.value',
    'constructor',
    'filter.constructor.value',
    'prototype',
    'filter.prototype.value',
  ]) {
    const fixture = createFixture();
    let handled = false;
    const config = configWithTools([
      createTool('safe_search', async () => {
        handled = true;
        return {ok: true};
      }),
    ], undefined, [{
      name: 'safe_search',
      args: {[path]: {forbidden: true}},
    }]);

    const result = await dispatchTool({
      agentName: 'safe-searcher',
      config,
      toolName: 'safe_search',
      args: {filter: {value: 'x'}},
      context: CONTEXT,
      deps: fixture.deps,
    });

    assert.equal(result.isError, true);
    assert.equal(handled, false);
    assert.deepEqual(parseContent(result.content), {
      error: `Tool call arg policy path "${path}" is unsafe.`,
    });
    assert.equal(fixture.metrics[0]?.errorType, 'ToolArgPolicyViolation');
  }
});

void test('dispatchTool requires every element of an array argument to satisfy the rule', async () => {
  const fixture = createFixture({action: 'approved'});
  let handled = false;
  const config = configWithTools([
    createTool('memory_search', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
  ], undefined, [{
    name: 'memory_search',
    args: {entities: {regex: '^(Note|Person)$', required: true}},
  }]);

  const allowed = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'memory_search',
    args: {entities: ['Note', 'Person']},
    context: CONTEXT,
    deps: fixture.deps,
  });
  assert.equal(handled, true);
  assert.equal(allowed.isError, false);

  const denied = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'memory_search',
    args: {entities: ['Note', 'Ticket']},
    context: CONTEXT,
    deps: fixture.deps,
  });
  assert.equal(denied.isError, true);
  assert.deepEqual(
    parseContent(denied.content),
    {error: 'Tool call violates configured arg policy for "entities".'},
  );
});

void test('dispatchTool treats a missing nested path as an absent argument', async () => {
  const fixture = createFixture({action: 'approved'});
  const config = configWithTools([
    createTool('memory_search', async () => ({ok: true}), 'normal'),
  ], undefined, [{
    name: 'memory_search',
    args: {'filter.projectId': {const: 1}},
  }]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'memory_search',
    args: {query: 'x'},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.deepEqual(
    parseContent(result.content),
    {error: 'Tool call violates configured arg policy for "filter.projectId".'},
  );
});

void test('dispatchTool rejects approval bypass grants without a trusted workflow run', async () => {
  const fixture = createFixture();
  let handled = false;
  const config = configWithTools([
    createTool('protected_tool', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
  ], [{
    name: 'protected_tool',
    approval: 'none',
    lockedArgs: {repository: 'platform/sprout'},
  }]);

  const result = await dispatchTool({
    agentName: 'workflow-publisher',
    config,
    toolName: 'protected_tool',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'failure');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {
    error: 'Workflow tool approval bypass requires durable runtime admission and a runtime budget.',
  });
  assert.deepEqual(fixture.approvals, []);
  assert.equal(fixture.metrics[0]?.errorType, 'WorkflowToolGrantViolation');
});

void test('dispatchTool stops approval-protected tools when approval is denied', async () => {
  const fixture = createFixture({action: 'denied'});
  let handled = false;
  const config = configWithTools([
    createTool('protected_tool', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'protected_tool',
    args: {danger: true},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.denied, true);
  assert.equal(result.status, 'denied');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {
    error: 'Пользователь отклонил выполнение инструмента.',
    denied: true,
    approvalOutcome: 'approval_rejected',
  });
  assert.equal(fixture.metrics[0]?.status, 'denied');
  assert.equal(fixture.records[0]?.status, 'denied');
});

void test('dispatchTool treats commented approvals as denial with the user comment', async () => {
  const fixture = createFixture({action: 'commented', comment: 'use the staging branch'});
  let handled = false;
  const config = configWithTools([
    createTool('protected_tool', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'protected_tool',
    args: {danger: true},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.isError, true);
  assert.equal(result.denied, true);
  assert.equal(result.status, 'commented');
  assert.equal(handled, false);
  assert.deepEqual(parseContent(result.content), {
    error: 'Пользователь отклонил выполнение и оставил комментарий: use the staging branch',
    userComment: 'use the staging branch',
    denied: true,
    approvalOutcome: 'commented',
  });
  assert.equal(fixture.metrics[0]?.status, 'commented');
  assert.equal(fixture.records[0]?.status, 'commented');
});

void test('dispatchTool bounds generated approval responses before model delivery and persistence', async () => {
  const privateComment = 'private-approval-comment'.repeat(250);
  const fixture = createFixture({action: 'commented', comment: privateComment});
  fixture.deps.toolResultMaxBytes = 4_096;
  let handled = false;
  const config = configWithTools([
    createTool('protected_tool', async () => {
      handled = true;
      return {ok: true};
    }, 'normal'),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'protected_tool',
    args: {danger: true},
    context: CONTEXT,
    deps: fixture.deps,
  });

  const payload = parseContent(result.content) as Record<string, unknown>;
  assert.equal(result.isError, true);
  assert.equal(result.denied, true);
  assert.equal(result.status, 'commented');
  assert.equal(handled, false);
  assert.equal(payload.code, 'tool_result_too_large');
  assert.equal(payload.operationCompleted, false);
  assert.doesNotMatch(result.content, /private-approval-comment/u);
  assert.equal(fixture.metrics[0]?.errorType, 'ToolResultTooLarge');
  assert.equal(fixture.records[0]?.errorType, 'ToolResultTooLarge');
  assert.equal(fixture.records[0]?.response, result.content);
});

void test('dispatchTool persists tracked direct calls when logging is disabled', async () => {
  const fixture = createFixture();
  fixture.deps.callLog.logToolCalls = false;
  const config = configWithTools([
    createTool('quiet_tool', async () => ({ok: true})),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'quiet_tool',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'success');
  assert.equal(fixture.metrics.length, 1);
  assert.equal(fixture.records.length, 1);
  assert.equal(fixture.records[0]?.runId, 42);
  assert.equal(fixture.records[0]?.params, '{}');
  assert.equal(fixture.records[0]?.response, '{"ok":true}');
});

void test('dispatchTool awaits required persistence before returning', async () => {
  const fixture = createFixture();
  fixture.deps.callLog.logToolCalls = false;
  let persisted = false;
  fixture.deps.callLog.service = {
    async record() {
      await new Promise<void>((resolve) => setImmediate(resolve));
      persisted = true;
    },
  } as unknown as ToolCallLogService;

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([createTool('audited_tool', async () => ({ok: true}))]),
    toolName: 'audited_tool',
    args: {},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'success');
  assert.equal(persisted, true);
});

void test('dispatchTool persists tracked failures when logging is disabled', async () => {
  const fixture = createFixture();
  fixture.deps.callLog.logToolCalls = false;

  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([createTool('audited_failure', async () => {
      throw new DispatchTestError('token=private-provider-secret no such column');
    })]),
    toolName: 'audited_failure',
    args: {secret: 'private-input'},
    context: CONTEXT,
    deps: fixture.deps,
  });

  assert.equal(result.status, 'failure');
  assert.equal(fixture.records.length, 1);
  assert.equal(fixture.records[0]?.params, '{"secret":"[REDACTED]"}');
  assert.match(fixture.records[0]?.response ?? '', /private-provider-secret/u);
  assert.equal(fixture.records[0]?.failure?.errorCode, 'DispatchTestError');
  assert.equal(fixture.records[0]?.failure?.errorMessage, 'token=[REDACTED] no such column');
  assert.ok(fixture.records[0]?.failure?.errorAt instanceof Date);
});

void test('dispatchTool skips untracked persistence when logToolCalls is disabled', async () => {
  const fixture = createFixture();
  fixture.deps.callLog.logToolCalls = false;
  const config = configWithTools([
    createTool('quiet_tool', async () => ({ok: true})),
  ]);

  const result = await dispatchTool({
    agentName: 'assistant',
    config,
    toolName: 'quiet_tool',
    args: {},
    context: {...CONTEXT, parentRunId: null},
    deps: fixture.deps,
  });

  assert.equal(result.status, 'success');
  assert.equal(fixture.metrics.length, 1);
  assert.equal(fixture.records.length, 0);
  assert.equal(fixture.rawTraceEvents.length, 0);
});

void test('dispatchTool persists workflow-linked calls when logToolCalls is disabled', async () => {
  const fixture = createFixture();
  fixture.deps.callLog.logToolCalls = false;
  const config = configWithTools([
    createTool('workflow_tool', async () => ({ok: true})),
  ]);

  const result = await dispatchTool({
    agentName: 'workflow',
    config,
    toolName: 'workflow_tool',
    args: {id: 1},
    context: {
      agentName: 'workflow',
      workflowRun: {id: 'wf-trace-required', workflowName: 'improve-workflow'},
    },
    deps: fixture.deps,
  });

  assert.equal(result.status, 'success');
  assert.equal(fixture.records.length, 1);
  assert.equal(fixture.records[0]?.workflowRunId, 'wf-trace-required');
  assert.equal(fixture.records[0]?.params, '{"id":1}');
  assert.equal(fixture.records[0]?.response, '{"ok":true}');
});

void test('dispatchTool preserves response payloads when tool metadata has no retention policy', async () => {
  const fixture = createFixture();
  fixture.deps.callLog.logToolCalls = false;
  const tool = createTool('sensitive_read_tool', async () => ({entries: [{message: 'private log line'}]}));

  const result = await dispatchTool({
    agentName: 'diagnostics-master',
    config: configWithTools([tool]),
    toolName: 'sensitive_read_tool',
    args: {},
    context: {...CONTEXT, agentName: 'diagnostics-master'},
    deps: fixture.deps,
  });

  assert.equal(result.status, 'success');
  assert.deepEqual(parseContent(result.content), {entries: [{message: 'private log line'}]});
  assert.equal(fixture.records.length, 1);
  assert.equal(fixture.records[0]?.response, result.content);
});

void test('dispatchTool persists redacted failures for workflow-linked records', async () => {
  const fixture = createFixture();
  fixture.deps.callLog.logToolCalls = false;
  const privateId = 'MEMORY-ID-SENTINEL-DO-NOT-LOG';
  const privateError = 'MEMORY-ERROR-SENTINEL-DO-NOT-LOG';
  const tool = createTool('sensitive_failure_tool', async () => {
    throw new DispatchTestError(privateError);
  });
  tool.redaction = {input: ['id']};

  const result = await dispatchTool({
    agentName: 'diagnostics-master',
    config: configWithTools([tool]),
    toolName: 'sensitive_failure_tool',
    args: {id: privateId},
    context: {
      agentName: 'diagnostics-master',
      workflowRun: {id: 'wf-sensitive', workflowName: 'diagnose'},
    },
    deps: fixture.deps,
  });

  assert.equal(result.status, 'failure');
  assert.match(result.content, new RegExp(privateError, 'u'));
  assert.equal(fixture.records.length, 1);
  assert.equal(fixture.records[0]?.workflowRunId, 'wf-sensitive');
  assert.match(fixture.records[0]?.response ?? '', new RegExp(privateError, 'u'));
  assert.equal(fixture.metrics[0]?.errorType, 'DispatchTestError');
  assert.equal(fixture.records[0]?.errorType, 'DispatchTestError');
  assert.equal(fixture.records[0]?.failure?.errorCode, 'DispatchTestError');
  assert.equal(fixture.records[0]?.failure?.errorMessage, privateError);
  assert.ok(fixture.records[0]?.failure?.errorAt instanceof Date);
  assert.ok(fixture.logs.some((message) => message.includes('id="[REDACTED]"')));
  assert.ok(fixture.logs.some((message) => message.includes(`Tool sensitive_failure_tool → error: ${privateError}`)));
  assert.doesNotMatch(fixture.logs.join('\n'), new RegExp(privateId, 'u'));
});

class DispatchTestError extends Error {
  override name = 'DispatchTestError';
}

function createTool(
  name: string,
  handler: McpToolDefinition['handler'],
  approval?: McpToolDefinition['approval'],
  redaction?: McpToolDefinition['redaction'],
): McpToolDefinition {
  return {
    name,
    description: name,
    parameters: z.object({}),
    approval,
    redaction,
    handler,
  };
}

function configWithTools(
  tools: McpToolDefinition[],
  toolGrants?: readonly McpToolGrant[],
  toolPolicies?: readonly McpToolPolicy[],
): McpAgentConfig {
  return {
    tools,
    mode: 'direct',
    ...(toolGrants ? {toolGrants} : {}),
    ...(toolPolicies ? {toolPolicies} : {}),
  };
}

function createFixture(
  decision: ApprovalDecision = {action: 'approved'},
  approvalPolicy: ApprovalPolicyConfig = {
    mode: 'approvals_for_all',
    allowedModes: ['full_auto', 'critical_only', 'approvals_for_all'],
    minimumNoApprovalLevel: 'normal',
  },
): DispatchFixture {
  const metrics: ToolCallMetric[] = [];
  const workflowMetrics: DispatchFixture['workflowMetrics'] = [];
  const records: ToolCallLogRecord[] = [];
  const approvals: ApprovalCall[] = [];
  const logs: string[] = [];
  const rawTraceEvents: LlmRawTraceAppendInput[] = [];
  const logger = {
    log(message: string) { logs.push(message); },
    warn(message: string) { logs.push(message); },
  } as unknown as Logger;
  const approvalService = {
    async requestApproval(params: ApprovalCall) {
      approvals.push(params);
      return requiresApprovalForAction(params.policy ?? approvalPolicy, params.level).requiresApproval
        ? decision
        : {action: 'approved'};
    },
  } as unknown as McpApprovalService;
  const metricService = {
    recordToolCall(metric: ToolCallMetric) {
      metrics.push(metric);
    },
    recordWorkflowOperational(
      name: string,
      workflowName: string | null | undefined,
      attributes: Record<string, string>,
      value = 1,
      options: {workflowSource?: string | null} = {},
    ) {
      workflowMetrics.push({name, workflowName, attributes, value, workflowSource: options.workflowSource});
    },
  } as unknown as AgentMetricsService;
  const callLogService = {
    async record(record: ToolCallLogRecord) {
      records.push(record);
    },
  } as unknown as ToolCallLogService;
  const rawTraceEventService = {
    async append(event: LlmRawTraceAppendInput) {
      rawTraceEvents.push(event);
      return {};
    },
  } as unknown as LlmRawTraceEventService;
  return {
    deps: {
      logger,
      approvalService,
      approvalPolicy,
      modules: new TeamModulePolicyService(),
      rawTraceEvents: rawTraceEventService,
      metrics: metricService,
      resolveTeamId: async () => 'team-a',
      toolResultMaxBytes: 65_536,
      callLog: {
        logToolCalls: true,
        maxBytes: 65_536,
        service: callLogService,
      },
    },
    metrics,
    workflowMetrics,
    records,
    approvals,
    logs,
    rawTraceEvents,
  };
}

function parseContent(content: string): unknown {
  return JSON.parse(content) as unknown;
}

function rawTracePayload(fixture: DispatchFixture, index: number): Record<string, unknown> {
  const payload = fixture.rawTraceEvents[index]?.payload;
  assert.ok(payload !== null && typeof payload === 'object' && !Array.isArray(payload));
  return payload as Record<string, unknown>;
}

function dynamicPackageTool(
  resolve: () => ApprovalLevel | undefined,
  handler: McpToolDefinition['handler'],
): McpToolDefinition {
  const toolBinding = {
    packageName: '@sprout/test', packageVersion: '1.0.0', kind: 'tool' as const,
    id: 'dynamic_query', artifactDigest: `sha256:${'a'.repeat(64)}`,
    descriptorDigest: `sha256:${'b'.repeat(64)}`, handlerDigest: `sha256:${'c'.repeat(64)}`,
  };
  return {
    ...createTool(toolBinding.id, handler),
    effect: 'mutation', idempotent: false, approvalFloor: 'none', approval: resolve,
    surfaces: ['agent', 'workflow'],
    packageRuntime: {
      toolBinding, surfaces: ['agent', 'workflow'],
      mutation: {
        toolId: toolBinding.id, toolBinding, capabilityDigest: toolBinding.descriptorDigest,
        requiredApproval: 'none', requiredIntegrations: [],
      },
      parseInput: input => input, parseOutput: output => output,
    },
  };
}

for (const level of [undefined, 'normal', 'critical'] as const) {
  void test(`dispatchTool package dynamic ${level ?? 'none'} approval is enforced before handler`, async () => {
    const fixture = createFixture({action: 'approved'});
    let calls = 0;
    const tool = dynamicPackageTool(() => {
      assert.equal(userContext.userId(), CONTEXT.userId);
      assert.equal(userContext.get()?.boundIntegrationCredentials, fixture.deps.boundIntegrationCredentials);
      return level;
    }, async () => { calls++; return {ok: true}; });
    fixture.deps.boundIntegrationCredentials = new Map();
    const result = await dispatchTool({
      agentName: 'assistant', config: configWithTools([tool]), toolName: tool.name,
      args: {}, context: CONTEXT, deps: fixture.deps,
    });
    assert.equal(result.status, 'success');
    assert.equal(calls, 1);
    assert.deepEqual(fixture.approvals.map(call => call.level), level === undefined ? [] : [level]);
  });
}

void test('dispatchTool package resolver escalation after approval never calls handler', async () => {
  const fixture = createFixture({action: 'approved'});
  let resolutions = 0;
  let calls = 0;
  const tool = dynamicPackageTool(() => ++resolutions === 1 ? undefined : 'normal', async () => {
    calls++; return {ok: true};
  });
  const result = await dispatchTool({
    agentName: 'assistant', config: configWithTools([tool]), toolName: tool.name,
    args: {}, context: CONTEXT, deps: fixture.deps,
  });
  assert.equal(result.status, 'failure');
  assert.match(result.content, /approval changed before dispatch/);
  assert.equal(calls, 0);
  assert.deepEqual(fixture.approvals, []);
});

void test('dispatchTool inherited none grant preserves package resolver requirement for durable approval', async () => {
  const fixture = createFixture({action: 'approved'});
  let calls = 0;
  const tool = dynamicPackageTool(() => 'critical', async () => {
    calls++; return {ok: true};
  });
  const required: unknown[] = [];
  fixture.deps.runtimeToolBudget = {
    reserve: async () => ({reservationId: 'test-budget'}),
    settle: async () => {}, chargeUnknown: async () => {},
  };
  fixture.deps.packageMutationDispatcher = {
    dispatch: async input => { required.push(input.requiredApproval); return {ok: true}; },
  };
  const result = await dispatchTool({
    agentName: 'assistant',
    config: configWithTools([tool], [{name: tool.name, approval: 'none', lockedArgs: {}}]),
    toolName: tool.name, args: {},
    context: {...CONTEXT, workflowRun: {id: 'workflow-1', workflowName: 'test', rootWorkflowSource: 'catalog-v1'}},
    deps: fixture.deps,
  });
  assert.equal(result.status, 'success');
  assert.equal(calls, 0);
  assert.deepEqual(fixture.approvals, []);
  assert.deepEqual(required, ['critical']);
});
