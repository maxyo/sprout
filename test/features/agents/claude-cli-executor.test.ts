import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {createClaudeAgentExecutor} from '../../helpers/docker-agent-executor.helper';
import {ProcessRunnerService, type SpawnedProcess} from '../../../src/platform/process-runner/process-runner.service';
import type {WorkerRuntimeConfig} from '../../../src/shared/contracts/app.types';
import {DEFAULT_MANAGED_RUNTIME_POLICY} from '../../../src/features/agents/llm/executors/runtime/runtime-policy';
import type {CliSessionArtifactsService} from '../../../src/features/agents/llm/sessions/cli-session-artifacts.service';
import {createTestDockerRuntime} from '../../helpers/docker-runtime.helper';
import {
  StructuredOutputRetryExhaustedError,
} from '../../../src/features/agents/llm/contracts/executor.errors';

type SpawnCall = {
  command: string;
  args: string[];
};

function getDockerEnvArg(args: string[], name: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== '-e') continue;
    const value = args[index + 1];
    if (typeof value !== 'string') continue;
    if (!value.startsWith(`${name}=`)) continue;
    return value.slice(name.length + 1);
  }
  return undefined;
}

class MockSpawnedProcess extends EventEmitter implements SpawnedProcess {
  stdout: PassThrough = new PassThrough();
  stderr: PassThrough = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

class FakeProcessRunner extends ProcessRunnerService {
  constructor(
    private readonly handler: (
      command: string,
      args: string[],
      options?: Parameters<ProcessRunnerService['spawn']>[2],
    ) => SpawnedProcess,
  ) {
    super();
  }

  override spawn(
    command: string,
    args: string[],
    options?: Parameters<ProcessRunnerService['spawn']>[2],
  ): SpawnedProcess {
    return this.handler(command, args, options);
  }
}

function createDockerRuntime(overrides: Partial<WorkerRuntimeConfig> = {}): WorkerRuntimeConfig {
  return {
    dockerImage: 'registry.example.com/agent:latest',
    proxyUrl: '',
    sessionsDir: '/tmp/agent-sessions',
    mcpBridgeEnabled: false,
    mcpToolNames: ['developer', 'run_manager_agent'],
    noProxyHosts: [],
    mcpServers: [],
    policy: DEFAULT_MANAGED_RUNTIME_POLICY,
    ...overrides,
  };
}

void test('ClaudeCliExecutorService rejects legacy single-result JSON output', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write(JSON.stringify({
        result: '{"success":true}',
        session_id: 'claude-legacy-session',
      }));
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createClaudeAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('legacy', {mode: 'agent', agent: 'developer', scopeId: 'test-run'}),
    /without a terminal result envelope/,
  );
});

void test('ClaudeCliExecutorService rejects exit zero without a terminal result envelope', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write(JSON.stringify({
        type: 'assistant',
        message: {content: [{type: 'text', text: 'apparently done'}]},
      }));
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createClaudeAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('missing terminal', {mode: 'agent', agent: 'developer', scopeId: 'test-run'}),
    /exited with code 0 without a terminal result envelope/,
  );
});

void test('ClaudeCliExecutorService classifies exhausted structured output retries', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write(`${JSON.stringify({
        type: 'result',
        subtype: 'error_max_structured_output_retries',
        terminal_reason: 'structured_output_retry_exhausted',
        errors: ['Failed to provide valid structured output after 5 attempts'],
      })}\n`);
      child.emit('close', 1);
    });
    return child;
  });
  const executor = createClaudeAgentExecutor({
    timeoutMs: 1000,
    runtime: createTestDockerRuntime(),
    processRunner: runner,
  });

  await assert.rejects(
    executor.run('structured', {mode: 'agent', agent: 'developer', scopeId: 'test-run'}),
    (error: unknown) => error instanceof StructuredOutputRetryExhaustedError,
  );
});

void test('ClaudeCliExecutorService rejects a terminal result envelope with is_error=true', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write(JSON.stringify({
        type: 'result',
        is_error: true,
        result: 'failed',
        session_id: 'claude-error-session',
      }));
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createClaudeAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('terminal error', {mode: 'agent', agent: 'developer', scopeId: 'test-run'}),
    /terminal result envelope reported is_error=true/,
  );
});

void test('ClaudeCliExecutorService rejects conflicting terminal result envelopes', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write([
        JSON.stringify({type: 'result', is_error: false, result: 'first', session_id: 'session-a'}),
        JSON.stringify({type: 'result', is_error: false, result: 'second', session_id: 'session-a'}),
      ].join('\n'));
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createClaudeAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('conflicting terminal', {mode: 'agent', agent: 'developer', scopeId: 'test-run'}),
    /2 conflicting terminal result envelopes/,
  );
});

void test('ClaudeCliExecutorService selects the last compatible terminal result envelope', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write([
        JSON.stringify({
          type: 'result',
          is_error: false,
          result: 'done',
          usage: {input_tokens: 3, output_tokens: 1},
        }),
        JSON.stringify({
          type: 'result',
          is_error: false,
          result: 'done',
          session_id: 'last-session',
          usage: {input_tokens: 8, output_tokens: 2},
        }),
      ].join('\n'));
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createClaudeAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  const result = await executor.run('duplicate terminal', {
    mode: 'agent',
    agent: 'developer',
    scopeId: 'test-run',
    continuation: {kind: 'fresh', policy: 'required'},
  });

  assert.equal(result.output, 'done');
  assert.equal(result.sessionId, 'last-session');
  assert.equal(result.tokenUsage?.inputTokens, 8);
  assert.equal(result.tokenUsage?.outputTokens, 2);
});

