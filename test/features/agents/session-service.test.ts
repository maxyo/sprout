import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {Test} from '@nestjs/testing';
import {EventEmitter2} from '@nestjs/event-emitter';
import {buildContinuationAccess} from '../../../src/features/agents/llm/continuations/continuation-access';
import {
  LLM_SESSION_CLEARED_EVENT,
  LlmSessionService,
  type LlmSessionClearedEvent,
} from '../../../src/features/agents/llm/llm-session.service';
import {RunLifecycleService} from '../../../src/features/agents/llm/run-lifecycle.service';
import {
  LlmContinuationRepository,
} from '../../../src/platform/persistence/repositories/llm-continuation.repository';
import type {LlmContinuationAccess} from '../../../src/features/agents/llm/sessions/llm-continuation.types';
import {RunRepository} from '../../../src/platform/persistence/repositories/run.repository';
import {AppConfig} from '../../../src/platform/config/app.config';
import {resolveLlmInstructionBundle} from '../../../src/features/agents/llm/internal/llm-instructions';
import type {RunPromptMetadataV1} from '../../../src/features/agents/llm/run-prompt-metadata';
import {createAppConfig} from '../../helpers/config.helper';

function createRunRepository(overrides: Record<string, unknown> = {}) {
  const findCalls: Array<{
    agent: string;
    issueKey?: string;
    scopeId?: string;
    scopeSource?: string;
    provider?: string | null;
  }> = [];
  const created: Array<{
    agent: string;
    issueKey?: string;
    scopeId?: string;
    scopeSource?: string;
    llmCredentialOwnerUserId?: string;
    llmCredentialSource?: string;
    mode: string;
    workflowRunId?: string | null;
    sessionId: string | null;
    promptMetadata?: RunPromptMetadataV1;
  }> = [];
  const finished: Array<{
    id: number;
    status: string;
    sessionId: string | null;
    tokenUsage: {inputTokens: number | null; cachedInputTokens: number | null; outputTokens: number | null} | null;
  }> = [];

  return {
    findCalls,
    created,
    finished,
    async findLatestByAgent(agent: string, issueKey?: string, scopeId?: string, scopeSource?: string, provider?: string | null) {
      findCalls.push({agent, issueKey, scopeId, scopeSource, provider});
      return null;
    },
    async findByWorkflowRunId() {
      return [];
    },
    async createRun(
      agent: string,
      mode: 'direct' | 'agent',
      sessionId: string | null,
      issueKey?: string,
      scopeId?: string,
      scopeSource?: string,
      parentRunId?: number | null,
      prompt?: string | null,
      provider?: string | null,
      llmCredentialOwnerUserId?: string | null,
      llmCredentialSource?: string | null,
      workflowRunId?: string | null,
      model?: string | null,
      reasoningEffort?: string | null,
      workflowName?: string | null,
      workflowNodeId?: string | null,
      workflowStepAttemptId?: number | null,
      promptMetadata?: RunPromptMetadataV1 | null,
    ) {
      void parentRunId;
      void prompt;
      void provider;
      void model;
      void reasoningEffort;
      void workflowName;
      void workflowNodeId;
      void workflowStepAttemptId;
      created.push({
        agent,
        issueKey,
        scopeId,
        scopeSource,
        ...(llmCredentialOwnerUserId ? {llmCredentialOwnerUserId} : {}),
        ...(llmCredentialSource ? {llmCredentialSource} : {}),
        mode,
        ...(workflowRunId ? {workflowRunId} : {}),
        ...(promptMetadata ? {promptMetadata} : {}),
        sessionId,
      });
      return {id: created.length};
    },
    async finishRun(
      id: number,
      status: string,
      sessionId: string | null,
      tokenUsage: {inputTokens: number | null; cachedInputTokens: number | null; outputTokens: number | null} | null,
    ) {
      finished.push({id, status, sessionId, tokenUsage});
    },
    ...overrides,
  };
}

