import {spawn} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {createServer} from 'node:net';
import path from 'node:path';
import {
    createManagedHostRuntime,
    createManagedOwnerNonce,
    createManagedOwnerRecord,
    MANAGED_RESOURCE_CREATION_GRACE_MS,
    resolveAmbiguousManagedResourceCreation,
    reapStaleManagedState,
    type ManagedHostRuntime,
    type ManagedDockerOwnershipRuntime,
    type ManagedOwnerHandle,
    type ManagedDockerResource,
} from './managed-server-owner';
import {BENCHMARK_ROOT, REPOSITORY_ROOT, STATE_ROOT} from './paths';
import type {ModelBindings} from './models';
import {judgeAgentBundleContract} from './adapter-integrity';

const BASE_IMAGE = 'sprout:eval';
const PRIVATE_DIRECTORY_MODE = 0o700;
const INTEGRATION_ENCRYPTION_KEY_BYTES = 32;
const MANAGED_DOCKER_COMMAND_TIMEOUT_MS = 10_000;
const MANAGED_CLEANUP_DOCKER_COMMANDS = 4;
const SPROUT_UPSTREAM_PORT = 4310;
const AUTH_PROXY_PORT = 4311;
const CONTROL_TOKEN_FILE = '/benchmark-state/control-token';
const CONTROL_TOKEN_BYTES = 32;
const JUDGE_BUNDLE_LABEL = 'sprout.longmemeval.judge-bundle-sha256';

export const LONGMEM_CONSOLIDATION_INACTIVITY_MS = 604_800_000;
export const MANAGED_SERVER_ABORT_CLEANUP_BOUND_MS =
    MANAGED_DOCKER_COMMAND_TIMEOUT_MS
    + MANAGED_RESOURCE_CREATION_GRACE_MS
    + MANAGED_DOCKER_COMMAND_TIMEOUT_MS
    + MANAGED_CLEANUP_DOCKER_COMMANDS * MANAGED_DOCKER_COMMAND_TIMEOUT_MS;

export function resolveManagedServerEnvironment(
    port: number,
    models: ModelBindings,
    integrationEncryptionKey: string,
): Record<string, string> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error('Managed server host port must be valid');
    }
    return {
        APP_HTTP_PORT: String(SPROUT_UPSTREAM_PORT),
        LONGMEMEVAL_UPSTREAM_PORT: String(SPROUT_UPSTREAM_PORT),
        LONGMEMEVAL_PROXY_PORT: String(AUTH_PROXY_PORT),
        LONGMEMEVAL_CONTROL_TOKEN_FILE: CONTROL_TOKEN_FILE,
        INTEGRATION_ENCRYPTION_KEY: integrationEncryptionKey,
        STORAGE_PATH: '/benchmark-state/tasks.sqlite',
        MEMORY_STORAGE_PATH: '/benchmark-state/memory.sqlite',
        MEMORY_FORMATION_MODE: 'auto',
        MEMORY_FORMATION_TIMEOUT_MS: '300000',
        MEMORY_FORMATION_EXTRACTION_MODEL_OPENAI: models.extraction.model,
        MEMORY_FORMATION_RECONCILE_MODEL_OPENAI: models.reconciliation.model,
        MEMORY_FORMATION_CONSOLIDATION_MODEL_OPENAI: models.consolidation.model,
        MEMORY_FORMATION_CONSOLIDATION_INACTIVITY_MS: String(
            LONGMEM_CONSOLIDATION_INACTIVITY_MS,
        ),
        MEMORY_VECTOR_ENABLED: 'false',
        MEMORY_EMBEDDING_ENABLED: 'false',
        MEMORY_SEARCH_MAX_RESULTS: '200',
        NODE_OPTIONS: '--max-old-space-size=8192',
        MCP_TOOL_CALL_LOGGING_ENABLED: 'true',
        LOG_FILE_DIRECTORY: '/tmp/sprout-longmemeval-logs',
        LLM_RUNTIME_DOCKER_IMAGE: 'sprout-worker:longmemeval-unused',
        LLM_RUNTIME_SESSIONS_DIR: '/benchmark-state/sessions',
    };
}

