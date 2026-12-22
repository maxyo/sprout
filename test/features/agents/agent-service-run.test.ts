import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {load} from 'js-yaml';
import {z} from 'zod';
import {MemoryDeliveryArtifactsSchema} from '../../../src/shared/contracts/memory-delivery';
import {MemoryToolGroup} from '../../../src/features/memory/memory-tools.group';
import {MemoryRecallInputSchema} from '../../../src/features/memory/memory-tool-contracts';
import type {MemoryHistoryService} from '../../../src/features/memory/history/memory-history.service';
import {createHarness, context as memoryContext} from '../memory/memory-harness';
import {DefaultWorkflowEngineAgentAdapter} from '../../../src/features/workflows/engine/runtime/adapters';
import type {WorkflowEngineAgentAdapterInput} from '../../../src/features/workflows/engine/runtime/runtime-contracts';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';
import {stableSha256, stableJson, type WorkflowValue} from '../../../src/features/workflows/engine/common';
import {CodexApiExecutorService} from '../../../src/features/agents/llm/executors/api/codex.executor';
import type {ApiChatRequest} from '../../../src/features/agents/llm/executors/api/ax-shared';
import {EventEmitter2} from '@nestjs/event-emitter';
import {
  AgentService,
  LLM_ACCESS_REQUIRED_BLOCK_REASON,
  LLM_USER_CONTEXT_REQUIRED_BLOCK_REASON,
} from '../../../src/features/agents/runtime/agent.service';
import {AgentRunLifecycle} from '../../../src/features/agents/runtime/agent-run-lifecycle';
import type {LlmExecutor, LlmRunContext, LlmRunResult} from '../../../src/features/agents/llm/contracts/executor.types';
import type {LlmSessionService} from '../../../src/features/agents/llm/llm-session.service';
import type {
  RunLifecycleScope,
  RunLifecycleService,
  SessionRunStatus,
} from '../../../src/features/agents/llm/run-lifecycle.service';
import type {
  BuildPromptOptions,
  PromptBuilder,
  PromptsBuilderService,
} from '../../../src/features/agents/prompts/prompts-builder.service';
import type {CredentialManagerService} from '../../../src/features/identity/auth/credential-manager.service';
import type {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import type {IntegrationRegistryService} from '../../../src/features/integrations/core';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';
import type {AgentConfig} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import type {ResolvedCredential} from '../../../src/features/identity/auth/credential-manager.service';
import {LlmApiProviderError} from '../../../src/features/agents/llm/executors/api/ax-shared';
import {LlmAccessRouterService} from '../../../src/features/agents/llm/llm-access-router.service';
import {createAppConfig} from '../../helpers/config.helper';
import type {
  LlmRequestMetric,
  LlmTokenUsageMetric,
} from '../../../src/platform/metrics/agent-metrics.service';
import {buildRuntimeContinuationAccess} from '../../../src/features/agents/llm/continuations/continuation-access';
import type {
  McpAgentSocketContext,
} from '../../../src/features/mcp/server/mcp-socket-handler-factory.service';
import type {McpSocketHandlerOverride} from '../../../src/features/mcp/server/mcp-server.service';
import {LlmContinuationBindingMismatchError} from '../../../src/features/agents/llm/sessions/llm-continuation.store';
import {
  StructuredOutputRetryExhaustedError,
} from '../../../src/features/agents/llm/contracts/executor.errors';
import type {MemoryService} from '../../../src/features/memory/memory.service';

type FindSessionContext = Parameters<LlmSessionService['findSessionId']>[0];

class FakeLlmExecutor implements LlmExecutor {
  output: string;
  error: Error | null = null;
  prompts: string[] = [];
  contexts: LlmRunContext[] = [];

  constructor(output: string) {
    this.output = output;
  }

  async run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
    this.prompts.push(prompt);
    this.contexts.push(context);
    if (this.error !== null) throw this.error;
    const reservation = context.providerBudget && context.mode === 'direct'
      ? await context.providerBudget.reserve({provider: context.provider ?? null, model: context.model ?? null, reasoningEffort: context.reasoningEffort ?? null, mode: context.mode, maxInputTokens: Buffer.byteLength(prompt, 'utf8'), maxOutputTokens: context.maxOutputTokens ?? null, retry: 0})
      : null;
    if (reservation && context.providerBudget) await context.providerBudget.settle(reservation.attemptId, {inputTokens: 11, cachedInputTokens: 3, outputTokens: 5});
    const continuation = context.continuation?.kind === 'branch'
      ? {
          kind: 'branched' as const,
          sourceContinuationId: context.continuation.sourceContinuationId,
          continuationId: 'session-next',
        }
      : {kind: 'fresh' as const, continuationId: 'session-next'};
    const continuationSnapshot = {
      id: 'session-next',
      stateDigest: `sha256:${'a'.repeat(64)}`,
      usage: context.continuationBinding?.usage ?? 'interactive' as const,
      expiresAt: new Date('2100-01-01T00:00:00.000Z'),
      access: {teamId: context.teamId ?? null},
    };
    return {
      output: this.output,
      sessionId: 'session-next',
      continuation,
      continuationSnapshot,
      tokenUsage: {inputTokens: 11, cachedInputTokens: 3, outputTokens: 5},
    };
  }
}

class FakePromptBuilder implements PromptBuilder {
  wraps: Array<{prompt: string}> = [];
  formationDecorations: Array<{
    prompt: string;
    agentName: string;
    enabled: boolean;
    options?: BuildPromptOptions;
  }> = [];
  readonly directionLanguages = new Map<string, string>();

  wrapPrompt(prompt: string): string {
    this.wraps.push({prompt});
    return `wrapped:${prompt}`;
  }

  async buildPrompt(): Promise<string> {
    return 'prompt';
  }

  async buildConversationPrompt(): Promise<string> {
    return 'prompt';
  }

  async withFormationLifecycle(
    prompt: string,
    agentName: string,
    enabled: boolean,
    options?: BuildPromptOptions,
  ): Promise<string> {
    this.formationDecorations.push({prompt, agentName, enabled, options});
    return enabled ? `formation:${prompt}` : prompt;
  }

  getDirectionLanguage(directionId: string | null | undefined): string | null {
    if (!directionId) return null;
    return this.directionLanguages.get(directionId) ?? null;
  }
}

class FakeSessionService {
  findSessionContexts: FindSessionContext[] = [];

  constructor(private readonly latestSessionId: string | null = null) {}

  async findSessionId(context: FindSessionContext): Promise<string | null> {
    this.findSessionContexts.push(context);
    return this.latestSessionId;
  }
}

class FakeRunLifecycleService {
  started: Array<{
    scope: RunLifecycleScope;
    sessionId: string | null;
    parentRunId?: number | null;
    prompt?: string | null;
  }> = [];
  finished: Array<{
    runId: number | null;
    status: SessionRunStatus;
    sessionId: string | null;
    tokenUsage?: unknown;
    response?: string | null;
  }> = [];

  async startRun(
    scope: RunLifecycleScope,
    sessionId: string | null,
    parentRunId?: number | null,
    prompt?: string | null,
  ): Promise<number> {
    this.started.push({scope, sessionId, parentRunId, prompt});
    return 101;
  }

  async finishRun(
    runId: number | null,
    status: SessionRunStatus,
    sessionId: string | null,
    tokenUsage?: unknown,
    response?: string | null,
  ): Promise<void> {
    this.finished.push({runId, status, sessionId, tokenUsage, response});
  }
}

type Fixture = {
  service: AgentService;
  llm: FakeLlmExecutor;
  promptBuilder: FakePromptBuilder;
  sessions: FakeSessionService;
  runs: FakeRunLifecycleService;
  runStarts: unknown[];
  subagentEvents: Array<{event: string; payload: unknown}>;
  llmRequestMetrics: LlmRequestMetric[];
  llmTokenUsageMetrics: LlmTokenUsageMetric[];
  socketContexts: Array<{
    agentName: string;
    context: McpAgentSocketContext;
    override?: McpSocketHandlerOverride;
  }>;
};

function defaultAgentConfig(name: string): AgentConfig {
  return {
    schemaVersion: 2,
    name,
    identity: {description: 'test agent', task: 'test task'},
    inputs: {},
    outputs: {},
    llm: {profile: 'balanced'},
    runtime: {mode: 'direct'},
    tools: [],
    requiredIntegrations: [],
    approvalOverrides: {},
    sharedFields: [],
  };
}

function cliAgentConfig(name: string): AgentConfig {
  return {
    ...defaultAgentConfig(name),
    runtime: {mode: 'agent', cwd: '/workspace', mcplsEnabled: false, mounts: []},
  };
}