type ContinuationScope = {
  agentName: string;
  scopeId: string | null;
  usage: 'interactive';
  access: LlmContinuationAccess;
};

type ContinuationRevocationScope = Omit<
  ContinuationScope,
  'provider' | 'credentialOwnerUserId' | 'teamId' | 'credentialSource'
> & {
  provider?: string | null;
  credentialOwnerUserId?: string | null;
  teamId?: string | null;
  credentialSource?: string | null;
};

function createLlmContinuationRepository(overrides: {
  findLatest?: (params: ContinuationScope) => Promise<{id: string} | null>;
} = {}) {
  const findCalls: ContinuationScope[] = [];
  const revokeCalls: Array<{params: ContinuationRevocationScope; manager: object | undefined}> = [];
  const transactionManagers: object[] = [];
  return {
    findCalls,
    revokeCalls,
    transactionManagers,
    async findLatest(params: ContinuationScope) {
      findCalls.push(params);
      return await overrides.findLatest?.(params) ?? null;
    },
    async revokeScope(params: ContinuationRevocationScope, manager?: object) {
      revokeCalls.push({params, manager});
    },
    async transaction<T>(operation: (manager: object) => Promise<T>): Promise<T> {
      const manager = {};
      transactionManagers.push(manager);
      return await operation(manager);
    },
  };
}

function interactiveLookupAccess(options: {
  provider?: 'codex' | 'claude';
  model?: string;
  runtimeMode?: 'api' | 'cli';
  principalUserId?: string | null;
  credentialOwnerUserId?: string | null;
  teamId?: string | null;
  credentialSource?: 'personal' | 'team' | null;
  backend?: string;
  stateFormat?: string;
} = {}): LlmContinuationAccess {
  const provider = options.provider ?? 'codex';
  const runtimeMode = options.runtimeMode ?? 'api';
  const built = buildContinuationAccess({
    provider,
    model: options.model ?? (provider === 'codex' ? 'gpt-test' : 'claude-test'),
    runtimeMode,
    continuationBinding: {usage: 'interactive', bindingDigest: null},
    principalUserId: options.principalUserId ?? null,
    credentialOwnerUserId: options.credentialOwnerUserId ?? null,
    teamId: options.teamId ?? null,
    credentialSource: options.credentialSource ?? null,
    backend: options.backend
      ?? (runtimeMode === 'cli'
        ? (provider === 'codex' ? 'codex-cli-app-server' : 'claude-code-cli')
        : (provider === 'codex' ? 'openai-public' : 'anthropic')),
    stateFormat: options.stateFormat
      ?? (runtimeMode === 'cli'
        ? 'executor-state-v2'
        : (provider === 'codex' ? 'openai_responses_input.v1' : 'anthropic_messages.v1')),
  });
  return built;
}

async function createSessionServiceFixture(
  runRepository: object,
  config?: Partial<AppConfig>,
  sessionRepository: object = createLlmContinuationRepository(),
  events?: EventEmitter2,
) {
  const appConfig = createAppConfig(config);
  const moduleRef = await Test.createTestingModule({
    providers: [
      LlmSessionService,
      RunLifecycleService,
      {
        provide: LlmContinuationRepository,
        useValue: sessionRepository,
      },
      {
        provide: RunRepository,
        useValue: runRepository,
      },
      {
        provide: AppConfig,
        useValue: appConfig,
      },
      ...(events === undefined ? [] : [{provide: EventEmitter2, useValue: events}]),
    ],
  }).compile();
  return {
    service: moduleRef.get(LlmSessionService),
    runs: moduleRef.get(RunLifecycleService),
    sessions: sessionRepository,
    async close() {
      await moduleRef.close();
    },
  };
}

void test('LlmSessionService returns null when agent is missing', async () => {
  const runRepository = createRunRepository();
  const fixture = await createSessionServiceFixture(runRepository);
  const sessionId = await fixture.service.findSessionId({
    agent: '',
    issueKey: 'KAN-1',
    continuationAccess: interactiveLookupAccess(),
  });
  assert.equal(sessionId, null);
  await fixture.close();
});

