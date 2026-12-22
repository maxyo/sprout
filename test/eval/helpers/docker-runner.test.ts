import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';
import {
    buildEvalContainerRunArgs,
    buildEvalRuntimeProxyEnvArgs,
    assertEvalContainerConcurrencyAllowed,
    assertEvalHostPortAvailable,
    assertNoRunningEvalContainers,
    claimUnexpectedEvalContainerFailure,
    createRetryableCleanup,
    disposeFallbackDockerConfig,
    evalSessionsPermissionRepairArgs,
    evalWorkerBaseImageBuildArgs,
    evalWorkerImageBuildArgs,
    EVAL_DOCKER_BUILD_TIMEOUT_MS,
    EVAL_SESSIONS_DIR_PREFIX,
    EVAL_SESSIONS_ROOT_PREFIX,
    formatUnexpectedEvalContainerExit,
    installEvalContainerSignalCleanup,
    parseDockerBridgeGateway,
    parseEvalContainerStateSnapshot,
    parseRunningEvalContainerNames,
    resolveEvalContainerName,
    resolveEvalHostNetworkDnsServer,
    resolveEvalSessionsRoot,
    resolveEvalRunMarker,
    resolveUnexpectedEvalContainerFailure,
    runBoundedDockerCommand,
    isEvalPortConflictError,
    type EvalContainer,
    type EvalSignalTarget,
    resolveDockerCommandEnv,
    resolveEvalRuntimeProxyUrl,
    waitForEvalHttpReadiness,
    withEvalContainerStartupSignalCleanup,
} from './docker-runner';

void test('eval Docker builds allow a bounded cold build', () => {
    assert.equal(EVAL_DOCKER_BUILD_TIMEOUT_MS, 30 * 60_000);
});

void test('retryable cleanup shares concurrent work, retries failure, and stays repeatable', async () => {
    let resource: Readonly<{id: string}> | null = {id: 'first'};
    let attempts = 0;
    let rejectFirstAttempt: (reason?: unknown) => void = () => {
        throw new Error('cleanup attempt did not start');
    };
    const cleanup = createRetryableCleanup(
        () => resource,
        async () => {
            attempts += 1;
            if (attempts !== 1) return;
            await new Promise<void>((_resolve, reject) => {
                rejectFirstAttempt = reject;
            });
        },
        (cleaned) => {
            if (resource === cleaned) resource = null;
        },
    );

    const first = cleanup();
    const concurrent = cleanup();
    assert.equal(concurrent, first);
    await Promise.resolve();
    assert.equal(attempts, 1);
    const failure = new Error('first cleanup failed');
    rejectFirstAttempt(failure);
    await assert.rejects(first, (error: unknown) => error === failure);
    assert.deepEqual(resource, {id: 'first'});

    await cleanup();
    assert.equal(attempts, 2);
    assert.equal(resource, null);
    await cleanup();
    assert.equal(attempts, 2);

    resource = {id: 'second'};
    await cleanup();
    assert.equal(attempts, 3);
    assert.equal(resource, null);
});

void test('bounded Docker commands expose non-zero exits and spawn errors', async () => {
    await assert.rejects(
        runBoundedDockerCommand(
            ['rm', '-f', 'sprout-eval-test'],
            1_000,
            async () => 17,
        ),
        /docker rm failed \(status=17\)/u,
    );

    const spawnError = new Error('spawn docker ENOENT');
    await assert.rejects(
        runBoundedDockerCommand(
            ['rm', '-f', 'sprout-eval-test'],
            1_000,
            async () => Promise.reject(spawnError),
        ),
        (error: unknown) => error === spawnError,
    );
});

void test('eval container name includes run marker when configured', () => {
    assert.equal(resolveEvalContainerName('ev-run', 'abc12345'), 'sprout-eval-ev-run-abc12345');
    assert.equal(resolveEvalContainerName(null, 'abc12345'), 'sprout-eval-abc12345');
    assert.equal(resolveEvalRunMarker(' sprout-run-1 '), 'sprout-run-1');
    assert.equal(resolveEvalRunMarker('bad marker'), null);
    assert.equal(resolveEvalRunMarker('UPPER-CAPS'), 'upper-caps');
    assert.equal(resolveEvalRunMarker('too--many--dashes'), null);
});

