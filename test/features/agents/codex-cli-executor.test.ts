import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {Logger} from '@nestjs/common';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {StaleSessionError} from '../../../src/features/agents/llm/contracts/executor.errors';
import {ContinuationOutcomeUncertainError} from '../../../src/features/agents/llm/continuations/continuation.errors';
import {createCodexAgentExecutor} from '../../helpers/docker-agent-executor.helper';
import type {CliSessionArtifactsService} from '../../../src/features/agents/llm/sessions/cli-session-artifacts.service';
import {ProcessRunnerService, type SpawnedProcess} from '../../../src/platform/process-runner/process-runner.service';
import {createTestDockerRuntime} from '../../helpers/docker-runtime.helper';
import {CONTAINER_CODEX_SESSIONS_DIR} from '../../../src/features/agents/llm/executors/runtime/constants';
import {
  CLI_RUN_MARKER_FILE,
  CliRunDirectorySweeper,
} from '../../../src/features/agents/llm/executors/runtime/cli-run-directory';
import type {AgentEgressBackend} from '../../../src/features/agents/llm/executors/runtime/egress/egress-backend';

type SpawnCall = {
  command: string;
  args: string[];
};

class MockSpawnedProcess extends EventEmitter implements SpawnedProcess {
  stdout: PassThrough = new PassThrough();
  stderr: PassThrough = new PassThrough();
  killed = false;
  killSignal: NodeJS.Signals | undefined;

  kill(signal?: NodeJS.Signals): boolean {
    this.killed = true;
    this.killSignal = signal;
    return true;
  }
}

type SpawnHandler = (
  command: string,
  args: string[],
  options?: Parameters<ProcessRunnerService['spawn']>[2],
) => MockSpawnedProcess;

class FakeProcessRunner extends ProcessRunnerService {
  private readonly handler: SpawnHandler;

  constructor(handler: SpawnHandler) {
    super();
    this.handler = handler;
  }

  override spawn(
    command: string,
    args: string[],
    options?: Parameters<ProcessRunnerService['spawn']>[2],
  ): SpawnedProcess {
    return this.handler(command, args, options);
  }
}

type SpawnCallWithEnv = SpawnCall & {env?: Record<string, string | undefined>};

function createMissingArtifactService(): CliSessionArtifactsService {
  return {
    assertReady() {},
    async hydrate() {
      return null;
    },
    async capture() {
      throw new Error('capture must not be called');
    },
  } as unknown as CliSessionArtifactsService;
}

void test('CodexCliExecutorService emits JSONL stdout events before process close', async () => {
  let closed = false;
  const liveEvents: Array<{kind: string; beforeClose: boolean}> = [];
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('{"type":"thread.started","thread_id":"019e1228-2ca6-7cb2-be77-d6049cee3ec2"}\n');
      child.stdout.write('{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"done"}}\n');
      closed = true;
      child.emit('close', 0);
    });
    return child;
  });

  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: createTestDockerRuntime(), processRunner: runner});
  const result = await executor.run('prompt', {
    mode: 'agent',
    agent: 'worker',
    scopeId: 'test-events',
    continuation: {kind: 'fresh', policy: 'required'},
    onEvent(event) {
      liveEvents.push({kind: event.kind, beforeClose: !closed});
    },
  });

  assert.deepEqual(liveEvents, [
    {kind: 'session_started', beforeClose: true},
    {kind: 'agent_message', beforeClose: true},
  ]);
  assert.equal(result.output, 'done');
  assert.equal(result.sessionId, '019e1228-2ca6-7cb2-be77-d6049cee3ec2');
});

void test('CodexCliExecutorService treats missing DB artifacts as stale before spawn', async () => {
  const artifacts = createMissingArtifactService();
  const calls: SpawnCallWithEnv[] = [];
  const runner = new FakeProcessRunner((command, args, options) => {
    calls.push({command, args, env: options?.env});
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('done');
      child.emit('close', 0);
    });
    return child;
  });

  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: createTestDockerRuntime(),
    processRunner: runner,
    sessions: artifacts,
  });

  await assert.rejects(
    () => executor.run('next prompt', {
      mode: 'agent',
      agent: 'worker',
      scopeId: 'ABC-12',
      scopeSource: 'jira',
      sessionId: 'missing-session-id',
    }),
    (error: unknown) => error instanceof StaleSessionError,
  );
  assert.equal(calls.length, 0);
});