export function resolveManagedServerRunArguments(options: Readonly<{
    imageId: string;
    runId: string;
    nonce: string;
    name: string;
    networkName: string;
    port: number;
    stateDirectory: string;
    models: ModelBindings;
}>): string[] {
    if (!/^sha256:[a-f0-9]{64}$/u.test(options.imageId)) {
        throw new Error('Managed server Docker arguments require an immutable image id');
    }
    if (!/^sprout-longmemeval-net-[a-f0-9]{32}$/u.test(options.networkName)) {
        throw new Error('Managed server Docker arguments require a unique benchmark network');
    }
    const environment = resolveManagedServerEnvironment(
        options.port,
        options.models,
        randomBytes(INTEGRATION_ENCRYPTION_KEY_BYTES).toString('base64'),
    );
    return [
        'run', '-d',
        '--rm',
        '--name', options.name,
        '--label', 'sprout.longmemeval.managed=true',
        '--label', `sprout.longmemeval.run=${options.runId}`,
        '--label', `sprout.longmemeval.nonce=${options.nonce}`,
        '--network', options.networkName,
        '--publish', `127.0.0.1:${String(options.port)}:${String(AUTH_PROXY_PORT)}`,
        ...Object.entries(environment).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
        '-v', `${options.stateDirectory}:/benchmark-state`,
        options.imageId,
    ];
}

export function resolveManagedServerNetworkCreateArguments(
    networkName: string,
    runId: string,
    nonce: string,
): string[] {
    return [
        'network', 'create',
        '--driver', 'bridge',
        '--label', 'sprout.longmemeval.managed=true',
        '--label', `sprout.longmemeval.run=${runId}`,
        '--label', `sprout.longmemeval.nonce=${nonce}`,
        networkName,
    ];
}

export function createManagedServerResourceNames(): Readonly<{
    runId: string;
    nonce: string;
    containerName: string;
    networkName: string;
}> {
    const runId = randomUUID();
    const suffix = runId.replaceAll('-', '');
    return {
        runId,
        nonce: createManagedOwnerNonce(),
        containerName: `sprout-longmemeval-${suffix}`,
        networkName: `sprout-longmemeval-net-${suffix}`,
    };
}

export function resolveManagedServerPort(baseUrl: string): number {
    const url = new URL(baseUrl);
    if (
        url.protocol !== 'http:'
        || url.hostname !== '127.0.0.1'
        || url.port.length === 0
        || url.username.length > 0
        || url.password.length > 0
        || url.pathname !== '/'
        || url.search.length > 0
        || url.hash.length > 0
    ) {
        throw new Error(
            'Managed server baseUrl must be an unauthenticated IPv4-loopback HTTP origin '
            + 'with an explicit port',
        );
    }
    const port = Number(url.port || 80);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
        throw new Error(`Invalid managed server port: ${url.port}`);
    }
    return port;
}

/* eslint-disable no-unused-vars */
export type ManagedServerCleanup = {
    claimContainer(_containerId: string): void;
    claimNetwork(_networkId: string): void;
    bindAbort(_signal: AbortSignal | undefined): void;
    stop(): Promise<void>;
};

export function createManagedServerCleanup(options: Readonly<{
    removeContainer(_containerId: string): Promise<void>;
    removeNetwork(_networkId: string): Promise<void>;
    removeStateDirectory(): void;
}>): ManagedServerCleanup {
    /* eslint-enable no-unused-vars */
    let boundSignal: AbortSignal | null = null;
    let stopPromise: Promise<void> | null = null;
    let stopped = false;
    let ownedContainerId: string | null = null;
    let ownedNetworkId: string | null = null;
    const onAbort = (): void => {
        void stop().catch(() => {});
    };
    const stop = (): Promise<void> => {
        if (stopped) return Promise.resolve();
        if (stopPromise !== null) return stopPromise;
        boundSignal?.removeEventListener('abort', onAbort);
        boundSignal = null;
        stopPromise = runCleanupSteps({
            removeContainer: async () => {
                if (ownedContainerId === null) return;
                await options.removeContainer(ownedContainerId);
                ownedContainerId = null;
            },
            removeNetwork: async () => {
                if (ownedNetworkId === null) return;
                await options.removeNetwork(ownedNetworkId);
                ownedNetworkId = null;
            },
            removeStateDirectory: options.removeStateDirectory,
        }).then(() => {
            stopped = true;
        }).finally(() => {
            stopPromise = null;
        });
        return stopPromise;
    };
    return {
        claimContainer: (containerId) => {
            if (ownedContainerId !== null || stopPromise !== null || stopped) {
                throw new Error('Managed server cleanup cannot claim another container');
            }
            ownedContainerId = parseDockerObjectId(containerId, 'container');
        },
        claimNetwork: (networkId) => {
            if (ownedNetworkId !== null || stopPromise !== null || stopped) {
                throw new Error('Managed server cleanup cannot claim another network');
            }
            ownedNetworkId = parseDockerObjectId(networkId, 'network');
        },
        bindAbort: (signal) => {
            if (boundSignal !== null || stopPromise !== null) {
                throw new Error('Managed server cleanup can bind an abort signal only once');
            }
            if (signal === undefined) return;
            boundSignal = signal;
            signal.addEventListener('abort', onAbort, {once: true});
            if (signal.aborted) onAbort();
        },
        stop,
    };
}

