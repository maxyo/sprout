import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {channel} from 'node:diagnostics_channel';
import {AGENT_RUNTIME_DIAGNOSTICS_CHANNEL, AgentRuntimeDiagnosticEventSchema,
  type AgentRuntimeDiagnosticEvent} from '../../../src/platform/diagnostics/agent-runtime-diagnostics';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {Socket} from 'node:net';
import type {TestContext} from 'node:test';
import {test} from 'node:test';
import {PassThrough} from 'node:stream';
import {createCodexAgentExecutor} from '../../helpers/docker-agent-executor.helper';
import {ProcessRunnerService, type SpawnedProcess} from '../../../src/platform/process-runner/process-runner.service';
import type {WorkerRuntimeConfig} from '../../../src/shared/contracts/app.types';
import {DEFAULT_MANAGED_RUNTIME_POLICY} from '../../../src/features/agents/llm/executors/runtime/runtime-policy';
import {PROCESS_REAP_GRACE_MS} from '../../../src/features/agents/llm/executors/runtime/constants';
import {createTestDockerRuntime} from '../../helpers/docker-runtime.helper';
import type {McpSocketHandlerHooks} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {WorkflowDurableActionOutcomeError} from '../../../src/features/workflows/runtime/workflow-recovery-required.error';

type SpawnCall = {
  command: string;
  args: string[];
  options?: Parameters<ProcessRunnerService['spawn']>[2];
};

const BRIDGE_MOUNT_SUFFIX = ':/tmp/sprout-mcp-bridge';

function createDockerRuntime(
  overrides: Partial<WorkerRuntimeConfig> = {},
): WorkerRuntimeConfig {
  return {
    dockerImage: 'registry.example.com/agent:latest',
    proxyUrl: '',
    sessionsDir: '/tmp/agent-sessions',
    mcpBridgeEnabled: true,
    mcpToolNames: ['developer', 'run_manager_agent'],
    noProxyHosts: [],
    mcpServers: [],
    policy: DEFAULT_MANAGED_RUNTIME_POLICY,
    ...overrides,
  };
}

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

function getDockerArgValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  return args[index + 1];
}

async function noopMcpHandler(socket: Socket): Promise<void> {
  socket.end();
}

function getBridgeHostDirFromArgs(args: string[]): string {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== '-v') continue;
    const mountValue = args[index + 1];
    if (typeof mountValue !== 'string') continue;
    if (!mountValue.endsWith(BRIDGE_MOUNT_SUFFIX)) continue;
    return mountValue.slice(0, -BRIDGE_MOUNT_SUFFIX.length);
  }
  throw new Error('Docker bridge mount is not configured');
}

function getCodexSessionHostDirFromArgs(args: string[]): string {
  const suffix = ':/home/node/.codex/sessions';
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== '-v') continue;
    const mountValue = args[index + 1];
    if (typeof mountValue !== 'string') continue;
    if (mountValue.endsWith(suffix)) return mountValue.slice(0, -suffix.length);
  }
  throw new Error('Docker Codex session mount is not configured');
}

function isDockerRunCall(call: SpawnCall): boolean {
  return call.command === 'docker' && call.args[0] === 'run';
}

function findMainDockerRunCall(calls: SpawnCall[]): SpawnCall {
  const call = calls.find((candidate) => isDockerRunCall(candidate) && !candidate.args.includes('--entrypoint'));
  assert.ok(call, 'main docker run call must be present');
  return call;
}

function getDockerEnvFilePath(args: string[]): string {
  const envFileIdx = args.indexOf('--env-file');
  assert.notEqual(envFileIdx, -1, '--env-file must be present');
  const envFilePath = args[envFileIdx + 1];
  assert.equal(typeof envFilePath, 'string');
  return envFilePath;
}

function snapshotDockerEnvFile(args: string[], snapshots: Map<string, string>): void {
  const envFilePath = getDockerEnvFilePath(args);
  snapshots.set(envFilePath, fs.readFileSync(envFilePath, 'utf8'));
}

