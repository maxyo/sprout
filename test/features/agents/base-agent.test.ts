import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {test} from 'node:test';
import {z} from 'zod';
import {
  AGENT_RUN_COMPLETED_EVENT,
  AgentRunLifecycle,
  type AgentChatContext,
  type AgentLifecycleExecuteParams,
  type AgentProgressObserver,
  type AgentRunCompletedEvent,
} from '../../../src/features/agents/runtime/agent-run-lifecycle';
import type {BuildPromptOptions, PromptBuilder} from '../../../src/features/agents/prompts/prompts-builder.service';
import type {LlmRunContext, LlmRunResult} from '../../../src/features/agents/llm/contracts/executor.types';
import type {LlmExecutionEvent} from '../../../src/features/agents/llm/executors/cli/stream-events';
import type {AgentActionEventRecordInput} from '../../../src/features/agents/llm/actions/agent-action-event.service';
import {
  RunLifecycleService,
  type SessionRunStatus,
} from '../../../src/features/agents/llm/run-lifecycle.service';
import type {
  McpToolDefinition,
  McpWorkflowRunContext,
} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {AgentMetricsRecorder, LlmRequestMetric, LlmTokenUsageMetric, ToolCallMetric} from '../../../src/platform/metrics/agent-metrics.service';
import type {Issue, LlmCredentialSource, RunScopeSource, RunTokenUsage} from '../../../src/shared/contracts/app.types';
import type {LlmContinuationAccess} from '../../../src/features/agents/llm/sessions/llm-continuation.types';
import type {LlmRawTraceAppendInput} from '../../../src/features/agents/llm/raw-trace/llm-raw-trace.contracts';
import type {RunRepository} from '../../../src/platform/persistence/repositories/run.repository';
import {createAppConfig} from '../../helpers/config.helper';
import {snapshotMemoryFormationPolicy} from '../../../src/features/memory/formation/memory-formation-policy';
import {buildRunStageEnv, resolveDockerContext} from '../../../src/features/agents/llm/executors/runtime/docker';
import {OPEN_EGRESS_GRANT} from '../../../src/features/agents/llm/executors/runtime/egress/egress-backend';
import {createTestDockerRuntime} from '../../helpers/docker-runtime.helper';

const ENABLED_FORMATION_POLICY = snapshotMemoryFormationPolicy({
  read: true,
  write: true,
  formation: true,
  maxImportance: 1,
});

const IMPLICIT_CONTINUATION_ACCESS: LlmContinuationAccess = {
  provider: 'codex',
  model: 'test-model',
  runtimeMode: 'api',
  principalUserId: 'test-user',
  credentialOwnerUserId: 'test-user',
  teamId: null,
  credentialSource: 'personal',
  credentialFingerprint: `sha256:${'1'.repeat(64)}`,
  bindingDigest: null,
  compatibilityDigest: `sha256:${'2'.repeat(64)}`,
};

const SAMPLE_ISSUE: Issue = {
  key: 'ABC-10',
  summary: 'Implement scoped run support',
  status: 'In Progress',
  project: 'ABC',
  repository: 'group/repo',
  comments: [],
};

const PRIVATE_TOOL_DEFINITION: McpToolDefinition = {
  name: 'private_dynamic_tool',
  description: 'Private dynamic test tool.',
  parameters: z.unknown(),
  async handler(input: unknown): Promise<unknown> {
    return input;
  },
};

type ExecuteParams = {
  agentName: string;
  prompt: string;
  sessionId: string | null;
  signal?: AbortSignal;
  issueKey?: string;
  scopeId?: string;
  scopeSource?: RunScopeSource;
  provider?: string;
  llmCredentialOwnerUserId?: string;
  llmCredentialSource?: LlmCredentialSource;
  teamId?: string | null;
  chat?: AgentChatContext;
  mcpWorkflowRun?: McpWorkflowRunContext;
  mcpToolDefinitions?: readonly McpToolDefinition[];
  continuationBinding?: AgentLifecycleExecuteParams['continuationBinding'];
  continuationExpiryPolicy?: AgentLifecycleExecuteParams['continuationExpiryPolicy'];
  progress?: AgentProgressObserver;
};

type SessionContext = {
  agent: string;
  issueKey?: string;
  scopeId?: string;
  scopeSource?: RunScopeSource;
  provider?: string;
  llmCredentialOwnerUserId?: string;
  llmCredentialSource?: LlmCredentialSource;
};

function normalizeSessionContext(context: SessionContext): SessionContext {
  return {
    agent: context.agent,
    ...(typeof context.issueKey !== 'undefined' ? {issueKey: context.issueKey} : {}),
    ...(typeof context.scopeId !== 'undefined' ? {scopeId: context.scopeId} : {}),
    ...(typeof context.scopeSource !== 'undefined' ? {scopeSource: context.scopeSource} : {}),
    ...(typeof context.provider !== 'undefined' ? {provider: context.provider} : {}),
    ...(typeof context.llmCredentialOwnerUserId !== 'undefined'
      ? {llmCredentialOwnerUserId: context.llmCredentialOwnerUserId}
      : {}),
    ...(typeof context.llmCredentialSource !== 'undefined' ? {llmCredentialSource: context.llmCredentialSource} : {}),
  };
}

class FakeLlmExecutor {
  result: LlmRunResult = {
    output: 'ok',
    sessionId: null,
  };
  runError: Error | null = null;
  eventsToEmit: LlmExecutionEvent[] = [];
  calls: Array<{prompt: string; context: LlmRunContext}> = [];
  beforeRun?: () => void;

  async run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
    this.beforeRun?.();
    this.calls.push({prompt, context});
    for (const event of this.eventsToEmit) {
      context.onEvent?.(event);
    }
    if (this.runError) {
      throw this.runError;
    }
    return this.result;
  }
}

function createContinuationSnapshot(
  id: string,
  usage: NonNullable<LlmRunResult['continuationSnapshot']>['usage'] = 'interactive',
  digestCharacter = 'a',
): NonNullable<LlmRunResult['continuationSnapshot']> {
  return {
    id,
    stateDigest: `sha256:${digestCharacter.repeat(64)}`,
    usage,
    expiresAt: new Date(Date.now() + 60_000),
    access: {teamId: 'team-attested'},
  };
}

class FakePromptBuilder implements PromptBuilder {
  prompt = 'prompt';
  calls: Array<{issue: Issue; agentName: string; options?: BuildPromptOptions}> = [];