export async function buildSproutBenchmarkImage(targetImage: string): Promise<void> {
    const judgeBundle = judgeAgentBundleContract();
    await runCommand('docker', [
        'build',
        '-f', path.join(REPOSITORY_ROOT, 'test', 'eval', 'Dockerfile.eval'),
        '-t', BASE_IMAGE,
        REPOSITORY_ROOT,
    ], REPOSITORY_ROOT);
    await runCommand('docker', [
        'build',
        '-f', path.join(BENCHMARK_ROOT, 'Dockerfile'),
        '--build-arg', `BASE_IMAGE=${BASE_IMAGE}`,
        '--build-arg', `JUDGE_BUNDLE_SHA256=${judgeBundle.sha256}`,
        '-t', targetImage,
        REPOSITORY_ROOT,
    ], REPOSITORY_ROOT);
}

export type ManagedServer = {
    baseUrl: string;
    imageId: string;
    judgeBundleSha256: string;
    authorizationToken: string;
    stop(): Promise<void>;
};

export type ManagedServerImageContract = Readonly<{
    imageId: string;
    judgeBundleSha256: string;
}>;

export async function prepareManagedServerHost(options: Readonly<{
    stateRoot: string;
    port: number;
    docker: ManagedDockerOwnershipRuntime;
    host: ManagedHostRuntime;
    signal?: AbortSignal;
    portProbe?: typeof assertPortAvailable;
}>): Promise<void> {
    fs.mkdirSync(options.stateRoot, {recursive: true, mode: PRIVATE_DIRECTORY_MODE});
    makeDirectoryPrivate(options.stateRoot);
    await reapStaleManagedState({
        stateRoot: options.stateRoot,
        docker: options.docker,
        host: options.host,
        signal: options.signal,
    });
    options.signal?.throwIfAborted();
    await (options.portProbe ?? assertPortAvailable)(options.port);
}