void test('resolveEvalSessionsRoot validates marker-owned, non-symlink absolute roots', () => {
    const markerRoot = mkdtempSync(path.join(tmpdir(), `${EVAL_SESSIONS_ROOT_PREFIX}run-marker-`));
    assert.equal(resolveEvalSessionsRoot(markerRoot, 'run-marker'), markerRoot);
    assert.equal(resolveEvalSessionsRoot(markerRoot, 'other-marker'), null);
    assert.equal(resolveEvalSessionsRoot(markerRoot, null), null);
    assert.equal(
        resolveEvalSessionsRoot('relative/path', 'run-marker'),
        null,
    );

    const rootForSymlink = mkdtempSync(path.join(tmpdir(), `${EVAL_SESSIONS_ROOT_PREFIX}run-marker-`));
    const symlinkPath = `${rootForSymlink}-link`;
    symlinkSync(rootForSymlink, symlinkPath);
    assert.equal(resolveEvalSessionsRoot(symlinkPath, 'run-marker'), null);
    rmSync(symlinkPath, {force: true});
    rmSync(markerRoot, {recursive: true, force: true});
    rmSync(rootForSymlink, {recursive: true, force: true});
});

void test('eval-owned sessions layout keeps managed runtime unix sockets within Linux sun_path', () => {
    const marker = 'a'.repeat(32);
    const sessionsRoot = mkdtempSync(path.join(tmpdir(), `${EVAL_SESSIONS_ROOT_PREFIX}${marker}-`));
    const sessionsDir = mkdtempSync(path.join(sessionsRoot, EVAL_SESSIONS_DIR_PREFIX));
    const socketPath = path.join(sessionsDir, 'mcp-bridge', '0'.repeat(16), 'mcp.sock');

    assert.ok(Buffer.byteLength(socketPath, 'utf8') <= 107, socketPath);
    rmSync(sessionsRoot, {recursive: true, force: true});
});

void test('resolveEvalRuntimeProxyUrl accepts explicit PROXY_URL', () => {
    assert.equal(
        resolveEvalRuntimeProxyUrl({
            PROXY_URL: 'http://explicit.proxy:1234',
            HTTPS_PROXY: 'http://https.proxy:1234',
        }),
        'http://explicit.proxy:1234',
    );
});

void test('resolveEvalRuntimeProxyUrl ignores ambient standard proxy variables', () => {
    assert.equal(resolveEvalRuntimeProxyUrl({HTTPS_PROXY: 'http://https.proxy:1234'}), '');
    assert.equal(resolveEvalRuntimeProxyUrl({http_proxy: 'http://http.proxy:1234'}), '');
    assert.equal(resolveEvalRuntimeProxyUrl({ALL_PROXY: 'socks5://all.proxy:1080'}), '');
});

void test('resolveEvalRuntimeProxyUrl ignores empty values', () => {
    assert.equal(
        resolveEvalRuntimeProxyUrl({PROXY_URL: ' ', HTTPS_PROXY: '\t', http_proxy: 'http://lower.proxy:1234'}),
        '',
    );
    assert.equal(resolveEvalRuntimeProxyUrl({}), '');
});

void test('buildEvalRuntimeProxyEnvArgs forwards only an explicit runtime proxy', () => {
    assert.deepEqual(
        buildEvalRuntimeProxyEnvArgs({
            PROXY_URL: ' http://runtime.proxy:1234 ',
            HTTPS_PROXY: 'http://build.proxy:1234',
            NO_PROXY: 'localhost',
        }),
        ['-e', 'PROXY_URL=http://runtime.proxy:1234'],
    );
    assert.deepEqual(
        buildEvalRuntimeProxyEnvArgs({HTTPS_PROXY: 'http://ambient.proxy:1234'}),
        [],
    );
});