void test('CodexCliExecutorService does not require encryption readiness for active continuations', async () => {
  let spawns = 0;
  const runner = new FakeProcessRunner(() => {
    spawns += 1;
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('{"type":"thread.started","thread_id":"019f0000-0000-7000-8000-000000000001"}\n');
      child.stdout.write('{"type":"item.completed","item":{"id":"answer","type":"agent_message","text":"done"}}\n');
      child.emit('close', 0);
    });
    return child;
  });
  const artifacts = {
    assertReady() {
      throw new Error('continuation encryption is unavailable');
    },
    async hydrate() {
      throw new Error('hydrate must not be called');
    },
    async capture() {
      return {
        id: '019f0000-0000-7000-8000-000000000002',
        stateDigest: `sha256:${'a'.repeat(64)}`,
        usage: 'interactive',
        expiresAt: null,
        access: {teamId: null},
      };
    },
  } as unknown as CliSessionArtifactsService;
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: createTestDockerRuntime(),
    processRunner: runner,
    sessions: artifacts,
  });

  const result = await executor.run('prompt', {
    mode: 'agent',
    agent: 'worker',
    scopeId: 'no-store',
    continuation: {kind: 'fresh', policy: 'required'},
  });
  assert.equal(result.output, 'done');
  assert.equal(spawns, 1);
});

void test('CodexCliExecutorService rejects formation continuations before persistence or spawn', async () => {
  let spawns = 0;
  const runner = new FakeProcessRunner(() => {
    spawns += 1;
    return new MockSpawnedProcess();
  });
  const artifacts = {
    assertReady() {
      throw new Error('assertReady must not be called');
    },
    async hydrate() {
      throw new Error('hydrate must not be called');
    },
    async capture() {
      throw new Error('capture must not be called');
    },
  } as unknown as CliSessionArtifactsService;
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: createTestDockerRuntime(),
    processRunner: runner,
    sessions: artifacts,
  });

  await assert.rejects(executor.run('prompt', {
    mode: 'agent',
    agent: 'memory-curator',
    scopeId: 'formation:attempt',
    continuation: {
      kind: 'branch',
      sourceContinuationId: '019f0000-0000-7000-8000-000000000099',
      policy: 'required',
    },
    continuationBinding: {
      usage: 'formation_attempt',
      bindingDigest: `sha256:${'a'.repeat(64)}`,
    },
  }), /do not support formation_attempt/u);
  assert.equal(spawns, 0);
});

void test('CodexCliExecutorService rejects interactive cross-agent or cross-scope sources before spawn', async () => {
  const sourceContinuationId = '019f0000-0000-7000-8000-000000000000';
  let spawns = 0;
  const runner = new FakeProcessRunner(() => {
    spawns += 1;
    return new MockSpawnedProcess();
  });
  const artifacts = {
    assertReady() {},
    async hydrate(params: Parameters<CliSessionArtifactsService['hydrate']>[0]) {
      assert.equal(params.usage, 'interactive');
      assert.equal(params.agentName, 'target-agent');
      assert.equal(params.scopeId, 'target-scope');
      throw new Error('continuation binding mismatch');
    },
    async capture() {
      throw new Error('capture must not be called');
    },
  } as unknown as CliSessionArtifactsService;
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: createTestDockerRuntime(),
    processRunner: runner,
    sessions: artifacts,
  });

  await assert.rejects(executor.run('prompt', {
    mode: 'agent',
    agent: 'target-agent',
    scopeId: 'target-scope',
    sessionId: sourceContinuationId,
    continuation: {kind: 'branch', sourceContinuationId, policy: 'required'},
    continuationBinding: {usage: 'interactive', bindingDigest: null},
  }), /binding mismatch/);
  assert.equal(spawns, 0);
});

