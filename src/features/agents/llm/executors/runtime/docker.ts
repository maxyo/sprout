import {randomUUID} from 'node:crypto';
import {createServer as createNetServer, type Socket} from 'node:net';
import path from 'node:path';
import {Logger} from '@nestjs/common';
import type {LlmRunContext} from '../../contracts/executor.types';
import {isOpenAiStrictResponseSchemaSupported} from '../api/codex.executor';
import {getResponseSchemaJson} from '../../../../../shared/schemas/response-schema';
import type {WorkerRuntimeConfig} from '../../../../../shared/contracts/app.types';
import {resolveLlmInstructionBundle} from '../../internal/llm-instructions';
import {
    CONTAINER_CLAUDE_HOME,
    CONTAINER_WORKER_GID,
    CONTAINER_WORKER_UID,
    CONTAINER_CODEX_HOME,
    CONTAINER_MCP_BRIDGE_DIR,
    CONTAINER_MCP_SERVER_NAME,
    CONTAINER_MCP_SOCKET_PATH,
    CONTAINER_MCP_STDIO_BRIDGE_PATH,
    MCPLS_NODE_OPTIONS,
    MCP_BRIDGE_DIR_MODE,
    MCP_BRIDGE_SUBDIR,
} from './constants';
import {
    applyAuthEnv,
    applyExternalMcpServerEnv,
    buildClaudeCliTimeoutEnv,
    buildNoProxyList,
    chmodSafe,
    closeServerQuietly,
    createBridgeRunDir,
    createEphemeralSessionHostDir,
    ensureHostDir,
    isExternalMcpSecretEnvKey,
    listenOnUnixSocket,
    prepareWorkerWritableTree,
    resolveBridgeRootDir,
    resolveCliRuntimeContext,
    resolveRunIdentifier,
    safeRemovePath,
    setBridgePermissions,
    toErrorMessage,
} from './helpers';
import type {
    DockerContext,
    DockerHomeMount,
    DockerStorageMount,
    HostMcpBridge,
    Invocation,
} from './types';
import {isPeerDisconnectError} from '../../../../../shared/utils/error-format';
import {mkdirSync, writeFileSync} from 'node:fs';
import {
    DEFAULT_MANAGED_RUNTIME_SHM_BYTES,
    formatDockerMemoryLimit,
    parseManagedRuntimePolicy,
} from './runtime-policy';
import {OPEN_EGRESS_GRANT, type AgentEgressGrant} from './egress/egress-backend';
import {
    bindCliRunContainer,
    CLI_RUN_DOCKER_LABEL,
    createCliRunSecretEnvDirectory,
    releaseCliRunDirectory,
    releaseCliRunDirectoryQuietly,
} from './cli-run-directory';
export const LLM_SECRET_ENV_KEYS = [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'LLM_SESSION_ID',
    'LLM_PROMPT',
    'LLM_SYSTEM_PROMPT',
    'LLM_RESPONSE_SCHEMA',
    'LLM_RESPONSE_CONTRACT',
] as const;
const DOCKER_SECRET_ENV_KEYS = [
    ...LLM_SECRET_ENV_KEYS,
] as const;
const DOCKER_BASE64_ENV_KEYS = 'SPROUT_BASE64_ENV_KEYS';
const DOCKER_FILE_ENV_KEYS = 'SPROUT_FILE_ENV_KEYS';
const DOCKER_BASE64_ENV_SUFFIX = '__BASE64';
const DOCKER_FILE_ENV_SUFFIX = '__FILE';
const DOCKER_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DOCKER_FILE_ENV_CONTAINER_DIR = '/tmp/sprout-secret-env';
const DOCKER_FILE_ENV_HOST_SUBDIR = 'values';
type DockerSecretEnvFile = {
    path: string;
    mountArgs: string[];
};
type DockerEnvFileSerialization = {
    content: string;
    fileBackedKeys: string[];
};
type DockerFileBackedEnv = {
    hostDir: string;
    containerDir: string;
};
export function splitDockerEnv(
    dockerEnv: Record<string, string>,
    secretEnvKeys: readonly string[] = DOCKER_SECRET_ENV_KEYS,
): {
    secretEnv: Record<string, string>;
    plainEnv: Record<string, string>;
} {
    const secretKeys = new Set<string>(secretEnvKeys);
    const secretEnv: Record<string, string> = {};
    const plainEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(dockerEnv)) {
        if (secretKeys.has(key) || isExternalMcpSecretEnvKey(key)) {
            secretEnv[key] = value;
        } else {
            plainEnv[key] = value;
        }
    }
    return {secretEnv, plainEnv};
}
export function serializeDockerEnvFile(secretEnv: Record<string, string>): string {
    return serializeDockerEnvFileContent(secretEnv, null).content;
}
function serializeDockerEnvFileContent(
    secretEnv: Record<string, string>,
    fileBackedEnv: DockerFileBackedEnv | null,
): DockerEnvFileSerialization {
    const lines: string[] = [];
    const encodedKeys: string[] = [];
    const fileBackedKeys: string[] = [];
    for (const [key, value] of Object.entries(secretEnv)) {
        validateDockerEnvKey(key);
        if (fileBackedEnv) {
            const fileName = writeDockerFileBackedEnvValue(fileBackedEnv.hostDir, key, value);
            lines.push(`${key}${DOCKER_FILE_ENV_SUFFIX}=${fileBackedEnv.containerDir}/${fileName}`);
            fileBackedKeys.push(key);
            continue;
        }
        if (/[\n\r]/.test(value)) {
            const encodedValue = encodeDockerEnvValueBase64(value);
            lines.push(`${key}${DOCKER_BASE64_ENV_SUFFIX}=${encodedValue}`);
            encodedKeys.push(key);
            continue;
        }
        lines.push(`${key}=${value}`);
    }
    if (encodedKeys.length > 0) {
        lines.push(`${DOCKER_BASE64_ENV_KEYS}=${encodedKeys.join(',')}`);
    }
    if (fileBackedKeys.length > 0) {
        lines.push(`${DOCKER_FILE_ENV_KEYS}=${fileBackedKeys.join(',')}`);
    }
    return {
        content: lines.join('\n'),
        fileBackedKeys,
    };
}
function encodeDockerEnvValueBase64(value: string): string {
    const encoded = Buffer.from(value, 'utf8').toString('base64').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
        throw new Error('Docker base64 env value is invalid after encoding');
    }
    return encoded;
}
function writeDockerFileBackedEnvValue(hostDir: string, key: string, value: string): string {
    const fileName = `${key}.value`;
    const filePath = path.join(hostDir, fileName);
    writeFileSync(filePath, value, {mode: 0o600});
    chmodSafe(filePath, 0o600);
    return fileName;
}
function validateDockerEnvKey(key: string): void {
    if (!DOCKER_ENV_KEY_PATTERN.test(key)) {
        throw new Error(`Docker env-file key is invalid: ${key}`);
    }
}
function writeDockerSecretEnvFile(
    cleanupRoot: string,
    secretEnv: Record<string, string>,
): DockerSecretEnvFile | null {
    if (Object.keys(secretEnv).length === 0) return null;
    const dir = createCliRunSecretEnvDirectory(cleanupRoot);
    chmodSafe(dir, 0o700);
    const filePath = path.join(dir, 'env');
    const fileBackedDir = path.join(dir, DOCKER_FILE_ENV_HOST_SUBDIR);
    mkdirSync(fileBackedDir, {mode: 0o700});
    chmodSafe(fileBackedDir, 0o700);
    const serialized = serializeDockerEnvFileContent(secretEnv, {
        hostDir: fileBackedDir,
        containerDir: DOCKER_FILE_ENV_CONTAINER_DIR,
    });
    if (serialized.fileBackedKeys.length > 0) {
        prepareWorkerWritableTree(fileBackedDir, {
            uid: CONTAINER_WORKER_UID,
            gid: CONTAINER_WORKER_GID,
        });
    }
    writeFileSync(filePath, serialized.content, {mode: 0o600});
    chmodSafe(filePath, 0o600);
    return {
        path: filePath,
        mountArgs: serialized.fileBackedKeys.length > 0
            ? ['-v', `${fileBackedDir}:${DOCKER_FILE_ENV_CONTAINER_DIR}:rw`]
            : [],
    };
}
export async function buildDockerInvocation(
    runtime: WorkerRuntimeConfig,
    provider: DockerContext['provider'],
    outputMode: string,
    dockerContext: DockerContext,
    homeMount: DockerHomeMount,
    egress: AgentEgressGrant,
): Promise<Invocation> {
    const policy = parseManagedRuntimePolicy(runtime.policy);
    ensureHostDir(homeMount.hostDir);
    const containerName = buildDockerContainerName(dockerContext.runId);
    const bridge = runtime.mcpBridgeEnabled
        ? await startHostMcpBridge(runtime, dockerContext, null, {
            uid: CONTAINER_WORKER_UID,
            gid: CONTAINER_WORKER_GID,
        })
        : null;
    try {
        const cleanupRoot = homeMount.cleanupRoot;
        const artifactNonce = homeMount.artifactNonce;
        bindCliRunContainer(cleanupRoot, containerName);
        const runEnv = buildRunStageEnv(runtime, provider, dockerContext, egress);
        const {secretEnv, plainEnv} = splitDockerEnv(runEnv, LLM_SECRET_ENV_KEYS);
        const runEnvFile = writeDockerSecretEnvFile(cleanupRoot, secretEnv);
        const invocation: Invocation = {
            command: 'docker',
            args: buildDockerRunArgs(
                dockerContext.dockerImage,
                homeMount,
                plainEnv,
                runEnvFile,
                containerName,
                bridge?.hostDir,
                dockerContext.mounts,
                policy,
                dockerContext.mcplsEnabled,
                egress,
                artifactNonce,
            ),
            outputMode,
            cleanup: () => cleanupDockerInvocationResources(homeMount, bridge, egress),
            dockerContainerName: containerName,
            sessionArtifactDir: homeMount.hostDir,
            sessionArtifactCwd: dockerContext.cwd,
            sessionArtifactOwner: homeMount.owner,
        };
        return invocation;
    } catch (error) {
        try {
            if (bridge) await bridge.close();
        } catch {
        }
        try {
            await egress.release();
        } catch {
        }
        cleanupDockerSessionDirQuietly(homeMount);
        throw error;
    }
}
function cleanupDockerSessionDir(homeMount: DockerHomeMount): void {
    releaseCliRunDirectory(homeMount.cleanupRoot);
}
function cleanupDockerSessionDirQuietly(homeMount: DockerHomeMount): void {
    releaseCliRunDirectoryQuietly(homeMount.cleanupRoot);
}
async function cleanupDockerInvocationResources(
    homeMount: DockerHomeMount,
    bridge: HostMcpBridge | null,
    egress: AgentEgressGrant,
): Promise<void> {
    let firstError: Error | null = null;
    try {
        if (bridge) await bridge.close();
    } catch (error) {
        firstError = new Error(toErrorMessage(error));
    }
    try {
        await egress.release();
    } catch (error) {
        firstError ??= new Error(toErrorMessage(error));
    }
    try {
        cleanupDockerSessionDir(homeMount);
    } catch (error) {
        firstError ??= new Error(toErrorMessage(error));
    }
    if (firstError) throw firstError;
}
export function createDockerHomeMount(
    runtime: WorkerRuntimeConfig,
    context: DockerContext,
    target: {providerName: 'codex' | 'claude'; subdir: string; containerPath: string},
): DockerHomeMount {
    const {hostDir, cleanupRoot, artifactNonce} = createEphemeralSessionHostDir(
        runtime,
        context,
        target.providerName,
        target.subdir,
    );
    return {
        hostDir,
        cleanupRoot,
        artifactNonce,
        containerPath: target.containerPath,
        owner: {
            uid: CONTAINER_WORKER_UID,
            gid: CONTAINER_WORKER_GID,
        },
    };
}
export function buildDockerContainerName(runId: string): string {
    const sanitized = runId.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 200);
    const suffix = randomUUID().slice(0, 8);
    const base = sanitized.length > 0 ? sanitized : 'run';
    return `sprout-${base}-${suffix}`;
}
function buildDockerEnvArgs(plainEnv: Record<string, string>, envFile: DockerSecretEnvFile | null): string[] {
    const args: string[] = [];
    if (envFile) {
        args.push('--env-file', envFile.path, ...envFile.mountArgs);
    }
    for (const [key, value] of Object.entries(plainEnv)) {
        args.push('-e', `${key}=${value}`);
    }
    return args;
}
function buildDockerHardeningArgs(
    policy: WorkerRuntimeConfig['policy'],
    mcplsEnabled: boolean,
    egress: AgentEgressGrant,
): string[] {
    const memoryBytes = mcplsEnabled
        ? policy.resources.mcplsMemoryBytes
        : policy.resources.memoryBytes;
    return [
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--memory',
        formatDockerMemoryLimit(memoryBytes),
        '--shm-size',
        String(policy.resources.shmBytes ?? DEFAULT_MANAGED_RUNTIME_SHM_BYTES),
        '--pids-limit',
        String(policy.resources.pidsLimit),
        // The network mode comes from the egress grant, never from the raw policy: a restricted
        // run must land on `--network none` with the gateway socket as its only way out.
        ...egress.networkArgs,
    ];
}
function buildStorageMountArgs(mounts: readonly DockerStorageMount[]): string[] {
    return mounts.flatMap((mount) => {
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(mount.backendRef)) {
            throw new Error(`Docker storage backend reference is invalid for storage ${mount.storageId}.`);
        }
        return [
            '--mount',
            `type=volume,source=${mount.backendRef},target=${mount.target}${mount.access === 'readOnly' ? ',readonly' : ''}`,
        ];
    });
}
function buildDockerRunArgs(
    dockerImage: string,
    homeMount: DockerHomeMount,
    plainEnv: Record<string, string>,
    envFile: DockerSecretEnvFile | null,
    containerName: string,
    bridgeHostDir: string | null | undefined,
    storageMounts: readonly DockerStorageMount[],
    policy: WorkerRuntimeConfig['policy'],
    mcplsEnabled: boolean,
    egress: AgentEgressGrant,
    artifactNonce: string,
): string[] {
    const normalizedHomeDir = homeMount.hostDir.trim();
    if (!normalizedHomeDir) {
        throw new Error('Docker runtime home directory is not configured');
    }
    const bridgeArgs: string[] = [];
    if (bridgeHostDir !== undefined && bridgeHostDir !== null) {
        const normalizedBridgeHostDir = bridgeHostDir.trim();
        if (!normalizedBridgeHostDir) {
            throw new Error('Docker runtime MCP bridge directory is not configured');
        }
        bridgeArgs.push('-v', `${normalizedBridgeHostDir}:${CONTAINER_MCP_BRIDGE_DIR}`);
    }
    return [
        'run',
        '--rm',
        '--name',
        containerName,
        '--label',
        `${CLI_RUN_DOCKER_LABEL}=${artifactNonce}`,
        ...buildDockerHardeningArgs(policy, mcplsEnabled, egress),
        '-v',
        `${normalizedHomeDir}:${homeMount.containerPath}`,
        ...bridgeArgs,
        ...egress.mountArgs,
        ...buildStorageMountArgs(storageMounts),
        ...buildDockerEnvArgs(plainEnv, envFile),
        dockerImage,
    ];
}
export function resolveDockerContext(
    runtime: WorkerRuntimeConfig,
    provider: DockerContext['provider'],
    context?: LlmRunContext,
    prompt?: string,
    sessionId?: string | null,
    mounts: readonly DockerStorageMount[] = [],
): DockerContext {
    const runId = resolveRunIdentifier(context);
    if (!runId) throw new Error('Docker runtime requires run scope id in LLM run context');
    const dockerImage = runtime.dockerImage?.trim() ?? '';
    if (!dockerImage) {
        throw new Error('Docker runtime image is not configured');
    }
    return resolveCliRuntimeContext({
        context,
        prompt,
        sessionId,
        runId,
        dockerImage,
        provider,
        mounts,
    });
}
export function isMutatingDockerRun(context?: LlmRunContext): boolean {
    return context?.runtimeMounts?.some((mount) => mount.access === 'readWrite') ?? false;
}
// A workflow contract bundle reaches the CLIs as `{$schema, $ref -> $defs, $defs}`,
// and neither end of that survives the trip. The CLIs validate the schema with a
// validator that has no 2020-12 meta-schema registered, and they forward it to the
// provider as a tool input schema, which must state its own `type` at the root.
// The dialect declaration is dropped and the referenced root definition is hoisted
// in its place; `$defs` stays so nested and recursive references keep resolving.
function serializeCliResponseSchema(schema: Readonly<Record<string, unknown>>): string {
    return JSON.stringify(normalizeCliResponseSchema(schema));
}

