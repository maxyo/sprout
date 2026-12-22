import {spawn, spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmodSync, copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync} from 'node:fs';
import {createServer, isIP} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {EvalContextCompactionConfig} from '../runner/case-schema';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const EVAL_DOCKERFILE = path.resolve(__dirname, '..', 'Dockerfile.eval');
const WORKER_DOCKERFILE = path.resolve(
    REPO_ROOT,
    'deploy',
    'docker',
    'worker.Dockerfile',
);
const EVAL_WORKER_DOCKERFILE = path.resolve(__dirname, '..', 'Dockerfile.worker');
const EVAL_CONFIG = path.resolve(__dirname, '..', 'config.eval.json');
const EVAL_FIXTURES = path.resolve(__dirname, '..', 'fixtures');
const HTTP_READY_TIMEOUT_MS = 300_000;
const HTTP_READY_POLL_MS = 500;
export const EVAL_DOCKER_BUILD_TIMEOUT_MS = 30 * 60_000;
const DOCKER_DIAGNOSTIC_TIMEOUT_MS = 10_000;
const DOCKER_CLEANUP_TIMEOUT_MS = 15_000;
const DOCKER_LOG_MAX_BYTES = 1024 * 1024;
const EVAL_RUN_MARKER_ENV = 'EVAL_RUN_MARKER';
const EVAL_SESSIONS_ROOT_ENV = 'EVAL_SESSIONS_ROOT';
const EVAL_DOCKER_DNS_ENV = 'EVAL_DOCKER_DNS';
const MAX_EVAL_RUN_MARKER_LENGTH = 32;
const SYSTEMD_RESOLVED_STUB = '127.0.0.53';
export const EVAL_SESSIONS_ROOT_PREFIX = 'sprout-es-';
export const EVAL_SESSIONS_DIR_PREFIX = 's-';
let fallbackDockerConfigDir: string | null = null;
let removeFallbackDockerConfigExitCleanup: (() => void) | null = null;
const EVAL_CONTAINER_NAME_PREFIX = 'sprout-eval-';

export type EvalContainer = {
    name: string;
    hostPort: number;
    baseUrl: string;
    sessionsDir: string;
    stop(): Promise<void>;
    removeSignalCleanup(): void;
    runtimeFailureReason(): string | null;
    claimRuntimeFailure(): string | null;
};

type EvalContainerRuntimeState = {
    expectedStop: boolean;
    failureReason: string | null;
    failureReported: boolean;
};

export type EvalContainerStateSnapshot = {
    running: boolean;
    detail: string;
};

type EvalSignal = 'SIGINT' | 'SIGTERM';

export type EvalSignalTarget = {
    pid: number;
    once(signal: EvalSignal, listener: () => void): unknown;
    removeListener(signal: EvalSignal, listener: () => void): unknown;
    kill(pid: number, signal: EvalSignal): boolean;
};

export type EvalPortProbe = (hostPort: number) => Promise<void>;

export type EvalReadinessFetch = (
    url: string,
    init: RequestInit & {signal: AbortSignal},
) => Promise<{status: number}>;

export type EvalContainerRunningProbe = (signal: AbortSignal) => Promise<boolean>;

export type EvalDockerCommandRunner = (
    args: readonly string[],
    signal: AbortSignal,
) => Promise<number | null>;

export type EvalReadinessOptions = {
    fetch?: EvalReadinessFetch;
    pollMs?: number;
};

export type StartContainerOptions = {
    image: string;
    workerImage: string;
    hostPort: number;
    dockerSocketPath: string;
    dockerBridgeNetwork: string;
    allowParallel?: boolean;
    contextCompaction?: EvalContextCompactionConfig;
};

export type EvalContainerRunArgsOptions = StartContainerOptions & {
    name: string;
    sessionsDir: string;
    dockerBridgeGateway: string;
    hostNetworkDnsServer?: string | null;
};

export type EnsureEvalImageOptions = {
    image: string;
    rebuild: boolean;
    buildNetwork: string;
    baseImage: string;
    npmRegistry: string;
};

export type EnsureEvalWorkerImageOptions = {
    image: string;
    rebuild: boolean;
    buildNetwork: string;
};

export function dockerAvailable(): boolean {
    return spawnSync('docker', ['--version'], {stdio: 'ignore', env: resolveDockerCommandEnv()}).status === 0;
}

export function parseRunningEvalContainerNames(raw: string): string[] {
    return raw
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(
            (line) => line.length > 0
                && isTopLevelEvalContainerName(line),
        );
}

