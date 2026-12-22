import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {createServer} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {BenchmarkConfig, RuntimeSignature} from './contracts';
import {commandOutput, commandSucceeds, runCommand} from './process';
import {FIXTURES_ROOT, REPOSITORY_ROOT, SESSIONS_ROOT, STATE_ROOT} from './paths';

const DOCKER_SOCKET = '/var/run/docker.sock';

export type ManagedServer = {
    baseUrl: string;
    serverImageId: string;
    workerImage: BuiltTaskWorker;
    logFile: string;
    stop(): Promise<void>;
};

export type BuiltTaskWorker = {
    tag: string;
    imageId: string;
};

export async function buildBaseImages(config: BenchmarkConfig, rebuild: boolean): Promise<void> {
    if (rebuild || !await imageExists(config.server.baseWorkerImage)) {
        await runCommand('docker', [
            ...dockerBuildCommand(rebuild),
            '-f', path.join(REPOSITORY_ROOT, 'deploy', 'docker', 'worker.Dockerfile'),
            '-t', config.server.baseWorkerImage, REPOSITORY_ROOT,
        ], {cwd: REPOSITORY_ROOT});
    }
    const evalWorker = `${config.server.baseWorkerImage}-eval`;
    if (rebuild || !await imageExists(evalWorker)) {
        await runCommand('docker', [
            ...dockerBuildCommand(rebuild),
            '-f', path.join(REPOSITORY_ROOT, 'test', 'eval', 'Dockerfile.worker'),
            '--build-arg', `BASE_WORKER_IMAGE=${config.server.baseWorkerImage}`,
            '-t', evalWorker, REPOSITORY_ROOT,
        ], {cwd: REPOSITORY_ROOT});
    }
    const evalServerBase = `${config.server.image}-base`;
    if (rebuild || !await imageExists(evalServerBase)) {
        await runCommand('docker', [
            ...dockerBuildCommand(rebuild),
            '-f', path.join(REPOSITORY_ROOT, 'test', 'eval', 'Dockerfile.eval'),
            '-t', evalServerBase, REPOSITORY_ROOT,
        ], {cwd: REPOSITORY_ROOT});
    }
    if (rebuild || !await imageExists(config.server.image)) {
        await runCommand('docker', [
            ...dockerBuildCommand(rebuild),
            '-f', path.join(REPOSITORY_ROOT, 'benchmarks', 'featurebench', 'Dockerfile.server'),
            '--build-arg', `SPROUT_EVAL_IMAGE=${evalServerBase}`,
            '-t', config.server.image, REPOSITORY_ROOT,
        ], {cwd: REPOSITORY_ROOT});
    }
}

export async function buildTaskWorker(
    config: BenchmarkConfig,
    signature: RuntimeSignature,
    rebuild: boolean,
): Promise<BuiltTaskWorker> {
    if (signature.needGpu) throw new Error('FeatureBench GPU tasks are unsupported in CPU-only v1');
    if (!await imageExists(signature.imageName)) {
        await runCommand('docker', ['pull', signature.imageName], {cwd: REPOSITORY_ROOT});
    }
    const evalWorker = `${config.server.baseWorkerImage}-eval`;
    const dockerfile = path.join(REPOSITORY_ROOT, 'benchmarks', 'featurebench', 'Dockerfile.worker');
    const entrypoint = path.join(
        REPOSITORY_ROOT,
        'benchmarks',
        'featurebench',
        'docker',
        'featurebench-entrypoint.sh',
    );
    const fingerprint = createHash('sha256')
        .update(signature.digest)
        .update(await dockerImageId(evalWorker))
        .update(await dockerImageId(signature.imageName))
        .update(fs.readFileSync(dockerfile))
        .update(fs.readFileSync(entrypoint))
        .digest('hex');
    const tag = `sprout-worker:featurebench-${fingerprint.slice(0, 16)}`;
    if (!rebuild && await imageExists(tag)) {
        await assertSanitizedWorkerImage(tag);
        return {tag, imageId: await dockerImageId(tag)};
    }
    const lines = [
        ...Object.entries(signature.environment).map(([key, value]) => `export ${key}=${shellQuote(value)}`),
        ...signature.exports,
        '',
    ];
    const encoded = Buffer.from(lines.join('\n'), 'utf8').toString('base64');
    await runCommand('docker', [
        ...dockerBuildCommand(rebuild), '-f', dockerfile,
        '--build-arg', `SPROUT_WORKER_IMAGE=${evalWorker}`,
        '--build-arg', `FEATUREBENCH_IMAGE=${signature.imageName}`,
        '--build-arg', `FEATUREBENCH_ENV_B64=${encoded}`,
        '-t', tag, REPOSITORY_ROOT,
    ], {cwd: REPOSITORY_ROOT});
    await assertSanitizedWorkerImage(tag);
    return {tag, imageId: await dockerImageId(tag)};
}