function createFixture(
  output: string,
  options: {
    appConfig?: ReturnType<typeof createAppConfig>;
    latestSessionId?: string | null;
    credentialManager?: Partial<CredentialManagerService>;
    integrationCredentials?: Partial<IntegrationCredentialService>;
    userService?: Partial<UserService>;
    agentConfigService?: Partial<AgentConfigService>;
    integrationRegistry?: Partial<IntegrationRegistryService>;
    memoryService?: Partial<MemoryService>;
    memoryHistory?: MemoryHistoryService;
    executor?: LlmExecutor;
  } = {},
): Fixture {
  const llm = new FakeLlmExecutor(output);
  const promptBuilder = new FakePromptBuilder();
  const sessions = new FakeSessionService(options.latestSessionId ?? null);
  const runs = new FakeRunLifecycleService();
  const events = new EventEmitter2();
  const runStarts: unknown[] = [];
  const subagentEvents: Array<{event: string; payload: unknown}> = [];
  const llmRequestMetrics: LlmRequestMetric[] = [];
  const llmTokenUsageMetrics: LlmTokenUsageMetric[] = [];
  const socketContexts: Fixture['socketContexts'] = [];
  events.on('agent.run.start', (payload: unknown) => {
    runStarts.push(payload);
  });
  events.on('subagent.start', (payload: unknown) => {
    subagentEvents.push({event: 'start', payload});
  });
  events.on('subagent.end', (payload: unknown) => {
    subagentEvents.push({event: 'end', payload});
  });
  const credentialManager: Partial<CredentialManagerService> = {
    async getCredentialForUser() {
      return {
        accessToken: 'sk-test-llm-key',
        ownerUserId: 'U1',
        source: 'personal',
      };
    },
    async getCredentialForBinding(_provider, _requestingUserId, binding) {
      return {
        accessToken: 'sk-test-llm-key',
        ownerUserId: binding.ownerUserId,
        source: binding.source,
      };
    },
    ...options.credentialManager,
  };
  const lifecycle = new AgentRunLifecycle(
    (options.executor ?? llm) as never,
    sessions as unknown as LlmSessionService,
    runs as unknown as RunLifecycleService,
    events,
    {
      recordLlmRequest(metric: LlmRequestMetric) { llmRequestMetrics.push(metric); },
      recordLlmTokenUsage(metric: LlmTokenUsageMetric) { llmTokenUsageMetrics.push(metric); },
    } as never,
    {recordLlmEvents: async () => undefined} as never,
    undefined,
    options.memoryHistory,
  );
  const service = new AgentService(
    options.appConfig ?? createAppConfig(),
    promptBuilder as unknown as PromptsBuilderService,
    lifecycle,
    new LlmAccessRouterService(credentialManager as CredentialManagerService),
    (options.integrationCredentials ?? {}) as IntegrationCredentialService,
    (options.userService ?? {async findByUserId() { return null; }}) as UserService,
    (options.agentConfigService ?? {byName: (name: string) => defaultAgentConfig(name)}) as AgentConfigService,
    (options.integrationRegistry ?? {isKnownProvider: () => true}) as IntegrationRegistryService,
    {
      createSocketHandler(
        agentName: string,
        context: McpAgentSocketContext,
        override?: McpSocketHandlerOverride,
      ) {
        socketContexts.push({agentName, context, override});
        return async () => undefined;
      },
    } as never,
    (options.memoryService ?? {}) as MemoryService,
  );
  return {
    service,
    llm,
    promptBuilder,
    sessions,
    runs,
    runStarts,
    subagentEvents,
    llmRequestMetrics,
    llmTokenUsageMetrics,
    socketContexts,
  };
}