function normalizeCliResponseSchema(
    schema: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    return inlineCliRootRef(omitSchemaKeyword(schema, '$schema'));
}

function resolveCliResponseSchema(
    provider: DockerContext['provider'],
    context: DockerContext,
    responseContractSource: 'explicit' | 'generated-schema' | 'default-conversation' | 'default-worker',
): string | null {
    const schema = context.responseSchema
        ? normalizeCliResponseSchema(context.responseSchema)
        : responseContractSource !== 'explicit'
            ? JSON.parse(getResponseSchemaJson(context.responseSchemaType)) as Record<string, unknown>
            : null;
    if (schema === null) return null;
    if (provider === 'codex' && !isOpenAiStrictResponseSchemaSupported(schema)) {
        return null;
    }
    return serializeCliResponseSchema(schema);
}

function inlineCliRootRef(schema: Record<string, unknown>): Record<string, unknown> {
    const ref = schema.$ref;
    const defs = schema.$defs;
    if (typeof ref !== 'string' || !ref.startsWith('#/$defs/') || !isJsonObject(defs)) {
        return schema;
    }
    const pointer = ref.slice('#/$defs/'.length).replace(/~1/gu, '/').replace(/~0/gu, '~');
    const root = defs[pointer];
    return isJsonObject(root) ? {...root, ...omitSchemaKeyword(schema, '$ref')} : schema;
}