void test('CodexCliExecutorService releases its run lease when pre-spawn egress cleanup fails', async (t) => {
  const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-cli-pre-spawn-cleanup-'));
  t.after(() => rmSync(sessionsDir, {recursive: true, force: true}));
  let spawns = 0;
  let releases = 0;
  const runner = new FakeProcessRunner(() => {
    spawns += 1;
    return new MockSpawnedProcess();
  });
  const artifacts = {
    assertReady() {},
    async hydrate() {
      throw new Error('source hydration failed');
    },
    async capture() {
      throw new Error('capture must not be called');
    },
  } as unknown as CliSessionArtifactsService;
  const egressBackend: AgentEgressBackend = {
    async provision() {
      return {
        mode: 'open',
        networkArgs: ['--network', 'bridge'],
        mountArgs: [],
        env: {},
        allowList: [],
        expand: () => undefined,
        release: async () => {
          releases += 1;
          throw new Error('egress cleanup failed');
        },
      };
    },
  };
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: createTestDockerRuntime({sessionsDir}),
    processRunner: runner,
    sessions: artifacts,
    egressBackend,
  });
  const sourceContinuationId = '019f0000-0000-7000-8000-000000000061';

  await assert.rejects(executor.run('prompt', {
    mode: 'agent',
    agent: 'worker',
    scopeId: 'pre-spawn-cleanup',
    continuation: {kind: 'branch', sourceContinuationId, policy: 'required'},
  }), /source hydration failed/u);

  assert.equal(spawns, 0);
  assert.equal(releases, 1);
  assert.deepEqual(readdirSync(path.join(sessionsDir, '_docker-runs')), []);
});

void test('CodexCliExecutorService branches native state into a distinct local continuation', async () => {
  const sourceContinuationId = '019f0000-0000-7000-8000-000000000001';
  const childContinuationId = '019f0000-0000-7000-8000-000000000002';
  const nativeParentId = '019f0000-0000-7000-8000-000000000011';
  const nativeChildId = '019f0000-0000-7000-8000-000000000012';
  const captured: {value?: Parameters<CliSessionArtifactsService['capture']>[0]} = {};
  let secretEnvFile = '';
  let stagedParentSessionId = '';
  const artifacts = {
    assertReady() {},
    async hydrate() {
      return {nativeSessionId: nativeParentId};
    },
    async capture(params: Parameters<CliSessionArtifactsService['capture']>[0]) {
      captured.value = params;
      return {
        id: childContinuationId,
        stateDigest: `sha256:${'a'.repeat(64)}`,
        usage: params.usage,
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      };
    },
  } as unknown as CliSessionArtifactsService;
  const calls: SpawnCallWithEnv[] = [];
  const runner = new FakeProcessRunner((command, args, options) => {
    calls.push({command, args, env: options?.env});
    const envFileIndex = args.indexOf('--env-file');
    assert.notEqual(envFileIndex, -1);
    const envFilePath = args[envFileIndex + 1];
    assert.ok(envFilePath);
    secretEnvFile = readFileSync(envFilePath, 'utf8');
    stagedParentSessionId = readFileSync(
      path.join(path.dirname(envFilePath), 'values', 'LLM_SESSION_ID.value'),
      'utf8',
    );
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write(`${JSON.stringify({type: 'thread.started', thread_id: nativeChildId})}\n`);
      child.stdout.write(`${JSON.stringify({type: 'item.completed', item: {id: 'answer', type: 'agent_message', text: 'done'}})}\n`);
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: createTestDockerRuntime(),
    processRunner: runner,
    sessions: artifacts,
  });

  const result = await executor.run('fork prompt', {
    mode: 'agent',
    agent: 'worker',
    scopeId: 'fork-test',
    userId: 'requesting-user',
    llmCredentialOwnerUserId: 'credential-owner',
    llmCredentialSource: 'personal',
    sessionId: sourceContinuationId,
    continuation: {kind: 'branch', sourceContinuationId, policy: 'required'},
  });

  assert.equal(result.sessionId, childContinuationId);
  assert.deepEqual(result.continuation, {
    kind: 'branched',
    sourceContinuationId,
    continuationId: childContinuationId,
  });
  assert.deepEqual(result.continuationSnapshot, {
    id: childContinuationId,
    stateDigest: `sha256:${'a'.repeat(64)}`,
    usage: 'interactive',
    expiresAt: new Date('2030-01-01T00:00:00.000Z'),
  });
  assert.equal(captured.value?.parentId, sourceContinuationId);
  assert.equal(captured.value?.nativeSessionId, nativeChildId);
  assert.equal(captured.value?.access.principalUserId, 'requesting-user');
  assert.equal(captured.value?.access.credentialOwnerUserId, 'credential-owner');
  assert.equal(captured.value?.access.credentialSource, 'personal');
  assert.equal(calls[0]?.args.some((value) => value.includes(nativeParentId)), false);
  assert.match(secretEnvFile, /^LLM_SESSION_ID__FILE=\/tmp\/sprout-secret-env\/LLM_SESSION_ID\.value$/mu);
  assert.match(secretEnvFile, /^SPROUT_FILE_ENV_KEYS=.*\bLLM_SESSION_ID\b.*$/mu);
  assert.equal(secretEnvFile.includes(`LLM_SESSION_ID=${nativeParentId}`), false);
  assert.equal(stagedParentSessionId, nativeParentId);
  assert.ok(calls[0]?.args.includes('LLM_SESSION_MODE=branch'));
});