function isTopLevelEvalContainerName(name: string): boolean {
    if (!name.startsWith(EVAL_CONTAINER_NAME_PREFIX)) return false;
    const remainder = name.slice(EVAL_CONTAINER_NAME_PREFIX.length);
    if (/^[a-f0-9]{8}$/u.test(remainder)) return true;
    const lastDash = remainder.lastIndexOf('-');
    if (lastDash <= 0) return false;
    const marker = remainder.slice(0, lastDash);
    const suffix = remainder.slice(lastDash + 1);
    return /^[a-f0-9]{8}$/u.test(suffix)
        && resolveEvalRunMarker(marker) === marker;
}

export function listRunningEvalContainers(): string[] {
    const result = spawnSync(
        'docker',
        ['ps', '--filter', 'name=sprout-eval-', '--format', '{{.Names}}'],
        {encoding: 'utf8', env: resolveDockerCommandEnv()},
    );
    if (result.status !== 0) {
        const detail = (result.stderr || result.stdout || '').trim();
        throw new Error(
            `failed to list running eval containers${detail.length > 0 ? `: ${detail}` : ''}`,
        );
    }
    return parseRunningEvalContainerNames(result.stdout);
}

export function assertNoRunningEvalContainers(
    listContainers: () => string[] = listRunningEvalContainers,
): void {
    const running = listContainers();
    if (running.length === 0) return;
    throw new Error(
        'eval suite does not support concurrent sprout-eval containers; '
        + `stop the existing container(s) first: ${running.join(', ')}`,
    );
}

export function assertEvalContainerConcurrencyAllowed(
    allowParallel: boolean,
    listContainers: () => string[] = listRunningEvalContainers,
): void {
    if (allowParallel) return;
    assertNoRunningEvalContainers(listContainers);
}

export function ensureEvalImage(opts: EnsureEvalImageOptions): {ok: boolean; error?: string} {
    const dockerEnv = resolveDockerCommandEnv();
    const present = spawnSync('docker', ['image', 'inspect', opts.image], {
        stdio: 'ignore',
        env: dockerEnv,
    }).status === 0;
    if (present && !opts.rebuild) return {ok: true};
    const res = spawnSync(
        'docker',
        evalImageBuildArgs(opts),
        {
            stdio: ['ignore', 'inherit', 'inherit'],
            timeout: EVAL_DOCKER_BUILD_TIMEOUT_MS,
            env: dockerEnv,
        },
    );
    if (res.status === 0) return {ok: true};
    return {ok: false, error: `docker build failed (status=${String(res.status)})`};
}

export function ensureEvalWorkerImage(opts: EnsureEvalWorkerImageOptions): {ok: boolean; error?: string} {
    const dockerEnv = resolveDockerCommandEnv();
    const present = spawnSync('docker', ['image', 'inspect', opts.image], {
        stdio: 'ignore',
        env: dockerEnv,
    }).status === 0;
    if (present && !opts.rebuild) return {ok: true};
    const base = runEvalWorkerBuild(
        evalWorkerBaseImageBuildArgs(opts),
        'base',
        dockerEnv,
    );
    if (!base.ok) return base;
    return runEvalWorkerBuild(
        evalWorkerImageBuildArgs(opts),
        'CA overlay',
        dockerEnv,
    );
}

function runEvalWorkerBuild(
    args: readonly string[],
    layer: string,
    env: NodeJS.ProcessEnv,
): {ok: boolean; error?: string} {
    const result = spawnSync('docker', [...args], {
        stdio: ['ignore', 'inherit', 'inherit'],
        timeout: EVAL_DOCKER_BUILD_TIMEOUT_MS,
        env,
    });
    if (result.status === 0) return {ok: true};
    return {
        ok: false,
        error: `eval worker ${layer} build failed (status=${String(result.status)})`,
    };
}

export function inspectEvalImageId(image: string): string | null {
    const result = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], {
        encoding: 'utf8',
        env: resolveDockerCommandEnv(),
    });
    if (result.status !== 0) return null;
    const value = result.stdout.trim();
    return value.length > 0 ? value : null;
}

function evalImageBuildArgs(opts: EnsureEvalImageOptions, extraArgs: string[] = []): string[] {
    return [
        'build',
        ...extraArgs,
        '--network', opts.buildNetwork,
        '-f', EVAL_DOCKERFILE,
        '-t', opts.image,
        '--build-arg', `BASE_IMAGE=${opts.baseImage}`,
        '--build-arg', `EVAL_NPM_REGISTRY=${opts.npmRegistry}`,
        ...buildProxyBuildArgs(),
        REPO_ROOT,
    ];
}

export function evalWorkerImageBuildArgs(
    opts: EnsureEvalWorkerImageOptions,
    extraArgs: string[] = [],
): string[] {
    return [
        'build',
        ...extraArgs,
        '--network', opts.buildNetwork,
        '-f', EVAL_WORKER_DOCKERFILE,
        '-t', opts.image,
        '--build-arg', `BASE_WORKER_IMAGE=${evalWorkerBaseImage(opts.image)}`,
        ...buildProxyBuildArgs(),
        REPO_ROOT,
    ];
}