void test('LlmSessionService treats whitespace-only agent as missing', async () => {
  const runRepository = createRunRepository();
  const fixture = await createSessionServiceFixture(runRepository);
  const sessionId = await fixture.service.findSessionId({
    agent: '   ',
    issueKey: 'KAN-1',
    continuationAccess: interactiveLookupAccess(),
  });
  const runId = await fixture.runs.startRun({agent: '   ', mode: 'agent', issueKey: 'KAN-1'}, 'session-1');
  assert.equal(sessionId, null);
  assert.equal(runId, null);
  assert.equal(runRepository.created.length, 0);
  await fixture.close();
});

void test('LlmSessionService resolves latest session id by agent and issue', async () => {
  const runRepository = createRunRepository();
  const continuationAccess = interactiveLookupAccess();
  const sessionRepository = createLlmContinuationRepository({
    async findLatest(params: ContinuationScope) {
      assert.deepEqual(params, {
        agentName: 'worker', scopeId: 'jira:KAN-2', usage: 'interactive',
        access: continuationAccess,
      });
      return {id: 'session-1'};
    },
  });
  const fixture = await createSessionServiceFixture(runRepository, undefined, sessionRepository);
  const sessionId = await fixture.service.findSessionId({
    agent: 'worker',
    issueKey: 'KAN-2',
    continuationAccess,
  });
  assert.equal(sessionId, 'session-1');
  await fixture.close();
});

void test('LlmSessionService reads durable provider-scoped sessions without a process-local cache', async () => {
  const providersSeen: Array<string | null> = [];
  const runRepository = createRunRepository();
  const sessionRepository = createLlmContinuationRepository({
    async findLatest(params: ContinuationScope) {
      providersSeen.push(params.access.provider);
      return {id: `session-${params.access.provider}`};
    },
  });
  const fixture = await createSessionServiceFixture(runRepository, undefined, sessionRepository);
  const codexAccess = interactiveLookupAccess({provider: 'codex'});
  const claudeAccess = interactiveLookupAccess({provider: 'claude'});

  const codex = await fixture.service.findSessionId({
    agent: 'worker', issueKey: 'KAN-2', continuationAccess: codexAccess,
  });
  const claude = await fixture.service.findSessionId({
    agent: 'worker', issueKey: 'KAN-2', continuationAccess: claudeAccess,
  });
  const codexAgain = await fixture.service.findSessionId({
    agent: 'worker', issueKey: 'KAN-2', continuationAccess: codexAccess,
  });

  assert.equal(codex, 'session-codex');
  assert.equal(claude, 'session-claude');
  assert.equal(codexAgain, 'session-codex');
  assert.deepEqual(providersSeen, ['codex', 'claude', 'codex']);
  await fixture.close();
});

void test('LlmSessionService keeps implicit lookup exact across principals and teams', async () => {
  const runRepository = createRunRepository();
  const sessionRepository = createLlmContinuationRepository({
    async findLatest(params: ContinuationScope) {
      return {id: `${params.access.principalUserId}:${params.access.teamId}`};
    },
  });
  const fixture = await createSessionServiceFixture(runRepository, undefined, sessionRepository);
  const firstAccess = interactiveLookupAccess({
    principalUserId: 'caller-1', credentialOwnerUserId: 'shared-owner',
    credentialSource: 'team', teamId: 'team-1',
  });
  const secondAccess = interactiveLookupAccess({
    principalUserId: 'caller-2', credentialOwnerUserId: 'shared-owner',
    credentialSource: 'team', teamId: 'team-2',
  });

  const first = await fixture.service.findSessionId({
    agent: 'assistant', scopeId: 'slack:C1:T1', continuationAccess: firstAccess,
  });
  const second = await fixture.service.findSessionId({
    agent: 'assistant', scopeId: 'slack:C1:T1', continuationAccess: secondAccess,
  });

  assert.equal(first, 'caller-1:team-1');
  assert.equal(second, 'caller-2:team-2');
  assert.deepEqual(sessionRepository.findCalls, [
    {
      agentName: 'assistant', scopeId: 'slack:C1:T1', usage: 'interactive',
      access: firstAccess,
    },
    {
      agentName: 'assistant', scopeId: 'slack:C1:T1', usage: 'interactive',
      access: secondAccess,
    },
  ]);
  await fixture.close();
});