function readDockerEnvFile(args: string[], snapshots: Map<string, string>): string {
  const envFilePath = getDockerEnvFilePath(args);
  const snapshot = snapshots.get(envFilePath);
  if (snapshot === undefined) {
    throw new Error(`snapshot for ${envFilePath} must be present`);
  }
  return snapshot;
}

async function skipIfUnixSocketsUnsupported(t: TestContext): Promise<boolean> {
  const probeRoot = fs.mkdtempSync(path.join(path.resolve('.'), '.tmp-unix-socket-probe-'));
  const probeSocketPath = path.join(probeRoot, 'probe.sock');
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.once('listening', resolve);
      server.listen(probeSocketPath);
    });
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/eacces|eperm|operation not permitted/i.test(message)) {
      t.skip(`Unix sockets are not available in this environment: ${message}`);
      return true;
    }
    throw error;
  } finally {
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    fs.rmSync(probeRoot, {recursive: true, force: true});
  }
}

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

void test('Codex successful process preserves finite MCP startup diagnostics without stderr secrets', async () => {
  const events: AgentRuntimeDiagnosticEvent[] = [];
  const capture = (value: unknown): void => { events.push(AgentRuntimeDiagnosticEventSchema.parse(value)); };
  const diagnostics = channel(AGENT_RUNTIME_DIAGNOSTICS_CHANNEL);
  diagnostics.subscribe(capture);
  try {
    const runner = new FakeProcessRunner(() => {
      const child = new MockSpawnedProcess();
      process.nextTick(() => {
        child.stderr.write('WARN mcp sprout startup failed ECONNREFUSED password=private-stderr-secret\n');
        child.stdout.write('tool unavailable');
        child.emit('close', 0);
      });
      return child;
    });
    const executor = createCodexAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});
    const result = await executor.run('prompt', {parentRunId: 42, mode: 'agent', agent: 'worker', scopeId: 'test-diagnostics'});
    assert.equal(result.output, 'tool unavailable');
    assert.equal(events.length, 1);
    const event = events[0];
    assert.equal(event.kind, 'cli_process_completed');
    if (event.kind !== 'cli_process_completed') throw new Error('Expected CLI diagnostic');
    assert.equal(event.exitCode, 0);
    assert.equal(event.runId, 42);
    assert.deepEqual(event.stderr.warnings, [{code: 'startup_failed', server: 'sprout', transportCodes: ['ECONNREFUSED']}]);
    assert.doesNotMatch(JSON.stringify(events), /private-stderr-secret|password|tool unavailable/u);
  } finally {
    diagnostics.unsubscribe(capture);
  }
});

void test('CodexCliExecutorService does not retry transient non-zero exits after spawn', async () => {
  let attempts = 0;
  const runner = new FakeProcessRunner(() => {
    attempts += 1;
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      if (attempts === 1) {
        child.stderr.write('timed out');
        child.emit('close', 1);
        return;
      }
      child.stdout.write('ok');
      child.emit('close', 0);
    });
    return child;
  });

  const executor = createCodexAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'worker', scopeId: 'test-retry'}),
    /timed out/,
  );
  assert.equal(attempts, 1);
});

void test('CodexCliExecutorService kills process on timeout', async () => {
  let childRef = new MockSpawnedProcess();
  const runner = new FakeProcessRunner(() => {
    childRef = new MockSpawnedProcess();
    childRef.kill = (signal?: NodeJS.Signals): boolean => {
      childRef.killed = true;
      childRef.killSignal = signal;
      process.nextTick(() => {
        childRef.emit('close', null, signal ?? null);
      });
      return true;
    };
    return childRef;
  });

  const executor = createCodexAgentExecutor({timeoutMs: 5, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'worker', scopeId: 'test-timeout'}),
    /timed out/,
  );
  assert.equal(childRef.killSignal, 'SIGKILL');
});