  load(): void {}

  wrapPrompt(prompt: string): string {
    return prompt;
  }

  async buildPrompt(issue: Issue, agentName: string, options?: BuildPromptOptions): Promise<string> {
    this.calls.push({issue, agentName, options});
    return this.prompt;
  }

  async buildConversationPrompt(): Promise<string> {
    return this.prompt;
  }
}

class FakeSessionService {
  findSessionResult: string | null = null;
  findSessionError: Error | null = null;
  startRunId: number | null = 1;
  finishResult = true;
  started: Array<{context: SessionContext; sessionId: string | null}> = [];
  remembered: Array<{context: SessionContext; sessionId: string | null}> = [];
  finished: Array<{
    runId: number | null;
    status: SessionRunStatus;
    sessionId: string | null;
    tokenUsage?: RunTokenUsage | null;
    response?: string | null;
  }> = [];

  async findSessionId(
    context: SessionContext,
  ): Promise<string | null> {
    void normalizeSessionContext(context);
    if (this.findSessionError) {
      throw this.findSessionError;
    }
    return this.findSessionResult;
  }

  async startRun(
    context: SessionContext,
    sessionId: string | null,
  ): Promise<number | null> {
    this.started.push({context: normalizeSessionContext(context), sessionId});
    return this.startRunId;
  }

  async finishRun(
    runId: number | null,
    status: SessionRunStatus,
    sessionId: string | null,
    tokenUsage?: RunTokenUsage | null,
    response?: string | null,
  ): Promise<boolean> {
    this.finished.push({
      runId,
      status,
      sessionId,
      tokenUsage,
      ...(typeof response !== 'undefined' ? {response} : {}),
    });
    return this.finishResult;
  }

  rememberSession(
    context: SessionContext,
    sessionId: string | null,
  ): void {
    this.remembered.push({context: normalizeSessionContext(context), sessionId});
  }
}

class FakeMetrics implements AgentMetricsRecorder {
  llmRequests: LlmRequestMetric[] = [];
  llmTokens: LlmTokenUsageMetric[] = [];
  toolCalls: ToolCallMetric[] = [];

  recordLlmRequest(metric: LlmRequestMetric): void {
    this.llmRequests.push(metric);
  }

  recordLlmTokenUsage(metric: LlmTokenUsageMetric): void {
    this.llmTokens.push(metric);
  }

  recordToolCall(metric: ToolCallMetric): void {
    this.toolCalls.push(metric);
  }

  recordWorkflowRun(): void {}
  recordWorkflowStep(): void {}
  recordTriggerDispatch(): void {}
  recordScheduleRun(): void {}
  recordChannelDelivery(): void {}
  recordRuntimeError(): void {}
}

class FakeActionEvents {
  records: AgentActionEventRecordInput[] = [];

  async recordLlmEvents(input: AgentActionEventRecordInput): Promise<void> {
    this.records.push(input);
  }
}

class FakeRawTraceEvents {
  records: LlmRawTraceAppendInput[] = [];
  beforeAppend?: () => void;
  appendError: Error | null = null;

  async append(input: LlmRawTraceAppendInput): Promise<void> {
    this.beforeAppend?.();
    if (this.appendError) throw this.appendError;
    this.records.push(input);
  }
}

class FakeEvents {
  emitted: Array<{event: string; payload: unknown}> = [];
  completionError: Error | null = null;
  beforeCompletion?: () => void;

  emit(event: string, payload: unknown): boolean {
    this.emitted.push({event, payload});
    return true;
  }

  async emitAsync(event: string, payload: unknown): Promise<unknown[]> {
    this.beforeCompletion?.();
    this.emitted.push({event, payload});
    if (this.completionError) throw this.completionError;
    return [];
  }
}

function createFixture(
  metrics: AgentMetricsRecorder | null = null,
  runLifecycle?: RunLifecycleService,
) {
  const llm = new FakeLlmExecutor();
  const promptBuilder = new FakePromptBuilder();
  const sessionService = new FakeSessionService();
  const actionEvents = new FakeActionEvents();
  const rawTraceEvents = new FakeRawTraceEvents();
  const events = new FakeEvents();
  const agent = new AgentRunLifecycle(
    llm as never,
    sessionService as never,
    (runLifecycle ?? sessionService) as never,
    events as never,
    metrics ?? new FakeMetrics(),
    actionEvents as never,
    rawTraceEvents as never,
  );
  return {
    agent,
    llm,
    promptBuilder,
    sessionService,
    actionEvents,
    rawTraceEvents,
    events,
  };
}

function createDurableRunLifecycle(
  repository: Partial<RunRepository>,
  completionOutbox: {serialize(event: AgentRunCompletedEvent): string} = {
    serialize: () => 'serialized-completion',
  },
): RunLifecycleService {
  return new RunLifecycleService(
    repository as RunRepository,
    createAppConfig({memoryEnabled: true, memoryFormationMode: 'auto'}),
    undefined,
    completionOutbox as never,
  );
}

function prepareAgentPrompt(
  agent: AgentRunLifecycle,
  promptBuilder: FakePromptBuilder,
  issue: Issue,
  agentName: string,
) {
  return agent.preparePrompt({
    agentName,
    issueKey: issue.key,
    scopeId: issue.scope?.id,
    scopeSource: issue.scope?.source,
    implicitContinuationAccess: IMPLICIT_CONTINUATION_ACCESS,
    buildPrompt: (options) => promptBuilder.buildPrompt(issue, agentName, options),
  });
}

function executeAgentPrompt(
  agent: AgentRunLifecycle,
  params: ExecuteParams,
) {
  return agent.executePrompt({...params, mode: 'agent'} satisfies AgentLifecycleExecuteParams);
}

