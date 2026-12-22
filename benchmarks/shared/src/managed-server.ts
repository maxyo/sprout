import {
    assertImageExists,
    assertPortAvailable,
    containerLogs,
    localhostPortOf,
    removeContainer,
    resolveImageId,
} from './docker';
import {runCommand} from './process';

export type ManagedServerMount = {
    hostPath: string;
    containerPath: string;
    readOnly: boolean;
};

export type ManagedServerReadiness = {
    method: 'GET' | 'POST';
    path: string;
    body?: unknown;
    timeoutMs: number;
    pollMs?: number;
};

export type ManagedServerOptions = {
    image: string;
    baseUrl: string;
    stateDirectory: string;
    containerName?: string;
    env: Readonly<Record<string, string>>;
    mounts?: readonly ManagedServerMount[];
    readiness: ManagedServerReadiness;
};

/**
 * `logs` is typed through `makeLogReader` rather than an inline function type: a
 * parameter name inside a type literal reads as an unused variable to ESLint's base
 * `no-unused-vars`, which benchmark files run under.
 */
export type ManagedServer = {
    baseUrl: string;
    imageId: string;
    containerName: string;
    stateDirectory: string;
    restart(): Promise<void>;
    logs: ReturnType<typeof makeLogReader>;
    stop(): Promise<void>;
};

function makeLogReader(container: string) {
    return async (tailLines?: number): Promise<string> => containerLogs(container, tailLines);
}

export function managedServerContainerName(options: ManagedServerOptions): string {
    return options.containerName ?? `sprout-benchmark-${String(localhostPortOf(options.baseUrl))}`;
}

/**
 * Pure `docker run` argv builder. Kept separate so a test can assert the flags
 * without a Docker daemon.
 */
export function buildDockerRunArgs(options: ManagedServerOptions): string[] {
    const name = managedServerContainerName(options);
    const args = ['run', '-d', '--name', name, '--network', 'host'];
    for (const key of Object.keys(options.env).sort()) {
        args.push('-e', `${key}=${options.env[key] ?? ''}`);
    }
    for (const mount of options.mounts ?? []) {
        args.push('-v', `${mount.hostPath}:${mount.containerPath}${mount.readOnly ? ':ro' : ''}`);
    }
    args.push(options.image);
    return args;
}

export async function startManagedServer(options: ManagedServerOptions): Promise<ManagedServer> {
    const name = managedServerContainerName(options);
    await assertImageExists(options.image);
    const imageId = await resolveImageId(options.image);
    await assertPortAvailable(options.baseUrl);
    const start = await runCommand('docker', buildDockerRunArgs(options));
    if (start.code !== 0) {
        throw new Error(
            `docker run of ${options.image} failed with code ${String(start.code)}: `
            + start.stderr.slice(-4_000),
        );
    }
    try {
        await waitForReadiness(options, name);
    } catch (error) {
        const logs = await containerLogs(name);
        await removeContainer(name);
        throw new Error(`${describe(error)}\n${logs}`);
    }
    let stopped = false;
    return {
        baseUrl: options.baseUrl,
        imageId,
        containerName: name,
        stateDirectory: options.stateDirectory,
        restart: async () => {
            if (stopped) throw new Error(`Managed server ${name} was already stopped`);
            const stop = await runCommand('docker', ['stop', name]);
            if (stop.code !== 0) {
                throw new Error(`docker stop of ${name} failed: ${stop.stderr.slice(-2_000)}`);
            }
            const restart = await runCommand('docker', ['start', name]);
            if (restart.code !== 0) {
                throw new Error(`docker start of ${name} failed: ${restart.stderr.slice(-2_000)}`);
            }
            await waitForReadiness(options, name);
        },
        logs: makeLogReader(name),
        stop: async () => {
            if (stopped) return;
            stopped = true;
            await removeContainer(name);
        },
    };
}

async function waitForReadiness(
    options: ManagedServerOptions,
    container: string,
): Promise<void> {
    const pollMs = options.readiness.pollMs ?? 500;
    const deadline = Date.now() + options.readiness.timeoutMs;
    let lastError = 'not ready';
    while (Date.now() < deadline) {
        try {
            const response = await fetch(new URL(options.readiness.path, options.baseUrl), {
                method: options.readiness.method,
                ...(options.readiness.method === 'POST'
                    ? {
                        headers: {'content-type': 'application/json'},
                        body: JSON.stringify(options.readiness.body ?? {}),
                    }
                    : {}),
                signal: AbortSignal.timeout(Math.min(5_000, options.readiness.timeoutMs)),
            });
            if (response.status < 500) return;
            lastError = `HTTP ${String(response.status)}`;
        } catch (error) {
            lastError = describe(error);
        }
        if (!await isContainerRunning(container)) {
            throw new Error(`Managed container ${container} exited before readiness: ${lastError}`);
        }
        await delay(pollMs);
    }
    throw new Error(
        `Managed server ${options.baseUrl} did not become ready within `
        + `${String(options.readiness.timeoutMs)}ms: ${lastError}`,
    );
}

async function isContainerRunning(container: string): Promise<boolean> {
    const result = await runCommand('docker', [
        'inspect', '--format', '{{.State.Running}}', container,
    ]);
    return result.code === 0 && result.stdout.trim() === 'true';
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
    });
}