void test('LlmSessionService clears every provider in a scope when provider is omitted', async () => {
  const runRepository = createRunRepository();
  const sessionRepository = createLlmContinuationRepository();
  const fixture = await createSessionServiceFixture(runRepository, undefined, sessionRepository);
  const scope = {agent: 'assistant', scopeId: 'telegram:dm:42', scopeSource: 'telegram' as const};

  await fixture.service.clearSession(scope);

  assert.equal(sessionRepository.transactionManagers.length, 1);
  assert.deepEqual(sessionRepository.revokeCalls, [{
    params: {
      agentName: 'assistant',
      scopeId: 'telegram:dm:42',
      provider: undefined,
      usage: 'interactive',
      principalUserId: null,
      credentialOwnerUserId: undefined,
      teamId: undefined,
      credentialSource: undefined,
    },
    manager: sessionRepository.transactionManagers[0],
  }]);
  await fixture.close();
});

void test('LlmSessionService emits exact conversation coordinates after a durable clear', async () => {
  const events = new EventEmitter2();
  const cleared: LlmSessionClearedEvent[] = [];
  events.on(LLM_SESSION_CLEARED_EVENT, (event: LlmSessionClearedEvent) => cleared.push(event));
  const fixture = await createSessionServiceFixture(
    createRunRepository(),
    undefined,
    createLlmContinuationRepository(),
    events,
  );

  await fixture.service.clearSession({
    agent: 'assistant',
    scopeId: 'telegram:dm:42',
    scopeSource: 'telegram',
    principalUserId: 'user-1',
    teamId: 'team-1',
  });

  assert.deepEqual(cleared, [{
    agentName: 'assistant',
    scopeId: 'telegram:dm:42',
    scopeSource: 'telegram',
    teamId: 'team-1',
  }]);
  await fixture.close();
});

void test('LlmSessionService propagates repository lookup failures', async () => {
  const runRepository = createRunRepository();
  const sessionRepository = createLlmContinuationRepository({
    async findLatest() {
      throw new Error('db read failed');
    },
  });
  const fixture = await createSessionServiceFixture(runRepository, undefined, sessionRepository);
  await assert.rejects(
    () => fixture.service.findSessionId({
      agent: 'worker',
      issueKey: 'KAN-3',
      continuationAccess: interactiveLookupAccess(),
    }),
    /db read failed/u,
  );
  await fixture.close();
});

void test('RunLifecycleService starts and finishes runs via RunRepository', async () => {
  const runRepository = createRunRepository();
  const fixture = await createSessionServiceFixture(runRepository);

  const runId = await fixture.runs.startRun({
    agent: 'worker',
    mode: 'agent',
    issueKey: 'KAN-4',
    llmCredentialOwnerUserId: 'U-owner',
    llmCredentialSource: 'team',
  }, 'session-4');
  await fixture.runs.finishRun(runId, 'completed', 'session-5', {
    inputTokens: 10,
    cachedInputTokens: 3,
    outputTokens: 7,
  });

  assert.equal(runId, 1);
  assert.deepEqual(runRepository.created, [{
    agent: 'worker',
    issueKey: 'KAN-4',
    scopeId: undefined,
    scopeSource: undefined,
    llmCredentialOwnerUserId: 'U-owner',
    llmCredentialSource: 'team',
    mode: 'agent',
    sessionId: 'session-4',
  }]);
  assert.deepEqual(runRepository.finished, [{
    id: 1,
    status: 'completed',
    sessionId: 'session-5',
    tokenUsage: {
      inputTokens: 10,
      cachedInputTokens: 3,
      outputTokens: 7,
    },
  }]);
  await fixture.close();
});