void test('AgentRunLifecycle resolves run scope from explicit scope id and falls back to jira scope', () => {
  const {agent} = createFixture();

  assert.deepEqual(agent.resolveRunScope('ABC-10', ' slack:C123:1731000000.111 '), {
    scopeId: 'slack:C123:1731000000.111',
    scopeSource: 'slack',
  });
  assert.deepEqual(agent.resolveRunScope('ABC-10', 'mcp:thread:abc'), {
    scopeId: 'mcp:thread:abc',
    scopeSource: 'mcp',
  });
  assert.deepEqual(agent.resolveRunScope('ABC-10', 'manual-run-id'), {
    scopeId: 'manual-run-id',
    scopeSource: 'manual',
  });
  assert.deepEqual(agent.resolveRunScope('ABC-10', 'slack:D1234567890:1731000000.111'), {
    scopeId: 'slack:D1234567890:1731000000.111',
    scopeSource: 'slack',
  });
  assert.deepEqual(agent.resolveRunScope('ABC-10', 'slack:dm:U123456:1731000000.111'), {
    scopeId: 'slack:dm:U123456:1731000000.111',
    scopeSource: 'slack',
  });
  assert.deepEqual(agent.resolveRunScope('ABC-10', undefined, 'slack'), {
    scopeId: 'jira:ABC-10',
    scopeSource: 'jira',
  });
  assert.deepEqual(agent.resolveRunScope('  ABC-10  '), {
    scopeId: 'jira:ABC-10',
    scopeSource: 'jira',
  });
});

void test('AgentRunLifecycle preparePrompt fails closed when continuation lookup throws', async () => {
  const {agent, promptBuilder, sessionService} = createFixture();
  sessionService.findSessionError = new Error('session storage is unavailable');

  await assert.rejects(
    prepareAgentPrompt(agent, promptBuilder, SAMPLE_ISSUE, 'developer'),
    /session storage is unavailable/u,
  );
  assert.equal(promptBuilder.calls.length, 0);
});

void test('AgentRunLifecycle preparePrompt uses scope from issue payload', async () => {
  const {agent, promptBuilder, sessionService} = createFixture();
  sessionService.findSessionResult = 'session-existing';
  const issue: Issue = {
    ...SAMPLE_ISSUE,
    scope: {
      source: 'slack',
      id: 'slack:D1234567890:1731000000.111',
    },
  };

  const prepared = await prepareAgentPrompt(agent, promptBuilder, issue, 'developer');

  assert.equal(prepared.prompt, 'prompt');
  assert.equal(prepared.sessionId, 'session-existing');
  const {onMemoryPrepared, ...options} = promptBuilder.calls[0].options ?? {};
  assert.equal(typeof onMemoryPrepared, 'function');
  assert.deepEqual(options, {
    continuation: true,
    scopeId: 'slack:D1234567890:1731000000.111',
    scopeSource: 'slack',
  });
});

void test('AgentRunLifecycle forwards run cancellation to prompt construction', async () => {
  const {agent} = createFixture();
  const controller = new AbortController();
  let observed: AbortSignal | undefined;

  await agent.preparePrompt({
    agentName: 'developer',
    continuation: {kind: 'disabled'},
    signal: controller.signal,
    buildPrompt: (options) => {
      observed = options.signal;
      return Promise.resolve('prompt');
    },
  });

  assert.equal(observed, controller.signal);
});

void test('AgentRunLifecycle executePrompt stores completed run with inferred scope source', async () => {
  const metrics = new FakeMetrics();
  const {agent, llm, sessionService} = createFixture(metrics);
  llm.result = {
    output: '{"success":true}',
    sessionId: 'session-next',
    continuationSnapshot: createContinuationSnapshot('session-next'),
    tokenUsage: {
      inputTokens: 11,
      cachedInputTokens: 3,
      outputTokens: 7,
    },
  };
  sessionService.startRunId = 42;

  const runResult = await executeAgentPrompt(agent, {
    agentName: 'developer',
    prompt: 'worker prompt',
    sessionId: null,
    issueKey: SAMPLE_ISSUE.key,
    scopeId: 'slack:C123:1731000000.111',
    provider: 'codex',
    llmCredentialOwnerUserId: 'U-owner',
    llmCredentialSource: 'team',
    teamId: 'acme',
    chat: {teamId: 'T1'},
    continuationExpiryPolicy: {mode: 'sliding', ttlMs: 90 * 24 * 60 * 60 * 1_000},
  });

  assert.equal(runResult.output, '{"success":true}');
  assert.equal(runResult.sessionId, 'session-next');
  assert.equal(runResult.runId, 42);
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].context?.scopeSource, 'slack');
  assert.equal(llm.calls[0].context?.scopeId, 'slack:C123:1731000000.111');
  assert.equal(llm.calls[0].context?.llmCredentialOwnerUserId, 'U-owner');
  assert.equal(llm.calls[0].context?.llmCredentialSource, 'team');
  assert.equal(llm.calls[0].context?.userId, null);
  assert.equal(llm.calls[0].context?.teamId, 'acme');
  assert.deepEqual(llm.calls[0].context?.continuationExpiryPolicy, {
    mode: 'sliding',
    ttlMs: 90 * 24 * 60 * 60 * 1_000,
  });
  assert.deepEqual(sessionService.remembered, []);
  assert.deepEqual(sessionService.finished, [{
    runId: 42,
    status: 'completed',
    sessionId: 'session-next',
    tokenUsage: {
      inputTokens: 11,
      cachedInputTokens: 3,
      outputTokens: 7,
    },
    response: '{"success":true}',
  }]);
  assert.deepEqual(metrics.llmRequests, [{
    agentName: 'developer',
    provider: 'codex',
    model: undefined,
    mode: 'agent',
    teamId: 'acme',
    slackTeamId: 'T1',
    scopeSource: 'slack',
    credentialSource: 'team',
    status: 'success',
    errorType: undefined,
  }]);
  assert.deepEqual(metrics.llmTokens, [{
    agentName: 'developer',
    provider: 'codex',
    model: undefined,
    mode: 'agent',
    teamId: 'acme',
    slackTeamId: 'T1',
    scopeSource: 'slack',
    credentialSource: 'team',
    tokenUsage: {
      inputTokens: 11,
      cachedInputTokens: 3,
      outputTokens: 7,
    },
  }]);
});

void test('AgentRunLifecycle exposes tool-iteration overrides only to direct API runs', async () => {
  const direct = createFixture();
  await direct.agent.executePrompt({
    agentName: 'workflow-master',
    prompt: 'author',
    sessionId: null,
    continuation: {kind: 'disabled'},
    mode: 'direct',
    apiMaxToolIterations: 32,
  });
  assert.equal(direct.llm.calls[0]?.context.apiMaxToolIterations, 32);

  const managed = createFixture();
  await managed.agent.executePrompt({
    agentName: 'developer',
    prompt: 'implement',
    sessionId: null,
    continuation: {kind: 'disabled'},
    mode: 'agent',
    apiMaxToolIterations: 32,
  });
  assert.equal(managed.llm.calls[0]?.context.apiMaxToolIterations, undefined);
});