export function evalWorkerBaseImageBuildArgs(
    opts: EnsureEvalWorkerImageOptions,
    extraArgs: string[] = [],
): string[] {
    return [
        'build',
        ...extraArgs,
        '--network', opts.buildNetwork,
        '-f', WORKER_DOCKERFILE,
        '-t', evalWorkerBaseImage(opts.image),
        ...buildProxyBuildArgs(),
        REPO_ROOT,
    ];
}

function evalWorkerBaseImage(image: string): string {
    return `${image}-base`;
}

export async function startEvalContainer(opts: StartContainerOptions): Promise<EvalContainer> {
    assertEvalContainerConcurrencyAllowed(opts.allowParallel === true);
    const attempts = opts.allowParallel === true
        ? [opts.hostPort]
        : [opts.hostPort, await reserveAlternativeEvalHostPort()].filter(
            (port, index, values) => index === 0 || port !== values[0],
        );
    let lastError: Error | null = null;
    for (const hostPort of attempts) {
        try {
            return await startEvalContainerOnce({...opts, hostPort});
        } catch (error) {
            const normalized = error instanceof Error ? error : new Error(String(error));
            if (!isEvalPortConflictError(normalized) || hostPort !== opts.hostPort) {
                throw normalized;
            }
            lastError = normalized;
        }
    }
    if (lastError) throw lastError;
    throw new Error('eval container failed before launch');
}

async function startEvalContainerOnce(opts: StartContainerOptions): Promise<EvalContainer> {
    await assertEvalHostPortAvailable(opts.hostPort);
    if (!existsSync(opts.dockerSocketPath)) {
        throw new Error(`eval docker socket not found: ${opts.dockerSocketPath}`);
    }
    const dockerBridgeGateway = resolveDockerBridgeGateway(opts.dockerBridgeNetwork);
    const hostNetworkDnsServer = resolveEvalHostNetworkDnsServer(
        process.env[EVAL_DOCKER_DNS_ENV],
        systemdResolvedAvailable(),
    );
    const runMarker = resolveEvalRunMarker(process.env[EVAL_RUN_MARKER_ENV]);
    const sessionsRootRaw = process.env[EVAL_SESSIONS_ROOT_ENV];
    const sessionsRoot = sessionsRootRaw === undefined
        ? null
        : resolveEvalSessionsRoot(sessionsRootRaw, runMarker);
    if (sessionsRootRaw !== undefined && sessionsRoot === null) {
        throw new Error(`invalid ${EVAL_SESSIONS_ROOT_ENV}: ${sessionsRootRaw}`);
    }
    const name = resolveEvalContainerName(runMarker, randomUUID().slice(0, 8));
    const sessionsDir = createEvalSessionsDir(sessionsRoot, runMarker);
    // --network=host so the local worker can reach api.openai.com /
    // api.anthropic.com via the host VPN. With docker's default bridge the
    // worker hits split-tunneled networks and its model requests time out.
    // Note: the container reuses the eval app.httpPort baked into
    // config.eval.json (4310) directly on the host loopback — no -p mapping
    // is needed in host network mode.
    const args = buildEvalContainerRunArgs({
        ...opts,
        name,
        sessionsDir,
        dockerBridgeGateway,
        hostNetworkDnsServer,
    });
    const startRes = spawnSync('docker', args, {encoding: 'utf8', env: resolveDockerCommandEnv()});
    if (startRes.status !== 0) {
        removeEvalSessionsDir(sessionsDir);
        throw new Error(
            `docker run failed (status=${startRes.status}): ${startRes.stderr || startRes.stdout}`,
        );
    }
    const baseUrl = `http://127.0.0.1:${opts.hostPort}`;
    let stopRequired = true;
    let removeSignalCleanup = (): void => {};
    const runtimeState: EvalContainerRuntimeState = {
        expectedStop: false,
        failureReason: null,
        failureReported: false,
    };
    const stop = createRetryableCleanup(
        () => stopRequired ? name : null,
        () => stopContainer(name, sessionsDir, opts.image),
        () => {
            stopRequired = false;
        },
    );
    const container: EvalContainer = {
        name,
        hostPort: opts.hostPort,
        baseUrl,
        sessionsDir,
        stop: () => {
            runtimeState.expectedStop = true;
            return stop();
        },
        removeSignalCleanup: () => removeSignalCleanup(),
        runtimeFailureReason: () => resolveUnexpectedEvalContainerFailure(name, opts.hostPort, runtimeState),
        claimRuntimeFailure: () => claimUnexpectedEvalContainerFailure(
            name,
            opts.hostPort,
            runtimeState,
        ),
    };
    watchEvalContainerExit(name, opts.hostPort, runtimeState);
    let failureLogs = '';
    try {
        const startup = await withEvalContainerStartupSignalCleanup(
            container,
            () => waitForEvalHttpReadiness(
                `${baseUrl}/eval/run`,
                HTTP_READY_TIMEOUT_MS,
                (signal) => isContainerRunning(name, signal),
            ),
            async () => {
                try {
                    failureLogs = readContainerLogs(name);
                } finally {
                    await container.stop();
                }
            },
        );
        removeSignalCleanup = startup.removeSignalCleanup;
    } catch (error) {
        throw new Error(
            `eval container did not become ready: ${(error as Error).message}`
            + `\n--- container logs ---\n${failureLogs}`,
        );
    }
    return container;
}