void test('assertEvalHostPortAvailable rejects a listener that could serve stale readiness', async () => {
    const port = 4310;
    const occupiedProbe = async (): Promise<void> => {
        const error: NodeJS.ErrnoException = new Error('address already in use');
        error.code = 'EADDRINUSE';
        throw error;
    };

    await assert.rejects(
        assertEvalHostPortAvailable(port, occupiedProbe),
        new RegExp(`eval host port ${port} is unavailable`),
    );
    await assert.doesNotReject(assertEvalHostPortAvailable(port, async () => undefined));
});

void test('isEvalPortConflictError recognizes startup bind failures', () => {
    assert.equal(isEvalPortConflictError(new Error('listen EADDRINUSE: address already in use :::4310')), true);
    assert.equal(isEvalPortConflictError(new Error('eval host port 4310 is unavailable: EADDRINUSE')), true);
    assert.equal(isEvalPortConflictError(new Error('docker run failed')), false);
});

void test('parseRunningEvalContainerNames keeps only top-level sprout eval containers', () => {
    assert.deepEqual(
        parseRunningEvalContainerNames([
            'sprout-eval-0817fb2b',
            'sprout-eval-run-marker-deadbeef',
            '',
            'merchant-test-mysql',
            'sprout-eval-eval-api-eval-agent-9568218b-963f-45aa-ab5c-7d3dde7ee530-2adc7a14',
            ' sprout-eval-deadbeef ',
        ].join('\n')),
        ['sprout-eval-0817fb2b', 'sprout-eval-run-marker-deadbeef', 'sprout-eval-deadbeef'],
    );
});

void test('assertNoRunningEvalContainers rejects concurrent eval apps before startup', () => {
    assert.throws(
        () => assertNoRunningEvalContainers(() => ['sprout-eval-0817fb2b', 'sprout-eval-deadbeef']),
        /does not support concurrent sprout-eval containers; stop the existing container\(s\) first: sprout-eval-0817fb2b, sprout-eval-deadbeef/u,
    );
    assert.doesNotThrow(() => assertNoRunningEvalContainers(() => []));
});

void test('parallel eval explicitly bypasses only the global container guard', () => {
    const running = (): string[] => ['sprout-eval-lane-1-deadbeef'];
    assert.throws(
        () => assertEvalContainerConcurrencyAllowed(false, running),
        /does not support concurrent sprout-eval containers/u,
    );
    assert.doesNotThrow(() => assertEvalContainerConcurrencyAllowed(true, running));
});

void test('waitForEvalHttpReadiness aborts a hanging HTTP probe at the readiness deadline', async () => {
    const probeSignals: AbortSignal[] = [];
    const startedAt = Date.now();

    await assert.rejects(
        waitForEvalHttpReadiness(
            'http://127.0.0.1:4310/eval/run',
            25,
            async () => true,
            {
                fetch: async (_url, init) => {
                    probeSignals.push(init.signal);
                    return new Promise<never>(() => undefined);
                },
                pollMs: 1,
            },
        ),
        /eval HTTP readiness timed out after 25ms/,
    );

    assert.equal(probeSignals[0]?.aborted, true);
    assert.ok(Date.now() - startedAt < 1_000);
});

void test('waitForEvalHttpReadiness bounds a hanging container-state probe', async () => {
    const inspectSignals: AbortSignal[] = [];
    let fetchCalls = 0;
    const startedAt = Date.now();

    await assert.rejects(
        waitForEvalHttpReadiness(
            'http://127.0.0.1:4310/eval/run',
            25,
            (signal) => {
                inspectSignals.push(signal);
                return new Promise<boolean>(() => undefined);
            },
            {
                fetch: async () => {
                    fetchCalls += 1;
                    return {status: 400};
                },
                pollMs: 1,
            },
        ),
        /eval HTTP readiness timed out after 25ms/,
    );

    assert.equal(inspectSignals[0]?.aborted, true);
    assert.equal(fetchCalls, 0);
    assert.ok(Date.now() - startedAt < 1_000);
});

void test('waitForEvalHttpReadiness preserves early container-exit detection', async () => {
    let fetchCalls = 0;

    await assert.rejects(
        waitForEvalHttpReadiness(
            'http://127.0.0.1:4310/eval/run',
            1_000,
            async () => false,
            {
                fetch: async () => {
                    fetchCalls += 1;
                    return {status: 400};
                },
            },
        ),
        /eval container exited before HTTP readiness/,
    );

    assert.equal(fetchCalls, 0);
});