void test('AgentRunLifecycle records the complete run context before LLM dispatch', async () => {
  const {agent, llm, sessionService, rawTraceEvents} = createFixture();
  const order: string[] = [];
  sessionService.startRunId = 43;
  rawTraceEvents.beforeAppend = () => order.push('run_context');
  llm.beforeRun = () => order.push('provider_dispatch');
  llm.result = {
    output: '{"answer":"done"}',
    sessionId: null,
    continuation: {kind: 'none'},
  };
  const responseSchema = {
    type: 'object',
    properties: {answer: {type: 'string'}},
    required: ['answer'],
    additionalProperties: false,
  };

  await agent.executePrompt({
    agentName: 'forensic-agent',
    prompt: 'exact prompt\nwith context',
    systemPrompt: '  exact system prompt  ',
    sessionId: null,
    continuation: {kind: 'disabled'},
    provider: 'codex',
    model: 'gpt-forensic',
    reasoningEffort: 'high',
    llmParameters: {temperature: 0.25},
    maxOutputTokens: 321,
    responseContract: 'Return the exact answer object.',
    responseSchema,
    mode: 'direct',
    scopeId: 'manual:forensic-run',
    scopeSource: 'manual',
    userId: 'user-1',
    teamId: 'team-1',
    llmCredentialOwnerUserId: 'owner-1',
    llmCredentialSource: 'team',
  });

  assert.deepEqual(order, ['run_context', 'provider_dispatch']);
  assert.equal(rawTraceEvents.records.length, 1);
  assert.deepEqual(rawTraceEvents.records[0], {
    runId: 43,
    workflowRunId: null,
    exchangeId: null,
    kind: 'run_context',
    sessionId: null,
    provider: 'codex',
    model: 'gpt-forensic',
    runtime: 'api',
    payload: {
      agent: 'forensic-agent',
      prompt: 'exact prompt\nwith context',
      systemPrompt: '  exact system prompt  ',
      instructionBundle: {
        systemPrompt: 'exact system prompt',
        responseContract: 'Return the exact answer object.',
        responseContractSource: 'explicit',
        compiledInstructions: 'exact system prompt\n\nResponse contract:\nReturn the exact answer object.',
      },
      responseContract: 'Return the exact answer object.',
      responseSchema,
      continuation: {
        request: {kind: 'disabled'},
        sourceSessionId: null,
        binding: {usage: 'interactive', bindingDigest: null},
        expiryPolicy: null,
        parentRunId: null,
      },
      routing: {
        provider: 'codex',
        model: 'gpt-forensic',
        reasoningEffort: 'high',
        parameters: {temperature: 0.25},
        mode: 'direct',
        maxOutputTokens: 321,
        credentialOwnerUserId: 'owner-1',
        credentialSource: 'team',
      },
      scope: {
        id: 'manual:forensic-run',
        source: 'manual',
        issueKey: null,
        userId: 'user-1',
        teamId: 'team-1',
      },
      workflow: {
        runId: null,
        name: null,
        rootName: null,
        executingName: null,
        nodeId: null,
        stepAttemptId: null,
        executionPhase: null,
      },
    },
  });
  assert.equal(typeof llm.calls[0]?.context.rawTraceRecorder, 'function');
  assert.equal('accessToken' in (rawTraceEvents.records[0]?.payload as object), false);
});

void test('Codex CLI MCP instructions are included in persisted fingerprints and exact worker delivery', async () => {
  const runCreates: Array<Parameters<RunRepository['createRun']>> = [];
  const runLifecycle = createDurableRunLifecycle({
    async createRun(...args) {
      runCreates.push(args);
      return {id: 91} as never;
    },
    async finishRun() {},
  });
  const {agent, llm} = createFixture(null, runLifecycle);
  await agent.executePrompt({agentName: 'tool-worker', prompt: 'Perform the authorized action.',
    systemPrompt: 'Preserve the task scope.', responseContract: 'Return the actual result.',
    scopeId: 'manual:fingerprint-check', scopeSource: 'manual',
    sessionId: null, continuation: {kind: 'disabled'}, provider: 'codex', mode: 'agent',
    memoryFormationPolicy: snapshotMemoryFormationPolicy(undefined)});

  const dispatched = llm.calls[0];
  assert.ok(dispatched);
  const runtime = createTestDockerRuntime();
  const context = resolveDockerContext(runtime, 'codex', dispatched.context, dispatched.prompt);
  const env = buildRunStageEnv(runtime, 'codex', context, OPEN_EGRESS_GRANT);
  const delivered = execFileSync('bash', ['-c', 'source "$1"; worker_build_system_prompt',
    'test-worker-prompt', path.resolve('docker/lib/worker-common.sh')], {
    env: {...process.env, LLM_SYSTEM_PROMPT: env.LLM_SYSTEM_PROMPT,
      LLM_RESPONSE_CONTRACT: env.LLM_RESPONSE_CONTRACT}, encoding: 'utf8', timeout: 2000,
  });
  const metadata = runCreates[0]?.[17];
  assert.ok(metadata);
  assert.match(delivered, /MCP tool discovery:/u);
  assert.equal(delivered.split('MCP tool discovery:').length, 2);
  assert.equal(metadata.compiledInstructions.charCount, delivered.length);
  assert.equal(metadata.compiledInstructions.sha256, createHash('sha256').update(delivered, 'utf8').digest('hex'));
  assert.equal(metadata.systemPrompt?.sha256,
    createHash('sha256').update(env.LLM_SYSTEM_PROMPT ?? '', 'utf8').digest('hex'));
  assert.doesNotMatch(JSON.stringify(metadata), /MCP tool discovery|Preserve the task scope/u);
});

void test('AgentRunLifecycle marks a started run failed when run context capture fails', async () => {
  const {agent, llm, sessionService, rawTraceEvents} = createFixture();
  sessionService.startRunId = 44;
  rawTraceEvents.appendError = new Error('raw trace storage unavailable');

  await assert.rejects(
    agent.executePrompt({
      agentName: 'forensic-agent',
      prompt: 'do not dispatch',
      sessionId: null,
      continuation: {kind: 'disabled'},
      provider: 'codex',
      model: 'gpt-forensic',
      mode: 'direct',
    }),
    /raw trace storage unavailable/u,
  );

  assert.equal(llm.calls.length, 0);
  assert.equal(sessionService.finished.length, 1);
  assert.equal(sessionService.finished[0]?.runId, 44);
  assert.equal(sessionService.finished[0]?.status, 'failed');
});