export function resolveEvalRunMarker(value: string | undefined): string | null {
    if (typeof value !== 'string') return null;
    const marker = value.trim().toLowerCase();
    if (!marker) return null;
    if (marker.length > MAX_EVAL_RUN_MARKER_LENGTH) return null;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(marker)) return null;
    return marker;
}

export function resolveEvalSessionsRoot(
    value: string | undefined,
    marker: string | null,
): string | null {
    if (typeof value !== 'string' || marker === null) return null;
    const root = value.trim();
    if (!root) return null;
    if (!path.isAbsolute(root)) return null;
    const resolvedRoot = path.resolve(root);
    const resolvedTmp = path.resolve(tmpdir());
    if (path.dirname(resolvedRoot) !== resolvedTmp) return null;
    if (!path.basename(resolvedRoot).startsWith(`${EVAL_SESSIONS_ROOT_PREFIX}${marker}-`)) return null;
    try {
        const stats = lstatSync(resolvedRoot);
        if (!stats.isDirectory() || stats.isSymbolicLink()) return null;
        return resolvedRoot;
    } catch {
        return null;
    }
}

export function resolveEvalContainerName(runMarker: string | null, suffix: string): string {
    return runMarker === null ? `sprout-eval-${suffix}` : `sprout-eval-${runMarker}-${suffix}`;
}

export function isEvalPortConflictError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /EADDRINUSE|address already in use/u.test(message);
}

export function buildEvalContainerRunArgs(opts: EvalContainerRunArgsOptions): string[] {
    return [
        'run',
        '-d',
        '--name', opts.name,
        '--network', 'host',
        ...(opts.hostNetworkDnsServer ? ['--dns', opts.hostNetworkDnsServer] : []),
        '-e', `APP_HTTP_PORT=${String(opts.hostPort)}`,
        '-e', 'NODE_OPTIONS=--network-family-autoselection-attempt-timeout=10000',
        '-e', `LLM_RUNTIME_DOCKER_IMAGE=${opts.workerImage}`,
        '-e', `LLM_RUNTIME_SESSIONS_DIR=${opts.sessionsDir}`,
        '-e', `EVAL_FIXTURES_DIR=${EVAL_FIXTURES}`,
        '-e', `EVAL_DOCKER_BRIDGE_GATEWAY=${opts.dockerBridgeGateway}`,
        '-e', `LLM_RUNTIME_NO_PROXY_HOSTS=${opts.dockerBridgeGateway}`,
        '-e', `DOCKER_HOST=unix://${opts.dockerSocketPath}`,
        ...(opts.contextCompaction === undefined ? [] : [
            '-e', `LLM_CONTEXT_COMPACTION_REMAINING_TOKENS=${String(
                opts.contextCompaction.remainingTokens,
            )}`,
            '-e', `LLM_CONTEXT_COMPACTION_MAX_OUTPUT_TOKENS=${String(
                opts.contextCompaction.maxOutputTokens,
            )}`,
            '-e', `LLM_CONTEXT_COMPACTION_MODEL_CONTEXT_WINDOWS=${JSON.stringify(
                opts.contextCompaction.modelContextWindows,
            )}`,
        ]),
        ...(process.env.SPROUT_SQLITE_TX_TRACE === '1' ? ['-e', 'SPROUT_SQLITE_TX_TRACE=1'] : []),
        '-v', `${opts.dockerSocketPath}:${opts.dockerSocketPath}`,
        '-v', `${opts.sessionsDir}:${opts.sessionsDir}`,
        // Mount the host config over the image's baked-in config. Lets edits
        // config (e.g. proxy.url) take effect without rebuilding the image.
        '-v', `${EVAL_CONFIG}:/opt/sprout/config.eval.json:ro`,
        // Repository fixtures for workflow cases that provision a storage.
        // Mounted at the identical absolute path so the same string is valid
        // both inside the app container and in the provisioning container the
        // app spawns through the docker socket.
        '-v', `${EVAL_FIXTURES}:${EVAL_FIXTURES}:ro`,
        ...buildEvalRuntimeProxyEnvArgs(process.env),
        opts.image,
    ];
}