void test('CodexCliExecutorService settles an abort after the process reap grace when close is missing', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const children: MockSpawnedProcess[] = [];
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    children.push(child);
    return child;
  });
  const executor = createCodexAgentExecutor({timeoutMs: 0, runtime: createTestDockerRuntime(), processRunner: runner});
  const abort = new AbortController();

  const runPromise = executor.run('prompt', {mode: 'agent', agent: 'developer', scopeId: 'test-abort-reap', signal: abort.signal});
  await new Promise<void>((resolve) => setImmediate(resolve));
  const child = children[0];
  assert.ok(child);

  abort.abort(new Error('workflow node timed out'));
  assert.equal(child.killSignal, 'SIGKILL');
  t.mock.timers.tick(PROCESS_REAP_GRACE_MS);

  await assert.rejects(runPromise, /workflow node timed out/);
});

async function durableMcpInvocation(t: TestContext, options: {closeOnKill?: boolean; timeoutMs?: number} = {}) {
  const sessionsDir = fs.mkdtempSync(path.join('/tmp', 'mcp-durable-'));
  t.after(() => fs.rmSync(sessionsDir, {recursive: true, force: true}));
  const controller = new AbortController();
  let deliverHooks: (hooks: McpSocketHandlerHooks) => void = () => undefined;
  const hooksReady = new Promise<McpSocketHandlerHooks>((resolve) => {deliverHooks = resolve;});
  let mainChild: MockSpawnedProcess | undefined;
  let killCount = 0;
  const runner = new FakeProcessRunner((_command, args) => {
    const child = new MockSpawnedProcess();
    if (args[0] !== 'run') return child;
    mainChild = child;
    child.kill = (signal) => {
      killCount += 1;
      child.killed = true;
      child.killSignal = signal;
      if (options.closeOnKill !== false) process.nextTick(() => {
        child.stdout.write('late successful CLI result');
        child.emit('close', 0);
      });
      return true;
    };
    process.nextTick(() => {
      const socket = net.connect(path.join(getBridgeHostDirFromArgs(args), 'mcp.sock'));
      socket.on('error', () => undefined);
      t.after(() => socket.destroy());
    });
    return child;
  });
  const executor = createCodexAgentExecutor({timeoutMs: options.timeoutMs ?? 0,
    runtime: createDockerRuntime({sessionsDir}), processRunner: runner});
  const run = executor.run('prompt', {mode: 'agent', agent: 'local-worker', scopeId: 'test-durable-mcp', signal: controller.signal,
    mcpSocketHandler: async (socket, hooks) => {
      assert.ok(hooks);
      socket.on('error', () => undefined);
      hooks.signal?.addEventListener('abort', () => socket.destroy(), {once: true});
      deliverHooks(hooks);
    }});
  const settled = run.then(result => ({result}), (error: unknown) => ({error}));
  const hooks = await Promise.race([hooksReady, settled.then((outcome) => {
    throw 'error' in outcome ? outcome.error : new Error('CLI ended before connecting MCP.');
  })]);
  return {hooks, controller, settled, killCount: () => killCount,
    processError: () => mainChild?.emit('error', new Error('process termination error')),
    close: () => mainChild?.emit('close', 0)};
}

function durableApprovalError(): WorkflowDurableActionOutcomeError {
  return new WorkflowDurableActionOutcomeError({status: 'waiting_approval', actionSetId: 'action-set', waitRequestId: 'wait'}, 'durable approval');
}

void test('CLI durable MCP outcome stops and drains its process before rejecting the exact host error', async (t) => {
  if (await skipIfUnixSocketsUnsupported(t)) return;
  const invocation = await durableMcpInvocation(t);
  const original = durableApprovalError();
  invocation.hooks.onDurableActionOutcome?.(original);
  invocation.hooks.onDurableActionOutcome?.(durableApprovalError());
  const settled = await invocation.settled;
  assert.ok('error' in settled);
  assert.equal(settled.error, original);
  assert.equal(invocation.killCount(), 1);
  assert.equal(invocation.hooks.signal?.aborted, true);
  invocation.hooks.onDurableActionOutcome?.(durableApprovalError());
  assert.equal(invocation.killCount(), 1);
});

void test('CLI cancellation wins over a subsequent durable MCP outcome', async (t) => {
  if (await skipIfUnixSocketsUnsupported(t)) return;
  const invocation = await durableMcpInvocation(t);
  invocation.controller.abort(new Error('caller cancelled first'));
  invocation.hooks.onDurableActionOutcome?.(durableApprovalError());
  const settled = await invocation.settled;
  assert.ok('error' in settled);
  assert.match(String(settled.error), /caller cancelled first/u);
  assert.equal(invocation.killCount(), 1);
});