void test('AgentRunLifecycle blocks provider dispatch when required durable run creation fails', async () => {
  const runLifecycle = createDurableRunLifecycle({
    async createRun() {
      throw new Error('run database unavailable');
    },
  });
  const {agent, llm} = createFixture(null, runLifecycle);

  await assert.rejects(
    agent.executePrompt({
      agentName: 'assistant',
      prompt: 'do not dispatch',
      sessionId: null,
      continuation: {kind: 'disabled'},
      provider: 'codex',
      mode: 'direct',
      memoryFormationPolicy: ENABLED_FORMATION_POLICY,
    }),
    /run database unavailable/u,
  );

  assert.equal(llm.calls.length, 0);
});

void test('AgentRunLifecycle keeps non-formation direct agents best effort', async () => {
  const runLifecycle = createDurableRunLifecycle({
    async createRun() {
      throw new Error('optional run database unavailable');
    },
  });
  const {agent, llm} = createFixture(null, runLifecycle);

  const result = await agent.executePrompt({
    agentName: 'workflow-master',
    prompt: 'run without automatic formation',
    sessionId: null,
    continuation: {kind: 'disabled'},
    provider: 'codex',
    mode: 'direct',
    memoryFormationPolicy: snapshotMemoryFormationPolicy(undefined),
  });

  assert.equal(result.output, 'ok');
  assert.equal(result.runId, null);
  assert.equal(llm.calls.length, 1);
});

void test('AgentRunLifecycle keeps run tracking best effort when memory formation is off', async () => {
  const runLifecycle = new RunLifecycleService(
    {
      async createRun() {
        throw new Error('optional run database unavailable');
      },
    } as unknown as RunRepository,
    createAppConfig({memoryEnabled: true, memoryFormationMode: 'off'}),
  );
  const {agent, llm} = createFixture(null, runLifecycle);

  const result = await agent.executePrompt({
    agentName: 'assistant',
    prompt: 'dispatch without tracking',
    sessionId: null,
    continuation: {kind: 'disabled'},
    provider: 'codex',
    mode: 'direct',
    memoryFormationPolicy: ENABLED_FORMATION_POLICY,
  });

  assert.equal(result.output, 'ok');
  assert.equal(result.runId, null);
  assert.equal(llm.calls.length, 1);
});

void test('AgentRunLifecycle rejects an eligible completion without durable evidence', async () => {
  let finishCalls = 0;
  const runLifecycle = createDurableRunLifecycle({
    async createRun() {
      return {id: 91} as never;
    },
    async finishRun() {
      finishCalls += 1;
    },
  });
  const metrics = new FakeMetrics();
  const {agent, llm, events} = createFixture(metrics, runLifecycle);

  await assert.rejects(
    agent.executePrompt({
      agentName: 'assistant',
      prompt: 'remember this without a snapshot',
      currentUserText: 'remember this without a snapshot',
      sessionId: null,
      continuation: {kind: 'disabled'},
      scopeId: 'manual:missing-evidence',
      scopeSource: 'manual',
      userId: 'user-1',
      provider: 'codex',
      model: 'gpt-5.6-sol',
      llmCredentialOwnerUserId: 'owner-1',
      llmCredentialSource: 'personal',
      teamId: 'team-1',
      mode: 'direct',
      memoryFormationPolicy: ENABLED_FORMATION_POLICY,
    }),
    /durable agent run completion evidence is unavailable/u,
  );

  assert.equal(llm.calls.length, 1);
  assert.equal(finishCalls, 0);
  assert.equal(metrics.llmRequests.at(-1)?.status, 'failure');
  assert.equal(
    events.emitted.some((entry) => entry.event === AGENT_RUN_COMPLETED_EVENT),
    false,
  );
});

void test('AgentRunLifecycle does not report success when durable completion transaction fails', async () => {
  let finishCalls = 0;
  const runLifecycle = createDurableRunLifecycle({
    async createRun() {
      return {id: 89} as never;
    },
    async finishRun() {
      finishCalls += 1;
      throw new Error('completion transaction failed');
    },
  }, {
    serialize() {
      return 'serialized-completion';
    },
  });
  const metrics = new FakeMetrics();
  const {agent, llm, events} = createFixture(metrics, runLifecycle);
  const continuationSnapshot = createContinuationSnapshot('durable-continuation');
  llm.result = {
    output: 'answer',
    sessionId: continuationSnapshot.id,
    continuation: {kind: 'fresh', continuationId: continuationSnapshot.id},
    continuationSnapshot,
  };
  const progress: string[] = [];

  await assert.rejects(
    agent.executePrompt({
      agentName: 'assistant',
      prompt: 'remember this',
      currentUserText: 'remember this',
      sessionId: null,
      scopeId: 'telegram:dm:42',
      scopeSource: 'telegram',
      provider: 'codex',
      model: 'gpt-5.6-sol',
      llmCredentialOwnerUserId: 'owner-1',
      llmCredentialSource: 'personal',
      mode: 'direct',
      memoryFormationPolicy: ENABLED_FORMATION_POLICY,
      chat: {
        channel: 'telegram',
        channelId: '100',
        threadTs: null,
        userId: 'telegram:42',
        teamId: null,
        externalUserId: '42',
        isDirectMessage: true,
      },
      completionObservation: {
        observationKey: 'telegram:event:tg%3A100%3Amain%3A9',
        channel: 'telegram',
        scopeId: 'telegram:dm:42',
        messageId: '9',
        eventId: 'tg:100:main:9',
        channelId: '100',
        threadId: null,
        externalUserId: '42',
        userId: 'telegram:42',
        tenantId: null,
        isDirectMessage: true,
      },
      progress: {
        onRunStarted() {
          progress.push('started');
        },
        onCompleted() {
          progress.push('completed');
        },
        onFailed() {
          progress.push('failed');
        },
      },
    }),
    /completion transaction failed/u,
  );

  assert.equal(llm.calls.length, 1);
  assert.equal(finishCalls, 1);
  assert.deepEqual(progress, ['started', 'failed']);
  assert.equal(metrics.llmRequests.some((metric) => metric.status === 'success'), false);
  assert.equal(metrics.llmRequests.at(-1)?.status, 'failure');
  assert.equal(
    events.emitted.some((entry) => entry.event === AGENT_RUN_COMPLETED_EVENT),
    false,
  );
});