void test('CodexCliExecutorService reports post-success artifact uncertainty without respawn', async () => {
  const nativeSessionId = '019f0000-0000-7000-8000-000000000019';
  let spawns = 0;
  const runner = new FakeProcessRunner(() => {
    spawns += 1;
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write(`${JSON.stringify({type: 'thread.started', thread_id: nativeSessionId})}\n`);
      child.stdout.write(`${JSON.stringify({type: 'item.completed', item: {id: 'answer', type: 'agent_message', text: 'done'}})}\n`);
      child.emit('close', 0);
    });
    return child;
  });
  const artifacts = {
    assertReady() {},
    async hydrate() {
      throw new Error('hydrate must not be called');
    },
    async capture() {
      throw new Error('encrypted snapshot write failed');
    },
  } as unknown as CliSessionArtifactsService;
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: createTestDockerRuntime(),
    processRunner: runner,
    sessions: artifacts,
  });

  await assert.rejects(executor.run('prompt', {
    mode: 'agent',
    agent: 'worker',
    scopeId: 'artifact-uncertain',
    continuation: {kind: 'fresh', policy: 'required'},
  }), (error: unknown) => {
    assert.ok(error instanceof ContinuationOutcomeUncertainError);
    assert.equal(error.phase, 'artifact_capture');
    assert.equal(error.message.includes(nativeSessionId), false);
    return true;
  });
  assert.equal(spawns, 1);
});