void test('CLI timeout wins over a later durable MCP outcome while awaiting process close', async (t) => {
  if (await skipIfUnixSocketsUnsupported(t)) return;
  t.mock.timers.enable({apis: ['setTimeout']});
  const invocation = await durableMcpInvocation(t, {timeoutMs: 1000, closeOnKill: false});
  t.mock.timers.tick(1000);
  invocation.hooks.onDurableActionOutcome?.(durableApprovalError());
  invocation.close();
  const settled = await invocation.settled;
  assert.ok('error' in settled);
  assert.match(String(settled.error), /command timed out/u);
  assert.equal(invocation.killCount(), 1);
});

void test('CLI durable MCP outcome cannot become a resumable wait when process reap fails', async (t) => {
  if (await skipIfUnixSocketsUnsupported(t)) return;
  t.mock.timers.enable({apis: ['setTimeout']});
  const invocation = await durableMcpInvocation(t, {closeOnKill: false});
  invocation.hooks.onDurableActionOutcome?.(durableApprovalError());
  invocation.processError();
  t.mock.timers.tick(PROCESS_REAP_GRACE_MS);
  const settled = await invocation.settled;
  assert.ok('error' in settled);
  assert.equal(settled.error instanceof WorkflowDurableActionOutcomeError, false);
  assert.match(String(settled.error), /process failed to terminate/u);
});

void test('CLI completion closes its host hook and a late durable outcome cannot affect another invocation', async (t) => {
  if (await skipIfUnixSocketsUnsupported(t)) return;
  const first = await durableMcpInvocation(t);
  const second = await durableMcpInvocation(t);
  first.close();
  const completed = await first.settled;
  assert.ok('result' in completed);
  first.hooks.onDurableActionOutcome?.(durableApprovalError());
  assert.equal(first.killCount(), 0);
  assert.equal(second.killCount(), 0);
  const original = durableApprovalError();
  second.hooks.onDurableActionOutcome?.(original);
  const settled = await second.settled;
  assert.ok('error' in settled);
  assert.equal(settled.error, original);
});

void test('CodexCliExecutorService propagates child process error event', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.emit('error', new Error('spawn failed'));
    });
    return child;
  });

  const executor = createCodexAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'worker', scopeId: 'test-spawn-error'}),
    /spawn failed/,
  );
});

void test('CodexCliExecutorService runs manager in docker runtime without repository', async (t: TestContext) => {
  if (await skipIfUnixSocketsUnsupported(t)) return;
  const calls: SpawnCall[] = [];
  const runner = new FakeProcessRunner((command, args, options) => {
    calls.push({command, args, options});
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('manager-ok');
      child.emit('close', 0);
    });
    return child;
  });

  const sessionsDir = fs.mkdtempSync(path.join('/tmp', 'mcp-bridge-manager-'));
  t.after(() => {
    fs.rmSync(sessionsDir, {recursive: true, force: true});
  });

  const executor = createCodexAgentExecutor({
    timeoutMs: 1000,
    runtime: createDockerRuntime({sessionsDir, mcpToolNames: ['mcp__jira__search']}),
    processRunner: runner,
  });

  const result = await executor.run('manager prompt', {
    mode: 'agent',
    agent: 'manager',
    issueKey: 'ABC-70',
    mcpSocketHandler: noopMcpHandler,
  });

  assert.equal(result.output, 'manager-ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'docker');
  assert.equal(calls[0].args[0], 'run');
  assert.equal(calls[0].args.includes('registry.example.com/agent:latest'), true);
  assert.equal(getDockerEnvArg(calls[0].args, 'ISSUE_REPO_URL'), undefined);
  assert.equal(getDockerEnvArg(calls[0].args, 'REPO_SYNC_MODE'), undefined);
  assert.equal(getDockerEnvArg(calls[0].args, 'ISSUE_BRANCH'), undefined);
  assert.equal(getDockerEnvArg(calls[0].args, 'GIT_COMMIT_MESSAGE'), undefined);
  const bridgeHostDir = getBridgeHostDirFromArgs(calls[0].args);
  assert.equal(bridgeHostDir.startsWith(path.join(sessionsDir, 'mcp')), true);
});