export function resolveEvalHostNetworkDnsServer(
    value: string | undefined,
    systemdResolvedReady: boolean,
): string | null {
    const explicit = value?.trim();
    if (explicit) {
        if (isIP(explicit) === 0) {
            throw new Error(`${EVAL_DOCKER_DNS_ENV} must be an IPv4 or IPv6 address`);
        }
        return explicit;
    }
    return systemdResolvedReady ? SYSTEMD_RESOLVED_STUB : null;
}

export function parseDockerBridgeGateway(raw: string): string {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw) as unknown;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`docker bridge network returned invalid IPAM JSON: ${message}`);
    }
    if (!Array.isArray(parsed)) {
        throw new Error('docker bridge network IPAM config must be an array');
    }
    for (const entry of parsed) {
        if (!isRecord(entry) || typeof entry.Gateway !== 'string') continue;
        const gateway = entry.Gateway.trim();
        if (isIP(gateway) !== 0) return gateway;
    }
    throw new Error('docker bridge network has no IP gateway');
}

export function resolveDockerBridgeGateway(network: string): string {
    const result = spawnSync(
        'docker',
        ['network', 'inspect', '--format', '{{json .IPAM.Config}}', network],
        {encoding: 'utf8', env: resolveDockerCommandEnv()},
    );
    if (result.status !== 0) {
        throw new Error(
            `failed to inspect docker bridge network "${network}": ${result.stderr || result.stdout}`,
        );
    }
    return parseDockerBridgeGateway(result.stdout.trim());
}

export async function assertEvalHostPortAvailable(
    hostPort: number,
    probe: EvalPortProbe = probeEvalHostPort,
): Promise<void> {
    try {
        await probe(hostPort);
    } catch (error) {
        const cause = error as NodeJS.ErrnoException;
        throw new Error(
            `eval host port ${hostPort} is unavailable: ${cause.code ?? cause.message}. `
            + 'Stop the stale eval container or choose EVAL_HOST_PORT.',
        );
    }
}

async function probeEvalHostPort(hostPort: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const server = createServer();
        server.unref();
        server.once('error', reject);
        server.listen({host: '127.0.0.1', port: hostPort, exclusive: true}, () => {
            server.close((error) => {
                if (error) {
                    reject(new Error(`failed to release eval host port ${hostPort}: ${error.message}`));
                    return;
                }
                resolve();
            });
        });
    });
}

async function reserveAlternativeEvalHostPort(): Promise<number> {
    return new Promise<number>((resolve, reject) => {
        const server = createServer();
        server.unref();
        server.once('error', reject);
        server.listen({host: '127.0.0.1', port: 0, exclusive: true}, () => {
            const address = server.address();
            if (!address || typeof address === 'string') {
                server.close(() => reject(new Error('failed to reserve an eval host port')));
                return;
            }
            const {port} = address;
            server.close((error) => {
                if (error) {
                    reject(error);
                    return;
                }
                resolve(port);
            });
        });
    });
}

export function installEvalContainerSignalCleanup(
    container: EvalContainer,
    target: EvalSignalTarget = process,
): () => void {
    let active = true;
    const handlers: Record<EvalSignal, () => void> = {
        SIGINT: () => handle('SIGINT'),
        SIGTERM: () => handle('SIGTERM'),
    };
    const detach = (): void => {
        target.removeListener('SIGINT', handlers.SIGINT);
        target.removeListener('SIGTERM', handlers.SIGTERM);
    };
    const handle = (signal: EvalSignal): void => {
        if (!active) return;
        active = false;
        detach();
        void container.stop().finally(() => {
            target.kill(target.pid, signal);
        });
    };
    target.once('SIGINT', handlers.SIGINT);
    target.once('SIGTERM', handlers.SIGTERM);

    return () => {
        if (!active) return;
        active = false;
        detach();
    };
}

export async function withEvalContainerStartupSignalCleanup<T>(
    container: EvalContainer,
    start: () => Promise<T>,
    cleanupFailure: () => Promise<void>,
    target: EvalSignalTarget = process,
): Promise<{
    result: T;
    removeSignalCleanup: () => void;
}> {
    const removeSignalCleanup = installEvalContainerSignalCleanup(container, target);
    try {
        return {
            result: await start(),
            removeSignalCleanup,
        };
    } catch (error) {
        try {
            await cleanupFailure();
        } finally {
            removeSignalCleanup();
        }
        throw error;
    }
}

