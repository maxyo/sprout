import type {ProcessRunnerService} from '../../src/platform/process-runner/process-runner.service';
import type {WorkerRuntimeConfig} from '../../src/shared/contracts/app.types';
import type {LlmRunContext, LlmRunResult} from '../../src/features/agents/llm/contracts/executor.types';
import {DockerAgentExecutorService} from '../../src/features/agents/llm/executors/cli/docker-agent.executor';
import type {CliSessionArtifactsService} from '../../src/features/agents/llm/sessions/cli-session-artifacts.service';
import type {StorageService} from '../../src/features/storages';
import type {AgentEgressBackend} from '../../src/features/agents/llm/executors/runtime/egress/egress-backend';

export type TestAgentExecutorOptions = {
  timeoutMs: number;
  runtime: WorkerRuntimeConfig;
  processRunner: ProcessRunnerService;
  sessions?: CliSessionArtifactsService;
  storages?: StorageService;
  egressBackend?: AgentEgressBackend;
};

export interface TestAgentExecutor {
  run(prompt: string, context?: Partial<LlmRunContext>): Promise<LlmRunResult>;
  shutdown(): Promise<void>;
}

export function createCodexAgentExecutor(options: TestAgentExecutorOptions): TestAgentExecutor {
  return createAgentExecutor('codex', options);
}

export function createClaudeAgentExecutor(options: TestAgentExecutorOptions): TestAgentExecutor {
  return createAgentExecutor('claude', options);
}

function createAgentExecutor(provider: 'codex' | 'claude', options: TestAgentExecutorOptions): TestAgentExecutor {
  const executor = new DockerAgentExecutorService({
    timeoutMs: options.timeoutMs,
    runtime: options.runtime,
    processRunner: options.processRunner,
    sessions: options.sessions ?? createTestSessionArtifacts(),
    storages: options.storages ?? unavailableDependency<StorageService>('storage'),
    ...(options.egressBackend ? {egressBackend: options.egressBackend} : {}),
  });
    return {
    run(prompt, context = {}) {
      const continuation = context.continuation
        ?? (context.sessionId
          ? {kind: 'branch' as const, sourceContinuationId: context.sessionId, policy: 'prefer' as const}
          : {kind: 'disabled' as const});
      return executor.run(prompt, {
        agent: 'test-agent',
        mode: 'agent',
        model: 'test-model',
        continuation,
        ...context,
        provider,
      });
    },
    shutdown: () => executor.shutdown(),
  };
}

function createTestSessionArtifacts(): CliSessionArtifactsService {
  const artifacts = {
    async hydrate(params: Parameters<CliSessionArtifactsService['hydrate']>[0]) {
      return {nativeSessionId: params.continuationId};
    },
    async capture(params: Parameters<CliSessionArtifactsService['capture']>[0]) {
      return {
        id: params.nativeSessionId,
        stateDigest: `sha256:${'a'.repeat(64)}`,
        usage: params.usage,
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
        access: {teamId: params.access.teamId},
      };
    },
  } satisfies Pick<CliSessionArtifactsService, 'hydrate' | 'capture'>;
  return artifacts as unknown as CliSessionArtifactsService;
}

function unavailableDependency<T>(name: string): T {
  return new Proxy({}, {
    get() {
      throw new Error(`${name} must be provided for this test path.`);
    },
  }) as T;
}