void test('CodexCliExecutorService makes docker Codex session mount writable for node worker before spawn', async (t: TestContext) => {
  const processUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  if (processUid !== 0 && processUid !== 1000) {
    t.skip('requires root or uid 1000 to validate Docker worker ownership');
    return;
  }

  const calls: SpawnCall[] = [];
  let inspected = false;
  const runner = new FakeProcessRunner((command, args, options) => {
    calls.push({command, args, options});
    if (command === 'docker' && args[0] === 'run') {
      const hostDir = getCodexSessionHostDirFromArgs(args);
      const stat = fs.statSync(hostDir);
      assert.equal(stat.mode & 0o777, 0o700);
      assert.equal(stat.uid, 1000);
      inspected = true;
    }
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('ok');
      child.emit('close', 0);
    });
    return child;
  });

  const sessionsDir = fs.mkdtempSync(path.join('/tmp', 'codex-session-mount-'));
  t.after(() => {
    fs.rmSync(sessionsDir, {recursive: true, force: true});
  });

  const executor = createCodexAgentExecutor({
    timeoutMs: 1000,
    runtime: createDockerRuntime({sessionsDir, mcpBridgeEnabled: false}),
    processRunner: runner,
  });

  const result = await executor.run('prompt', {
    mode: 'agent',
    agent: 'manager',
    issueKey: 'ABC-71',
  });

  assert.equal(result.output, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(inspected, true);
});

void test('CodexCliExecutorService applies docker worker hardening flags', async () => {
  const calls: SpawnCall[] = [];
  const runner = new FakeProcessRunner((command, args, options) => {
    calls.push({command, args, options});
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('ok');
      child.emit('close', 0);
    });
    return child;
  });

  const executor = createCodexAgentExecutor({
    timeoutMs: 1000,
    runtime: createDockerRuntime({mcpBridgeEnabled: false}),
    processRunner: runner,
  });

  const result = await executor.run('prompt', {
    mode: 'agent',
    agent: 'developer',
    scopeId: 'slack:C123:1731000000.111',
    scopeSource: 'slack',
  });

  assert.equal(result.output, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'docker');
  assert.equal(calls[0].args.includes('--cap-drop=ALL'), true);
  assert.equal(calls[0].args.includes('--security-opt=no-new-privileges'), true);
  assert.equal(getDockerArgValue(calls[0].args, '--memory'), '4294967296');
  assert.equal(getDockerArgValue(calls[0].args, '--shm-size'), '67108864');
  assert.equal(getDockerArgValue(calls[0].args, '--pids-limit'), '512');
  assert.equal(getDockerArgValue(calls[0].args, '--network'), 'bridge');
  assert.equal(calls[0].args.includes('--privileged'), false);
});

void test('CodexCliExecutorService applies bounded memory and MCPLS to the agent run only', async () => {
  const calls: SpawnCall[] = [];
  const envFileSnapshots = new Map<string, string>();
  const runner = new FakeProcessRunner((command, args, options) => {
    calls.push({command, args, options});
    if (command === 'docker' && args[0] === 'run') {
      snapshotDockerEnvFile(args, envFileSnapshots);
    }
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('ok');
      child.emit('close', 0);
    });
    return child;
  });

  const executor = createCodexAgentExecutor({
    timeoutMs: 1000,
    runtime: createDockerRuntime({mcpBridgeEnabled: false}),
    processRunner: runner,
  });

  const result = await executor.run('prompt', {
    mode: 'agent',
    agent: 'developer',
    scopeId: 'workflow:ABC-7',
    scopeSource: 'workflow',
    issueKey: 'ABC-7',
    runtimeCwd: '/workspace/repo',
    runtimeMcplsEnabled: true,
    runtimeMemoryBytes: 805306368,
  });

  assert.equal(result.output, 'ok');
  assert.equal(calls.length, 1);
  const runCall = findMainDockerRunCall(calls);

  assert.equal(getDockerArgValue(runCall.args, '--memory'), '805306368');
  assert.equal(getDockerEnvArg(runCall.args, 'AGENT_RUNTIME_CWD'), '/workspace/repo');
  assert.equal(getDockerEnvArg(runCall.args, 'MCPLS_ENABLED'), 'true');
  const runEnvFileContents = readDockerEnvFile(runCall.args, envFileSnapshots);
  assert.doesNotMatch(runEnvFileContents, /^GIT_TOKEN=/m);
  assert.equal(calls.some((call) => call.args.includes('/usr/local/bin/prepare-entrypoint.sh')), false);
  assert.equal(calls.some((call) => call.args.includes('/usr/local/bin/postprocess-entrypoint.sh')), false);
});