export async function startManagedServer(options: {
    image: string;
    imageContract?: ManagedServerImageContract;
    baseUrl: string;
    runtimeMode: 'configured' | 'agent';
    models: ModelBindings;
    signal?: AbortSignal;
}): Promise<ManagedServer> {
    if (options.runtimeMode !== 'configured') {
        throw new Error('Managed LongMemEval currently supports configured runtime only.');
    }
    options.signal?.throwIfAborted();
    const port = resolveManagedServerPort(options.baseUrl);
    const imageContract = options.imageContract
        ?? await resolveManagedServerImageContract(options.image, options.signal);
    assertManagedServerImageContract(imageContract);
    const imageId = imageContract.imageId;
    options.signal?.throwIfAborted();
    const host = createManagedHostRuntime();
    await prepareManagedServerHost({
        stateRoot: STATE_ROOT,
        port,
        docker: MANAGED_DOCKER_OWNERSHIP_RUNTIME,
        host,
        signal: options.signal,
    });
    options.signal?.throwIfAborted();
    const {runId, nonce, containerName: name, networkName} = createManagedServerResourceNames();
    const stateDirectory = fs.mkdtempSync(path.join(STATE_ROOT, 'managed-'));
    makeDirectoryPrivate(stateDirectory);
    const authorizationToken = randomBytes(CONTROL_TOKEN_BYTES).toString('base64url');
    let owner: ManagedOwnerHandle;
    try {
        writeControlToken(stateDirectory, authorizationToken);
        owner = createManagedOwnerRecord({
            stateDirectory,
            runId,
            nonce,
            imageId,
            containerName: name,
            networkName,
            host,
        });
    } catch (error) {
        removeStateDirectory(stateDirectory);
        throw error;
    }
    const cleanup = createManagedServerCleanup({
        removeContainer,
        removeNetwork,
        removeStateDirectory: () => removeStateDirectory(stateDirectory),
    });
    let containerStarted = false;
    let containerId: string | null = null;
    let ambiguousCreation: 'container' | 'network' | null = null;
    try {
        options.signal?.throwIfAborted();
        owner.transition('network_creating');
        ambiguousCreation = 'network';
        const networkCreation = await runManagedResourceCreationCommand(
            resolveManagedServerNetworkCreateArguments(networkName, runId, nonce),
            'managed network creation',
        );
        const networkId = requireSuccessfulDockerObjectId(networkCreation, 'network');
        cleanup.claimNetwork(networkId);
        ambiguousCreation = null;
        owner.transition('network_created', {networkId});
        options.signal?.throwIfAborted();
        owner.transition('container_creating');
        ambiguousCreation = 'container';
        const containerCreation = await runManagedResourceCreationCommand(
            resolveManagedServerRunArguments({
                imageId,
                runId,
                nonce,
                name,
                networkName,
                port,
                stateDirectory,
                models: options.models,
            }),
            'managed container creation',
        );
        containerId = requireSuccessfulDockerObjectId(containerCreation, 'container');
        cleanup.claimContainer(containerId);
        ambiguousCreation = null;
        owner.transition('container_created', {containerId});
        containerStarted = true;
        cleanup.bindAbort(options.signal);
        options.signal?.throwIfAborted();
    } catch (error) {
        if (ambiguousCreation !== null) {
            const resource = await resolveAmbiguousManagedResourceCreation({
                record: owner.record(),
                kind: ambiguousCreation,
                docker: MANAGED_DOCKER_OWNERSHIP_RUNTIME,
                host,
            });
            if (resource !== null) {
                if (ambiguousCreation === 'container') cleanup.claimContainer(resource.id);
                else cleanup.claimNetwork(resource.id);
            }
            ambiguousCreation = null;
        }
        await cleanup.stop();
        options.signal?.throwIfAborted();
        throw error;
    }
    try {
        if (containerId === null) {
            throw new Error('Managed Sprout container id was not recorded before readiness');
        }
        await waitForServer(options.baseUrl, containerId, authorizationToken, options.signal);
        options.signal?.throwIfAborted();
        owner.transition('ready');
    } catch (error) {
        const logs = options.signal?.aborted === true || !containerStarted
            ? ''
            : await readContainerLogs(containerId ?? name);
        await cleanup.stop();
        options.signal?.throwIfAborted();
        throw new Error(`${error instanceof Error ? error.message : String(error)}\n${logs}`);
    }
    return {
        baseUrl: options.baseUrl,
        imageId,
        judgeBundleSha256: imageContract.judgeBundleSha256,
        authorizationToken,
        stop: async () => {
            try {
                owner.transition('stopping');
            } catch {}
            await cleanup.stop();
        },
    };
}

const MANAGED_DOCKER_OWNERSHIP_RUNTIME: ManagedDockerOwnershipRuntime = {
    inspectContainer: (reference) => inspectOwnedDockerResource('container', reference),
    inspectNetwork: (reference) => inspectOwnedDockerResource('network', reference),
    removeContainer,
    removeNetwork,
};

async function runCleanupSteps(options: Readonly<{
    removeContainer(): Promise<void>;
    removeNetwork(): Promise<void>;
    removeStateDirectory(): void;
}>): Promise<void> {
    await options.removeContainer();
    await options.removeNetwork();
    options.removeStateDirectory();
}

function runManagedResourceCreationCommand(
    args: string[],
    label: string,
): Promise<{code: number | null; output: string}> {
    return boundedCommandOutput(
        'docker',
        args,
        MANAGED_DOCKER_COMMAND_TIMEOUT_MS,
        label,
        REPOSITORY_ROOT,
    );
}