void test('installEvalContainerSignalCleanup stops once before re-emitting the signal', async () => {
    const listeners = new Map<'SIGINT' | 'SIGTERM', () => void>();
    const killed: Array<{pid: number; signal: 'SIGINT' | 'SIGTERM'}> = [];
    const target: EvalSignalTarget = {
        pid: 42,
        once(signal, listener) {
            listeners.set(signal, listener);
        },
        removeListener(signal, listener) {
            if (listeners.get(signal) === listener) listeners.delete(signal);
        },
        kill(pid, signal) {
            killed.push({pid, signal});
            return true;
        },
    };
    let stopCalls = 0;
    let resolveStop!: () => void;
    const stopped = new Promise<void>((resolve) => {
        resolveStop = resolve;
    });
    const container: EvalContainer = {
        name: 'eval-test',
        hostPort: 4310,
        baseUrl: 'http://127.0.0.1:4310',
        sessionsDir: '/tmp/eval-sessions',
        stop: () => {
            stopCalls += 1;
            return stopped;
        },
        removeSignalCleanup() {},
        runtimeFailureReason() {
            return null;
        },
        claimRuntimeFailure() {
            return null;
        },
    };
    installEvalContainerSignalCleanup(container, target);

    listeners.get('SIGINT')?.();
    listeners.get('SIGTERM')?.();
    assert.equal(stopCalls, 1);
    resolveStop();
    await stopped;
    await new Promise((resolve) => setTimeout(resolve));
    assert.deepEqual(killed, [{pid: 42, signal: 'SIGINT'}]);
});

void test('startup signal cleanup is active during readiness and detached after handoff', async () => {
    const listeners = new Map<'SIGINT' | 'SIGTERM', () => void>();
    let releaseReadiness: (() => void) | undefined;
    const target: EvalSignalTarget = {
        pid: 42,
        once(signal, listener) {
            listeners.set(signal, listener);
        },
        removeListener(signal, listener) {
            if (listeners.get(signal) === listener) listeners.delete(signal);
        },
        kill() {
            return true;
        },
    };
    const container: EvalContainer = {
        name: 'eval-starting',
        hostPort: 4310,
        baseUrl: 'http://127.0.0.1:4310',
        sessionsDir: '/tmp/eval-starting',
        async stop() {},
        removeSignalCleanup() {},
        runtimeFailureReason() {
            return null;
        },
        claimRuntimeFailure() {
            return null;
        },
    };
    const readiness = withEvalContainerStartupSignalCleanup(
        container,
        () => new Promise<void>((resolve) => {
            releaseReadiness = resolve;
        }),
        async () => {},
        target,
    );

    assert.deepEqual([...listeners.keys()].sort(), ['SIGINT', 'SIGTERM']);
    assert.ok(releaseReadiness);
    releaseReadiness();
    const startup = await readiness;
    assert.deepEqual([...listeners.keys()].sort(), ['SIGINT', 'SIGTERM']);
    startup.removeSignalCleanup();
    assert.equal(listeners.size, 0);
});

void test('startup signal cleanup remains active through readiness failure cleanup', async () => {
    const listeners = new Map<'SIGINT' | 'SIGTERM', () => void>();
    let releaseCleanup: (() => void) | undefined;
    const target: EvalSignalTarget = {
        pid: 42,
        once(signal, listener) {
            listeners.set(signal, listener);
        },
        removeListener(signal, listener) {
            if (listeners.get(signal) === listener) listeners.delete(signal);
        },
        kill() {
            return true;
        },
    };
    const container: EvalContainer = {
        name: 'eval-failing',
        hostPort: 4310,
        baseUrl: 'http://127.0.0.1:4310',
        sessionsDir: '/tmp/eval-failing',
        async stop() {},
        removeSignalCleanup() {},
        runtimeFailureReason() {
            return null;
        },
        claimRuntimeFailure() {
            return null;
        },
    };
    const startup = withEvalContainerStartupSignalCleanup(
        container,
        async () => {
            throw new Error('readiness failed');
        },
        () => new Promise<void>((resolve) => {
            releaseCleanup = resolve;
        }),
        target,
    );

    await Promise.resolve();
    assert.deepEqual([...listeners.keys()].sort(), ['SIGINT', 'SIGTERM']);
    assert.ok(releaseCleanup);
    releaseCleanup();
    await assert.rejects(startup, /readiness failed/u);
    assert.equal(listeners.size, 0);
});