export async function waitForEvalHttpReadiness(
    url: string,
    timeoutMs: number,
    isRunning: EvalContainerRunningProbe,
    options: EvalReadinessOptions = {},
): Promise<void> {
    const timeoutController = new AbortController();
    let lastError: unknown = null;
    const timeout = setTimeout(() => {
        const detail = lastError instanceof Error ? `: ${lastError.message}` : '';
        timeoutController.abort(new Error(
            `eval HTTP readiness timed out after ${timeoutMs}ms${detail}`,
        ));
    }, timeoutMs);
    const signal = timeoutController.signal;
    const fetchReadiness = options.fetch ?? fetch;
    const pollMs = options.pollMs ?? HTTP_READY_POLL_MS;
    try {
        while (true) {
            const running = await settleBeforeAbort(isRunning(signal), signal);
            if (!running) {
                throw new Error('eval container exited before HTTP readiness');
            }
            try {
                // The endpoint is POST-only; we expect a 4xx (bad body) once the
                // server is up. Anything that returns a socket-level response
                // means the HTTP listener is alive.
                const res = await settleBeforeAbort(fetchReadiness(url, {
                    method: 'POST',
                    body: '{}',
                    headers: {'content-type': 'application/json'},
                    signal,
                }), signal);
                if (res.status < 500) return;
                lastError = new Error(`status=${res.status}`);
            } catch (error) {
                if (signal.aborted) throw abortReason(signal);
                lastError = error;
            }
            await sleep(pollMs, signal);
        }
    } finally {
        clearTimeout(timeout);
    }
}

async function isContainerRunning(name: string, signal: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
        let stdout = '';
        let settled = false;
        const child = spawn(
            'docker',
            ['inspect', '--format', '{{.State.Running}}', name],
            {
                env: resolveDockerCommandEnv(),
                killSignal: 'SIGKILL',
                signal,
                stdio: ['ignore', 'pipe', 'ignore'],
            },
        );
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
            stdout += chunk;
        });
        child.once('error', () => {
            if (settled) return;
            settled = true;
            if (signal.aborted) {
                reject(abortReason(signal));
                return;
            }
            resolve(false);
        });
        child.once('close', (code) => {
            if (settled) return;
            settled = true;
            if (signal.aborted) {
                reject(abortReason(signal));
                return;
            }
            resolve(code === 0 && stdout.trim() === 'true');
        });
    });
}

function readContainerLogs(name: string): string {
    const res = spawnSync('docker', ['logs', '--tail', '500', name], {
        encoding: 'utf8',
        env: resolveDockerCommandEnv(),
        maxBuffer: DOCKER_LOG_MAX_BYTES,
        timeout: DOCKER_DIAGNOSTIC_TIMEOUT_MS,
    });
    const output = (res.stdout || '') + (res.stderr ? `\n${res.stderr}` : '');
    if (res.error === undefined) return output;
    return `${output}${output.length === 0 ? '' : '\n'}`
        + `[docker logs unavailable: ${res.error.message}]`;
}

function inspectEvalContainerState(name: string): EvalContainerStateSnapshot | null {
    const res = spawnSync('docker', ['inspect', '--format', '{{json .State}}', name], {
        encoding: 'utf8',
        env: resolveDockerCommandEnv(),
        maxBuffer: DOCKER_LOG_MAX_BYTES,
        timeout: DOCKER_DIAGNOSTIC_TIMEOUT_MS,
    });
    if (res.status !== 0) {
        const detail = (res.stderr || res.stdout || '').trim();
        if (/No such object/u.test(detail)) {
            return {
                running: false,
                detail: `docker inspect missing container: ${detail}`,
            };
        }
        return null;
    }
    return parseEvalContainerStateSnapshot(res.stdout.trim());
}

function watchEvalContainerExit(
    name: string,
    hostPort: number,
    runtimeState: EvalContainerRuntimeState,
): void {
    let stdout = '';
    let stderr = '';
    const child = spawn(
        'docker',
        ['wait', name],
        {
            env: resolveDockerCommandEnv(),
            stdio: ['ignore', 'pipe', 'pipe'],
        },
    );
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
    });
    const storeFailure = (detail: string): void => {
        if (runtimeState.expectedStop || runtimeState.failureReason !== null) return;
        runtimeState.failureReason = formatUnexpectedEvalContainerExit(name, hostPort, detail, readContainerLogs(name));
    };
    child.once('error', (error) => {
        storeFailure(`docker wait failed: ${error.message}`);
    });
    child.once('close', (code) => {
        if (runtimeState.expectedStop) return;
        const waitExit = stdout.trim();
        const waitError = stderr.trim();
        const detailParts = [
            waitExit.length > 0
                ? `docker wait exit=${waitExit}`
                : `docker wait status=${String(code)}`,
        ];
        if (waitError.length > 0) detailParts.push(waitError);
        storeFailure(detailParts.join('; '));
    });
}