function requireSuccessfulDockerObjectId(
    result: Readonly<{code: number | null; output: string}>,
    kind: 'container' | 'network',
): string {
    if (result.code !== 0) {
        throw new Error(`Managed ${kind} creation failed with code=${String(result.code)}`);
    }
    return parseDockerObjectId(result.output.trim(), kind);
}

function parseDockerObjectId(value: string, kind: 'container' | 'network'): string {
    if (!/^[a-f0-9]{64}$/u.test(value)) {
        throw new Error(`Managed ${kind} creation did not return an immutable object id`);
    }
    return value;
}

async function inspectOwnedDockerResource(
    kind: 'container' | 'network',
    reference: string,
): Promise<ManagedDockerResource | null> {
    const labelsPath = kind === 'container' ? '.Config.Labels' : '.Labels';
    const inspection = await boundedCommandOutput(
        'docker',
        [
            kind, 'inspect', '--format',
            `{{.Id}}\t{{index ${labelsPath} "sprout.longmemeval.managed"}}`
            + `\t{{index ${labelsPath} "sprout.longmemeval.run"}}`
            + `\t{{index ${labelsPath} "sprout.longmemeval.nonce"}}`,
            reference,
        ],
        MANAGED_DOCKER_COMMAND_TIMEOUT_MS,
        `managed ${kind} ownership check`,
    );
    if (inspection.code !== 0) {
        if (isMissingDockerObject(inspection.output, kind)) return null;
        throw new Error(
            `Managed ${kind} ownership could not be verified (code=${String(inspection.code)})`,
        );
    }
    const [id, managed, runId, nonce, ...unexpected] = inspection.output.trim().split('\t');
    if (
        id === undefined
        || managed === undefined
        || runId === undefined
        || nonce === undefined
        || unexpected.length > 0
    ) {
        throw new Error(`Managed ${kind} ownership response is malformed`);
    }
    return {
        id: parseDockerObjectId(id, kind),
        labels: {
            'sprout.longmemeval.managed': managed,
            'sprout.longmemeval.run': runId,
            'sprout.longmemeval.nonce': nonce,
        },
    };
}

function makeDirectoryPrivate(directory: string): void {
    const initial = fs.lstatSync(directory);
    if (!initial.isDirectory() || initial.isSymbolicLink()) {
        throw new Error(`Managed benchmark state path must be a directory, not a link: ${directory}`);
    }
    fs.chmodSync(directory, PRIVATE_DIRECTORY_MODE);
    const stat = fs.lstatSync(directory);
    const mode = stat.mode & 0o777;
    if (!stat.isDirectory() || stat.isSymbolicLink() || mode !== PRIVATE_DIRECTORY_MODE) {
        throw new Error(
            `Managed benchmark state path must be a 0700 directory: ${directory} `
            + `(mode=${mode.toString(8).padStart(3, '0')})`,
        );
    }
}

function writeControlToken(stateDirectory: string, token: string): void {
    const file = path.join(stateDirectory, path.basename(CONTROL_TOKEN_FILE));
    fs.writeFileSync(file, `${token}\n`, {encoding: 'utf8', mode: 0o600, flag: 'wx'});
    const stat = fs.lstatSync(file);
    if (
        !stat.isFile()
        || stat.isSymbolicLink()
        || stat.nlink !== 1
        || (stat.mode & 0o777) !== 0o600
        || (typeof process.geteuid === 'function' && stat.uid !== process.geteuid())
    ) {
        throw new Error('Managed server control token must be a private single-link file');
    }
}

function removeStateDirectory(directory: string): void {
    const relative = path.relative(path.resolve(STATE_ROOT), path.resolve(directory));
    if (relative.startsWith('..') || path.isAbsolute(relative) || relative.length === 0) {
        throw new Error(`Refusing to remove state directory outside benchmark state: ${directory}`);
    }
    fs.rmSync(directory, {recursive: true, force: true});
}

export async function resolveManagedServerImageId(
    image: string,
    signal: AbortSignal | undefined,
): Promise<string> {
    return (await resolveManagedServerImageContract(image, signal)).imageId;
}