void test('eval worker build uses the production base plus a test-only CA overlay', () => {
    const options = {
        image: 'sprout-worker:eval',
        rebuild: true,
        buildNetwork: 'host',
    } as const;
    const baseArgs = evalWorkerBaseImageBuildArgs(options);
    const overlayArgs = evalWorkerImageBuildArgs(options);

    assert.deepEqual(baseArgs.slice(0, 5), [
        'build',
        '--network',
        'host',
        '-f',
        path.resolve('deploy/docker/worker.Dockerfile'),
    ]);
    assert.ok(baseArgs.includes('sprout-worker:eval-base'));
    assert.deepEqual(overlayArgs.slice(0, 5), [
        'build',
        '--network',
        'host',
        '-f',
        path.resolve('test/eval/Dockerfile.worker'),
    ]);
    assert.ok(overlayArgs.includes('sprout-worker:eval'));
    assert.ok(overlayArgs.includes('BASE_WORKER_IMAGE=sprout-worker:eval-base'));
    assert.equal(overlayArgs.at(-1), path.resolve('.'));
});

void test('evalSessionsPermissionRepairArgs repairs root-owned nested-Docker files through the eval image', () => {
    assert.deepEqual(
        evalSessionsPermissionRepairArgs('sprout:eval', '/tmp/sprout-eval-sessions-test'),
        [
            'run', '--rm',
            '--entrypoint', 'chmod',
            '-v', '/tmp/sprout-eval-sessions-test:/tmp/sprout-eval-sessions-test',
            'sprout:eval',
            '-R', 'a+rwx', '/tmp/sprout-eval-sessions-test',
        ],
    );
});

void test('formatUnexpectedEvalContainerExit includes actionable container diagnostics', () => {
    assert.equal(
        formatUnexpectedEvalContainerExit(
            'sprout-eval-deadbeef',
            4310,
            'docker wait exit=137',
            'fatal: worker bootstrap failed',
        ),
        [
            'eval container exited unexpectedly after startup (docker wait exit=137)',
            'container=sprout-eval-deadbeef',
            'baseUrl=http://127.0.0.1:4310',
            '--- container logs ---',
            'fatal: worker bootstrap failed',
        ].join('\n'),
    );
});

void test('parseEvalContainerStateSnapshot keeps running containers non-fatal and formats exits', () => {
    assert.deepEqual(
        parseEvalContainerStateSnapshot('{"Running":true,"Status":"running"}'),
        {
            running: true,
            detail: 'docker inspect status=running',
        },
    );
    assert.deepEqual(
        parseEvalContainerStateSnapshot('{"Running":false,"Status":"exited","ExitCode":137,"OOMKilled":true,"Error":"boom"}'),
        {
            running: false,
            detail: 'docker inspect status=exited exit=137 oomKilled=true error=boom',
        },
    );
});

void test('resolveUnexpectedEvalContainerFailure probes a dead container synchronously', () => {
    const runtimeState = {
        expectedStop: false,
        failureReason: null as string | null,
        failureReported: false,
    };
    assert.equal(
        resolveUnexpectedEvalContainerFailure(
            'sprout-eval-deadbeef',
            4310,
            runtimeState,
            () => ({
                running: false,
                detail: 'docker inspect status=exited exit=137',
            }),
            () => 'fatal: worker bootstrap failed',
        ),
        [
            'eval container exited unexpectedly after startup (docker inspect status=exited exit=137)',
            'container=sprout-eval-deadbeef',
            'baseUrl=http://127.0.0.1:4310',
            '--- container logs ---',
            'fatal: worker bootstrap failed',
        ].join('\n'),
    );
    assert.equal(runtimeState.failureReason?.includes('worker bootstrap failed'), true);
});