export function parseEvalContainerStateSnapshot(raw: string): EvalContainerStateSnapshot {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || typeof parsed.Running !== 'boolean') {
        throw new Error('docker inspect state must include boolean Running');
    }
    const status = typeof parsed.Status === 'string' && parsed.Status.length > 0
        ? parsed.Status
        : parsed.Running ? 'running' : 'unknown';
    if (parsed.Running) {
        return {
            running: true,
            detail: `docker inspect status=${status}`,
        };
    }
    const detailParts = [`docker inspect status=${status}`];
    if (typeof parsed.ExitCode === 'number') detailParts.push(`exit=${String(parsed.ExitCode)}`);
    if (parsed.OOMKilled === true) detailParts.push('oomKilled=true');
    if (typeof parsed.Error === 'string' && parsed.Error.trim().length > 0) {
        detailParts.push(`error=${parsed.Error.trim()}`);
    }
    return {
        running: false,
        detail: detailParts.join(' '),
    };
}

export function resolveUnexpectedEvalContainerFailure(
    name: string,
    hostPort: number,
    runtimeState: EvalContainerRuntimeState,
    inspectState: (name: string) => EvalContainerStateSnapshot | null = inspectEvalContainerState,
    readLogsFn: (name: string) => string = readContainerLogs,
): string | null {
    if (runtimeState.expectedStop) return null;
    if (runtimeState.failureReason !== null) return runtimeState.failureReason;
    const snapshot = inspectState(name);
    if (snapshot === null || snapshot.running) return null;
    runtimeState.failureReason = formatUnexpectedEvalContainerExit(
        name,
        hostPort,
        snapshot.detail,
        readLogsFn(name),
    );
    return runtimeState.failureReason;
}

export function claimUnexpectedEvalContainerFailure(
    name: string,
    hostPort: number,
    runtimeState: EvalContainerRuntimeState,
    inspectState: (name: string) => EvalContainerStateSnapshot | null = inspectEvalContainerState,
    readLogsFn: (name: string) => string = readContainerLogs,
): string | null {
    const reason = resolveUnexpectedEvalContainerFailure(
        name,
        hostPort,
        runtimeState,
        inspectState,
        readLogsFn,
    );
    if (reason === null || runtimeState.failureReported) return null;
    runtimeState.failureReported = true;
    return reason;
}

export function formatUnexpectedEvalContainerExit(
    name: string,
    hostPort: number,
    detail: string,
    logs: string,
): string {
    return [
        `eval container exited unexpectedly after startup (${detail})`,
        `container=${name}`,
        `baseUrl=http://127.0.0.1:${hostPort}`,
        '--- container logs ---',
        logs.length > 0 ? logs : '[container logs empty]',
    ].join('\n');
}

async function stopContainer(name: string, sessionsDir: string, image: string): Promise<void> {
    try {
        spawnSync(
            'docker',
            ['exec', name, 'chmod', '-R', 'a+rwx', sessionsDir],
            {
                stdio: 'ignore',
                env: resolveDockerCommandEnv(),
                timeout: DOCKER_CLEANUP_TIMEOUT_MS,
            },
        );
        try {
            await runBoundedDockerCommand(
                ['rm', '-f', name],
                DOCKER_CLEANUP_TIMEOUT_MS,
            );
        } catch (error) {
            const state = inspectEvalContainerState(name);
            if (state === null || !state.detail.startsWith('docker inspect missing container:')) {
                throw error;
            }
        }
    } finally {
        try {
            removeEvalSessionsDir(sessionsDir);
        } catch {
            spawnSync('docker', evalSessionsPermissionRepairArgs(image, sessionsDir), {
                stdio: 'ignore',
                env: resolveDockerCommandEnv(),
                timeout: DOCKER_CLEANUP_TIMEOUT_MS,
            });
            removeEvalSessionsDir(sessionsDir);
        }
    }
}

export async function runBoundedDockerCommand(
    args: readonly string[],
    timeoutMs: number,
    runner: EvalDockerCommandRunner = spawnDockerCommand,
): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
        controller.abort(new Error(
            `docker ${args[0] ?? 'command'} timed out after ${timeoutMs}ms`,
        ));
    }, timeoutMs);
    try {
        const status = await settleBeforeAbort(
            runner(args, controller.signal),
            controller.signal,
        );
        if (status !== 0) {
            throw new Error(
                `docker ${args[0] ?? 'command'} failed (status=${String(status)})`,
            );
        }
    } finally {
        clearTimeout(timeout);
    }
}

function spawnDockerCommand(
    args: readonly string[],
    signal: AbortSignal,
): Promise<number | null> {
    return new Promise<number | null>((resolve, reject) => {
        const child = spawn('docker', args, {
            env: resolveDockerCommandEnv(),
            killSignal: 'SIGKILL',
            signal,
            stdio: 'ignore',
        });
        child.once('close', resolve);
        child.once('error', reject);
    });
}

