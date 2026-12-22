import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {createHarness} from '../memory/memory-harness';
import {createClaudeAgentExecutor} from '../../helpers/docker-agent-executor.helper';
import {createCodexAgentExecutor} from '../../helpers/docker-agent-executor.helper';
import {StaleSessionError} from '../../../src/features/agents/llm/contracts/executor.errors';
import {ProcessRunnerService, type SpawnedProcess} from '../../../src/platform/process-runner/process-runner.service';
import type {WorkerRuntimeConfig} from '../../../src/shared/contracts/app.types';
import {DEFAULT_MANAGED_RUNTIME_POLICY} from '../../../src/features/agents/llm/executors/runtime/runtime-policy';
import {createTestDockerRuntime} from '../../helpers/docker-runtime.helper';

class MockSpawnedProcess extends EventEmitter implements SpawnedProcess {
  stdout: PassThrough = new PassThrough();
  stderr: PassThrough = new PassThrough();
  killed = false;
  killSignals: Array<NodeJS.Signals | number | undefined> = [];
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    return true;
  }
}

type SpawnHandler = (command: string, args: string[]) => MockSpawnedProcess;
type SpawnCall = {command: string; args: string[]};

class FakeProcessRunner extends ProcessRunnerService {
  constructor(private readonly handler: SpawnHandler) {
    super();
  }
  override spawn(command: string, args: string[]): SpawnedProcess {
    return this.handler(command, args);
  }
}

function dockerRuntime(overrides: Partial<WorkerRuntimeConfig> = {}): WorkerRuntimeConfig {
  return {
    dockerImage: 'registry.example.com/agent:latest',
    proxyUrl: '',
    sessionsDir: '/tmp/agent-sessions',
    mcpBridgeEnabled: false,
    mcpToolNames: ['developer'],
    noProxyHosts: [],
    mcpServers: [],
    policy: DEFAULT_MANAGED_RUNTIME_POLICY,
    ...overrides,
  };
}

function dockerArgValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  return args[index + 1];
}

function isMainDockerRun(args: string[]): boolean {
  return args[0] === 'run' && !args.includes('--entrypoint');
}

void test('CLI memory delivery occurs after successful spawn and failed spawn creates none', async (t) => {
  const harness = await createHarness(); t.after(harness.close);
  let deliveries = 0;
  const delivered = async (): Promise<void> => {
    deliveries += 1;
    await harness.history.recordDelivery({teamId:'T1'},'exact prompt',[{entity:'Note',id:'sent'}],'spawn-delivery','context_preparation');
  };
  const success = new FakeProcessRunner(() => {
    const child = Object.assign(new MockSpawnedProcess(), {pid: 999999});
    process.nextTick(() => { child.stdout.write('ok'); child.emit('close', 0); });
    return child;
  });
  await createCodexAgentExecutor({timeoutMs: 2000, runtime: dockerRuntime(), processRunner: success}).run('exact prompt', {
    mode: 'agent', agent: 'worker', scopeId: 'test:memory-delivery', onMemoryContextDelivery: delivered,
  });
  assert.equal(deliveries, 1);
  const failure = new FakeProcessRunner(() => { throw new Error('spawn refused'); });
  await assert.rejects(createCodexAgentExecutor({timeoutMs: 2000, runtime: dockerRuntime(), processRunner: failure}).run('never delivered', {
    mode: 'agent', agent: 'worker', scopeId: 'test:memory-delivery', onMemoryContextDelivery: delivered,
  }), /spawn refused/);
  assert.equal(deliveries, 1);
  assert.equal((await harness.history.listEvents({teamId:'T1',operation:'used'})).total,1);
});

void test('Codex agent mode refuses a finite token cap before docker runtime spawn', async () => {
  let spawnCalls = 0;
  const runner = new FakeProcessRunner(() => {
    spawnCalls += 1;
    return new MockSpawnedProcess();
  });
  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'project-auditor', maxOutputTokens: 4096}),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Codex agent mode/);
      assert.match(error.message, /maxOutputTokens=4096/);
      assert.match(error.message, /aggregate provider-side hard cap/);
      assert.match(error.message, /refused before spawn/);
      return true;
    },
  );
  assert.equal(spawnCalls, 0);
});