void test('claimUnexpectedEvalContainerFailure reports one container death exactly once', () => {
    const runtimeState = {
        expectedStop: false,
        failureReason: null as string | null,
        failureReported: false,
    };
    const inspect = () => ({
        running: false,
        detail: 'docker inspect status=exited exit=137',
    });
    const first = claimUnexpectedEvalContainerFailure(
        'sprout-eval-deadbeef',
        4310,
        runtimeState,
        inspect,
        () => 'fatal: worker bootstrap failed',
    );
    const second = claimUnexpectedEvalContainerFailure(
        'sprout-eval-deadbeef',
        4310,
        runtimeState,
        inspect,
        () => 'fatal: worker bootstrap failed',
    );

    assert.match(first ?? '', /worker bootstrap failed/u);
    assert.equal(second, null);
    assert.equal(runtimeState.failureReported, true);
});

void test('buildEvalContainerRunArgs mounts direct-agent nested Docker resources', () => {
    const args = buildEvalContainerRunArgs({
        image: 'sprout:eval',
        workerImage: 'sprout-worker:eval',
        hostPort: 4310,
        dockerSocketPath: '/var/run/docker.sock',
        dockerBridgeNetwork: 'bridge',
        dockerBridgeGateway: '172.17.0.1',
        name: 'sprout-eval-test',
        sessionsDir: '/tmp/sprout-eval-sessions-test',
        hostNetworkDnsServer: '127.0.0.53',
    });

    assert.ok(args.includes('/var/run/docker.sock:/var/run/docker.sock'));
    assert.ok(args.includes('/tmp/sprout-eval-sessions-test:/tmp/sprout-eval-sessions-test'));
    assert.ok(args.includes('LLM_RUNTIME_DOCKER_IMAGE=sprout-worker:eval'));
    assert.ok(args.includes('LLM_RUNTIME_SESSIONS_DIR=/tmp/sprout-eval-sessions-test'));
    assert.ok(args.includes('EVAL_DOCKER_BRIDGE_GATEWAY=172.17.0.1'));
    assert.ok(args.includes('LLM_RUNTIME_NO_PROXY_HOSTS=172.17.0.1'));
    assert.ok(args.includes('DOCKER_HOST=unix:///var/run/docker.sock'));
    const nodeOptions = args.filter((arg) => arg.startsWith('NODE_OPTIONS='));
    assert.deepEqual(nodeOptions, ['NODE_OPTIONS=--network-family-autoselection-attempt-timeout=10000']);
    const node = spawnSync(process.execPath, ['-e', `
        const net = require('node:net');
        console.log(JSON.stringify({
            autoSelectFamily: net.getDefaultAutoSelectFamily(),
            attemptTimeoutMs: net.getDefaultAutoSelectFamilyAttemptTimeout(),
        }));
    `], {
        encoding: 'utf8',
        timeout: 5_000,
        env: {...process.env, NODE_OPTIONS: nodeOptions[0].slice('NODE_OPTIONS='.length)},
    });
    assert.equal(node.status, 0, node.stderr);
    const networkDefaults: unknown = JSON.parse(node.stdout);
    assert.deepEqual(networkDefaults, {autoSelectFamily: true, attemptTimeoutMs: 10_000});
    assert.equal(args.some((arg) => arg.startsWith('LLM_CONTEXT_COMPACTION_')), false);
    assert.deepEqual(args.slice(args.indexOf('--network'), args.indexOf('--network') + 4), [
        '--network', 'host', '--dns', '127.0.0.53',
    ]);
    assert.equal(args.includes('--rm'), false);
    assert.equal(args.at(-1), 'sprout:eval');
});

