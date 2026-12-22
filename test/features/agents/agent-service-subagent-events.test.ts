import assert from 'node:assert/strict';
import {test} from 'node:test';
import {EventEmitter2} from '@nestjs/event-emitter';
import {AgentService, type AgentRunResult} from '../../../src/features/agents/runtime/agent.service';
import {AgentRunLifecycle} from '../../../src/features/agents/runtime/agent-run-lifecycle';
import {LlmAccessRouterService} from '../../../src/features/agents/llm/llm-access-router.service';
import type {LlmRunContext, LlmRunResult} from '../../../src/features/agents/llm/contracts/executor.types';
import type {
  PromptBuilder,
  PromptsBuilderService,
} from '../../../src/features/agents/prompts/prompts-builder.service';
import type {LlmSessionService} from '../../../src/features/agents/llm/llm-session.service';
import type {RunLifecycleService, SessionRunStatus} from '../../../src/features/agents/llm/run-lifecycle.service';
import type {CredentialManagerService} from '../../../src/features/identity/auth/credential-manager.service';
import type {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';
import type {AgentConfig} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import type {RunTokenUsage} from '../../../src/shared/contracts/app.types';
import {createAppConfig} from '../../helpers/config.helper';

type SubagentEndPayload = {
  parentRunId: number;
  agentName: string;
  success: boolean;
};

class FakeLlmExecutor {
  output = '{"success":true,"result":"ok"}';
  error: Error | null = null;
  contexts: LlmRunContext[] = [];

  async run(_prompt: string, context?: LlmRunContext): Promise<LlmRunResult> {
    if (context) this.contexts.push(context);
    if (this.error) throw this.error;
    const continuation = context?.continuation?.kind === 'branch'
      ? {
          kind: 'branched' as const,
          sourceContinuationId: context.continuation.sourceContinuationId,
          continuationId: 'session-next',
        }
      : {kind: 'fresh' as const, continuationId: 'session-next'};
    return {
      output: this.output,
      sessionId: 'session-next',
      continuation,
      continuationSnapshot: {
        id: 'session-next',
        stateDigest: `sha256:${'a'.repeat(64)}`,
        usage: context?.continuationBinding?.usage ?? 'interactive',
        expiresAt: new Date('2100-01-01T00:00:00.000Z'),
        access: {teamId: context?.teamId ?? null},
      },
    };
  }
}

class FakePromptBuilder implements PromptBuilder {
  load(): void {}

  wrapPrompt(prompt: string): string {
    return prompt;
  }

  getDirectionLanguage(): string | null {
    return null;
  }

  async buildPrompt(): Promise<string> {
    return 'prompt';
  }

  async buildConversationPrompt(): Promise<string> {
    return 'prompt';
  }

  async withFormationLifecycle(prompt: string): Promise<string> {
    return prompt;
  }
}

class FakeSessionService {
  remembered: Array<{sessionId: string | null}> = [];

  async findSessionId(): Promise<string | null> {
    return null;
  }

  rememberSession(_context: unknown, sessionId: string | null): void {
    this.remembered.push({sessionId});
  }
}

class FakeRunLifecycleService {
  finished: Array<{
    runId: number | null;
    status: SessionRunStatus;
    sessionId: string | null;
    tokenUsage?: RunTokenUsage | null;
    response?: string | null;
  }> = [];

  async startRun(): Promise<number> {
    return 7;
  }

  async finishRun(
    runId: number | null,
    status: SessionRunStatus,
    sessionId: string | null,
    tokenUsage?: RunTokenUsage | null,
    response?: string | null,
  ): Promise<void> {
    this.finished.push({
      runId,
      status,
      sessionId,
      ...(typeof tokenUsage !== 'undefined' ? {tokenUsage} : {}),
      ...(typeof response !== 'undefined' ? {response} : {}),
    });
  }
}

function createFixture(output: string) {
  const llm = new FakeLlmExecutor();
  llm.output = output;
  const events = new EventEmitter2();
  const ends: SubagentEndPayload[] = [];
  const agentConfig: AgentConfig = {
    schemaVersion: 2,
    name: '@sprout/jira/jira-master',
    identity: {description: 'Jira test agent', task: 'Check Jira issues.'},
    inputs: {},
    outputs: {},
    llm: {profile: 'balanced'},
    runtime: {mode: 'direct'},
    tools: [],
    requiredIntegrations: [],
    approvalOverrides: {},
    sharedFields: [],
  };
  events.on('subagent.end', (payload: SubagentEndPayload) => {
    ends.push(payload);
  });
  const lifecycle = new AgentRunLifecycle(
    llm as never,
    new FakeSessionService() as unknown as LlmSessionService,
    new FakeRunLifecycleService() as unknown as RunLifecycleService,
    events,
    {recordLlmRequest() {}, recordLlmTokenUsage() {}} as never,
    {recordLlmEvents: async () => undefined} as never,
  );
  const service = new AgentService(
    createAppConfig(),
    new FakePromptBuilder() as unknown as PromptsBuilderService,
    lifecycle,
    new LlmAccessRouterService({
      async getCredentialForUser() {
        return {
          ownerUserId: 'U1',
          accessToken: 'token',
          source: 'personal' as const,
        };
      },
    } as unknown as CredentialManagerService),
    {
      async resolveCredential() {
        return null;
      },
    } as unknown as IntegrationCredentialService,
    {
      async findByUserId() {
        return {direction: 'team-a'};
      },
    } as unknown as UserService,
    {
      byName(name: string) {
        return name === agentConfig.name ? agentConfig : undefined;
      },
    } as unknown as AgentConfigService,
    {isKnownProvider() { return true; }} as never,
    {createSocketHandler() { return async () => undefined; }} as never,
    {} as never,
  );
  return {service, llm, ends};
}

async function runSubagent(service: AgentService): Promise<AgentRunResult> {
  return service.run({
    agentName: '@sprout/jira/jira-master',
    prompt: 'check issue',
    parentRunId: 42,
    userId: 'U1',
  });
}

void test('AgentService ignores the legacy success flag when emitting subagent.end', async () => {
  const {service, ends} = createFixture('{"success":false,"result":"cannot do it"}');

  const result = await runSubagent(service);

  assert.equal(result.status, 'completed');
  assert.deepEqual(ends, [{parentRunId: 42, agentName: '@sprout/jira/jira-master', success: true}]);
});

void test('AgentService emits subagent.end failure for malformed envelope result', async () => {
  const {service, ends} = createFixture('{"success":"yes","nextStatus":{}}');

  const result = await runSubagent(service);

  assert.equal(result.status, 'failed');
  assert.deepEqual(ends, [{parentRunId: 42, agentName: '@sprout/jira/jira-master', success: false}]);
});

void test('AgentService keeps exception path failure bookkeeping', async () => {
  const {service, llm, ends} = createFixture('{"success":true,"result":"ok"}');
  llm.error = new Error('executor exploded');

  const result = await runSubagent(service);

  assert.equal(result.status, 'failed');
  assert.match(result.result ?? '', /executor exploded/);
  assert.deepEqual(ends, [{parentRunId: 42, agentName: '@sprout/jira/jira-master', success: false}]);
});