export async function startManagedServer(
    config: BenchmarkConfig,
    workerImage: BuiltTaskWorker,
    signature: RuntimeSignature,
    logDirectory: string,
): Promise<ManagedServer> {
    if (!fs.existsSync(DOCKER_SOCKET)) throw new Error(`Docker socket not found: ${DOCKER_SOCKET}`);
    const url = new URL(config.server.baseUrl);
    const port = Number(url.port);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !Number.isInteger(port) || port <= 0) {
        throw new Error('FeatureBench managed server URL must use localhost and an explicit port');
    }
    await assertPortAvailable(port);
    fs.mkdirSync(STATE_ROOT, {recursive: true});
    fs.mkdirSync(FIXTURES_ROOT, {recursive: true});
    fs.mkdirSync(SESSIONS_ROOT, {recursive: true});
    const state = fs.mkdtempSync(path.join(STATE_ROOT, 'server-'));
    const sessions = fs.mkdtempSync(path.join(SESSIONS_ROOT, 'run-'));
    const runId = randomUUID().slice(0, 8);
    const sessionsAlias = path.join(os.tmpdir(), `sprout-fb-${runId}`);
    fs.symlinkSync(sessions, sessionsAlias, 'dir');
    const name = `sprout-featurebench-${runId}`;
    fs.mkdirSync(logDirectory, {recursive: true});
    const logFile = path.join(logDirectory, `${signature.digest.slice(0, 16)}-${runId}.log`);
    const bridgeGateway = (await commandOutput(
        'docker', ['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}'],
        {cwd: REPOSITORY_ROOT},
    )).trim();
    const runtimePolicy = JSON.stringify({
        resources: {
            memoryBytes: 4 * 1024 ** 3,
            mcplsMemoryBytes: 6 * 1024 ** 3,
            shmBytes: signature.shmBytes,
            pidsLimit: 512,
        },
        network: {
            mode: 'restricted',
            allow: [],
            providerEndpoints: true,
            infrastructureEndpoints: false,
            approvalExpandable: false,
            approvalMaxRules: 1,
        },
    });
    const configPath = path.join(REPOSITORY_ROOT, 'test', 'eval', 'config.eval.json');
    try {
        await runCommand('docker', [
            'run', '-d', '--name', name, '--network', 'host',
            '-e', `APP_HTTP_PORT=${port}`,
            '-e', 'APP_HTTP_BODY_LIMIT_BYTES=2097152',
            '-e', 'STORAGE_PATH=/benchmark-state/tasks.sqlite',
            '-e', `LLM_RUNTIME_DOCKER_IMAGE=${workerImage.tag}`,
            '-e', `LLM_RUNTIME_SESSIONS_DIR=${sessionsAlias}`,
            '-e', `LLM_RUNTIME_POLICY=${runtimePolicy}`,
            '-e', `EVAL_FIXTURES_DIR=${FIXTURES_ROOT}`,
            '-e', `EVAL_DOCKER_BRIDGE_GATEWAY=${bridgeGateway}`,
            '-e', `LLM_RUNTIME_NO_PROXY_HOSTS=${bridgeGateway}`,
            '-e', `DOCKER_HOST=unix://${DOCKER_SOCKET}`,
            '-v', `${DOCKER_SOCKET}:${DOCKER_SOCKET}`,
            '-v', `${state}:/benchmark-state`,
            '-v', `${sessions}:${sessionsAlias}`,
            '-v', `${FIXTURES_ROOT}:${FIXTURES_ROOT}:ro`,
            '-v', `${configPath}:/opt/sprout/config.eval.json:ro`,
            ...proxyArgs(process.env),
            config.server.image,
        ], {cwd: REPOSITORY_ROOT, quiet: true});
        await waitForServer(config.server.baseUrl, name);
    } catch (error) {
        const logs = await commandOutput('docker', ['logs', '--tail', '200', name], {cwd: REPOSITORY_ROOT})
            .catch(() => '');
        fs.writeFileSync(logFile, logs, 'utf8');
        await runCommand('docker', ['rm', '-f', name], {cwd: REPOSITORY_ROOT, quiet: true}).catch(() => {});
        await cleanupManagedDirectory(state, STATE_ROOT, config.server.image).catch(() => {});
        await cleanupManagedDirectory(sessions, SESSIONS_ROOT, config.server.image).catch(() => {});
        removeSessionsAlias(sessionsAlias);
        throw new Error(`${error instanceof Error ? error.message : String(error)}\n${logs}`);
    }
    let stopped = false;
    return {
        baseUrl: config.server.baseUrl,
        serverImageId: await dockerImageId(config.server.image),
        workerImage,
        logFile,
        stop: async () => {
            if (stopped) return;
            stopped = true;
            let logError: unknown = null;
            try {
                await captureServerLogs(name, logFile);
            } catch (error) {
                logError = error;
            }
            await runCommand('docker', ['rm', '-f', name], {cwd: REPOSITORY_ROOT, quiet: true}).catch(() => {});
            const cleanups = await Promise.allSettled([
                cleanupManagedDirectory(state, STATE_ROOT, config.server.image),
                cleanupManagedDirectory(sessions, SESSIONS_ROOT, config.server.image),
            ]);
            let aliasCleanupError: unknown = null;
            try {
                removeSessionsAlias(sessionsAlias);
            } catch (error) {
                aliasCleanupError = error;
            }
            const failed = cleanups.find((result) => result.status === 'rejected');
            if (failed?.status === 'rejected') throw failed.reason;
            if (aliasCleanupError !== null) throw aliasCleanupError;
            if (logError !== null) throw logError;
        },
    };
}