void test('CodexCliExecutorService returns a persisted child and defers failed run-directory cleanup', async (t) => {
  const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-cli-cleanup-deferred-'));
  t.after(() => rmSync(sessionsDir, {recursive: true, force: true}));
  const continuationId = '019f0000-0000-7000-8000-000000000029';
  const nativeSessionId = '019f0000-0000-7000-8000-000000000030';
  let cleanupRoot = '';
  let persistedMarker = '';
  const artifacts = {
    assertReady() {},
    async hydrate() {
      throw new Error('hydrate must not be called');
    },
    async capture(params: Parameters<CliSessionArtifactsService['capture']>[0]) {
      return {
        id: continuationId,
        stateDigest: `sha256:${'b'.repeat(64)}`,
        usage: params.usage,
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      };
    },
  } as unknown as CliSessionArtifactsService;
  const runner = new FakeProcessRunner((_command, args) => {
    const sessionMount = args.find((value) => value.endsWith(`:${CONTAINER_CODEX_SESSIONS_DIR}`));
    assert.ok(sessionMount);
    const hostDir = sessionMount.slice(0, -(`:${CONTAINER_CODEX_SESSIONS_DIR}`).length);
    cleanupRoot = path.dirname(path.dirname(hostDir));
    const markerPath = path.join(cleanupRoot, CLI_RUN_MARKER_FILE);
    persistedMarker = readFileSync(markerPath, 'utf8');
    const boundMarker = JSON.parse(persistedMarker) as {artifactNonce: string};
    const envFileIndex = args.indexOf('--env-file');
    assert.notEqual(envFileIndex, -1);
    assert.equal(args[envFileIndex + 1]?.startsWith(`${cleanupRoot}${path.sep}_secret-env${path.sep}`), true);
    const labelIndex = args.indexOf('--label');
    assert.notEqual(labelIndex, -1);
    assert.equal(args[labelIndex + 1], `sprout.cli-run=${boundMarker.artifactNonce}`);
    writeFileSync(markerPath, '{}');
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write(`${JSON.stringify({type: 'thread.started', thread_id: nativeSessionId})}\n`);
      child.stdout.write(`${JSON.stringify({type: 'item.completed', item: {id: 'answer', type: 'agent_message', text: 'done'}})}\n`);
      child.emit('close', 0);
    });
    return child;
  });
  const warnings: string[] = [];
  const originalLoggerWarn = Logger.prototype.warn;
  Logger.prototype.warn = function warn(message: unknown): void {
    warnings.push(String(message));
  };
  t.after(() => {
    Logger.prototype.warn = originalLoggerWarn;
  });
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: createTestDockerRuntime({sessionsDir}),
    processRunner: runner,
    sessions: artifacts,
  });

  const result = await executor.run('prompt', {
    mode: 'agent',
    agent: 'worker',
    scopeId: 'cleanup-deferred',
    continuation: {kind: 'fresh', policy: 'required'},
  });

  assert.equal(result.sessionId, continuationId);
  assert.equal(existsSync(cleanupRoot), true);
  assert.equal(warnings.some((message) => message.includes('cli_run_directory_cleanup_deferred')), true);
  assert.equal(warnings.some((message) => message.includes(cleanupRoot)), false);
  assert.equal(warnings.some((message) => message.includes(nativeSessionId)), false);
  writeFileSync(path.join(cleanupRoot, CLI_RUN_MARKER_FILE), persistedMarker);
  const marker = JSON.parse(persistedMarker) as {containerName: string; artifactNonce: string};
  const sweeper = new CliRunDirectorySweeper(sessionsDir, {
    inspectContainers: async () => new Map([[
      marker.containerName,
      {state: 'terminal' as const, artifactNonce: marker.artifactNonce},
    ]]),
  });
  await sweeper.sweep();
  assert.equal(existsSync(cleanupRoot), false);
});

void test('CodexCliExecutorService redacts native session ids from provider failures and logs', async (t) => {
  const sourceContinuationId = '019f0000-0000-7000-8000-000000000021';
  const nativeParentId = '019f0000-0000-7000-8000-000000000022';
  const nativeChildId = 'native-child-token-23';
  const artifacts = {
    assertReady() {},
    async hydrate() {
      return {nativeSessionId: nativeParentId};
    },
    async capture() {
      throw new Error('capture must not be called');
    },
  } as unknown as CliSessionArtifactsService;
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write(`${JSON.stringify({type: 'thread.started', thread_id: nativeChildId})}\n`);
      child.stderr.write(`failed child ${nativeChildId}; failed session id: ${nativeParentId}`);
      child.emit('close', 1);
    });
    return child;
  });
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: createTestDockerRuntime(),
    processRunner: runner,
    sessions: artifacts,
  });
  const logMessages: string[] = [];
  const originalLoggerError = Logger.prototype.error;
  Logger.prototype.error = function error(message: unknown): void {
    logMessages.push(String(message));
  };
  t.after(() => {
    Logger.prototype.error = originalLoggerError;
  });

  await assert.rejects(executor.run('fork prompt', {
    mode: 'agent',
    agent: 'worker',
    scopeId: 'fork-redaction',
    sessionId: sourceContinuationId,
    continuation: {kind: 'branch', sourceContinuationId, policy: 'required'},
  }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message.includes(nativeParentId), false);
    assert.equal(error.message.includes(nativeChildId), false);
    assert.match(error.message, /\[redacted/);
    return true;
  });
  assert.equal(logMessages.some((message) => message.includes(nativeParentId)), false);
  assert.equal(logMessages.some((message) => message.includes(nativeChildId)), false);
  assert.equal(logMessages.some((message) => message.includes('[redacted')), true);
});