void test('Claude agent mode refuses a finite token cap before docker runtime spawn', async () => {
  let spawnCalls = 0;
  const runner = new FakeProcessRunner(() => {
    spawnCalls += 1;
    return new MockSpawnedProcess();
  });
  const executor = createClaudeAgentExecutor({timeoutMs: 2000, runtime: dockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('prompt', {
      mode: 'agent',
      agent: 'project-auditor',
      scopeId: 'workflow:audit-project-security',
      maxOutputTokens: 2048,
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Claude agent mode/);
      assert.match(error.message, /maxOutputTokens=2048/);
      assert.match(error.message, /aggregate provider-side hard cap/);
      assert.match(error.message, /refused before spawn/);
      return true;
    },
  );
  assert.equal(spawnCalls, 0);
});

void test('CLI executor throws StaleSessionError when a branch source is rejected', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stderr.write('Error: no rollout found for the requested session\n');
      child.emit('close', 1);
    });
    return child;
  });
  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'worker', issueKey: 'ABC-1', sessionId: 'prev-session'}),
    (err: unknown) => err instanceof StaleSessionError && err.sessionId === 'prev-session',
  );
});

void test('CLI executor throws a plain error for stale text without a branch source', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stderr.write('Error: no rollout found\n');
      child.emit('close', 1);
    });
    return child;
  });
  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: createTestDockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'worker', issueKey: 'ABC-1'}),
    (err: unknown) => err instanceof Error && !(err instanceof StaleSessionError),
  );
});

void test('CLI executor passes docker run identity and hardening flags', async () => {
  const calls: string[][] = [];
  const runner = new FakeProcessRunner((_command, args) => {
    calls.push(args);
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('ok');
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: dockerRuntime(), processRunner: runner});

  await executor.run('prompt', {mode: 'agent', agent: 'manager', issueKey: 'ABC-2'});

  const nameIndex = calls[0].indexOf('--name');
  assert.notEqual(nameIndex, -1);
  assert.match(calls[0][nameIndex + 1], /^sprout-/);
  assert.equal(calls[0].includes('--cap-drop=ALL'), true);
  assert.equal(calls[0].includes('--security-opt=no-new-privileges'), true);
  assert.equal(dockerArgValue(calls[0], '--memory'), '4294967296');
  assert.equal(dockerArgValue(calls[0], '--shm-size'), '67108864');
  assert.equal(dockerArgValue(calls[0], '--pids-limit'), '512');
  assert.equal(dockerArgValue(calls[0], '--network'), 'bridge');
  assert.equal(calls[0].includes('--privileged'), false);
  assert.equal(calls[0].includes('--pid=host'), false);
});

void test('CLI executor maps configured resources and denied network without hardcoded memory fallback', async () => {
  const calls: string[][] = [];
  const runner = new FakeProcessRunner((_command, args) => {
    calls.push(args);
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('ok');
      child.emit('close', 0);
    });
    return child;
  });
  const policy = {
    ...DEFAULT_MANAGED_RUNTIME_POLICY,
    resources: {memoryBytes: 805306368, mcplsMemoryBytes: 1073741824, pidsLimit: 96},
    network: {mode: 'none'} as const,
  };
  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: dockerRuntime({policy}), processRunner: runner});

  await executor.run('prompt', {mode: 'agent', agent: 'manager', issueKey: 'ABC-policy'});

  assert.equal(dockerArgValue(calls[0], '--memory'), '805306368');
  assert.equal(dockerArgValue(calls[0], '--pids-limit'), '96');
  assert.equal(dockerArgValue(calls[0], '--network'), 'none');
});

void test('a restricted policy strips the NIC and mounts the egress socket instead', async () => {
  const calls: string[][] = [];
  const runner = new FakeProcessRunner((_command, args) => {
    calls.push(args);
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('ok');
      child.emit('close', 0);
    });
    return child;
  });
  const sessionsDir = mkdtempSync(path.join(tmpdir(), 'sprout-cli-egress-'));
  const policy = {
    ...DEFAULT_MANAGED_RUNTIME_POLICY,
    network: {
      mode: 'restricted' as const,
      allow: [{host: 'api.example.com', ports: [443]}],
      providerEndpoints: true,
      infrastructureEndpoints: true,
      approvalExpandable: false,
      approvalMaxRules: 4,
    },
  };
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: dockerRuntime({policy, sessionsDir}),
    processRunner: runner,
  });

  try {
    await executor.run('prompt', {mode: 'agent', agent: 'manager', issueKey: 'ABC-egress'});

    const args = calls[0];
    assert.equal(dockerArgValue(args, '--network'), 'none');
    assert.equal(args.filter((arg) => arg === '--network').length, 1);
    assert.equal(
      args.some((arg) => arg.endsWith(':/tmp/sprout-egress')),
      true,
      'the run must carry the egress socket mount',
    );
    assert.equal(args.includes('-e'), true);
    assert.equal(
      args.includes('HTTPS_PROXY=http://127.0.0.1:3128'),
      true,
      'the CLI must be pointed at the in-container forwarder',
    );
    assert.equal(args.includes('NO_PROXY=localhost,127.0.0.1'), true);
    assert.equal(args.includes('SPROUT_EGRESS_SOCKET=/tmp/sprout-egress/egress.sock'), true);
  } finally {
    rmSync(sessionsDir, {recursive: true, force: true});
  }
});