async function assertSanitizedWorkerImage(image: string): Promise<void> {
    await runCommand('docker', [
        'run', '--rm', '--network', 'none', '--entrypoint', '/bin/sh',
        image, '-c', 'test ! -e /root/my_repo && test -L /testbed && test "$(readlink -f /testbed)" = /workspace',
    ], {cwd: REPOSITORY_ROOT, quiet: true}).catch((error: unknown) => {
        throw new Error(`FeatureBench worker image ${image} does not enforce the clean-room source layout`, {
            cause: error,
        });
    });
}

async function captureServerLogs(container: string, file: string): Promise<void> {
    const logs = await commandOutput(
        'docker',
        ['logs', '--timestamps', container],
        {cwd: REPOSITORY_ROOT, maxBytes: 128 * 1024 * 1024},
    ).catch((error: unknown) => `Could not capture Sprout logs: ${String(error)}\n`);
    fs.writeFileSync(file, logs, 'utf8');
}

function dockerBuildCommand(rebuild: boolean): string[] {
    return rebuild ? ['build', '--no-cache'] : ['build'];
}

async function imageExists(image: string): Promise<boolean> {
    return commandSucceeds('docker', ['image', 'inspect', image], REPOSITORY_ROOT);
}

export async function dockerImageId(image: string): Promise<string> {
    return (await commandOutput(
        'docker', ['image', 'inspect', '--format', '{{.Id}}', image], {cwd: REPOSITORY_ROOT},
    )).trim();
}

async function waitForServer(baseUrl: string, container: string): Promise<void> {
    const deadline = Date.now() + 300_000;
    let detail = 'not ready';
    while (Date.now() < deadline) {
        try {
            const response = await fetch(new URL('/eval/run', baseUrl), {
                method: 'POST',
                headers: {'content-type': 'application/json'},
                body: '{}',
                signal: AbortSignal.timeout(2_000),
            });
            if (response.status < 500) return;
            detail = `HTTP ${response.status}`;
        } catch (error) {
            detail = error instanceof Error ? error.message : String(error);
        }
        const running = await commandOutput(
            'docker', ['inspect', '--format', '{{.State.Running}}', container],
            {cwd: REPOSITORY_ROOT},
        ).then((value) => value.trim() === 'true').catch(() => false);
        if (!running) {
            throw new Error(`Managed Sprout exited before readiness: ${detail}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`Managed Sprout did not become ready: ${detail}`);
}

function assertPortAvailable(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.unref();
        server.once('error', (error) => reject(error));
        server.listen({host: '127.0.0.1', port, exclusive: true}, () => {
            server.close((error) => error ? reject(error) : resolve());
        });
    });
}

async function cleanupManagedDirectory(target: string, root: string, image: string): Promise<void> {
    assertContained(target, root);
    if (!fs.existsSync(target)) return;
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (uid === undefined || gid === undefined) throw new Error('Managed cleanup requires POSIX user identity');
    await runCommand('docker', [
        'run', '--rm', '--network', 'none', '--entrypoint', '/bin/sh',
        '-v', `${target}:/benchmark-cleanup`,
        image, '-c', `chown -R ${uid}:${gid} /benchmark-cleanup`,
    ], {cwd: REPOSITORY_ROOT, quiet: true});
    safeRemove(target, root);
}

function safeRemove(target: string, root: string): void {
    assertContained(target, root);
    fs.rmSync(target, {recursive: true, force: true});
}

function assertContained(target: string, root: string): void {
    const relative = path.relative(path.resolve(root), path.resolve(target));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`Refusing to remove path outside ${root}`);
    }
}

function removeSessionsAlias(alias: string): void {
    const expectedPrefix = path.join(os.tmpdir(), 'sprout-fb-');
    if (!alias.startsWith(expectedPrefix)) {
        throw new Error(`Refusing to remove unexpected sessions alias ${alias}`);
    }
    let stats: fs.Stats;
    try {
        stats = fs.lstatSync(alias);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
    }
    if (!stats.isSymbolicLink()) throw new Error(`Refusing to remove unexpected sessions alias ${alias}`);
    fs.unlinkSync(alias);
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/gu, `'"'"'`)}'`;
}

function proxyArgs(environment: NodeJS.ProcessEnv): string[] {
    const args: string[] = [];
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'] as const) {
        const value = environment[key]?.trim();
        if (value) args.push('-e', `${key}=${value}`);
    }
    return args;
}