void test('CodexCliExecutorService omits MCP env and bridge mount when MCP bridge is disabled', async () => {
  const calls: SpawnCall[] = [];
  const runner = new FakeProcessRunner((command, args, options) => {
    calls.push({command, args, options});
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('ok');
      child.emit('close', 0);
    });
    return child;
  });

  const executor = createCodexAgentExecutor({
    timeoutMs: 1000,
    runtime: createDockerRuntime({mcpBridgeEnabled: false}),
    processRunner: runner,
  });

  const result = await executor.run('prompt', {
    mode: 'agent',
    agent: 'developer',
    scopeId: 'slack:C123:1731000000.111',
    scopeSource: 'slack',
  });

  assert.equal(result.output, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(getDockerEnvArg(calls[0].args, 'CODEX_MCP_SERVER_URL'), undefined);
  assert.equal(getDockerEnvArg(calls[0].args, 'CODEX_MCP_TOOLS'), undefined);
  assert.equal(getDockerEnvArg(calls[0].args, 'CLAUDE_MCP_CONFIG_PATH'), undefined);
  assert.equal(calls[0].args.some((arg) => arg.endsWith(BRIDGE_MOUNT_SUFFIX)), false);
});

void test('CodexCliExecutorService validates Docker runtime run scope id', async () => {
  let spawnCalls = 0;
  const runner = new FakeProcessRunner(() => {
    spawnCalls += 1;
    return new MockSpawnedProcess();
  });

  const executor = createCodexAgentExecutor({timeoutMs: 1000, runtime: createDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'developer'}),
    /requires run scope id/,
  );
  assert.equal(spawnCalls, 0);
});

void test('CodexCliExecutorService validates docker runtime image before spawn', async () => {
  let spawnCalls = 0;
  const runner = new FakeProcessRunner(() => {
    spawnCalls += 1;
    return new MockSpawnedProcess();
  });

  const executor = createCodexAgentExecutor({
    timeoutMs: 1000,
    runtime: createDockerRuntime({dockerImage: '   '}),
    processRunner: runner,
  });

  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'developer', issueKey: 'ABC-9'}),
    /image is not configured/,
  );
  assert.equal(spawnCalls, 0);
});

void test('CodexCliExecutorService shutdown terminates active child process', async (t: TestContext) => {
  const child = new MockSpawnedProcess();
  child.kill = (signal?: NodeJS.Signals) => {
    child.killed = true;
    child.killSignal = signal;
    process.nextTick(() => {
      child.emit('close', signal === 'SIGTERM' ? 143 : 137);
    });
    return true;
  };

  const runner = new FakeProcessRunner(() => child);
  const executor = createCodexAgentExecutor({timeoutMs: 1000, runtime: createTestDockerRuntime(), processRunner: runner});

  const runPromise = executor.run('prompt', {mode: 'agent', agent: 'worker', scopeId: 'test-shutdown'});
  const handledRun = runPromise.catch((error: unknown) => error);
  t.after(async () => {
    await executor.shutdown();
  });

  await new Promise((resolve) => setImmediate(resolve));
  await executor.shutdown();

  const runError = await handledRun;
  const runErrorMessage = runError instanceof Error ? runError.message : String(runError);
  assert.match(runErrorMessage, /Codex exited with code/);
  assert.equal(child.killSignal, 'SIGTERM');
});