function omitSchemaKeyword(
    schema: Readonly<Record<string, unknown>>,
    keyword: string,
): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(schema).filter(([key]) => key !== keyword),
    );
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildStageBaseEnv(
    runtime: WorkerRuntimeConfig,
    context: DockerContext,
    egress: AgentEgressGrant,
): Record<string, string> {
    const env: Record<string, string> = {
        AGENT_RUNTIME_CWD: context.cwd,
        WORKDIR: context.cwd,
    };
    // A restricted grant owns the proxy variables outright. `NO_PROXY` must stay at loopback:
    // every other host in it would be an unreachable direct connection, not a bypass.
    if (egress.mode === 'restricted') {
        Object.assign(env, egress.env);
    } else if (runtime.proxyUrl) {
        env.HTTPS_PROXY = runtime.proxyUrl;
        env.HTTP_PROXY = runtime.proxyUrl;
        env.NO_PROXY = buildNoProxyList(runtime.noProxyHosts);
    }
    env.NPM_CONFIG_GLOBALCONFIG = process.env.NPM_CONFIG_GLOBALCONFIG ?? '/etc/npmrc';
    return env;
}
export function buildRunStageEnv(
    runtime: WorkerRuntimeConfig,
    provider: DockerContext['provider'],
    context: DockerContext,
    egress: AgentEgressGrant,
): Record<string, string> {
    const hasWorkspaceMounts = context.mounts.length > 0;
    const env = buildStageBaseEnv(runtime, context, egress);
    env.LLM_PROVIDER = provider;
    env.LLM_SESSION_MODE = context.sessionMode ?? (context.sessionId ? 'branch' : 'fresh');
    if (egress.mode === 'restricted' && provider === 'claude') {
        // Keeps the allow list down to the API endpoint instead of also carrying the CLI's
        // statsig/sentry hosts.
        env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    }
    if (context.prompt) {
        env.LLM_PROMPT = context.prompt;
    }
    const instructionBundle = resolveLlmInstructionBundle({
        systemPrompt: context.systemPrompt,
        runtime: {provider, mode: 'agent'},
        responseContract: context.responseContract,
        responseSchema: context.responseSchema,
        responseSchemaType: context.responseSchemaType,
    });
    if (instructionBundle.systemPrompt) {
        env.LLM_SYSTEM_PROMPT = instructionBundle.systemPrompt;
    }
    if (context.sessionId) {
        env.LLM_SESSION_ID = context.sessionId;
    }
    const cliResponseSchema = resolveCliResponseSchema(
        provider,
        context,
        instructionBundle.responseContractSource,
    );
    if (cliResponseSchema !== null) {
        env.LLM_RESPONSE_SCHEMA = cliResponseSchema;
    }
    env.LLM_RESPONSE_CONTRACT = instructionBundle.responseContract;
    applyAuthEnv(env, context);
    applyExternalMcpServerEnv(env, context.externalMcpServers);
    if (context.mcplsEnabled) {
        env.MCPLS_ENABLED = 'true';
        env.NODE_OPTIONS = MCPLS_NODE_OPTIONS;
    }
    if (provider === 'codex') {
        env.CODEX_HOME = CONTAINER_CODEX_HOME;
        if (context.model) env.CODEX_MODEL = context.model;
        if (context.reasoningEffort) env.CODEX_MODEL_REASONING_EFFORT = context.reasoningEffort;
    }
    if (provider === 'claude') {
        env.CLAUDE_HOME = CONTAINER_CLAUDE_HOME;
        if (context.model) env.CLAUDE_MODEL = context.model;
    }
    if (context.restrictNativeTools
        || (context.responseSchemaType === 'conversation' && !hasWorkspaceMounts)) {
        env.LLM_RESTRICT_NATIVE_TOOLS = '1';
    }
    if (runtime.mcpBridgeEnabled) {
        env.MCP_UNIX_SOCKET_PATH = CONTAINER_MCP_SOCKET_PATH;
        env.MCP_STDIO_BRIDGE_PATH = CONTAINER_MCP_STDIO_BRIDGE_PATH;
        env.CODEX_MCP_SERVER_NAME = CONTAINER_MCP_SERVER_NAME;
        if (provider === 'claude') {
            env.CLAUDE_MCP_CONFIG_PATH = `${CONTAINER_CLAUDE_HOME}/sprout-mcp.json`;
        }
    }
    if (provider === 'claude') {
        Object.assign(env, buildClaudeCliTimeoutEnv());
    }
    return env;
}
export function buildDockerEnv(
    runtime: WorkerRuntimeConfig,
    provider: DockerContext['provider'],
    context: DockerContext,
    egress: AgentEgressGrant = OPEN_EGRESS_GRANT,
): Record<string, string> {
    return buildRunStageEnv(runtime, provider, context, egress);
}
export async function startHostMcpBridge(
    runtime: WorkerRuntimeConfig,
    context: DockerContext,
    bridgeRunDirOverride?: string | null,
    workerCreds?: {uid: number; gid: number} | null,
): Promise<HostMcpBridge> {
    if (!context.mcpSocketHandler) {
        throw new Error('mcpSocketHandler in LlmRunContext is required when docker MCP bridge is enabled');
    }
    let bridgeRunDir: string;
    if (bridgeRunDirOverride) {
        // A caller-provided run directory keeps the worker socket path bound
        // to the exact inode used by the host bridge.
        bridgeRunDir = path.resolve(bridgeRunDirOverride);
        mkdirSync(bridgeRunDir, {recursive: true, mode: MCP_BRIDGE_DIR_MODE});
    } else {
        const bridgeRootDir = resolveBridgeRootDir(path.join(runtime.sessionsDir, MCP_BRIDGE_SUBDIR));
        bridgeRunDir = createBridgeRunDir(bridgeRootDir);
        mkdirSync(bridgeRunDir, {recursive: true, mode: MCP_BRIDGE_DIR_MODE});
    }
    const socketPath = path.join(bridgeRunDir, 'mcp.sock');
    safeRemovePath(socketPath);
    const mcpSocketHandler = context.mcpSocketHandler;
    const bridgeLogger = new Logger('HostMcpBridge');
    const activeSockets = new Set<Socket>();
    const bridgeServer = createNetServer((socket) => {
        const connId = randomUUID().slice(0, 8);
        activeSockets.add(socket);
        bridgeLogger.debug(`[${connId}] worker connected`);
        socket.once('close', () => {
            activeSockets.delete(socket);
        });
        socket.on('error', (err) => {
            const message = `[${connId}] socket error: ${toErrorMessage(err)}`;
            if (isPeerDisconnectError(err)) bridgeLogger.debug(message);
            else bridgeLogger.warn(message);
        });
        void mcpSocketHandler(socket).catch((error: unknown) => {
            bridgeLogger.warn(`[${connId}] handler threw: ${toErrorMessage(error)}`);
            if (!socket.destroyed) socket.destroy();
        });
    });
    bridgeServer.on('error', (err) => {
        bridgeLogger.warn(`bridge server error: ${toErrorMessage(err)}`);
    });
    let closePromise: Promise<void> | null = null;
    const closeBridge = (): Promise<void> => {
        closePromise ??= (async () => {
            for (const socket of activeSockets) {
                if (!socket.destroyed) socket.destroy();
            }
            try {
                await closeServerQuietly(bridgeServer);
            } finally {
                safeRemovePath(bridgeRunDir, true);
            }
        })();
        return closePromise;
    };
    try {
        await listenOnUnixSocket(bridgeServer, socketPath, 'Host MCP bridge');
        bridgeLogger.log(`started listening on ${socketPath}`);
        setBridgePermissions(bridgeRunDir, socketPath, workerCreds, {
            runDirOwner: bridgeRunDirOverride ? 'worker' : 'app',
        });
    } catch (error) {
        await closeBridge();
        throw new Error(`Failed to start host MCP bridge: ${toErrorMessage(error)}`);
    }
    return {
        hostDir: bridgeRunDir,
        close: closeBridge,
    };
}