void test('ClaudeCliExecutorService accepts completed parallel tool calls in result order', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write([
        JSON.stringify({
          type: 'assistant',
          message: {content: [
            {type: 'tool_use', id: 'tool-a', name: 'mcp__mcpls__get_document_symbols', input: {}},
            {type: 'tool_use', id: 'tool-b', name: 'mcp__mcpls__get_references', input: {}},
          ]},
        }),
        JSON.stringify({
          type: 'user',
          message: {content: [
            {type: 'tool_result', tool_use_id: 'tool-b', content: 'references', is_error: false},
            {type: 'tool_result', tool_use_id: 'tool-a', content: 'symbols', is_error: false},
          ]},
        }),
        JSON.stringify({type: 'result', is_error: false, result: 'done', session_id: 'parallel-session'}),
      ].join('\n'));
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createClaudeAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  const result = await executor.run('parallel', {mode: 'agent', agent: 'developer', scopeId: 'test-run'});

  assert.equal(result.output, 'done');
  assert.deepEqual(
    result.events?.filter((event) => event.kind === 'tool_result').map((event) => event.toolId),
    ['tool-b', 'tool-a'],
  );
});

void test('ClaudeCliExecutorService rejects unresolved parallel tool_use IDs', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write([
        JSON.stringify({
          type: 'assistant',
          message: {content: [
            {type: 'tool_use', id: 'tool-a', name: 'Read', input: {}},
            {type: 'tool_use', id: 'tool-b', name: 'Bash', input: {}},
          ]},
        }),
        JSON.stringify({
          type: 'user',
          message: {content: [
            {type: 'tool_result', tool_use_id: 'tool-a', content: 'read', is_error: false},
          ]},
        }),
        JSON.stringify({type: 'result', is_error: false, result: 'done'}),
      ].join('\n'));
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createClaudeAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('unfinished parallel', {mode: 'agent', agent: 'developer', scopeId: 'test-run'}),
    /unresolved tool_use IDs: tool-b/,
  );
});

void test('ClaudeCliExecutorService rejects duplicate tool_use IDs', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write([
        JSON.stringify({
          type: 'assistant',
          message: {content: [
            {type: 'tool_use', id: 'tool-duplicate', name: 'Read', input: {}},
            {type: 'tool_use', id: 'tool-duplicate', name: 'Bash', input: {}},
          ]},
        }),
        JSON.stringify({
          type: 'user',
          message: {content: [
            {type: 'tool_result', tool_use_id: 'tool-duplicate', content: 'done', is_error: false},
          ]},
        }),
        JSON.stringify({type: 'result', is_error: false, result: 'done'}),
      ].join('\n'));
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createClaudeAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('duplicate tool ID', {mode: 'agent', agent: 'developer', scopeId: 'test-run'}),
    /duplicate tool_use ID: tool-duplicate/,
  );
});

void test('ClaudeCliExecutorService branches native state into a distinct local continuation', async () => {
  const sourceContinuationId = '019f0000-0000-7000-8000-000000000001';
  const childContinuationId = '019f0000-0000-7000-8000-000000000002';
  const nativeParentId = '019f0000-0000-7000-8000-000000000011';
  const nativeChildId = '019f0000-0000-7000-8000-000000000012';
  const captured: {value?: Parameters<CliSessionArtifactsService['capture']>[0]} = {};
  let secretEnvFile = '';
  let stagedParentSessionId = '';
  const sessions = {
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
  const calls: SpawnCall[] = [];
  const runner = new FakeProcessRunner((command, args) => {
    calls.push({command, args});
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
      child.stdout.write(JSON.stringify({
        type: 'result',
        is_error: false,
        result: 'done',
        session_id: nativeChildId,
      }));
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createClaudeAgentExecutor({
    timeoutMs: 2000,
    runtime: createTestDockerRuntime(),
    processRunner: runner,
    sessions,
  });

  const result = await executor.run('branch', {
    mode: 'agent',
    agent: 'developer',
    scopeId: 'test-run',
    userId: 'requesting-user',
    llmCredentialOwnerUserId: 'credential-owner',
    llmCredentialSource: 'personal',
    continuation: {
      kind: 'branch',
      sourceContinuationId,
      policy: 'required',
    },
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

void test('ClaudeCliExecutorService skips MCP flags in docker runtime when MCP bridge is disabled', async () => {
  const calls: SpawnCall[] = [];
  const runner = new FakeProcessRunner((command, args) => {
    calls.push({command, args});
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write(JSON.stringify({type: 'result', is_error: false, result: 'ok'}));
      child.emit('close', 0);
    });
    return child;
  });

  const executor = createClaudeAgentExecutor({
    timeoutMs: 1000,
    runtime: createDockerRuntime({mcpBridgeEnabled: false}),
    processRunner: runner,
  });

  await executor.run('prompt', {
    mode: 'agent',
    agent: 'developer',
    scopeId: 'slack:C123:1731000000.111',
    scopeSource: 'slack',
  });

  const dockerArgs = calls[0]?.args ?? [];
  assert.equal(getDockerEnvArg(dockerArgs, 'MCP_UNIX_SOCKET_PATH'), undefined);
  assert.equal(getDockerEnvArg(dockerArgs, 'CLAUDE_MCP_CONFIG_PATH'), undefined);
  assert.equal(getDockerEnvArg(dockerArgs, 'LLM_PROVIDER'), 'claude');
});