void test('AgentRunLifecycle does not report success when durable completion outbox serialization fails', async () => {
  let finishCalls = 0;
  const runLifecycle = createDurableRunLifecycle({
    async createRun() {
      return {id: 90} as never;
    },
    async finishRun() {
      finishCalls += 1;
    },
  }, {
    serialize() {
      throw new Error('completion serialization failed');
    },
  });
  const metrics = new FakeMetrics();
  const {agent, llm, events} = createFixture(metrics, runLifecycle);
  const continuationSnapshot = createContinuationSnapshot('encrypted-continuation');
  llm.result = {
    output: 'answer',
    sessionId: continuationSnapshot.id,
    continuation: {kind: 'fresh', continuationId: continuationSnapshot.id},
    continuationSnapshot,
  };

  await assert.rejects(
    agent.executePrompt({
      agentName: 'assistant',
      prompt: 'remember this too',
      currentUserText: 'remember this too',
      sessionId: null,
      scopeId: 'manual:durable-run',
      scopeSource: 'manual',
      userId: 'user-1',
      provider: 'codex',
      model: 'gpt-5.6-sol',
      llmCredentialOwnerUserId: 'owner-1',
      llmCredentialSource: 'personal',
      mode: 'direct',
      memoryFormationPolicy: ENABLED_FORMATION_POLICY,
    }),
    /completion serialization failed/u,
  );

  assert.equal(llm.calls.length, 1);
  assert.equal(finishCalls, 0);
  assert.equal(metrics.llmRequests.some((metric) => metric.status === 'success'), false);
  assert.equal(
    events.emitted.some((entry) => entry.event === AGENT_RUN_COMPLETED_EVENT),
    false,
  );
});

void test('AgentRunLifecycle publishes a trusted root assistant completion after run persistence', async () => {
  const {agent, llm, sessionService, events} = createFixture();
  const continuationSnapshot = createContinuationSnapshot('continuation-1');
  llm.result = {
    output: 'done',
    sessionId: continuationSnapshot.id,
    continuation: {kind: 'fresh', continuationId: continuationSnapshot.id},
    continuationSnapshot,
  } as LlmRunResult & {continuationSnapshot: typeof continuationSnapshot};
  sessionService.startRunId = 88;
  events.beforeCompletion = () => {
    assert.equal(sessionService.finished[0]?.status, 'completed');
  };
  events.completionError = new Error('formation unavailable');

  const result = await agent.executePrompt({
    agentName: 'assistant',
    prompt: 'answer the user',
    sessionId: null,
    scopeId: 'slack:C1:thread-1',
    scopeSource: 'slack',
    provider: 'codex',
    model: 'gpt-5.6-sol',
    reasoningEffort: 'high',
    llmParameters: {maxOutputTokens: 1_024},
    llmCredentialOwnerUserId: 'owner-1',
    llmCredentialSource: 'personal',
    teamId: 'request-team-untrusted',
    mode: 'direct',
    chat: {
      channel: 'slack',
      channelId: 'C1',
      threadTs: 'thread-1',
      userId: 'user-1',
      teamId: 'T1',
      externalUserId: 'U1',
      isDirectMessage: false,
    },
    completionObservation: {
      observationKey: 'slack:event:Ev1',
      channel: 'slack',
      scopeId: 'slack:C1:thread-1',
      messageId: '1710000000.001',
      eventId: 'Ev1',
      channelId: 'C1',
      threadId: 'thread-1',
      externalUserId: 'U1',
      userId: 'user-1',
      tenantId: 'T1',
      isDirectMessage: false,
    },
    currentUserText: 'thanks',
    currentUserMessages: ['one more detail', 'thanks'],
  });

  assert.equal(result.output, 'done');
  assert.deepEqual(result.continuationSnapshot, continuationSnapshot);
  const completed = events.emitted.find(
    (entry) => entry.event === AGENT_RUN_COMPLETED_EVENT,
  )?.payload as AgentRunCompletedEvent | undefined;
  assert.deepEqual(completed, {
    runId: 88,
    rootRunId: 88,
    agentName: 'assistant',
    mode: 'direct',
    parentRunId: null,
    workflowRunId: null,
    workflowNodeId: null,
    workflowStepAttemptId: null,
    scopeId: 'slack:C1:thread-1',
    scopeSource: 'slack',
    principalUserId: 'user-1',
    continuationId: 'continuation-1',
    continuationState: {stateDigest: `sha256:${'a'.repeat(64)}`},
    continuationForkable: true,
    turn: {
      userText: 'one more detail\nthanks',
      userMessages: ['one more detail', 'thanks'],
      outputText: 'done',
    },
    provider: 'openai',
    model: 'gpt-5.6-sol',
    reasoningEffort: 'high',
    llmParameters: {maxOutputTokens: 1_024},
    llmCredentialOwnerUserId: 'owner-1',
    llmCredentialSource: 'personal',
    teamId: 'team-attested',
    formationPolicy: snapshotMemoryFormationPolicy(undefined),
    evidenceRegistry: {
      version: 1,
      entries: [{
        kind: 'agent_run',
        ref: 'source:r1',
        runId: '88',
        agentName: 'assistant',
        continuationId: 'continuation-1',
        model: 'gpt-5.6-sol',
      }],
    },
    completionObservation: {
      observationKey: 'slack:event:Ev1',
      channel: 'slack',
      scopeId: 'slack:C1:thread-1',
      messageId: '1710000000.001',
      eventId: 'Ev1',
      channelId: 'C1',
      threadId: 'thread-1',
      externalUserId: 'U1',
      userId: 'user-1',
      tenantId: 'T1',
      isDirectMessage: false,
    },
  });
});

/**
 * The completion predicate no longer decides policy.
 *
 * A subagent run, a workflow run and a non-assistant run all carry an intact
 * lineage, so they are published and `memory.formation.*` decides whether to
 * act on them. What is still refused here is a run whose lineage cannot be
 * trusted: an observation that does not describe the run, an unusable output,
 * or a completion that never reached the database.
 */