void test('an agent may narrow the host network policy but never widen it', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('ok');
      child.emit('close', 0);
    });
    return child;
  });
  const policy = {
    ...DEFAULT_MANAGED_RUNTIME_POLICY,
    network: {
      mode: 'restricted' as const,
      allow: [{host: '*.example.com', ports: [443]}],
      providerEndpoints: true,
      infrastructureEndpoints: true,
      approvalExpandable: false,
      approvalMaxRules: 4,
    },
  };
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: dockerRuntime({policy}),
    processRunner: runner,
  });

  await assert.rejects(
    executor.run('prompt', {
      mode: 'agent',
      agent: 'manager',
      issueKey: 'ABC-widen',
      runtimeNetwork: {
        mode: 'restricted',
        allow: [{host: 'exfil.example.net', ports: [443]}],
        providerEndpoints: true,
        infrastructureEndpoints: true,
        approvalExpandable: false,
        approvalMaxRules: 4,
      },
    }),
    /policy denies the requested network egress/,
  );
});

void test('CLI executor applies bounded workflow memory without implicit storage mounts', async () => {
  const calls: string[][] = [];
  const runner = new FakeProcessRunner((_command, args) => {
    calls.push(args);
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.stdout.write('ok');
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: dockerRuntime({policy: DEFAULT_MANAGED_RUNTIME_POLICY}),
    processRunner: runner,
  });

  await executor.run('prompt', {mode: 'agent', agent: 'manager', issueKey: 'ABC-storage', runtimeMemoryBytes: 805306368});

  assert.equal(dockerArgValue(calls[0], '--memory'), '805306368');
  assert.equal(dockerArgValue(calls[0], '--mount'), undefined);
  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'manager', issueKey: 'ABC-memory', runtimeMemoryBytes: 8 * 1024 ** 3}),
    /policy denies the requested memory limit/,
  );
});

void test('CLI executor classifies OOM timeout quota and network-denied runtime telemetry', async () => {
  const cases = [
    {stderr: 'container OOM killed', code: 137, expected: 'oom'},
    {stderr: '', code: 137, expected: 'oom'},
    {stderr: 'command timed out', code: 1, expected: 'timeout'},
    {stderr: 'disk quota exceeded', code: 1, expected: 'quota'},
    {stderr: 'network access denied', code: 1, expected: 'network_denied'},
    {stderr: 'Network is unreachable', code: 1, expected: 'network_denied'},
    {stderr: 'connect ENETUNREACH', code: 1, expected: 'network_denied'},
    {stderr: 'connect EHOSTUNREACH', code: 1, expected: 'network_denied'},
  ];
  for (const scenario of cases) {
    const events: Array<{kind: string; failureType?: string}> = [];
    const runner = new FakeProcessRunner(() => {
      const child = new MockSpawnedProcess();
      process.nextTick(() => {
        child.stderr.write(scenario.stderr);
        child.emit('close', scenario.code);
      });
      return child;
    });
    const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: dockerRuntime(), processRunner: runner});
    await assert.rejects(executor.run('prompt', {mode: 'agent', agent: 'manager', issueKey: 'ABC-failure', onEvent: (event) => events.push(event)}));
    assert.equal(events.at(-1)?.failureType, scenario.expected);
  }
});

void test('CLI executor reports a compact failure when output is empty', async () => {
  const runner = new FakeProcessRunner(() => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      child.emit('close', 126);
    });
    return child;
  });
  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: dockerRuntime(), processRunner: runner});

  await assert.rejects(
    executor.run('prompt', {mode: 'agent', agent: 'mr-review-planner', issueKey: 'ABC-126'}),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Codex exited with code 126/);
      assert.match(error.message, /container: sprout-/);
      assert.doesNotMatch(error.message, /stderr:/);
      assert.doesNotMatch(error.message, /stdout:/);
      assert.doesNotMatch(error.message, /\/tmp\/agent-sessions/);
      assert.doesNotMatch(error.message, /:\/home\/node/);
      return true;
    },
  );
});