export function createRetryableCleanup<T>(
    current: () => T | null,
    cleanup: (resource: T) => Promise<void>,
    clear: (resource: T) => void,
): () => Promise<void> {
    let inFlight: Promise<void> | null = null;
    return () => {
        if (inFlight !== null) return inFlight;
        const resource = current();
        if (resource === null) return Promise.resolve();
        const attempt = Promise.resolve()
            .then(() => cleanup(resource))
            .then(() => clear(resource));
        inFlight = attempt;
        const release = (): void => {
            if (inFlight === attempt) inFlight = null;
        };
        void attempt.then(release, release);
        return attempt;
    };
}

export function evalSessionsPermissionRepairArgs(image: string, sessionsDir: string): string[] {
    return [
        'run', '--rm',
        '--entrypoint', 'chmod',
        '-v', `${sessionsDir}:${sessionsDir}`,
        image,
        '-R', 'a+rwx', sessionsDir,
    ];
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    return new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = (): void => {
            clearTimeout(timeout);
            reject(abortReason(signal));
        };
        signal.addEventListener('abort', onAbort, {once: true});
    });
}

function settleBeforeAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => {
            reject(abortReason(signal));
        };
        signal.addEventListener('abort', onAbort, {once: true});
        void pending.then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            },
        );
    });
}

function abortReason(signal: AbortSignal): Error {
    return signal.reason instanceof Error
        ? signal.reason
        : new Error('eval HTTP readiness aborted');
}

const PROXY_ENV_VARS = [
    'PROXY_URL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
    'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
] as const;

export function buildEvalRuntimeProxyEnvArgs(env: NodeJS.ProcessEnv): string[] {
    const runtimeProxy = resolveEvalRuntimeProxyUrl(env);
    if (!runtimeProxy) return [];
    return ['-e', `PROXY_URL=${runtimeProxy}`];
}

function buildProxyBuildArgs(): string[] {
    const args: string[] = [];
    for (const key of PROXY_ENV_VARS) {
        if (key === 'PROXY_URL') continue;
        const value = process.env[key];
        if (typeof value === 'string' && value.length > 0) {
            args.push('--build-arg', `${key}=${value}`);
        }
    }
    return args;
}

export function resolveEvalRuntimeProxyUrl(env: NodeJS.ProcessEnv): string {
    const value = env.PROXY_URL;
    return typeof value === 'string' ? value.trim() : '';
}

export function resolveDockerCommandEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const configured = env.DOCKER_CONFIG;
    if (typeof configured === 'string' && configured.trim().length > 0) return env;
    return {
        ...env,
        DOCKER_CONFIG: ensureFallbackDockerConfigDir(env),
    };
}

export function disposeFallbackDockerConfig(): void {
    const dir = fallbackDockerConfigDir;
    fallbackDockerConfigDir = null;
    removeFallbackDockerConfigExitCleanup?.();
    removeFallbackDockerConfigExitCleanup = null;
    if (dir) rmSync(dir, {recursive: true, force: true});
}

function ensureFallbackDockerConfigDir(env: NodeJS.ProcessEnv): string {
    if (fallbackDockerConfigDir) return fallbackDockerConfigDir;
    const dir = mkdtempSync(path.join(tmpdir(), 'sprout-eval-docker-config-'));
    const home = env.HOME;
    if (typeof home === 'string' && home.length > 0) {
        const source = path.join(home, '.docker', 'config.json');
        if (existsSync(source)) {
            copyFileSync(source, path.join(dir, 'config.json'));
        }
    }
    fallbackDockerConfigDir = dir;
    const cleanup = (): void => disposeFallbackDockerConfig();
    process.once('exit', cleanup);
    removeFallbackDockerConfigExitCleanup = () => process.removeListener('exit', cleanup);
    return dir;
}

function createEvalSessionsDir(
    sessionsRoot: string | null = null,
    runMarker: string | null = null,
): string {
    const dir = sessionsRoot === null
        ? mkdtempSync(
            runMarker === null
                ? path.join(tmpdir(), 'sprout-eval-sessions-')
                : path.join(tmpdir(), `sprout-eval-sessions-${runMarker}-`),
        )
        : mkdtempSync(path.join(sessionsRoot, EVAL_SESSIONS_DIR_PREFIX));
    chmodSync(dir, 0o777);
    return dir;
}

function systemdResolvedAvailable(): boolean {
    return spawnSync('resolvectl', ['status'], {
        stdio: 'ignore',
        timeout: DOCKER_DIAGNOSTIC_TIMEOUT_MS,
    }).status === 0;
}

function removeEvalSessionsDir(dir: string): void {
    rmSync(dir, {recursive: true, force: true});
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