void test('AgentRunLifecycle does not publish a completion whose lineage is untrustworthy', async () => {
  const cases: Array<{
    name: string;
    overrides: Partial<AgentLifecycleExecuteParams>;
    finishPersisted?: boolean;
  }> = [
    {name: 'scope mismatch', overrides: {scopeId: 'telegram:chat:other'}},
    {
      name: 'invalid output',
      overrides: {validateOutput: () => new Error('invalid')},
    },
    {name: 'completion persistence failure', overrides: {}, finishPersisted: false},
  ];

  for (const testCase of cases) {
    const {agent, llm, sessionService, events} = createFixture();
    sessionService.finishResult = testCase.finishPersisted ?? true;
    const continuationSnapshot = createContinuationSnapshot(
      `continuation-${testCase.name}`,
      testCase.name === 'workflow' ? 'workflow' : 'interactive',
      'b',
    );
    llm.result = {
      output: 'done',
      sessionId: continuationSnapshot.id,
      continuation: {kind: 'fresh', continuationId: continuationSnapshot.id},
      continuationSnapshot,
    } as LlmRunResult & {continuationSnapshot: typeof continuationSnapshot};

    await agent.executePrompt({
      agentName: 'assistant',
      prompt: 'answer',
      sessionId: null,
      scopeId: 'telegram:dm:42',
      scopeSource: 'telegram',
      provider: 'codex',
      model: 'gpt-5.6-sol',
      llmCredentialOwnerUserId: 'owner-1',
      llmCredentialSource: 'personal',
      mode: 'direct',
      chat: {
        channel: 'telegram',
        channelId: '100',
        threadTs: null,
        userId: 'telegram:42',
        teamId: null,
        externalUserId: '42',
        isDirectMessage: true,
      },
      completionObservation: {
        observationKey: 'telegram:event:tg%3A100%3Amain%3A8',
        channel: 'telegram',
        scopeId: 'telegram:dm:42',
        messageId: '8',
        eventId: 'tg:100:main:8',
        channelId: '100',
        threadId: null,
        externalUserId: '42',
        userId: 'telegram:42',
        tenantId: null,
        isDirectMessage: true,
      },
      currentUserText: 'answer',
      ...testCase.overrides,
    });

    assert.equal(
      events.emitted.some((entry) => entry.event === AGENT_RUN_COMPLETED_EVENT),
      false,
      testCase.name,
    );
  }
});

void test('AgentRunLifecycle publishes broadened completions and marks their forkability', async () => {
  const cases: Array<{
    name: string;
    overrides: Partial<AgentLifecycleExecuteParams>;
    expect: Partial<AgentRunCompletedEvent>;
  }> = [
    {
      name: 'subagent',
      overrides: {parentRunId: 7},
      expect: {parentRunId: 7, rootRunId: 7, continuationForkable: true},
    },
    {
      name: 'workflow',
      overrides: {
        mcpWorkflowRun: {id: 'workflow-1', workflowName: 'test'},
        continuationBinding: {
          usage: 'workflow',
          bindingDigest: `sha256:${'c'.repeat(64)}`,
        },
      },
      // A workflow continuation cannot be forked into a formation seed, so the
      // event says so and the listener skips it rather than failing later.
      expect: {workflowRunId: 'workflow-1', continuationForkable: false},
    },
    {
      name: 'non-assistant',
      overrides: {agentName: 'developer'},
      expect: {agentName: 'developer'},
    },
  ];

  for (const testCase of cases) {
    const {agent, llm, sessionService, events} = createFixture();
    sessionService.startRunId = 88;
    const continuationSnapshot = createContinuationSnapshot(
      `continuation-${testCase.name}`,
      testCase.name === 'workflow' ? 'workflow' : 'interactive',
      'b',
    );
    llm.result = {
      output: 'done',
      sessionId: continuationSnapshot.id,
      continuation: {kind: 'fresh', continuationId: continuationSnapshot.id},
      continuationSnapshot,
    } as LlmRunResult & {continuationSnapshot: typeof continuationSnapshot};

    await agent.executePrompt({
      agentName: 'assistant',
      prompt: 'answer',
      sessionId: null,
      scopeId: 'telegram:dm:42',
      scopeSource: 'telegram',
      provider: 'codex',
      model: 'gpt-5.6-sol',
      llmCredentialOwnerUserId: 'owner-1',
      llmCredentialSource: 'personal',
      mode: 'direct',
      chat: {
        channel: 'telegram',
        channelId: '100',
        threadTs: null,
        userId: 'telegram:42',
        teamId: null,
        externalUserId: '42',
        isDirectMessage: true,
      },
      completionObservation: {
        observationKey: 'telegram:event:tg%3A100%3Amain%3A8',
        channel: 'telegram',
        scopeId: 'telegram:dm:42',
        messageId: '8',
        eventId: 'tg:100:main:8',
        channelId: '100',
        threadId: null,
        externalUserId: '42',
        userId: 'telegram:42',
        tenantId: null,
        isDirectMessage: true,
      },
      currentUserText: 'answer',
      ...testCase.overrides,
    });

    const completed = events.emitted.find(
      (entry) => entry.event === AGENT_RUN_COMPLETED_EVENT,
    )?.payload as AgentRunCompletedEvent | undefined;
    assert.ok(completed, testCase.name);
    for (const [key, value] of Object.entries(testCase.expect)) {
      assert.deepEqual(completed[key as keyof AgentRunCompletedEvent], value, `${testCase.name}.${key}`);
    }
    assert.equal(completed.principalUserId, 'telegram:42', testCase.name);
    assert.deepEqual(completed.turn, {userText: 'answer', outputText: 'done'}, testCase.name);
  }
});

void test('AgentRunLifecycle executePrompt persists LLM action events for workflow runs', async () => {
  const {agent, llm, sessionService, actionEvents} = createFixture();
  sessionService.startRunId = 101;
  const events: LlmRunResult['events'] = [{
    kind: 'agent_message',
    provider: 'codex',
    timestamp: '2026-01-01T00:00:00.000Z',
    raw: {},
    text: 'done',
  }];
  llm.result = {
    output: 'done',
    sessionId: 'session-workflow',
    continuationSnapshot: createContinuationSnapshot('session-workflow', 'workflow'),
    events,
  };

  await executeAgentPrompt(agent, {
    agentName: 'developer',
    prompt: 'worker prompt',
    sessionId: null,
    provider: 'codex',
    continuationBinding: {
      usage: 'workflow',
      bindingDigest: `sha256:${'a'.repeat(64)}`,
    },
    mcpWorkflowRun: {id: 'wf-nested', rootWorkflowRunId: 'wf-root', workflowName: 'improve-workflow'},
    mcpToolDefinitions: [PRIVATE_TOOL_DEFINITION],
  });

  assert.equal(llm.calls[0].context?.mcpWorkflowRun?.id, 'wf-nested');
  assert.deepEqual(actionEvents.records, [{
    workflowRunId: 'wf-root',
    runId: 101,
    agentName: 'developer',
    events,
    toolDefinitions: [PRIVATE_TOOL_DEFINITION],
  }]);
});