export async function resolveManagedServerImageContract(
    image: string,
    signal: AbortSignal | undefined,
): Promise<ManagedServerImageContract> {
    const result = await boundedCommandOutput(
        'docker',
        [
            'image', 'inspect', '--format',
            `{{.Id}}\t{{index .Config.Labels "${JUDGE_BUNDLE_LABEL}"}}`,
            image,
        ],
        MANAGED_DOCKER_COMMAND_TIMEOUT_MS,
        'managed image id resolution',
        undefined,
        signal,
    );
    if (result.code !== 0) {
        throw new Error(
            `Could not resolve an attested Docker image for ${image}. `
            + 'Run npm run sprout:build first.',
        );
    }
    const [imageId, judgeBundleSha256, ...unexpected] = result.output.trim().split('\t');
    const contract = {imageId, judgeBundleSha256};
    if (unexpected.length > 0) {
        throw new Error(`Docker image attestation for ${image} is malformed`);
    }
    assertManagedServerImageContract(contract);
    return contract;
}

export function assertManagedServerImageContract(
    contract: Readonly<{imageId?: string; judgeBundleSha256?: string}>,
): asserts contract is ManagedServerImageContract {
    if (!/^sha256:[a-f0-9]{64}$/u.test(contract.imageId ?? '')) {
        throw new Error('Managed server image contract requires an immutable image id');
    }
    if (!/^[a-f0-9]{64}$/u.test(contract.judgeBundleSha256 ?? '')) {
        throw new Error('Managed server image is missing a valid embedded judge bundle digest');
    }
    const expected = judgeAgentBundleContract().sha256;
    if (contract.judgeBundleSha256 !== expected) {
        throw new Error(
            `Managed server image contains a stale judge bundle: `
            + `${contract.judgeBundleSha256} != ${expected}. Run npm run sprout:build first.`,
        );
    }
}