void test('buildEvalContainerRunArgs applies a case-scoped context compaction override', () => {
    const args = buildEvalContainerRunArgs({
        image: 'sprout:eval',
        workerImage: 'sprout-worker:eval',
        hostPort: 4310,
        dockerSocketPath: '/var/run/docker.sock',
        dockerBridgeNetwork: 'bridge',
        dockerBridgeGateway: '172.17.0.1',
        name: 'sprout-eval-test',
        sessionsDir: '/tmp/sprout-eval-sessions-test',
        contextCompaction: {
            remainingTokens: 1_800,
            maxOutputTokens: 768,
            modelContextWindows: {
                codex: {'gpt-6-luna': 2_048},
                claude: {'claude-haiku-5-5': 2_048},
            },
        },
    });

    assert.ok(args.includes('LLM_CONTEXT_COMPACTION_REMAINING_TOKENS=1800'));
    assert.ok(args.includes('LLM_CONTEXT_COMPACTION_MAX_OUTPUT_TOKENS=768'));
    assert.ok(args.includes(
        'LLM_CONTEXT_COMPACTION_MODEL_CONTEXT_WINDOWS='
        + '{"codex":{"gpt-6-luna":2048},"claude":{"claude-haiku-5-5":2048}}',
    ));
});

void test('resolveEvalHostNetworkDnsServer uses explicit IPs and the systemd host-network stub', () => {
    assert.equal(resolveEvalHostNetworkDnsServer(' 1.1.1.1 ', false), '1.1.1.1');
    assert.equal(resolveEvalHostNetworkDnsServer(undefined, true), '127.0.0.53');
    assert.equal(resolveEvalHostNetworkDnsServer(undefined, false), null);
    assert.throws(
        () => resolveEvalHostNetworkDnsServer('dns.example.test', true),
        /must be an IPv4 or IPv6 address/u,
    );
});

void test('buildEvalContainerRunArgs forwards an IPv6 bridge gateway to no-proxy hosts', () => {
    const args = buildEvalContainerRunArgs({
        image: 'sprout:eval',
        workerImage: 'sprout-worker:eval',
        hostPort: 4310,
        dockerSocketPath: '/var/run/docker.sock',
        dockerBridgeNetwork: 'bridge',
        dockerBridgeGateway: 'fd00::1',
        name: 'sprout-eval-test',
        sessionsDir: '/tmp/sprout-eval-sessions-test',
    });

    assert.ok(args.includes('LLM_RUNTIME_NO_PROXY_HOSTS=fd00::1'));
    assert.ok(args.includes('EVAL_DOCKER_BRIDGE_GATEWAY=fd00::1'));
});

void test('parseDockerBridgeGateway resolves a valid IPAM gateway and rejects missing gateways', () => {
    assert.equal(
        parseDockerBridgeGateway('[{"Subnet":"172.17.0.0/16","Gateway":"172.17.0.1"}]'),
        '172.17.0.1',
    );
    assert.throws(() => parseDockerBridgeGateway('[]'), /no IP gateway/);
    assert.throws(() => parseDockerBridgeGateway('{"Gateway":"172.17.0.1"}'), /must be an array/);
    assert.throws(() => parseDockerBridgeGateway('not-json'), /invalid IPAM JSON/);
});

void test('resolveDockerCommandEnv preserves explicit DOCKER_CONFIG', () => {
    const env = {
        DOCKER_CONFIG: '/tmp/explicit-docker-config',
        HOME: '/tmp/ignored-home',
    };

    assert.equal(resolveDockerCommandEnv(env).DOCKER_CONFIG, '/tmp/explicit-docker-config');
});

void test('resolveDockerCommandEnv falls back to writable tmp docker config', (t: TestContext) => {
    const home = mkdtempSync(path.join(tmpdir(), 'sprout-eval-home-'));
    t.after(() => {
        disposeFallbackDockerConfig();
        rmSync(home, {recursive: true, force: true});
    });
    const sourceDir = path.join(home, '.docker');
    mkdirSync(sourceDir);
    writeFileSync(path.join(sourceDir, 'config.json'), '{"auths":{"registry.example.test":{}}}');

    const env = resolveDockerCommandEnv({HOME: home});
    const dockerConfig = env.DOCKER_CONFIG;

    assert.equal(typeof dockerConfig, 'string');
    assert.notEqual(dockerConfig, sourceDir);
    assert.ok(dockerConfig?.startsWith(tmpdir()));
    assert.equal(
        readFileSync(path.join(dockerConfig ?? '', 'config.json'), 'utf8'),
        '{"auths":{"registry.example.test":{}}}',
    );
    disposeFallbackDockerConfig();
    assert.equal(existsSync(dockerConfig ?? ''), false);
});