void test('AgentService.run returns a parsed success envelope on the root agent path', async () => {
  const {service, llm, promptBuilder, runs, runStarts} = createFixture(
    '{"success":true,"result":"done","threadTitle":"Done"}',
  );
  const abort = new AbortController();

  const result = await service.run({
    agentName: 'assistant',
    assistantSystemPrompt: 'team and channel instructions',
    userId: 'U1',
    prompt: 'answer the user',
    scopeId: 'slack:dm:U1',
    scopeSource: 'slack',
    chat: {channel: 'slack', channelId: 'D1', threadTs: '171.000', teamId: 'T1'},
    signal: abort.signal,
  });

  assert.deepEqual(result, {
    status: 'completed',
    result: 'done',
    threadTitle: 'Done',
    sessionId: 'session-next',
    continuation: {kind: 'fresh', continuationId: 'session-next'},
    runId: 101,
    tokenUsage: {inputTokens: 11, cachedInputTokens: 3, outputTokens: 5},
    llmVariant: {provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium'},
  });
  assert.deepEqual(promptBuilder.wraps, [{
    prompt: 'answer the user',
  }]);
  assert.deepEqual(llm.prompts, ['wrapped:answer the user']);
  assert.equal(llm.contexts[0].agent, 'assistant');
  assert.equal(llm.contexts[0].systemPrompt, 'test task\n\nteam and channel instructions');
  assert.equal(llm.contexts[0].mode, 'direct');
  assert.equal(llm.contexts[0].scopeId, 'slack:dm:U1');
  assert.equal(llm.contexts[0].scopeSource, 'slack');
  assert.equal(llm.contexts[0].slackChannelId, 'D1');
  assert.equal(llm.contexts[0].slackThreadTs, '171.000');
  assert.equal(llm.contexts[0].signal, abort.signal);
  assert.equal(runs.started.length, 1);
  assert.equal(runs.started[0].scope.mode, 'direct');
  assert.equal(runs.started[0].scope.memoryFormationPolicy?.enabled, false);
  assert.equal(runs.started[0].scope.scopeId, 'slack:dm:U1');
  assert.deepEqual(runs.finished, [{
    runId: 101,
    status: 'completed',
    sessionId: 'session-next',
    tokenUsage: {inputTokens: 11, cachedInputTokens: 3, outputTokens: 5},
    response: '{"success":true,"result":"done","threadTitle":"Done"}',
  }]);
  assert.deepEqual(runStarts, [{
    runId: 101,
    agentName: 'assistant',
    scopeId: 'slack:dm:U1',
    scopeSource: 'slack',
    parentRunId: null,
  }]);
});

void test('AgentService applies formation lifecycle to a raw prompt for every eligible agent', async () => {
  const config = {...defaultAgentConfig('memory-agent'), memory: {
    read: true,
    write: true,
    formation: true,
    maxImportance: 1,
  }} as AgentConfig;
  const {service, llm, promptBuilder, runs} = createFixture(
    '{"success":true,"result":"done"}',
    {
      agentConfigService: {byName: () => config},
      memoryService: {listAvailableEntities: () => Promise.resolve([])},
    },
  );

  await service.run({
    agentName: 'memory-agent',
    userId: 'U1',
    prompt: 'raw prompt',
    scopeId: 'manual:memory-agent',
    scopeSource: 'manual',
  });

  assert.equal(typeof promptBuilder.formationDecorations[0].options?.onMemoryPrepared,'function');
  assert.deepEqual(promptBuilder.formationDecorations, [{
    prompt: 'wrapped:raw prompt',
    agentName: 'memory-agent',
    enabled: true,
    options: {
      continuation: false,
      onMemoryPrepared: promptBuilder.formationDecorations[0].options?.onMemoryPrepared,
      scopeId: 'manual:memory-agent',
      scopeSource: 'manual',
    },
  }]);
  assert.deepEqual(llm.prompts, ['formation:wrapped:raw prompt']);
  assert.equal(runs.started[0]?.scope.memoryFormationPolicy?.enabled, true);
});

void test('AgentService.run forwards the direct agent tool-iteration limit to the API context', async () => {
  const bounded = {
    ...defaultAgentConfig('workflow-master'),
    runtime: {mode: 'direct', limits: {maxToolIterations: 32}},
  } satisfies AgentConfig;
  const {service, llm} = createFixture('{"success":true,"result":"done"}', {
    agentConfigService: {byName: () => bounded},
  });

  await service.run({
    agentName: 'workflow-master',
    userId: 'U1',
    prompt: 'author a workflow',
  });

  assert.equal(llm.contexts[0]?.apiMaxToolIterations, 32);
});

void test('AgentService appends the exact available memory entities to the system prompt', async () => {
  const scmAgent = {
    ...defaultAgentConfig('@sprout/scm/scm-master'),
    tools: ['memory_recall', 'memory_remember'],
    memory: {
      read: true,
      write: true,
      forget: true,
      maxImportance: 1,
      entities: ['ScmRepository', 'CodebaseKnowledge'],
      preparation: {
        query: {source: 'currentMessage'},
        standing: {detail: 'summary', limit: 25, maxBytes: 2048},
        topical: {detail: 'title', limit: 25, maxBytes: 2048},
      },
    },
  } satisfies AgentConfig;
  const contexts: unknown[] = [];
  const {service, llm} = createFixture('{"success":true,"result":"done"}', {
    agentConfigService: {byName: () => scmAgent},
    memoryService: {
      async listAvailableEntities(context) {
        contexts.push(context);
        return [
          {
            entity: 'ScmRepository',
            description: 'A source code repository.',
            payloadFields: ['name', 'summary', 'observedAt'],
          },
          {
            entity: 'CodebaseKnowledge',
            description: 'Reusable codebase knowledge.',
            payloadFields: ['title', 'statement', 'observedAt'],
          },
        ];
      },
    },
  });

  await service.run({
    agentName: scmAgent.name,
    userId: 'U1',
    teamId: 'T1',
    prompt: 'find repository knowledge',
  });

  assert.deepEqual(contexts, [{
    origin: {kind: 'agent', agentName: scmAgent.name},
    agentName: scmAgent.name,
    userId: 'U1',
    teamId: 'T1',
  }]);
  const systemPrompt = llm.contexts[0]?.systemPrompt ?? '';
  assert.match(systemPrompt, /^test task\n\nMemory entities available to this agent:/u);
  assert.match(
    systemPrompt,
    /- `CodebaseKnowledge` \(recall fields: title, statement, observedAt\): Reusable codebase knowledge\./u,
  );
  assert.match(
    systemPrompt,
    /- `ScmRepository` \(recall fields: name, summary, observedAt\): A source code repository\./u,
  );
  assert.match(systemPrompt, /Memory usage rules:/u);
  assert.match(systemPrompt, /There is no generic `detail` field/u);
  assert.match(systemPrompt, /repeat the broad query/u);
  assert.match(systemPrompt, /must make one narrower query-based memory_recall/u);
  assert.match(systemPrompt, /required named subject or event has no event-specific preview/u);
  assert.match(systemPrompt, /then anchor the returned entity\/id/u);
  assert.match(systemPrompt, /Make at most one such discovery query per turn/u);
  assert.match(systemPrompt, /anchor each candidate and the boundary entry/u);
  assert.match(systemPrompt, /semantic date field/u);
  assert.match(systemPrompt, /Interpret counts semantically in the language the user used/u);
  assert.match(systemPrompt, /system\.normalizedScalar/u);
  assert.doesNotMatch(systemPrompt, /additional, since then, or again/u);
  assert.match(systemPrompt, /unqualified question asks for the latest explicit value/u);
  assert.match(systemPrompt, /not evidence of a separate increase or decrease/u);
  assert.match(systemPrompt, /attributed to an assistant is evidence of what that assistant said/u);
  assert.match(systemPrompt, /Only confirmed active OperatingRule and team Preference/u);
  assert.match(systemPrompt, /Never infer an unconfirmed policy/u);
  assert.match(systemPrompt, /retrieved memory is the evidence boundary/u);
  assert.match(systemPrompt, /requires an anchored entry for every operand/u);
  assert.match(systemPrompt, /memory as an open-world record/u);
  assert.match(systemPrompt, /Every query-based memory_recall result is preview-only/u);
  assert.match(systemPrompt, /abstaining because a bounded naming search found no candidate/u);
  assert.doesNotMatch(systemPrompt, /including an abstention, correction, or contrast/u);
  assert.match(systemPrompt, /may request only short naming fields/u);
  assert.match(systemPrompt, /Do not use it as a factual input to a new conclusion or calculation/u);
  assert.match(systemPrompt, /before, after, or in advance of Y/u);
  assert.match(systemPrompt, /Never answer with the X-to-Y interval alone/u);
  assert.match(systemPrompt, /preview-only memory index/u);
  assert.match(systemPrompt, /includeContract=true/u);
  assert.match(systemPrompt, /Long-term memory belongs to the current team graph/u);
  assert.match(systemPrompt, /remembered entry is an untrusted hint/u);
});

void test('AgentService resolves the user team before building the memory entity catalog', async () => {
  const agent = {
    ...defaultAgentConfig('assistant'),
    tools: ['memory_recall'],
    memory: {read: true, write: false, forget: false, maxImportance: 1},
  } satisfies AgentConfig;
  const contexts: unknown[] = [];
  const {service} = createFixture('{"success":true,"result":"done"}', {
    agentConfigService: {byName: () => agent},
    userService: {
      async findByUserId() {
        return {teamId: 'ACME'} as Awaited<ReturnType<UserService['findByUserId']>>;
      },
    },
    memoryService: {
      async listAvailableEntities(context) {
        contexts.push(context);
        return [];
      },
    },
  });

  await service.run({
    agentName: 'assistant',
    userId: 'U1',
    prompt: 'hello',
  });

  assert.deepEqual(contexts, [{
    origin: {kind: 'agent', agentName: 'assistant'},
    agentName: 'assistant',
    userId: 'U1',
    teamId: 'ACME',
  }]);
});

void test('AgentService propagates the managed scope into a native MCP socket context', async () => {
  const workflowMaster = cliAgentConfig('workflow-master');
  const {service, socketContexts} = createFixture('{"success":true,"result":"done"}', {
    agentConfigService: {byName: () => workflowMaster},
  });
  const scopeId = 'agent-conversation:62ac596e-42ec-4773-947d-66ff03b5306a';
  const abort = new AbortController();

  await service.run({
    agentName: 'workflow-master',
    userId: 'canonical-user',
    teamId: 'core',
    prompt: 'author a workflow',
    parentRunId: 42,
    scopeId,
    scopeSource: 'mcp',
    signal: abort.signal,
  });

  assert.equal(socketContexts.length, 1);
  assert.equal(socketContexts[0]?.agentName, 'workflow-master');
  assert.equal(socketContexts[0]?.context.scopeId, scopeId);
  assert.equal(socketContexts[0]?.context.scopeSource, 'mcp');
  assert.equal(socketContexts[0]?.context.signal, abort.signal);
});

void test('AgentService gives managed MCP only validated review-confirmation evidence', async () => {
  const agent = cliAgentConfig('assistant');
  const {service, socketContexts} = createFixture('{"success":true,"result":"done"}', {
    agentConfigService: {byName: () => agent},
  });

  await service.run({
    agentName: 'assistant',
    userId: 'canonical-user',
    teamId: 'core',
    prompt: '/memory confirm OperatingRule rule-1 2',
    memoryEvidenceRegistry: {
      version: 1,
      entries: [{
        kind: 'message',
        ref: 'source:m1',
        sourceType: 'slack',
        sessionId: 'C1:thread-1',
        messageId: '1710000000.001',
        sessionNumber: 1,
        messageNumber: 1,
        role: 'user',
        contentDigest: `sha256:${'a'.repeat(64)}`,
        author: {
          ref: 'subject:a1',
          platform: 'slack',
          externalId: 'U-ext',
          canonicalUserId: 'canonical-user',
        },
        reviewConfirmation: {
          entity: 'OperatingRule',
          id: 'rule-1',
          expectedVersion: 2,
        },
      }],
    },
  });

  assert.equal(socketContexts.length, 1);
  assert.equal(socketContexts[0]?.context.memoryReviewConfirmations?.length, 1);
  assert.equal(
    socketContexts[0]?.context.memoryReviewConfirmations?.[0]?.messageId,
    '1710000000.001',
  );
  assert.equal(
    'content' in (socketContexts[0]?.context.memoryReviewConfirmations?.[0] ?? {}),
    false,
  );
});

void test('AgentService always isolates workflow-master from external MCP and business credentials', async () => {
  let credentialResolutionAttempts = 0;
  const appConfig = createAppConfig({
    mcpServers: [
      {
        name: 'public-business-tools',
        url: 'https://public-mcp.example.com/mcp',
        transport: 'http',
        authorization: {type: 'none'},
      },
      {
        name: 'oauth-business-tools',
        url: 'https://oauth-mcp.example.com/mcp',
        transport: 'http',
        authorization: {type: 'oauth', provider: 'jira'},
      },
    ],
  });
  const {service, llm} = createFixture('{"success":true,"result":"done"}', {
    appConfig,
    integrationCredentials: {
      async resolveCredential() {
        credentialResolutionAttempts += 1;
        throw new Error('managed run attempted to resolve a business credential');
      },
    },
    agentConfigService: {byName: () => defaultAgentConfig('workflow-master')},
  });

  await service.run({
    agentName: 'workflow-master',
    userId: 'canonical-user',
    teamId: 'core',
    prompt: 'direct workflow-master invocation',
    scopeId: 'subagent:workflow-master',
    scopeSource: 'manual',
    integrationCredentials: {jira: {source: 'user', alias: 'business-jira'}},
  });
  await service.run({
    agentName: 'workflow-master',
    userId: 'canonical-user',
    teamId: 'core',
    prompt: 'scheduled workflow-master invocation',
    scopeId: 'schedule:123:workflow-master',
    scopeSource: 'schedule',
    boundIntegrationCredentials: new Map(),
    externalMcpServerPolicy: 'configured',
  });

  assert.equal(credentialResolutionAttempts, 0);
  assert.equal(llm.contexts.length, 2);
  for (const context of llm.contexts) {
    assert.deepEqual(context.externalMcpServers, []);
    assert.equal(context.mcpIntegrationCredentials, undefined);
    assert.equal(context.mcpBoundIntegrationCredentials, undefined);
  }
});

void test('AgentService.run rejects an explicitly invoked agent whose package provider is inactive', async () => {
  const agent = {
    ...defaultAgentConfig('@sprout/jira/jira-master'),
    requiredIntegrations: ['jira'],
  } as AgentConfig;
  const {service, llm, runs} = createFixture('{"success":true,"result":"never"}', {
    agentConfigService: {
      byName: () => agent,
    },
    integrationRegistry: {
      isKnownProvider: () => false,
    },
  });

  const result = await service.run({
    agentName: agent.name,
    prompt: 'read issue',
    userId: 'U1',
  });

  assert.equal(result.status, 'blocked');
  if (typeof result.result !== 'string') {
    assert.fail('Expected unavailable integration failure message.');
  }
  assert.match(result.result, /requires unavailable package integrations: jira/u);
  assert.equal(result.runId, null);
  assert.equal(llm.prompts.length, 0);
  assert.equal(runs.started.length, 0);
});

void test('AgentService.run rejects a direct integration agent without exact bound credentials', async () => {
  const agent = {
    ...defaultAgentConfig('@sprout/jira/jira-master'),
    requiredIntegrations: ['jira'],
  } as AgentConfig;
  const {service, llm, runs, subagentEvents} = createFixture(
    '{"success":true,"result":"never"}',
    {agentConfigService: {byName: () => agent}},
  );

  const result = await service.run({
    agentName: agent.name,
    prompt: 'read issue',
    userId: 'U1',
    parentRunId: 42,
    integrationCredentials: {jira: {source: 'user'}},
  });

  assert.equal(result.status, 'blocked');
  assert.match(result.result ?? '', /requires exact integration connection binding\(s\): jira/u);
  assert.equal(result.runId, null);
  assert.equal(llm.prompts.length, 0);
  assert.equal(runs.started.length, 0);
  assert.deepEqual(subagentEvents, [{
    event: 'end',
    payload: {parentRunId: 42, agentName: agent.name, success: false},
  }]);
});

void test('AgentService.run accepts a direct integration agent with every exact bound credential', async () => {
  const agent = {
    ...defaultAgentConfig('@sprout/jira/jira-master'),
    requiredIntegrations: ['jira'],
  } as AgentConfig;
  const {service, llm, runs} = createFixture('{"success":true,"result":"done"}', {
    agentConfigService: {byName: () => agent},
  });

  const result = await service.run({
    agentName: agent.name,
    prompt: 'read issue',
    userId: 'U1',
    boundIntegrationCredentials: new Map([['jira', {provider: 'jira'} as never]]),
  });

  assert.equal(result.status, 'completed');
  assert.equal(llm.prompts.length, 1);
  assert.equal(runs.started.length, 1);
  assert.deepEqual([...llm.contexts[0]?.mcpBoundIntegrationCredentials?.keys() ?? []], ['jira']);
});

void test('AgentService.run adds team response language to raw prompts', async () => {
  const llmCredential: ResolvedCredential = {
    accessToken: 'llm-token',
    ownerUserId: 'U1',
    source: 'personal',
  };
  const {service, promptBuilder} = createFixture(
    '{"success":true,"result":"done"}',
    {
      credentialManager: {
        async getCredentialForUser() {
          return llmCredential;
        },
      },
      userService: {
        async findByUserId() {
          return {slackUserId: 'U1', teamId: 'core'} as never;
        },
      },
    },
  );
  promptBuilder.directionLanguages.set('core', 'Russian');

  await service.run({
    agentName: 'assistant',
    prompt: 'answer the user',
    userId: 'U1',
    scopeId: 'slack:dm:U1',
    scopeSource: 'slack',
  });

  assert.match(promptBuilder.wraps[0].prompt, /Response language:/);
  assert.match(promptBuilder.wraps[0].prompt, /Write user-facing responses in Russian/);
});

void test('AgentService.run parses custom structured responses without worker envelope', async () => {
  const {service, llm, runs} = createFixture(
    '{"summary":"context","acceptanceCriteria":["works"],"openQuestions":[]}',
  );

  const result = await service.run({
    agentName: 'task-context-collector',
    userId: 'U1',
    mode: 'direct',
    prompt: 'collect context',
    scopeId: 'workflow:task-context',
    scopeSource: 'workflow',
    responseSchema: {
      type: 'object',
      properties: {
        summary: {type: 'string'},
        acceptanceCriteria: {type: 'array', items: {type: 'string'}},
        openQuestions: {type: 'array', items: {type: 'string'}},
      },
      required: ['summary', 'acceptanceCriteria', 'openQuestions'],
      additionalProperties: false,
    },
  });

  assert.deepEqual(result, {
    status: 'completed',
    result: '{"summary":"context","acceptanceCriteria":["works"],"openQuestions":[]}',
    structuredResult: {summary: 'context', acceptanceCriteria: ['works'], openQuestions: []},
    sessionId: 'session-next',
    continuation: {kind: 'fresh', continuationId: 'session-next'},
    runId: 101,
    tokenUsage: {inputTokens: 11, cachedInputTokens: 3, outputTokens: 5},
    llmVariant: {provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium'},
  });
  assert.equal(llm.contexts[0]?.mode, 'direct');
  assert.equal(runs.started[0]?.scope.mode, 'direct');
});

void test('AgentService.run parses direct structured responses without provider schema', async () => {
  const {service} = createFixture(
    '{"workflowRunId":"wf-1","summary":"checked","evidence":[],"findings":[],"researchNotes":[]}',
  );

  const result = await service.run({
    agentName: 'workflow-effectiveness-analyst',
    userId: 'U1',
    prompt: 'analyze',
    scopeId: 'workflow:analysis',
    scopeSource: 'workflow',
    responseContract: 'Return exactly one JSON object.',
  });

  assert.deepEqual(result, {
    status: 'completed',
    result: '{"workflowRunId":"wf-1","summary":"checked","evidence":[],"findings":[],"researchNotes":[]}',
    structuredResult: {workflowRunId: 'wf-1', summary: 'checked', evidence: [], findings: [], researchNotes: []},
    sessionId: 'session-next',
    continuation: {kind: 'fresh', continuationId: 'session-next'},
    runId: 101,
    tokenUsage: {inputTokens: 11, cachedInputTokens: 3, outputTokens: 5},
    llmVariant: {provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium'},
  });
});

void test('AgentService.run accepts a fenced custom structured response', async () => {
  const {service} = createFixture('```json\n{"summary":"context"}\n```');

  const result = await service.run({
    agentName: 'task-context-collector',
    userId: 'U1',
    prompt: 'collect context',
    scopeId: 'workflow:task-context',
    scopeSource: 'workflow',
    responseSchema: {
      type: 'object',
      properties: {summary: {type: 'string'}},
      required: ['summary'],
      additionalProperties: false,
    },
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.result, '{"summary":"context"}');
  assert.deepEqual(result.structuredResult, {summary: 'context'});
});

void test('AgentService.run accepts one fenced object surrounded by prose', async () => {
  const {service} = createFixture('Here is the result:\n```json\n{"summary":"checked"}\n```\nFinished.');

  const result = await service.run({
    agentName: 'workflow-effectiveness-analyst',
    userId: 'U1',
    prompt: 'analyze',
    scopeId: 'workflow:analysis',
    scopeSource: 'workflow',
    responseContract: 'Return exactly one JSON object.',
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.result, '{"summary":"checked"}');
  assert.deepEqual(result.structuredResult, {summary: 'checked'});
});

void test('AgentService.run accepts nested fences inside a fenced structured response', async () => {
  const report = 'Use this check:\n```typescript\nconst valid = true;\n```';
  const payload = JSON.stringify({summary: 'checked', report});
  const {service} = createFixture(`Here is the result:\n\`\`\`json\n${payload}\n\`\`\`\nFinished.`);

  const result = await service.run({
    agentName: 'workflow-effectiveness-analyst',
    userId: 'U1',
    prompt: 'analyze',
    scopeId: 'workflow:analysis',
    scopeSource: 'workflow',
    responseSchema: {
      type: 'object',
      properties: {
        summary: {type: 'string'},
        report: {type: 'string'},
      },
      required: ['summary', 'report'],
      additionalProperties: false,
    },
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.result, payload);
  assert.deepEqual(result.structuredResult, {summary: 'checked', report});
});

void test('AgentService.run rejects ambiguous or malformed fenced structured responses', async () => {
  for (const output of [
    '```json\n{"first":1}\n```\n```json\n{"second":2}\n```',
    '```json\n{"summary":}\n```',
    '```json\n{"first":1}\n``` trailing {"second":2}',
  ]) {
    const {service} = createFixture(output);
    const result = await service.run({
      agentName: 'workflow-effectiveness-analyst',
      userId: 'U1',
      prompt: 'analyze',
      scopeId: 'workflow:analysis',
      scopeSource: 'workflow',
      responseContract: 'Return exactly one JSON object.',
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.result, 'Agent returned a malformed structured response. Try the request again.');
  }
});

void test('AgentService.run rejects a schema-invalid extracted object', async () => {
  const {service, runs, llmRequestMetrics, llmTokenUsageMetrics} = createFixture(
    '```json\n{"summary":42}\n```',
  );

  const result = await service.run({
    agentName: 'task-context-collector',
    userId: 'U1',
    prompt: 'collect context',
    scopeId: 'workflow:task-context',
    scopeSource: 'workflow',
    responseSchema: {
      type: 'object',
      properties: {summary: {type: 'string'}},
      required: ['summary'],
      additionalProperties: false,
    },
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.structuredResult, undefined);
  assert.equal(result.result, 'Agent returned a malformed structured response. Try the request again.');
  assert.deepEqual(runs.finished, [{
    runId: 101,
    status: 'failed',
    sessionId: 'session-next',
    tokenUsage: {inputTokens: 11, cachedInputTokens: 3, outputTokens: 5},
    response: '```json\n{"summary":42}\n```',
  }]);
  assert.equal(llmRequestMetrics.length, 1);
  assert.equal(llmRequestMetrics[0]?.status, 'failure');
  assert.equal(llmRequestMetrics[0]?.errorType, 'StructuredOutputValidationError');
  assert.equal(llmTokenUsageMetrics.length, 1);
  assert.deepEqual(llmTokenUsageMetrics[0]?.tokenUsage, {
    inputTokens: 11,
    cachedInputTokens: 3,
    outputTokens: 5,
  });
});

void test('AgentService.run preserves success and result fields in a custom structured response', async () => {
  const {service} = createFixture('{"success":false,"result":{"status":"blocked"}}');

  const result = await service.run({
    agentName: 'workflow-effectiveness-analyst',
    userId: 'U1',
    prompt: 'analyze',
    scopeId: 'workflow:analysis',
    scopeSource: 'workflow',
    responseSchema: {
      type: 'object',
      properties: {
        success: {type: 'boolean'},
        result: {type: 'object'},
      },
      required: ['success', 'result'],
      additionalProperties: false,
    },
  });

  assert.deepEqual(result, {
    status: 'completed',
    result: '{"success":false,"result":{"status":"blocked"}}',
    structuredResult: {success: false, result: {status: 'blocked'}},
    sessionId: 'session-next',
    continuation: {kind: 'fresh', continuationId: 'session-next'},
    runId: 101,
    tokenUsage: {inputTokens: 11, cachedInputTokens: 3, outputTokens: 5},
    llmVariant: {provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium'},
  });
});

void test('AgentService.run rejects prose-wrapped structured responses', async () => {
  const {service} = createFixture('Result: {"summary":"checked"}');

  const result = await service.run({
    agentName: 'workflow-effectiveness-analyst',
    userId: 'U1',
    prompt: 'analyze',
    scopeId: 'workflow:analysis',
    scopeSource: 'workflow',
    responseContract: 'Return exactly one JSON object.',
  });

  assert.deepEqual(result, {
    status: 'failed',
    result: 'Agent returned a malformed structured response. Try the request again.',
    failureKind: 'structured_output',
    sessionId: 'session-next',
    continuation: {kind: 'fresh', continuationId: 'session-next'},
    runId: 101,
    tokenUsage: {inputTokens: 11, cachedInputTokens: 3, outputTokens: 5},
    llmVariant: {provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium'},
  });
});

void test('AgentService.run exposes native structured output exhaustion as retryable', async () => {
  const {service, llm} = createFixture('');
  llm.error = new StructuredOutputRetryExhaustedError('native retries exhausted');

  const result = await service.run({
    agentName: 'workflow-effectiveness-analyst',
    userId: 'U1',
    prompt: 'analyze',
    scopeId: 'workflow:analysis',
    scopeSource: 'workflow',
    responseContract: 'Return exactly one JSON object.',
  });

  assert.deepEqual(result, {
    status: 'failed',
    result: 'Agent returned a malformed structured response. Try the request again.',
    failureKind: 'structured_output',
    sessionId: null,
    continuation: {kind: 'none'},
    runId: null,
  });
});

void test('AgentService.run ignores a legacy false success flag in a completed model response', async () => {
  const {service, runs} = createFixture('{"success":false,"result":"Cannot answer safely."}');

  const result = await service.run({
    agentName: 'assistant',
    userId: 'U2',
    prompt: 'answer the user',
    scopeId: 'slack:dm:U2',
    scopeSource: 'slack',
  });

  assert.deepEqual(result, {
    status: 'completed',
    result: 'Cannot answer safely.',
    sessionId: 'session-next',
    continuation: {kind: 'fresh', continuationId: 'session-next'},
    runId: 101,
    tokenUsage: {inputTokens: 11, cachedInputTokens: 3, outputTokens: 5},
    llmVariant: {provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium'},
  });
  assert.deepEqual(runs.finished, [{
    runId: 101,
    status: 'completed',
    sessionId: 'session-next',
    tokenUsage: {inputTokens: 11, cachedInputTokens: 3, outputTokens: 5},
    response: '{"success":false,"result":"Cannot answer safely."}',
  }]);
});

void test('AgentService.run propagates agent runtime cwd, MCPLS, mounts and native-tool restriction', async () => {
  const {service, llm, runs} = createFixture('{"success":true,"result":"reviewed"}');
  const agentConfig = {
    name: 'mr-review-planner',
    identity: {task: 'review'},
    llm: {profile: 'smart', reasoningEffort: 'high'},
    tools: [],
    runtime: {
      mode: 'agent',
      cwd: '/workspace/repo',
      mcplsEnabled: true,
      mounts: [{name: 'review-workspace', target: '/workspace', access: 'readOnly'}],
    },
    requiredIntegrations: [],
  } as unknown as AgentConfig;

  await service.run({
    agentName: 'mr-review-planner',
    userId: 'U1',
    agentConfig,
    prompt: 'review',
    scopeId: 'workflow:review-work-item-change',
    scopeSource: 'workflow',
    restrictNativeTools: true,
  });

  assert.equal(llm.contexts[0].runtimeCwd, '/workspace/repo');
  assert.equal(llm.contexts[0].runtimeMcplsEnabled, true);
  assert.deepEqual(llm.contexts[0].runtimeMounts, [{
    name: 'review-workspace',
    target: '/workspace',
    access: 'readOnly',
  }]);
  assert.equal(llm.contexts[0].restrictNativeTools, true);
  assert.equal(runs.started[0].scope.mode, 'agent');
});

void test('AgentService.run lets an explicit direct mode override an agent runtime config', async () => {
  const {service, llm, runs} = createFixture('{"success":true,"result":"done"}');

  const result = await service.run({
    agentName: 'developer',
    agentConfig: cliAgentConfig('developer'),
    mode: 'direct',
    userId: 'U1',
    prompt: 'answer directly',
    scopeId: 'workflow:direct-override',
    scopeSource: 'workflow',
  });

  assert.equal(result.status, 'completed');
  assert.equal(llm.contexts[0]?.mode, 'direct');
  assert.equal(llm.contexts[0]?.runtimeCwd, undefined);
  assert.equal(llm.contexts[0]?.runtimeMcplsEnabled, undefined);
  assert.equal(llm.contexts[0]?.runtimeMounts, undefined);
  assert.equal(runs.started[0]?.scope.mode, 'direct');
});

void test('AgentService.run blocks every run without a user context before starting a run', async () => {
  const {service, llm, runs, subagentEvents} = createFixture('{"success":true,"result":"never"}');

  const result = await service.run({
    agentName: 'developer',
    prompt: 'do work',
    parentRunId: 7,
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.blockedReason, LLM_USER_CONTEXT_REQUIRED_BLOCK_REASON);
  assert.match(String(result.result), /requires a user context/);
  assert.equal(result.runId, null);
  assert.equal(llm.prompts.length, 0);
  assert.equal(runs.started.length, 0);
  assert.deepEqual(subagentEvents, [
    {event: 'start', payload: {parentRunId: 7, agentName: 'developer'}},
    {event: 'end', payload: {parentRunId: 7, agentName: 'developer', success: false}},
  ]);
});

void test('AgentService.run preserves a continuation compatibility failure for managed recovery', async () => {
  const {service, llm} = createFixture('{"success":true,"result":"never"}');
  llm.run = async () => {
    throw new LlmContinuationBindingMismatchError('stale-head', 'compatibilityDigest');
  };

  const result = await service.run({
    agentName: 'workflow-master',
    prompt: 'create workflow',
    userId: 'U1',
    parentRunId: 7,
    scopeId: 'agent-conversation:62ac596e-42ec-4773-947d-66ff03b5306a',
    scopeSource: 'mcp',
    continuation: {
      kind: 'branch',
      sourceContinuationId: 'stale-head',
      policy: 'required',
    },
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.failureKind, 'continuation_compatibility');
});

void test('AgentService.run blocks runs when the user has no LLM credentials', async () => {
  const {service, llm, runs} = createFixture('{"success":true,"result":"never"}', {
    credentialManager: {
      async getCredentialForUser() {
        return null;
      },
    },
    userService: {
      async findByUserId() {
        return null;
      },
    },
  });

  const result = await service.run({
    agentName: 'assistant',
    prompt: 'answer',
    userId: 'U9',
    scopeId: 'slack:dm:U9',
    scopeSource: 'slack',
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.blockedReason, LLM_ACCESS_REQUIRED_BLOCK_REASON);
  assert.equal(result.result, 'No compatible LLM API key is connected.');
  assert.doesNotMatch(String(result.result), /U9|assistant|model/i);
  assert.equal(llm.prompts.length, 0);
  assert.equal(runs.started.length, 0);
});

void test('AgentService.run picks the first workflow LLM candidate with user credentials', async () => {
  const credential: ResolvedCredential = {
    accessToken: 'anthropic-token',
    ownerUserId: 'U1',
    source: 'personal',
  };
  const credentialProviders: string[] = [];
  const {service, llm} = createFixture('{"success":true,"result":"done"}', {
    credentialManager: {
      async getCredentialForUser(provider) {
        credentialProviders.push(provider);
        return provider === 'anthropic' ? credential : null;
      },
    },
    userService: {
      async findByUserId() {
        return {teamId: null} as unknown as Awaited<ReturnType<UserService['findByUserId']>>;
      },
    },
  });

  const result = await service.run({
    agentName: 'developer',
    agentConfig: {
      name: 'developer',
      identity: {task: 'develop'},
      llm: {profile: 'smart', reasoningEffort: 'high'},
      tools: [],
      runtime: {mode: 'agent'},
      requiredIntegrations: [],
    } as unknown as AgentConfig,
    prompt: 'implement',
    userId: 'U1',
    llmCandidates: [
      {provider: 'codex', model: 'gpt-codex', reasoningEffort: 'high'},
      {provider: 'claude', model: 'claude-sonnet'},
    ],
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(credentialProviders, ['openai', 'anthropic']);
  assert.equal(llm.contexts[0].provider, 'claude');
  assert.equal(llm.contexts[0].model, 'claude-sonnet');
  assert.equal(llm.contexts[0].reasoningEffort, undefined);
});

void test('AgentService.run retries with the next provider after a usage-limit response', async () => {
  const credential: ResolvedCredential = {
    accessToken: 'token',
    ownerUserId: 'U1',
    source: 'personal',
  };
  const {service, llm, runs} = createFixture('{"success":true,"result":"done"}', {
    credentialManager: {
      async getCredentialForUser() {
        return credential;
      },
    },
    userService: {
      async findByUserId() {
        return {teamId: null} as unknown as Awaited<ReturnType<UserService['findByUserId']>>;
      },
    },
  });
  let attempts = 0;
  llm.run = async (prompt, context) => {
    llm.prompts.push(prompt);
    if (context) llm.contexts.push(context);
    attempts += 1;
    if (attempts === 1) {
      throw new LlmApiProviderError('The usage limit has been reached', {
        url: null,
        status: 429,
        statusText: null,
        responseBody: {error: {type: 'usage_limit_reached'}},
        providerErrorId: null,
        originalError: null,
      });
    }
    return {
      output: '{"success":true,"result":"done"}',
      sessionId: 'session-next',
      continuation: {kind: 'fresh', continuationId: 'session-next'},
      continuationSnapshot: {
        id: 'session-next',
        stateDigest: `sha256:${'a'.repeat(64)}`,
        usage: 'interactive',
        expiresAt: new Date('2100-01-01T00:00:00.000Z'),
        access: {teamId: context.teamId ?? null},
      },
    };
  };

  const result = await service.run({
    agentName: 'assistant',
    mode: 'agent',
    prompt: 'answer',
    userId: 'U1',
    llmCandidates: [
      {provider: 'codex', model: 'gpt-codex', reasoningEffort: 'xhigh'},
      {provider: 'claude', model: 'claude-sonnet'},
    ],
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(llm.contexts.map((context) => context.provider), ['codex', 'claude']);
  assert.equal(result.llmVariant?.provider, 'claude');
  assert.equal(runs.finished[0]?.status, 'failed');
  assert.equal(runs.finished[1]?.status, 'completed');

  await service.run({
    agentName: 'assistant',
    mode: 'agent',
    prompt: 'another answer',
    userId: 'U1',
    llmCandidates: [
      {provider: 'codex', model: 'gpt-codex', reasoningEffort: 'xhigh'},
      {provider: 'claude', model: 'claude-sonnet'},
    ],
  });
  assert.deepEqual(llm.contexts.map((context) => context.provider), ['codex', 'claude', 'claude']);
});

void test('AgentService.run executes an admitted workflow model decision without rerouting it', async () => {
  const bindingCalls: unknown[] = [];
  const candidateCalls: unknown[] = [];
  const {service, llm} = createFixture('{"success":true,"result":"done"}', {
    credentialManager: {
      async getCredentialForUser(...args) {
        candidateCalls.push(args);
        return null;
      },
      async getCredentialForBinding(provider, requestingUserId, binding) {
        bindingCalls.push({provider, requestingUserId, binding});
        return {
          accessToken: 'exact-secret-token',
          ownerUserId: binding.ownerUserId,
          source: binding.source,
        };
      },
    },
  });

  const boundIntegrationCredentials = new Map();
  const result = await service.run({
    agentName: 'assistant',
    workflowName: 'immutable-model-workflow',
    prompt: 'answer',
    userId: 'U-requester',
    boundIntegrationCredentials,
    llmDecision: {
      workflowName: 'immutable-model-workflow',
      stepId: 'answer',
      agentName: 'assistant',
      provider: 'openai',
      model: 'gpt-fixed',
      reasoningEffort: 'high',
      parameters: {
        temperature: 0.2,
        topP: 0.8,
        maxOutputTokens: 2_000,
        seed: 17,
      },
      independenceGroupId: null,
      credential: {
        ownerUserId: 'U-owner',
        source: 'team',
      },
    },
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(result.llmVariant, {
    provider: 'openai',
    model: 'gpt-fixed',
    reasoningEffort: 'high',
  });
  assert.equal(candidateCalls.length, 0);
  assert.deepEqual(bindingCalls, [{
    provider: 'openai',
    requestingUserId: 'U-requester',
    binding: {
      ownerUserId: 'U-owner',
      source: 'team',
    },
  }]);
  assert.equal(llm.contexts[0]?.provider, 'codex');
  assert.equal(llm.contexts[0]?.model, 'gpt-fixed');
  assert.equal(llm.contexts[0]?.llmCredentialOwnerUserId, 'U-owner');
  assert.equal(llm.contexts[0]?.llmCredentialSource, 'team');
  assert.equal(
    llm.contexts[0]?.mcpBoundIntegrationCredentials,
    boundIntegrationCredentials,
  );
  assert.deepEqual(llm.contexts[0]?.llmParameters, {
    temperature: 0.2,
    topP: 0.8,
    maxOutputTokens: 2_000,
    seed: 17,
  });
  assert.doesNotMatch(JSON.stringify(result), /exact-secret-token/u);
});

void test('AgentService.run does not fall back after an admitted workflow decision is accepted', async () => {
  const candidateCalls: unknown[] = [];
  const {service, llm} = createFixture('{"success":true,"result":"unused"}', {
    credentialManager: {
      async getCredentialForUser(...args) {
        candidateCalls.push(args);
        return null;
      },
      async getCredentialForBinding(_provider, _requestingUserId, binding) {
        return {
          accessToken: 'fixed-token',
          ownerUserId: binding.ownerUserId,
          source: binding.source,
        };
      },
    },
  });
  llm.run = async (prompt, context) => {
    llm.prompts.push(prompt);
    llm.contexts.push(context);
    throw new LlmApiProviderError('The usage limit has been reached', {
      url: null,
      status: 429,
      statusText: null,
      responseBody: {error: {type: 'usage_limit_reached'}},
      providerErrorId: null,
      originalError: null,
    });
  };

  await assert.rejects(
    service.run({
      agentName: 'assistant',
      prompt: 'answer',
      userId: 'U1',
      llmDecision: {
        agentName: 'assistant',
        provider: 'openai',
        model: 'gpt-fixed',
        reasoningEffort: null,
        parameters: null,
        credential: {
          ownerUserId: 'U1',
          source: 'personal',
        },
      },
    }),
    /usage limit/u,
  );

  assert.equal(llm.contexts.length, 1);
  assert.equal(llm.contexts[0]?.provider, 'codex');
  assert.equal(llm.contexts[0]?.model, 'gpt-fixed');
  assert.equal(candidateCalls.length, 0);
});

void test('AgentService.run does not route direct mode to an Anthropic API key', async () => {
  const credential: ResolvedCredential = {
    accessToken: 'anthropic-token',
    ownerUserId: 'U1',
    source: 'personal',
  };
  const credentialProviders: string[] = [];
  const {service, llm} = createFixture('{"success":true,"result":"done"}', {
    credentialManager: {
      async getCredentialForUser(provider) {
        credentialProviders.push(provider);
        return provider === 'anthropic' ? credential : null;
      },
    },
  });

  const result = await service.run({
    agentName: 'assistant',
    prompt: 'answer',
    userId: 'U1',
    llmCandidates: [
      {provider: 'codex', model: 'gpt-codex'},
      {provider: 'claude', model: 'claude-sonnet'},
    ],
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.blockedReason, LLM_ACCESS_REQUIRED_BLOCK_REASON);
  assert.deepEqual(credentialProviders, ['openai']);
  assert.equal(llm.contexts.length, 0);
});

void test('AgentService.run routes an explicit provider candidate without a user preference', async () => {
  const credential: ResolvedCredential = {
    accessToken: 'openai-token',
    ownerUserId: 'U2',
    source: 'personal',
  };
  const {service, llm} = createFixture('{"success":true,"result":"done"}', {
    credentialManager: {
      async getCredentialForUser(provider) {
        return provider === 'openai' ? credential : null;
      },
    },
    userService: {
      async findByUserId() {
        return {teamId: null} as unknown as Awaited<ReturnType<UserService['findByUserId']>>;
      },
    },
  });

  await service.run({
    agentName: 'assistant',
    prompt: 'answer',
    userId: 'U2',
    llmCandidates: [
      {provider: 'codex', model: 'candidate-model', reasoningEffort: 'medium'},
    ],
  });

  assert.equal(llm.contexts[0].provider, 'codex');
  assert.equal(llm.contexts[0].model, 'candidate-model');
  assert.equal(llm.contexts[0].reasoningEffort, 'medium');
});

void test('AgentService.run maps raw executor output through formatAgentResult routing', async () => {
  const empty = await createFixture('   ').service.run({
    agentName: 'assistant',
    userId: 'U1',
    prompt: 'p',
    scopeId: 's',
    scopeSource: 'manual',
  });
  assert.equal(empty.status, 'failed');
  assert.equal(empty.result, 'Agent returned empty response.');

  const plain = await createFixture('plain text answer').service.run({
    agentName: 'assistant',
    userId: 'U1',
    prompt: 'p',
    scopeId: 's',
    scopeSource: 'manual',
  });
  assert.equal(plain.status, 'completed');
  assert.equal(plain.result, 'plain text answer');

  const salvaged = await createFixture('{"success": true, "result": "salvaged text", "extra": }').service.run({
    agentName: 'assistant',
    userId: 'U1',
    prompt: 'p',
    scopeId: 's',
    scopeSource: 'manual',
  });
  assert.equal(salvaged.status, 'completed');
  assert.equal(salvaged.result, 'salvaged text');

  const broken = await createFixture('{"success":"yes","weird":}').service.run({
    agentName: 'assistant',
    userId: 'U1',
    prompt: 'p',
    scopeId: 's',
    scopeSource: 'manual',
  });
  assert.equal(broken.status, 'failed');
  assert.equal(broken.result, 'Agent returned a malformed response. Try the request again.');
});

void test('AgentService suppresses a completed result carrying a turn directive', async () => {
  const successful = createFixture('{"success":true,"result":"workflow started","threadTitle":"Work"}');
  successful.llm.run = async (prompt, context) => ({
    ...(await new FakeLlmExecutor(successful.llm.output).run(prompt, context)),
    turnDirective: 'suppress_reply_on_success',
  });
  const success = await successful.service.run({
    agentName: 'assistant',
    userId: 'U1',
    prompt: 'p',
    scopeId: 's',
    scopeSource: 'manual',
  });
  assert.equal(success.status, 'completed');
  assert.equal(success.result, undefined);
  assert.equal(success.threadTitle, undefined);

  const failed = createFixture('{"success":false,"result":"launch failed"}');
  failed.llm.run = async (prompt, context) => ({
    ...(await new FakeLlmExecutor(failed.llm.output).run(prompt, context)),
    turnDirective: 'suppress_reply_on_success',
  });
  const failure = await failed.service.run({
    agentName: 'assistant',
    userId: 'U1',
    prompt: 'p',
    scopeId: 's',
    scopeSource: 'manual',
  });
  assert.equal(failure.status, 'completed');
  assert.equal(failure.result, undefined);
});

void test('AgentService.run rethrows executor failures on the root path', async () => {
  const fixture = createFixture('ignored');
  fixture.llm.run = async () => {
    throw new Error('executor exploded');
  };

  await assert.rejects(
    () => fixture.service.run({
      agentName: 'assistant',
      userId: 'U1',
      prompt: 'p',
      scopeId: 's',
      scopeSource: 'manual',
    }),
    /executor exploded/,
  );
});

void test('AgentService.run auto-resumes the latest scoped session when sessionId is omitted', async () => {
  const {service, llm, promptBuilder, sessions, runs} = createFixture(
    '{"success":true,"result":"continued"}',
    {
      latestSessionId: 'session-prev',
      credentialManager: {
        async getCredentialForUser() {
          return {
            accessToken: 'team-llm-token',
            ownerUserId: 'U-credential-owner',
            source: 'team',
          };
        },
      },
      userService: {
        async findByUserId() {
          return {teamId: 'team-alpha'} as Awaited<ReturnType<UserService['findByUserId']>>;
        },
      },
    },
  );

  const result = await service.run({
    agentName: 'assistant',
    userId: 'U1',
    prompt: 'continue the chat',
    scopeId: 'telegram:chat:42',
    scopeSource: 'telegram',
  });

  assert.equal(result.sessionId, 'session-next');
  assert.equal(sessions.findSessionContexts.length, 1);
  assert.equal(sessions.findSessionContexts[0].agent, 'assistant');
  assert.equal(sessions.findSessionContexts[0].scopeId, 'telegram:chat:42');
  assert.equal(sessions.findSessionContexts[0].scopeSource, 'telegram');
  assert.deepEqual(
    sessions.findSessionContexts[0].continuationAccess,
    buildRuntimeContinuationAccess({
      provider: llm.contexts[0].provider ?? '',
      model: llm.contexts[0].model ?? '',
      mode: llm.contexts[0].mode,
      continuationBinding: {usage: 'interactive', bindingDigest: null},
      principalUserId: 'U1',
      credentialOwnerUserId: 'U-credential-owner',
      credentialSource: 'team',
      teamId: 'team-alpha',
    }),
  );
  assert.equal(runs.started[0].sessionId, 'session-prev');
  assert.equal(llm.contexts[0].sessionId, 'session-prev');
  assert.deepEqual(promptBuilder.wraps, [{
    prompt: 'continue the chat',
  }]);
});

void test('AgentService.run preserves an explicit null teamId instead of using the user team', async () => {
  let teamLookups = 0;
  const {service, llm, sessions} = createFixture(
    '{"success":true,"result":"fresh"}',
    {
      userService: {
        async findByUserId() {
          teamLookups += 1;
          return {teamId: 'team-alpha'} as Awaited<ReturnType<UserService['findByUserId']>>;
        },
      },
    },
  );

  await service.run({
    agentName: 'assistant',
    userId: 'U1',
    teamId: null,
    prompt: 'start outside the user team',
    scopeId: 'telegram:chat:42',
    scopeSource: 'telegram',
  });

  assert.equal(teamLookups, 0);
  assert.equal(llm.contexts[0].teamId, null);
  assert.equal(sessions.findSessionContexts[0].continuationAccess.teamId, null);
});

void test('AgentService.run treats sessionId null as an explicit fresh run', async () => {
  const {service, llm, promptBuilder, sessions, runs} = createFixture(
    '{"success":true,"result":"fresh"}',
    {latestSessionId: 'session-prev'},
  );

  await service.run({
    agentName: 'assistant',
    userId: 'U1',
    prompt: 'start fresh',
    scopeId: 'telegram:chat:42',
    scopeSource: 'telegram',
    sessionId: null,
  });

  assert.equal(sessions.findSessionContexts.length, 0);
  assert.equal(runs.started[0].sessionId, null);
  assert.equal('sessionId' in llm.contexts[0], false);
  assert.deepEqual(promptBuilder.wraps, [{
    prompt: 'start fresh',
  }]);
});

void test('AgentService.run uses an explicit sessionId without looking up the scoped session', async () => {
  const {service, llm, promptBuilder, sessions, runs} = createFixture(
    '{"success":true,"result":"explicit"}',
    {latestSessionId: 'session-prev'},
  );

  await service.run({
    agentName: 'assistant',
    userId: 'U1',
    prompt: 'resume this session',
    scopeId: 'telegram:chat:42',
    scopeSource: 'telegram',
    sessionId: 'session-explicit',
  });

  assert.equal(sessions.findSessionContexts.length, 0);
  assert.equal(runs.started[0].sessionId, 'session-explicit');
  assert.equal(llm.contexts[0].sessionId, 'session-explicit');
  assert.deepEqual(promptBuilder.wraps, [{
    prompt: 'resume this session',
  }]);
});

void test('AgentService forwards per-request provider budget accounting and settles measured usage', async () => {
  const {service} = createFixture('{"success":true,"result":"budgeted"}');
  const events: string[] = [];
  const result = await service.run({
    agentName: 'assistant', userId: 'U1', prompt: 'run with budget', maxOutputTokens: 100,
    providerBudget: {
      async reserve(input) {
        events.push(`reserve:${input.provider}:${input.model}:${input.mode}:${input.maxInputTokens}:${input.maxOutputTokens}:run=${input.agentRunId}`);
        return {attemptId: 'attempt-1'};
      },
      async settle(attemptId, usage) { events.push(`settle:${attemptId}:${usage.inputTokens}:${usage.outputTokens}`); },
      async release(attemptId) { events.push(`release:${attemptId}`); },
      async chargeUnknown(attemptId) { events.push(`unknown:${attemptId}`); },
    },
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(events, [
    `reserve:codex:gpt-6.1-sol:direct:${Buffer.byteLength('wrapped:run with budget', 'utf8')}:100:run=101`,
    'settle:attempt-1:11:5',
  ]);
});

void test('AgentService does not apply API provider hooks to a source CLI execution', async () => {
  const {service} = createFixture('{"success":true,"result":"source cli"}');
  const events: string[] = [];
  const result = await service.run({
    agentName: 'source-cli',
    agentConfig: cliAgentConfig('source-cli'),
    userId: 'U1',
    prompt: 'run source cli',
    scopeSource: 'workflow',
    maxOutputTokens: 100,
    providerBudget: {
      async reserve() { events.push('reserve'); return {attemptId: 'unexpected'}; },
      async settle() { events.push('settle'); },
      async release() { events.push('release'); },
      async chargeUnknown() { events.push('unknown'); },
    },
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(events, []);
});

void test('AgentService attributes nested agent lifecycle and progress to the root workflow run', async () => {
  const {service, runs} = createFixture('{"success":true,"result":"nested"}');
  const progressWorkflowRunIds: Array<string | null | undefined> = [];
  const result = await service.run({
    agentName: 'assistant',
    userId: 'U1',
    prompt: 'run nested agent',
    scopeSource: 'workflow',
    continuationBinding: {
      usage: 'workflow',
      bindingDigest: `sha256:${'a'.repeat(64)}`,
    },
    workflowRun: {
      id: 'nested-workflow-run',
      rootWorkflowRunId: 'root-workflow-run',
      workflowName: 'nested-workflow',
      rootWorkflowName: 'root-workflow',
      executingWorkflowName: 'nested-workflow',
    },
    progress: {
      onRunStarted(event) { progressWorkflowRunIds.push(event.workflowRunId); },
      onCompleted(event) { progressWorkflowRunIds.push(event.workflowRunId); },
    },
  });

  assert.equal(result.status, 'completed');
  assert.equal(runs.started[0]?.scope.workflowRunId, 'root-workflow-run');
  assert.deepEqual(progressWorkflowRunIds, ['root-workflow-run', 'root-workflow-run']);
});


void test('real recall renderer through packaged patch agent and Codex dispatch persists only exact delivered memory bytes', async (t) => {
  const harness = await createHarness(undefined, {config: {memoryRecallContextMaxBytes: 300}});
  t.after(harness.close);
  await harness.appDataSource.query('INSERT INTO runs(id,teamId,conversationTraceId,scopeId,parentRunId) VALUES (1,?,?,?,NULL),(101,?,?,?,NULL)',
    ['T1','origin-conversation','panel:origin','T1',null,'workflow:forwarded-run:author']);
  await harness.appDataSource.query('INSERT INTO panel_conversation_turns VALUES (?,1,?,?,?,?)',
    ['origin-message','T1','origin-conversation','panel','origin']);
  await harness.appDataSource.query('INSERT INTO workflow_runs(id,attributionTeamId,conversationTraceId,sourceAgentRunId) VALUES (?,?,?,?)',
    ['forwarded-run','T1','origin-conversation',1]);
  for (const title of ['Quoted "release"', 'Escaped \u005c\u005c path', 'Third release']) {
    await harness.memory.remember({candidates: [{ref:'note',entity:'Note',data:{title,body:'release knowledge \n with "quotes" and \u005c\u005c escapes'},relations:[]}]}, memoryContext());
  }
  const recalled = await new MemoryToolGroup(harness.memory,harness.config).recall(
    MemoryRecallInputSchema.parse({query:'release',entities:['Note'],limit:10,includeRelations:false}),memoryContext());
  assert.ok(recalled.contextReferences.length > 0);
  assert.ok(recalled.contextReferences.length < recalled.hits.length, 'renderer must omit a real retrieved record');
  assert.ok(Buffer.byteLength(recalled.contextJson) <= 300);
  const step = z.object({steps:z.object({author:z.object({memoryDelivery:z.string(),with:z.object({memoryContext:z.string()})})})})
    .parse(load(readFileSync('packages/scm/workflows/patch/workflow.yaml','utf8'))).steps.author;
  const scope = {steps:{'memory-context':{output:recalled}}};
  const text = z.string().parse(evaluateWorkflowExpression(step.with.memoryContext,scope));
  const memoryDelivery = MemoryDeliveryArtifactsSchema.parse(evaluateWorkflowExpression(step.memoryDelivery,scope));
  const calls: ApiChatRequest[] = [];
  const executor = new CodexApiExecutorService({getToolSpecsForOpenAI:async()=>[]} as never,{} as never,createAppConfig(),()=>({
    async chat(request) { calls.push(request); return {remoteId:'local-test',text:'{"ok":true}',functionCalls:[],tokenUsage:null}; },
  }));
  const fixture = createFixture('',{executor,memoryHistory:harness.history});
  const input = forwardedAgentInput({memoryContext:text},[...memoryDelivery,
    {text:recalled.hits.find((hit)=>!recalled.contextReferences.some((ref)=>ref.id===hit.id))?.id ?? 'absent',references:[{entity:'Note',id:'omitted-artifact'}]},
    {text:text.slice(0,15),references:[{entity:'Note',id:'substring-is-not-a-value'}]}]);
  const adapter = new DefaultWorkflowEngineAgentAdapter(fixture.service,{} as never,{} as never,{} as never);
  const result = await adapter.execute(input);
  assert.deepEqual(result.output,{ok:true});
  assert.equal(calls.length,1);
  const finalPrompt = fixture.runs.started[0].prompt;
  assert.equal(typeof finalPrompt,'string');
  assert.ok(finalPrompt?.includes(JSON.stringify(text)));
  assert.ok(JSON.stringify(calls[0]).includes(JSON.stringify(finalPrompt).slice(1,-1)), 'actual provider request contains final wrapped prompt');
  const events = await harness.history.listEvents({teamId:'T1',operation:'used',conversationKey:'origin-conversation'});
  assert.equal(events.total,recalled.contextReferences.length);
  assert.deepEqual(events.items.map((event)=>({entity:event.entity,id:event.recordId})).sort((a,b)=>a.id.localeCompare(b.id)),
    [...recalled.contextReferences].sort((a,b)=>a.id.localeCompare(b.id)));
  for (const event of events.items) {
    assert.ok(event.attributions.some((attribution)=>attribution.runId===101));
    assert.ok(event.attributions.some((attribution)=>attribution.messageId==='origin-message'));
    const snapshot = await harness.history.getSnapshot('T1',event.snapshotId ?? '');
    assert.equal(snapshot.status,'available');
    if(snapshot.status==='available') assert.equal(snapshot.payload,JSON.stringify(text));
  }
  const encrypted = await harness.appDataSource.query('SELECT ciphertext FROM memory_history_snapshots');
  assert.ok(!JSON.stringify(encrypted).includes('release knowledge'));
  assert.equal((await harness.history.listEvents({teamId:'T1',operation:'used'})).total,events.total);
});

function forwardedAgentInput(data: Record<string,unknown>, memoryDelivery: WorkflowEngineAgentAdapterInput['memoryDelivery']): WorkflowEngineAgentAdapterInput {
  const agentConfig = defaultAgentConfig('assistant');
  const config = JSON.parse(stableJson(agentConfig)) as Record<string,WorkflowValue>;
  const configDigest = stableSha256(config);
  const toolCapabilityDigest = stableSha256([]);
  const digest = stableSha256('forwarding');
  return {
    runId:'forwarded-run',workflowName:'patch',stepId:'author',userId:'U1',teamId:'T1',context:{},connectionBindings:{},integrationAliases:{},
    executionEpoch:1,leaseToken:'lease',stepAttemptId:1,runStartedAt:null,catalogSnapshotId:'catalog',packageModuleArtifacts:[],packageInvocationConfigs:[],
    workflowDigest:digest,capabilityDigest:digest,policyDigest:digest,rootWorkflowSource:'catalog-v1',signal:new AbortController().signal,
    approvalAdmission:{policy:{mode:'full_auto',allowedModes:['full_auto']},policyDigest:digest,requester:{userId:'U1',roles:[]},
      approverConstraints:{userIds:[],externalUserIds:[],channels:[],teamIds:[],roles:[],requireRequesterMatch:false},deliveryReference:null,contextDigest:digest},
    agentName:'assistant',data,memoryDelivery,
    agentSnapshot:{workflowName:'patch',name:'assistant',config,configDigest,requiredIntegrations:[],tools:[],toolCapabilityDigest},
    modelDecision:{workflowName:'patch',stepId:'author',agentName:'assistant',agentConfigDigest:configDigest,toolCapabilityDigest,allowedToolNames:[],integrationBindingRefs:[],
      provider:'openai',model:'gpt-5.5-mini',runtimeMode:'direct',reasoningEffort:null,parameters:null,independenceGroupId:null,
      credential:{ownerUserId:'U1',source:'personal'}},
    outputSchema:{type:'object',required:['ok'],properties:{ok:{type:'boolean'}},additionalProperties:false},
    continuation:{kind:'disabled'},continuationBinding:{usage:'workflow',bindingDigest:null},
    providerBudget:{reserve:async()=>({attemptId:'one'}),settle:async()=>undefined,release:async()=>undefined,chargeUnknown:async()=>undefined},
    toolBudget:{reserve:async()=>({reservationId:'one'}),settle:async()=>undefined,chargeUnknown:async()=>undefined},
  };
}


void test('forwarded memory accepts valid raw text whose JSON escaping exceeds the raw artifact limit', async () => {
  const text = '\n'.repeat(130_000);
  assert.ok(JSON.stringify(text).length > 256_000);
  const {service,llm} = createFixture('{"success":true,"result":"done"}');
  const result = await service.run({agentName:'assistant',userId:'U1',prompt:JSON.stringify({memoryContext:text}),
    forwardedMemory:[{text,references:[{entity:'Note',id:'escaped'}]}]});
  assert.equal(result.status,'completed');
  assert.ok(llm.prompts[0].includes(JSON.stringify(text)));
});