void test('RunLifecycleService persists hash-only metadata from the resolved instruction bundle', async () => {
  const runRepository = createRunRepository();
  const fixture = await createSessionServiceFixture(runRepository, {appRevision: '  revision-42  '});
  const instructionBundle = resolveLlmInstructionBundle({
    systemPrompt: '  Keep this identity private.  ',
    responseSchema: {
      type: 'object',
      properties: {classification: {type: 'string'}},
      required: ['classification'],
      additionalProperties: false,
    },
    responseSchemaType: 'conversation',
  });

  const runId = await fixture.runs.startRun(
    {agent: 'assistant', mode: 'agent', scopeId: 'slack:C1:1.1', scopeSource: 'slack'},
    null,
    null,
    'raw user prompt',
    instructionBundle,
  );

  assert.equal(runId, 1);
  const metadata = runRepository.created[0]?.promptMetadata;
  assert.ok(metadata);
  assert.equal(metadata.schemaVersion, 1);
  assert.equal(metadata.appRevision, 'revision-42');
  assert.equal(metadata.systemPrompt?.charCount, instructionBundle.systemPrompt?.length);
  assert.equal(metadata.responseContract.charCount, instructionBundle.responseContract.length);
  assert.equal(metadata.responseContract.source, 'generated-schema');
  assert.equal(metadata.compiledInstructions.charCount, instructionBundle.compiledInstructions.length);
  assert.equal(
    metadata.compiledInstructions.sha256,
    createHash('sha256').update(instructionBundle.compiledInstructions, 'utf8').digest('hex'),
  );
  assert.doesNotMatch(
    JSON.stringify(metadata),
    /Keep this identity private|raw user prompt|classification/u,
  );
  await fixture.close();
});

void test('RunLifecycleService keeps run persistence best-effort when prompt metadata cannot be built', async () => {
  const runRepository = createRunRepository();
  const fixture = await createSessionServiceFixture(runRepository);

  const runId = await fixture.runs.startRun(
    {agent: 'assistant', mode: 'agent'},
    null,
    null,
    'prompt',
    {} as never,
  );

  assert.equal(runId, 1);
  assert.equal(runRepository.created[0]?.promptMetadata, undefined);
  await fixture.close();
});

void test('RunLifecycleService stores direct mode', async () => {
  const runRepository = createRunRepository();
  const fixture = await createSessionServiceFixture(runRepository);

  const runId = await fixture.runs.startRun({
    agent: 'assistant',
    scopeId: 'slack:C123:1731000000.111',
    scopeSource: 'slack',
    mode: 'direct',
  }, null);

  assert.equal(runId, 1);
  assert.deepEqual(runRepository.created, [{
    agent: 'assistant',
    issueKey: undefined,
    scopeId: 'slack:C123:1731000000.111',
    scopeSource: 'slack',
    mode: 'direct',
    sessionId: null,
  }]);
  await fixture.close();
});

void test('RunLifecycleService forwards workflowRunId to RunRepository', async () => {
  const runRepository = createRunRepository();
  const fixture = await createSessionServiceFixture(runRepository);

  const runId = await fixture.runs.startRun({
    agent: 'workflow-child',
    mode: 'agent',
    scopeId: 'workflow:child',
    scopeSource: 'workflow',
    workflowRunId: 'wf-run-1',
  }, null);

  assert.equal(runId, 1);
  assert.deepEqual(runRepository.created, [{
    agent: 'workflow-child',
    issueKey: undefined,
    scopeId: 'workflow:child',
    scopeSource: 'workflow',
    workflowRunId: 'wf-run-1',
    mode: 'agent',
    sessionId: null,
  }]);
  await fixture.close();
});