void test('CLI executor shutdown kills active docker container by invocation name', async () => {
  const calls: SpawnCall[] = [];
  const dockerRunChild = new MockSpawnedProcess();
  dockerRunChild.kill = (signal?: NodeJS.Signals | number) => {
    dockerRunChild.killed = true;
    dockerRunChild.killSignals.push(signal);
    process.nextTick(() => {
      dockerRunChild.emit('close', signal === 'SIGTERM' ? 143 : 137);
    });
    return true;
  };
  const runner = new FakeProcessRunner((command, args) => {
    calls.push({command, args});
    if (command === 'docker' && args[0] === 'run') return dockerRunChild;
    return new MockSpawnedProcess();
  });
  const executor = createCodexAgentExecutor({timeoutMs: 2000, runtime: dockerRuntime(), processRunner: runner});

  const runPromise = executor.run('prompt', {mode: 'agent', agent: 'manager', issueKey: 'ABC-5'}).catch((error: unknown) => error);
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

  await executor.shutdown();
  const runError = await runPromise;

  const runCall = calls.find((call) => call.command === 'docker' && call.args[0] === 'run');
  assert.ok(runCall);
  const containerName = dockerArgValue(runCall.args, '--name');
  assert.ok(containerName);
  const killCall = calls.find((call) => call.command === 'docker' && call.args[0] === 'kill');
  assert.ok(killCall);
  assert.deepEqual(killCall.args, ['kill', containerName]);
  assert.deepEqual(dockerRunChild.killSignals, ['SIGTERM']);
  assert.ok(runError instanceof Error);
  assert.match(runError.message, /Codex exited with code/);
});

void test('CLI executor shutdown escalates to SIGKILL after SIGTERM marks the child killed', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const child = new MockSpawnedProcess();
  const runner = new FakeProcessRunner(() => child);
  const executor = createCodexAgentExecutor({timeoutMs: 0, runtime: createTestDockerRuntime(), processRunner: runner});

  const runPromise = executor.run('prompt', {mode: 'agent', agent: 'manager', issueKey: 'ABC-6'}).catch((error: unknown) => error);
  await new Promise<void>((resolve) => setImmediate(resolve));

  const shutdownPromise = executor.shutdown();
  assert.equal(child.killed, true);
  assert.deepEqual(child.killSignals, ['SIGTERM']);
  t.mock.timers.tick(250);
  await shutdownPromise;

  assert.deepEqual(child.killSignals, ['SIGTERM', 'SIGKILL']);
  child.emit('close', null, 'SIGKILL');
  const runError = await runPromise;
  assert.ok(runError instanceof Error);
});

void test('CLI executor pins a writable storage mount, does not retry, and releases the pin', async () => {
  let runAttempts = 0;
  let releases = 0;
  const pinRequests: unknown[] = [];
  const runner = new FakeProcessRunner((command, args) => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      if (command === 'docker' && isMainDockerRun(args)) {
        runAttempts += 1;
        child.stderr.write('Codex command timed out\n');
        child.emit('close', 1);
        return;
      }
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: dockerRuntime(),
    processRunner: runner,
    storages: {
      async resolveAndPin(request: unknown) {
        pinRequests.push(request);
        return {
          pinId: 'pin-1',
          storageId: 'storage-1',
          backendRef: 'sprout-storage-1',
          storage: {},
          async renew() {},
          async release() {
            releases += 1;
          },
        };
      },
    } as never,
  });

  await assert.rejects(
    executor.run('prompt', {
      mode: 'agent',
      agent: 'developer',
      userId: 'user-1',
      issueKey: 'ABC-3',
      runtimeCwd: '/workspace/repo',
      runtimeMounts: [{
        name: 'developer-workspace',
        target: '/workspace',
        access: 'readWrite',
      }],
    }),
    /timed out/,
  );
  assert.equal(runAttempts, 1);
  assert.equal(pinRequests.length, 1);
  assert.equal(releases, 1);
});

void test('CLI executor does not retry a read-only storage mount and releases its lifecycle pin', async () => {
  let runAttempts = 0;
  let releases = 0;
  const runner = new FakeProcessRunner((command, args) => {
    const child = new MockSpawnedProcess();
    process.nextTick(() => {
      if (command === 'docker' && isMainDockerRun(args)) {
        runAttempts += 1;
      }
      if (command === 'docker' && isMainDockerRun(args) && runAttempts === 1) {
        child.stderr.write('Codex command timed out\n');
        child.emit('close', 1);
        return;
      }
      child.emit('close', 0);
    });
    return child;
  });
  const executor = createCodexAgentExecutor({
    timeoutMs: 2000,
    runtime: dockerRuntime(),
    processRunner: runner,
    storages: {
      async resolveAndPin() {
        return {
          pinId: 'pin-1',
          storageId: 'storage-1',
          backendRef: 'sprout-storage-1',
          storage: {},
          async renew() {},
          async release() {
            releases += 1;
          },
        };
      },
    } as never,
  });

  await assert.rejects(
    executor.run('prompt', {
      mode: 'agent',
      agent: '@sprout/scm/code-researcher',
      userId: 'user-1',
      scopeSource: 'slack',
      issueKey: 'ABC-4',
      runtimeMounts: [{
        name: 'research-workspace',
        target: '/workspace',
        access: 'readOnly',
      }],
    }),
    /timed out/,
  );
  assert.equal(runAttempts, 1);
  assert.equal(releases, 1);
});
