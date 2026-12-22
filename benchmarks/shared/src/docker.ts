import {createServer} from 'node:net';
import path from 'node:path';
import {commandOutput, runCommand} from './process';

export const DEFAULT_EVAL_IMAGE = 'sprout:eval';

export async function buildEvalBaseImage(options: {
    repositoryRoot: string;
    tag?: string;
    buildArgs?: Readonly<Record<string, string>>;
}): Promise<string> {
    const tag = options.tag ?? DEFAULT_EVAL_IMAGE;
    await dockerBuild({
        repositoryRoot: options.repositoryRoot,
        dockerfile: path.join(options.repositoryRoot, 'test', 'eval', 'Dockerfile.eval'),
        targetImage: tag,
        ...(options.buildArgs === undefined ? {} : {buildArgs: options.buildArgs}),
    });
    return tag;
}

export async function buildDerivedImage(options: {
    repositoryRoot: string;
    dockerfile: string;
    targetImage: string;
    buildArgs?: Readonly<Record<string, string>>;
}): Promise<void> {
    await dockerBuild(options);
}

export async function resolveImageId(image: string): Promise<string> {
    const output = await commandOutput('docker', [
        'image', 'inspect', '--format', '{{.Id}}', image,
    ]);
    const imageId = output.trim();
    if (!/^sha256:[a-f0-9]{64}$/u.test(imageId)) {
        throw new Error(`Could not resolve an immutable Docker image id for ${image}`);
    }
    return imageId;
}

export async function assertImageExists(image: string): Promise<void> {
    const result = await runCommand('docker', ['image', 'inspect', image]);
    if (result.code !== 0) {
        throw new Error(`Docker image ${image} is missing. Build it before starting a run.`);
    }
}

export async function removeContainer(name: string): Promise<void> {
    await runCommand('docker', ['rm', '-f', name]);
}

export async function containerLogs(name: string, tailLines = 200): Promise<string> {
    const result = await runCommand('docker', ['logs', '--tail', String(tailLines), name]);
    return `${result.stdout}${result.stderr}`;
}

export function localhostPortOf(baseUrl: string): number {
    const url = new URL(baseUrl);
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
        throw new Error(`Managed server baseUrl must use localhost: ${baseUrl}`);
    }
    const port = Number(url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : url.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
        throw new Error(`Invalid managed server port in ${baseUrl}`);
    }
    return port;
}

export function assertPortAvailable(baseUrl: string): Promise<void> {
    const port = localhostPortOf(baseUrl);
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.unref();
        server.once('error', (error: Error) => {
            reject(new Error(`Managed server port ${String(port)} is unavailable: ${error.message}`));
        });
        server.listen({host: '127.0.0.1', port, exclusive: true}, () => {
            server.close((error) => {
                if (error) reject(error);
                else resolve();
            });
        });
    });
}

async function dockerBuild(options: {
    repositoryRoot: string;
    dockerfile: string;
    targetImage: string;
    buildArgs?: Readonly<Record<string, string>>;
}): Promise<void> {
    const args = ['build', '-f', options.dockerfile, '-t', options.targetImage];
    for (const key of Object.keys(options.buildArgs ?? {}).sort()) {
        args.push('--build-arg', `${key}=${(options.buildArgs ?? {})[key] ?? ''}`);
    }
    args.push(options.repositoryRoot);
    const result = await runCommand('docker', args, {cwd: options.repositoryRoot});
    if (result.code !== 0) {
        throw new Error(
            `docker build of ${options.targetImage} failed with code ${String(result.code)}: `
            + `${result.stderr.slice(-4_000)}`,
        );
    }
}