void test('RunLifecycleService finds runs by workflowRunId', async () => {
  const runRepository = createRunRepository({
    async findByWorkflowRunId(workflowRunId: string, limit = 100) {
      assert.equal(workflowRunId, 'wf-run-1');
      assert.equal(limit, 3);
      const run = {
        id: 7,
        agent: 'workflow-child',
        sessionId: null,
        prompt: 'do work',
        response: 'done',
        mode: 'direct',
        llmCredentialOwnerUserId: null,
        llmCredentialSource: null,
        status: 'completed',
        provider: null,
        model: null,
        reasoningEffort: null,
        createdAt: new Date('2026-06-23T00:00:00.000Z'),
        workflowRunId,
        workflowName: null,
        workflowNodeId: null,
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        totalTokens: null,
        cachedInputStatus: null,
        cachedInputSource: null,
        tokenUsageRawJson: null,
        pricingAttributionJson: null,
        promptMetadataJson: JSON.stringify({
          schemaVersion: 1,
          appRevision: 'revision-42',
          systemPrompt: null,
          responseContract: {sha256: 'a'.repeat(64), charCount: 10, source: 'explicit'},
          compiledInstructions: {sha256: 'b'.repeat(64), charCount: 29},
        }),
      };
      return [run, {
        ...run,
        id: 8,
        promptMetadataJson: JSON.stringify({schemaVersion: 2, rawPrompt: 'must not escape'}),
      }];
    },
  });
  const fixture = await createSessionServiceFixture(runRepository);

  const runs = await fixture.runs.findRunsByWorkflowRunId('wf-run-1', 3);

  assert.equal(runs.length, 2);
  assert.equal(runs[0]?.id, 7);
  assert.equal(runs[0]?.workflowRunId, 'wf-run-1');
  assert.equal(runs[0]?.promptMetadata?.appRevision, 'revision-42');
  assert.equal(runs[0]?.promptMetadata?.responseContract.source, 'explicit');
  assert.equal(runs[1]?.promptMetadata, null);
  await fixture.close();
});

void test('RunLifecycleService stores agent mode', async () => {
  const runRepository = createRunRepository();
  const fixture = await createSessionServiceFixture(runRepository);

  const runId = await fixture.runs.startRun({
    agent: 'developer',
    scopeId: 'slack:C123:1731000000.111',
    scopeSource: 'slack',
    mode: 'agent',
  }, null);

  assert.equal(runId, 1);
  assert.deepEqual(runRepository.created, [{
    agent: 'developer',
    issueKey: undefined,
    scopeId: 'slack:C123:1731000000.111',
    scopeSource: 'slack',
    mode: 'agent',
    sessionId: null,
  }]);
  await fixture.close();
});

void test('LlmSessionService and RunLifecycleService cooperate over explicit slack scope', async () => {
  const runRepository = createRunRepository();
  const continuationAccess = interactiveLookupAccess();
  const sessionRepository = createLlmContinuationRepository({
    async findLatest(params: ContinuationScope) {
      assert.deepEqual(params, {
        agentName: 'slack_coordinator',
        scopeId: 'slack:C123:1731000000.111',
        usage: 'interactive',
        access: continuationAccess,
      });
      return {id: 'session-slack-1'};
    },
  });
  const fixture = await createSessionServiceFixture(runRepository, undefined, sessionRepository);

  const sessionId = await fixture.service.findSessionId({
    agent: 'slack_coordinator',
    scopeId: 'slack:C123:1731000000.111',
    scopeSource: 'slack',
    continuationAccess,
  });
  assert.equal(sessionId, 'session-slack-1');

  const runId = await fixture.runs.startRun(
    {
      agent: 'slack_coordinator',
      mode: 'agent',
      scopeId: 'slack:C123:1731000000.111',
      scopeSource: 'slack',
    },
    'session-slack-1',
  );
  assert.equal(runId, 1);
  assert.deepEqual(runRepository.created, [{
    agent: 'slack_coordinator',
    issueKey: undefined,
    scopeId: 'slack:C123:1731000000.111',
    scopeSource: 'slack',
    mode: 'agent',
    sessionId: 'session-slack-1',
  }]);

  await fixture.close();
});