void test('AgentRunLifecycle executePrompt forwards agent run id and live events to progress observer', async () => {
  const {agent, llm, sessionService, actionEvents} = createFixture();
  sessionService.startRunId = 102;
  const liveEvent: LlmExecutionEvent = {
    kind: 'agent_message',
    provider: 'codex',
    timestamp: '2026-01-01T00:00:00.000Z',
    raw: {},
    text: 'working',
  };
  const finalEvents: LlmRunResult['events'] = [{
    kind: 'agent_message',
    provider: 'codex',
    timestamp: '2026-01-01T00:00:01.000Z',
    raw: {},
    text: 'done',
  }];
  llm.eventsToEmit = [liveEvent];
  llm.result = {
    output: 'done',
    sessionId: 'session-workflow',
    continuationSnapshot: createContinuationSnapshot('session-workflow', 'workflow'),
    events: finalEvents,
  };
  const progress: Array<{kind: string; runId: number | null; event?: LlmExecutionEvent}> = [];

  await executeAgentPrompt(agent, {
    agentName: 'developer',
    prompt: 'worker prompt',
    sessionId: null,
    provider: 'codex',
    continuationBinding: {
      usage: 'workflow',
      bindingDigest: `sha256:${'a'.repeat(64)}`,
    },
    mcpWorkflowRun: {id: 'wf-1', workflowName: 'improve-workflow'},
    progress: {
      onRunStarted(event) {
        progress.push({kind: 'started', runId: event.agentRunId});
      },
      onEvent(event) {
        progress.push({kind: 'event', runId: event.agentRunId, event: event.event});
      },
      onCompleted(event) {
        progress.push({kind: 'completed', runId: event.agentRunId});
      },
    },
  });

  assert.deepEqual(progress.map((event) => [event.kind, event.runId]), [
    ['started', 102],
    ['event', 102],
    ['completed', 102],
  ]);
  assert.deepEqual(progress[1]?.event, liveEvent);
  assert.deepEqual(actionEvents.records, [{
    workflowRunId: 'wf-1',
    runId: 102,
    agentName: 'developer',
    events: finalEvents,
  }]);
});

void test('AgentRunLifecycle executePrompt marks run as failed when LLM execution throws', async () => {
  const metrics = new FakeMetrics();
  const {agent, llm, sessionService, actionEvents} = createFixture(metrics);
  llm.runError = new Error('llm failed');
  sessionService.startRunId = 77;
  const liveToolEvent: LlmExecutionEvent = {
    kind: 'tool_call_started',
    provider: 'claude',
    timestamp: null,
    raw: {},
    toolKind: 'tool_use',
    toolName: PRIVATE_TOOL_DEFINITION.name,
    toolId: 'failed-private-call',
    input: {secret: 'failure-path-private-sentinel'},
  };
  llm.eventsToEmit = [liveToolEvent];

  await assert.rejects(
    executeAgentPrompt(agent, {
      agentName: 'developer',
      prompt: 'worker prompt',
      sessionId: 'existing-session',
      issueKey: SAMPLE_ISSUE.key,
      provider: 'claude',
      teamId: 'billing',
      chat: {teamId: 'T1'},
      mcpWorkflowRun: {id: 'workflow-failed', workflowName: 'failure-test'},
      mcpToolDefinitions: [PRIVATE_TOOL_DEFINITION],
      continuationBinding: {
        usage: 'workflow',
        bindingDigest: `sha256:${'b'.repeat(64)}`,
      },
    }),
    /llm failed/,
  );

  assert.deepEqual(sessionService.finished, [{
    runId: 77,
    status: 'failed',
    sessionId: 'existing-session',
    tokenUsage: null,
    response: null,
  }]);
  assert.deepEqual(metrics.llmRequests, [{
    agentName: 'developer',
    provider: 'claude',
    model: undefined,
    mode: 'agent',
    teamId: 'billing',
    slackTeamId: 'T1',
    scopeSource: 'jira',
    credentialSource: undefined,
    status: 'failure',
    errorType: 'Error',
  }]);
  assert.deepEqual(metrics.llmTokens, []);
  assert.deepEqual(actionEvents.records, [{
    workflowRunId: 'workflow-failed',
    runId: 77,
    agentName: 'developer',
    events: [liveToolEvent],
    toolDefinitions: [PRIVATE_TOOL_DEFINITION],
  }]);
});

void test('AgentRunLifecycle executePrompt does not start a run when signal is already aborted', async () => {
  const {agent, llm, sessionService} = createFixture();
  const abort = new AbortController();
  abort.abort(new Error('workflow node timed out'));

  await assert.rejects(
    executeAgentPrompt(agent, {
      agentName: 'developer',
      prompt: 'worker prompt',
      sessionId: null,
      issueKey: SAMPLE_ISSUE.key,
      signal: abort.signal,
    }),
    /timed out/,
  );

  assert.equal(sessionService.started.length, 0);
  assert.equal(llm.calls.length, 0);
});

void test('AgentRunLifecycle executePrompt uses issue scope when explicit scope is not provided', async () => {
  const {agent, llm, sessionService} = createFixture();
  llm.result = {
    output: 'ok',
    sessionId: 'session-dm',
    continuationSnapshot: createContinuationSnapshot('session-dm'),
  };
  sessionService.startRunId = 15;
  const issue: Issue = {
    ...SAMPLE_ISSUE,
    scope: {
      source: 'slack',
      id: 'slack:dm:U777:1731000000.111',
    },
  };

  await executeAgentPrompt(agent, {
    agentName: 'developer',
    prompt: 'worker prompt',
    sessionId: null,
    issueKey: issue.key,
    scopeId: issue.scope?.id,
    scopeSource: issue.scope?.source,
  });

  assert.equal(llm.calls[0].context?.scopeSource, 'slack');
  assert.equal(llm.calls[0].context?.scopeId, 'slack:dm:U777:1731000000.111');
  assert.deepEqual(sessionService.remembered, []);
  assert.equal(sessionService.finished[0]?.sessionId, 'session-dm');
});