void test('CodexCliExecutorService does not retry transient failures after spawn', async () => {
  let attempts = 0;
  const runner = new FakeProcessRunner(() => {
    attempts += 1;
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      if (attempts === 1) {
        child.stderr.write('Codex command timed out');
        child.emit('close', 1);
        return;
      }
      child.stdout.write('recovered');
      child.emit('close', 0);
    });
    return child;
  });

  const executor = createCodexAgentExecutor({timeoutMs: 20, runtime: createTestDockerRuntime(), processRunner: runner});
  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'worker', scopeId: 'test-retry'}),
    /timed out/,
  );
  assert.equal(attempts, 1);
});

void test('CodexCliExecutorService does not retry non-transient failures', async () => {
  let attempts = 0;
  const runner = new FakeProcessRunner(() => {
    attempts += 1;
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stderr.write('Codex exited with code 1');
      child.emit('close', 1);
    });
    return child;
  });

  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: createTestDockerRuntime(), processRunner: runner});
  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'worker', scopeId: 'test-no-retry'}),
    /Codex exited with code 1/,
  );
  assert.equal(attempts, 1);
});

void test('CodexCliExecutorService includes bounded provider output on failure', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('{"type":"error","message":"Reconnecting after provider failure"}\n');
      child.stdout.write('{"type":"turn.failed","error":{"message":"provider denied the request"}}\n');
      child.stderr.write('codex stderr detail\n');
      child.emit('close', 126);
    });
    return child;
  });

  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'worker', issueKey: 'ABC-10'}),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Codex exited with code 126/);
      assert.match(error.message, /stderr: codex stderr detail/);
      assert.match(error.message, /stdout: [\s\S]*Reconnecting after provider failure/);
      assert.match(error.message, /turn\.failed/);
      return true;
    },
  );
});

void test('CodexCliExecutorService bounds failure output without echoing the prompt', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write(`${'x'.repeat(10_000)}-provider-output`);
      child.stderr.write(`${'y'.repeat(10_000)}-provider-error`);
      child.emit('close', 126);
    });
    return child;
  });
  const prompt = 'Ж'.repeat(150_000);
  const systemPrompt = 'system';
  const responseContract = 'contract';
  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(executor.run(prompt, {
    mode: 'agent',
    agent: 'developer',
    scopeId: 'workflow-run-42',
    systemPrompt,
    responseContract,
    mcpToolNames: ['one', 'two'],
  }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /-provider-output/);
    assert.match(error.message, /-provider-error/);
    assert.equal(error.message.includes(prompt.slice(0, 100)), false);
    assert.ok(Buffer.byteLength(error.message, 'utf8') < 9_000);
    return true;
  });
});

void test('CodexCliExecutorService executes successful output through the concrete executor', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('OK');
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: createTestDockerRuntime(), processRunner: runner});

  const result = await executor.run('prompt', {mode: 'agent', agent: 'developer', scopeId: 'test-run'});

  assert.equal(result.output, 'OK');
});

void test('CodexCliExecutorService surfaces a spawn E2BIG without retrying', async () => {
  let attempts = 0;
  const spawnError = Object.assign(new Error('spawn docker E2BIG'), {code: 'E2BIG'});
  const runner = new FakeProcessRunner(() => {
    attempts += 1;
    throw spawnError;
  });
  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(executor.run('prompt', {mode: 'agent', agent: 'developer', scopeId: 'test-run'}), /E2BIG/);
  assert.equal(attempts, 1);
});

void test('CodexCliExecutorService ignores legacy command text and launches fixed Docker protocol', async () => {
  const calls: SpawnCall[] = [];
  const runner = new FakeProcessRunner((command, args) => {
    calls.push({command, args});
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('done');
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createCodexAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  const result = await executor.run('prompt', {agent: 'worker', mode: 'agent', scopeId: 'fixed-protocol'});

  assert.equal(result.output, 'done');
  assert.equal(calls[0]?.command, 'docker');
  assert.equal(calls[0]?.args[0], 'run');
});
