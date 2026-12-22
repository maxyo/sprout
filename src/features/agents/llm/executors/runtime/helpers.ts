import {randomUUID} from 'node:crypto';
import {chmodSync, chownSync, lstatSync, mkdirSync, readdirSync, rmSync} from 'node:fs';
import type * as net from 'node:net';
import path from 'node:path';
import type {LlmRunContext} from '../../contracts/executor.types';
import type {LlmProvider} from '../../contracts/provider';
import type {ResponseSchemaType} from '../../../../../shared/schemas/response-schema';
import type {WorkerRuntimeConfig} from '../../../../../shared/contracts/app.types';
import type {ResolvedExternalMcpServer} from '../../../../../shared/contracts/app.types';
import {toErrorMessage, wait} from '../../internal/errors';
import {expectAnthropicApiKey, expectOpenAiApiKey} from '../api/credentials';
import {
    MCP_BRIDGE_DIR_MODE,
    MCP_BRIDGE_CLOSE_GRACE_MS,
    MCP_BRIDGE_SOCKET_MODE,
    MCP_BRIDGE_TRAVERSABLE_DIR_MODE,
    UNIX_SOCKET_PATH_MAX_BYTES,
} from './constants';
import type {DockerContext, DockerStorageMount, FilesystemOwner, Invocation} from './types';
import {DEFAULT_MANAGED_RUNTIME_POLICY} from './runtime-policy';
import {AgentRuntimePathSchema} from '../../../../agent-configs/schemas/agent-config.schema';
import {createCliRunArtifactDirectory} from './cli-run-directory';
export function ensureHostDir(hostDir: string): void {
    const resolved = path.resolve(hostDir.trim());
    if (!resolved) return;
    mkdirSync(resolved, {recursive: true});
    chmodSync(resolved, 0o770);
}
export function chmodSafe(targetPath: string, mode: number): void {
    try {
        chmodSync(targetPath, mode);
    } catch (error) {
        void error;
    }
}
export function prepareWorkerWritableTree(root: string, owner: FilesystemOwner): void {
    const resolved = path.resolve(root);
    try {
        prepareWorkerWritablePath(resolved, owner);
    } catch (error) {
        throw new Error(`Failed to prepare Docker session artifact directory "${resolved}" for worker uid ${owner.uid}:${owner.gid}: ${toErrorMessage(error)}`);
    }
}
export function prepareCurrentProcessWritableTree(root: string): void {
    const owner = getCurrentFilesystemOwner();
    if (!owner) return;
    const resolved = path.resolve(root);
    try {
        prepareCurrentProcessWritablePath(resolved, owner);
    } catch (error) {
        throw new Error(`Failed to reclaim Docker session artifact directory "${resolved}" for app uid ${owner.uid}:${owner.gid}: ${toErrorMessage(error)}`);
    }
}
function prepareWorkerWritablePath(targetPath: string, owner: FilesystemOwner): void {
    const stat = lstatSync(targetPath);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
        chmodIfNeeded(targetPath, stat.mode, 0o700);
        for (const entry of readdirSync(targetPath, {withFileTypes: true})) {
            prepareWorkerWritablePath(path.join(targetPath, entry.name), owner);
        }
        chownIfNeeded(targetPath, stat.uid, stat.gid, owner);
        return;
    }
    if (stat.isFile()) {
        chmodIfNeeded(targetPath, stat.mode, 0o600);
    }
    chownIfNeeded(targetPath, stat.uid, stat.gid, owner);
}
function chmodIfNeeded(targetPath: string, currentMode: number, mode: number): void {
    if ((currentMode & 0o777) === mode) return;
    chmodSync(targetPath, mode);
}
function chownIfNeeded(targetPath: string, currentUid: number, currentGid: number, owner: FilesystemOwner): void {
    if (!shouldChownPath(currentUid, currentGid, owner)) return;
    chownSync(targetPath, owner.uid, owner.gid);
}
function prepareCurrentProcessWritablePath(targetPath: string, owner: FilesystemOwner): void {
    const stat = lstatSync(targetPath);
    if (stat.isSymbolicLink()) return;
    chownIfNeeded(targetPath, stat.uid, stat.gid, owner);
    if (stat.isDirectory()) {
        chmodIfNeeded(targetPath, stat.mode, 0o700);
        for (const entry of readdirSync(targetPath, {withFileTypes: true})) {
            prepareCurrentProcessWritablePath(path.join(targetPath, entry.name), owner);
        }
        return;
    }
    if (stat.isFile()) {
        chmodIfNeeded(targetPath, stat.mode, 0o600);
    }
}
function getCurrentFilesystemOwner(): FilesystemOwner | null {
    if (typeof process.getuid !== 'function' || typeof process.getgid !== 'function') return null;
    return {
        uid: process.getuid(),
        gid: process.getgid(),
    };
}
function shouldChownPath(currentUid: number, currentGid: number, owner: FilesystemOwner): boolean {
    if (currentUid !== owner.uid) return true;
    const processUid = typeof process.getuid === 'function' ? process.getuid() : null;
    return processUid === 0 && currentGid !== owner.gid;
}
export function safeRemovePath(targetPath: string, recursive = false): void {
    try {
        rmSync(targetPath, {force: true, recursive});
    } catch (error) {
        void error;
    }
}
export function resolveBridgeRootDir(socketDir: string): string {
    const normalized = socketDir.trim();
    if (!normalized) {
        throw new Error('Docker runtime MCP bridge socket directory is not configured');
    }
    const resolved = path.resolve(normalized);
    mkdirSync(resolved, {recursive: true, mode: 0o711});
    chmodSafe(resolved, 0o711);
    return resolved;
}
export function createBridgeRunDir(bridgeRootDir: string): string {
    const runToken = randomUUID().replace(/-/g, '').slice(0, 16);
    const bridgeRunDir = path.resolve(bridgeRootDir, runToken);
    if (!bridgeRunDir.startsWith(`${bridgeRootDir}${path.sep}`)) {
        throw new Error('Resolved MCP bridge directory escaped the configured bridge root');
    }
    return bridgeRunDir;
}
export function setBridgePermissions(
    bridgeRunDir: string,
    socketPath: string,
    workerCreds?: {uid: number; gid: number} | null,
    options?: {runDirOwner?: 'worker' | 'app'},
): void {
    const runDirOwner = options?.runDirOwner ?? 'worker';
    chmodSafe(bridgeRunDir, runDirOwner === 'worker' ? MCP_BRIDGE_DIR_MODE : MCP_BRIDGE_TRAVERSABLE_DIR_MODE);
    chmodSafe(socketPath, MCP_BRIDGE_SOCKET_MODE);
    if (workerCreds) {
        ensurePathOwnedByWorker(socketPath, workerCreds);
        if (runDirOwner === 'worker') {
            ensurePathOwnedByWorker(bridgeRunDir, workerCreds);
        }
    }
}
function ensurePathOwnedByWorker(targetPath: string, workerCreds: {uid: number; gid: number}): void {
    const current = lstatSync(targetPath);
    if (current.uid === workerCreds.uid) return;
    try {
        chownSync(targetPath, workerCreds.uid, workerCreds.gid);
    } catch {
    }
    const updated = lstatSync(targetPath);
    if (updated.uid !== workerCreds.uid) {
        throw new Error(`Failed to assign MCP bridge path "${targetPath}" to worker uid ${workerCreds.uid}:${workerCreds.gid}; current owner is ${updated.uid}:${updated.gid}`);
    }
}
export function assertUnixSocketPathWithinLimit(
    socketPath: string,
    purpose: string,
): void {
    const byteLength = Buffer.byteLength(socketPath, 'utf8');
    if (byteLength <= UNIX_SOCKET_PATH_MAX_BYTES) return;
    throw new Error(
        `${purpose} Unix socket path uses ${String(byteLength)} bytes, exceeding the Linux sockaddr_un limit of `
        + `${String(UNIX_SOCKET_PATH_MAX_BYTES)} bytes; shorten llm.runtimeSessionsDir`,
    );
}
export function listenOnUnixSocket(
    server: net.Server,
    socketPath: string,
    purpose = 'Managed runtime',
): Promise<void> {
    return new Promise((resolve, reject) => {
        assertUnixSocketPathWithinLimit(socketPath, purpose);
        const onError = (error: Error) => {
            server.off('listening', onListening);
            reject(error);
        };
        const onListening = () => {
            server.off('error', onError);
            resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(socketPath);
    });
}
export function closeServerQuietly(
    server: net.Server,
    timeoutMs = MCP_BRIDGE_CLOSE_GRACE_MS,
): Promise<void> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutHandle);
            resolve();
        };
        const timeoutHandle = setTimeout(finish, Math.max(0, timeoutMs));
        try {
            server.close(finish);
        } catch (error) {
            void error;
            finish();
        }
    });
}
export function normalizeOptionalString(value?: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}
export function resolveRunIdentifier(context?: LlmRunContext): string | null {
    const scopeId = normalizeOptionalString(context?.scopeId);
    if (scopeId) return scopeId;
    const issueKey = normalizeOptionalString(context?.issueKey);
    if (!issueKey) return null;
    return `jira:${issueKey}`;
}
export function buildNoProxyList(extraHosts: readonly string[] = []): string {
    const hosts = new Set(['localhost', '127.0.0.1']);
    for (const host of extraHosts) {
        const value = host.trim();
        if (value) hosts.add(value);
    }
    return [...hosts].join(',');
}
const CONVERSATION_SCOPE_SOURCES = new Set(['slack', 'telegram', 'schedule']);
export function resolveResponseSchemaType(context?: Pick<LlmRunContext, 'scopeSource'>): ResponseSchemaType {
    return context?.scopeSource && CONVERSATION_SCOPE_SOURCES.has(context.scopeSource) ? 'conversation' : 'worker';
}
export function createEphemeralSessionHostDir(
    runtime: WorkerRuntimeConfig,
    _context: DockerContext,
    providerName: 'codex' | 'claude',
    subdir: string,
): {hostDir: string; cleanupRoot: string; artifactNonce: string} {
    return createCliRunArtifactDirectory(runtime.sessionsDir, providerName, subdir);
}
export function resolveCliRuntimeContext(options: {
    context?: LlmRunContext;
    prompt?: string;
    sessionId?: string | null;
    runId: string;
    dockerImage: string;
    provider: LlmProvider;
    mounts?: readonly DockerStorageMount[];
}): DockerContext {
    const {context, prompt, sessionId, runId, dockerImage, provider} = options;
    const agentName = normalizeOptionalString(context?.agent) ?? 'worker';
    return {
        provider,
        runId,
        issueKey: normalizeOptionalString(context?.issueKey),
        dockerImage,
        agentName,
        cwd: AgentRuntimePathSchema.parse(context?.runtimeCwd ?? '/workspace'),
        mcplsEnabled: context?.runtimeMcplsEnabled === true,
        mounts: [...(options.mounts ?? [])],
        accessToken: normalizeOptionalString(context?.accessToken),
        prompt: normalizeOptionalString(prompt),
        systemPrompt: normalizeOptionalString(context?.systemPrompt),
        model: normalizeOptionalString(context?.model),
        reasoningEffort: normalizeOptionalString(context?.reasoningEffort),
        sessionId: normalizeOptionalString(sessionId),
        sessionMode: sessionId ? 'branch' : 'fresh',
        responseSchemaType: resolveResponseSchemaType(context),
        responseSchema: context?.responseSchema ?? null,
        responseContract: normalizeOptionalString(context?.responseContract),
        restrictNativeTools: context?.restrictNativeTools === true,
        mcpToolNames: context?.mcpToolNames ?? null,
        externalMcpServers: context?.externalMcpServers ?? [],
        slackChannelId: normalizeOptionalString(context?.slackChannelId),
        slackThreadTs: normalizeOptionalString(context?.slackThreadTs),
        slackUserId: normalizeOptionalString(context?.slackUserId),
        slackTeamId: normalizeOptionalString(context?.slackTeamId),
        parentRunId: typeof context?.parentRunId === 'number' ? context.parentRunId : null,
        mcpSocketHandler: context?.mcpSocketHandler ?? null,
    };
}
export function getDefaultRuntime(): WorkerRuntimeConfig {
    return {
        proxyUrl: '',
        sessionsDir: path.resolve('data', 'sessions'),
        mcpBridgeEnabled: true,
        mcpToolNames: ['developer', 'run_manager_agent'],
        noProxyHosts: [],
        mcpServers: [],
        policy: DEFAULT_MANAGED_RUNTIME_POLICY,
    };
}
export function buildClaudeCliTimeoutEnv(): Record<string, string> {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const HOUR_MS = 60 * 60 * 1000;
    return {
        MCP_TOOL_TIMEOUT: String(DAY_MS),
        MCP_TIMEOUT: String(DAY_MS),
        API_TIMEOUT_MS: String(HOUR_MS),
        BASH_DEFAULT_TIMEOUT_MS: String(30 * 60 * 1000),
        BASH_MAX_TIMEOUT_MS: String(HOUR_MS),
        CLAUDE_CODE_GLOB_TIMEOUT_SECONDS: '120',
        CLAUDE_STREAM_IDLE_TIMEOUT_MS: String(HOUR_MS),
    };
}
export async function cleanupInvocation(invocation: Invocation): Promise<Error | null> {
    if (!invocation.cleanup) return null;
    try {
        await invocation.cleanup();
        return null;
    } catch (error) {
        return new Error(`Invocation cleanup failed: ${toErrorMessage(error)}`);
    }
}
export function applyAuthEnv(env: Record<string, string>, context: DockerContext): void {
    const apiKey = context.accessToken;
    if (!apiKey) return;
    if (context.provider === 'claude') {
        expectAnthropicApiKey(apiKey);
        env.ANTHROPIC_API_KEY = apiKey;
        return;
    }
    expectOpenAiApiKey(apiKey);
    env.OPENAI_API_KEY = apiKey;
}
export function applyExternalMcpServerEnv(env: Record<string, string>, servers: readonly ResolvedExternalMcpServer[]): void {
    if (servers.length === 0) return;
    const config = servers.map((server) => {
        const resolved: Record<string, string> = {
            name: server.name,
            url: server.url,
            transport: server.transport,
        };
        if (server.bearerToken) {
            const envVar = server.bearerTokenEnvVar ?? externalMcpTokenEnvVar(server.name);
            resolved.bearerTokenEnvVar = envVar;
            env[envVar] = server.bearerToken;
        } else if (server.bearerTokenEnvVar) {
            resolved.bearerTokenEnvVar = server.bearerTokenEnvVar;
        }
        return resolved;
    });
    env.EXTERNAL_MCP_SERVERS_JSON = JSON.stringify(config);
}
export function isExternalMcpSecretEnvKey(key: string): boolean {
    return key.startsWith('MCP_OAUTH_TOKEN_');
}
function externalMcpTokenEnvVar(serverName: string): string {
    const suffix = serverName.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();
    return `MCP_OAUTH_TOKEN_${suffix}`;
}
export {toErrorMessage, wait};