async function waitForServer(
    baseUrl: string,
    container: string,
    authorizationToken: string,
    signal: AbortSignal | undefined,
): Promise<void> {
    const deadline = Date.now() + 300_000;
    let lastError = 'not ready';
    while (Date.now() < deadline) {
        signal?.throwIfAborted();
        try {
            const response = await fetch(new URL('/eval/run', baseUrl), {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${authorizationToken}`,
                    'content-type': 'application/json',
                },
                body: '{}',
                signal: signal === undefined
                    ? AbortSignal.timeout(2_000)
                    : AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
            });
            if (response.status < 500) return;
            lastError = `HTTP ${response.status}`;
        } catch (error) {
            signal?.throwIfAborted();
            lastError = error instanceof Error ? error.message : String(error);
        }
        if (!await isContainerRunning(container)) {
            throw new Error(`Managed Sprout container exited before readiness: ${lastError}`);
        }
        await abortableDelay(500, signal);
    }
    throw new Error(`Managed Sprout server did not become ready: ${lastError}`);
}

async function removeContainer(name: string): Promise<void> {
    const removal = await boundedCommandOutput(
        'docker',
        ['rm', '-f', name],
        MANAGED_DOCKER_COMMAND_TIMEOUT_MS,
        'managed container removal',
    );
    if (removal.code !== 0 && !isMissingDockerObject(removal.output, 'container')) {
        await assertContainerAbsent(name);
        return;
    }
    await assertContainerAbsent(name);
}

async function removeNetwork(name: string): Promise<void> {
    const removal = await boundedCommandOutput(
        'docker',
        ['network', 'rm', name],
        MANAGED_DOCKER_COMMAND_TIMEOUT_MS,
        'managed network removal',
    );
    if (removal.code !== 0 && !isMissingDockerObject(removal.output, 'network')) {
        await assertNetworkAbsent(name);
        return;
    }
    await assertNetworkAbsent(name);
}

async function assertContainerAbsent(name: string): Promise<void> {
    const inspection = await boundedCommandOutput(
        'docker',
        ['container', 'inspect', name],
        MANAGED_DOCKER_COMMAND_TIMEOUT_MS,
        'managed container absence check',
    );
    if (inspection.code === 0) {
        throw new Error('Managed container is still present after removal');
    }
    if (!isMissingDockerObject(inspection.output, 'container')) {
        throw new Error(
            `Managed container absence could not be verified (code=${String(inspection.code)})`,
        );
    }
}

async function assertNetworkAbsent(name: string): Promise<void> {
    const inspection = await boundedCommandOutput(
        'docker',
        ['network', 'inspect', name],
        MANAGED_DOCKER_COMMAND_TIMEOUT_MS,
        'managed network absence check',
    );
    if (inspection.code === 0) {
        throw new Error('Managed network is still present after removal');
    }
    if (!isMissingDockerObject(inspection.output, 'network')) {
        throw new Error(
            `Managed network absence could not be verified (code=${String(inspection.code)})`,
        );
    }
}

function isMissingDockerObject(output: string, kind: 'container' | 'network'): boolean {
    return kind === 'container'
        ? /No such (?:container|object)/iu.test(output)
        : /(?:No such network|network .* not found)/iu.test(output);
}

async function isContainerRunning(name: string): Promise<boolean> {
    const inspection = await boundedCommandOutput(
        'docker',
        ['container', 'inspect', '--format', '{{.State.Running}}', name],
        MANAGED_DOCKER_COMMAND_TIMEOUT_MS,
        'managed container state check',
    );
    if (inspection.code === 0) return inspection.output.trim() === 'true';
    if (isMissingDockerObject(inspection.output, 'container')) return false;
    throw new Error(
        `Managed container state could not be verified (code=${String(inspection.code)})`,
    );
}

async function readContainerLogs(name: string): Promise<string> {
    try {
        const result = await boundedCommandOutput(
            'docker',
            ['logs', '--tail', '200', name],
            MANAGED_DOCKER_COMMAND_TIMEOUT_MS,
            'managed container log read',
        );
        return result.output;
    } catch (error) {
        return error instanceof Error ? error.message : 'Managed container log read failed';
    }
}

function abortableDelay(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
    if (signal === undefined) {
        return new Promise((resolve) => setTimeout(resolve, milliseconds));
    }
    return new Promise((resolve, reject) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(signal.reason ?? new Error('Managed benchmark startup was aborted'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, milliseconds);
        signal.addEventListener('abort', onAbort, {once: true});
        if (signal.aborted) onAbort();
    });
}

function assertPortAvailable(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.unref();
        server.once('error', (error) => reject(new Error(
            `Managed server port ${port} is unavailable: ${error.message}`,
        )));
        server.listen({host: '127.0.0.1', port, exclusive: true}, () => {
            server.close((error) => {
                if (error) reject(error);
                else resolve();
            });
        });
    });
}

function runCommand(
    command: string,
    args: string[],
    cwd: string,
    quiet = false,
    timeoutMs?: number,
): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {cwd, stdio: quiet ? 'ignore' : 'inherit'});
        let settled = false;
        let timedOut = false;
        const timer = timeoutMs === undefined ? null : setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        const settle = (operation: () => void): void => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            operation();
        };
        child.once('error', (error) => settle(() => reject(error)));
        child.once('exit', (code, signal) => {
            settle(() => {
                if (timedOut) {
                    reject(new Error(`${command} exceeded its ${String(timeoutMs)}ms timeout`));
                } else if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(
                        `${command} failed with code=${String(code)} signal=${String(signal)}`,
                    ));
                }
            });
        });
    });
}

export function boundedCommandOutput(
    command: string,
    args: string[],
    timeoutMs: number,
    label: string,
    cwd?: string,
    signal?: AbortSignal,
): Promise<{code: number | null; output: string}> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {cwd, stdio: ['ignore', 'pipe', 'pipe']});
        let output = '';
        let settled = false;
        let timer: NodeJS.Timeout | null = null;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => { output += chunk; });
        child.stderr.on('data', (chunk: string) => { output += chunk; });
        const settle = (operation: () => void): void => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            operation();
        };
        const terminateChild = (): void => {
            child.kill('SIGKILL');
            child.stdout.destroy();
            child.stderr.destroy();
            child.unref();
        };
        const onAbort = (): void => {
            terminateChild();
            settle(() => reject(new Error(`${label} was aborted`)));
        };
        signal?.addEventListener('abort', onAbort, {once: true});
        if (signal?.aborted === true) {
            onAbort();
            return;
        }
        timer = setTimeout(() => {
            terminateChild();
            settle(() => reject(new Error(`${label} exceeded its ${String(timeoutMs)}ms timeout`)));
        }, timeoutMs);
        child.once('error', (error) => settle(() => reject(new Error(
            `${label} could not start: ${error.name}`,
        ))));
        child.once('exit', (code) => settle(() => {
            resolve({code, output: output.slice(-20_000)});
        }));
    });
}
