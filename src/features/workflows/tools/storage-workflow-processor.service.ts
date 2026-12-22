import {IntegrationInvocationService} from '../../integrations/audit/integration-invocation.service';
import {readCredentialInvocationEvidence, integrationInvocationContext, type CredentialInvocationEvidence} from '../../integrations/audit/integration-invocation-context';
import {randomUUID} from 'node:crypto';
import {
    readFileSync,
} from 'node:fs';
import {
    chmod,
    mkdtemp,
    rm,
    writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Injectable, Optional} from '@nestjs/common';
import {
    StorageProjectCheckReportSchema,
    StorageWorkspaceDiffSchema,
    type SproutRepositoryAuthResult,
    type StorageProjectCheck,
    type StorageProjectCheckReport,
    type StorageWorkspaceDiff,
} from '@sprout/sdk';
import {z} from 'zod';

import {AppConfig} from '../../../platform/config/app.config';
import {
    STORAGE_NPM_CACHE_TARGET,
    STORAGE_NPM_CACHE_VOLUME_PATTERN,
} from '../../storages/storage.config';
import {
    ProcessRunnerService,
    type SpawnedProcess,
} from '../../../platform/process-runner/process-runner.service';
import {
    WorkspaceInspectionSchema,
    type WorkspaceInspection,
} from '../../agents/llm/executors/runtime/workspace-inspection';

const STORAGE_PROCESSOR_ENTRYPOINT = '/usr/local/bin/storage-processor-entrypoint.sh';
const STORAGE_PROCESSOR_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;
const STORAGE_PROCESSOR_TIMEOUT_MS = 30 * 60 * 1000;
const STORAGE_PROCESSOR_CLEANUP_TIMEOUT_MS = 30 * 1000;

const CheckoutProcessorOutputSchema = z.object({
    branch: z.string().min(1),
    baseBranch: z.string().min(1),
    baseSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
    headSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
}).strict();

const InstallNpmProcessorOutputSchema = z.object({
    command: z.enum(['ci', 'install', 'skipped']),
    lockfile: z.enum(['package-lock.json', 'npm-shrinkwrap.json']).nullable(),
    inputDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();

const InspectNpmProcessorOutputSchema = InstallNpmProcessorOutputSchema.extend({
    installed: z.boolean(),
}).strict();

const CommitAndPushProcessorOutputSchema = z.object({
    branch: z.string().min(1),
    committed: z.boolean(),
    pushed: z.boolean(),
    commitSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
}).strict();

const InspectRemoteHeadProcessorOutputSchema = z.object({
    headSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).nullable(),
}).strict();

const WorkspaceRevisionProcessorOutputSchema = z.object({
    workspaceRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    errors: z.array(z.string().min(1).max(384)).max(4),
}).strict();

export type StorageGitCredentials = SproutRepositoryAuthResult;

export type StorageCheckoutProcessorInput = {
    backendRef: string;
    path: string;
    repositoryUrl: string;
    branch: string;
    baseBranch: string;
    expectedBaseSha?: string;
    expectedHeadSha?: string;
    git?: StorageGitCredentials;
    signal?: AbortSignal;
};

export type StorageCommitAndPushProcessorInput = {
    backendRef: string;
    path: string;
    repositoryUrl: string;
    message: string;
    expectedHeadSha: string;
    branch?: string;
    authorName?: string;
    authorEmail?: string;
    git: StorageGitCredentials;
    signal?: AbortSignal;
};

@Injectable()
export class StorageWorkflowProcessorService {
    constructor(
        private readonly config: AppConfig,
        private readonly processRunner: ProcessRunnerService,
        @Optional() private readonly invocationHistory?: IntegrationInvocationService,
    ) {}

    async checkout(input: StorageCheckoutProcessorInput): Promise<z.infer<typeof CheckoutProcessorOutputSchema>> {
        const stdout = await this.runProcessor({
            operation: 'checkout',
            evidence: readCredentialInvocationEvidence(input.git),
            backendRef: input.backendRef,
            access: 'readWrite',
            network: 'configured',
            signal: input.signal,
            env: {
                STORAGE_PATH: input.path,
                GIT_REPOSITORY_URL: input.repositoryUrl,
                GIT_BRANCH: input.branch,
                GIT_BASE_BRANCH: input.baseBranch,
                GIT_ALLOWED_HTTPS_ORIGIN: repositoryCredentialOrigin(input.repositoryUrl),
                ...(input.expectedBaseSha ? {GIT_EXPECTED_BASE_SHA: input.expectedBaseSha} : {}),
                ...(input.expectedHeadSha ? {GIT_EXPECTED_HEAD_SHA: input.expectedHeadSha} : {}),
                ...(input.git ? {
                    GIT_TOKEN: input.git.password,
                    GIT_AUTH_USER: input.git.username,
                } : {}),
                ...this.proxyEnv(),
            },
        });
        return parseProcessorJson(CheckoutProcessorOutputSchema, stdout, 'checkout');
    }

    async installNpmDependencies(input: {
        backendRef: string;
        path: string;
        useCache?: boolean;
        signal?: AbortSignal;
    }): Promise<z.infer<typeof InstallNpmProcessorOutputSchema>> {
        const npmrc = this.readTrustedNpmrc();
        const cacheVolume = input.useCache === false ? '' : this.config.storagesNpmCacheVolume.trim();
        const stdout = await this.runProcessor({
            operation: 'install_npm_dependencies',
            backendRef: input.backendRef,
            access: 'readWrite',
            network: 'configured',
            signal: input.signal,
            npmCacheVolume: cacheVolume || undefined,
            env: {
                STORAGE_PATH: input.path,
                NPM_CONFIG_IGNORE_SCRIPTS: 'true',
                ...(cacheVolume ? {NPM_CONFIG_CACHE: STORAGE_NPM_CACHE_TARGET} : {}),
                ...(npmrc ? {WORKER_NPMRC: npmrc} : {}),
                ...this.proxyEnv(),
            },
        });
        return parseProcessorJson(InstallNpmProcessorOutputSchema, stdout, 'npm dependency installation');
    }

    async inspectNpmDependencies(input: {
        backendRef: string;
        path: string;
        signal?: AbortSignal;
    }): Promise<z.infer<typeof InspectNpmProcessorOutputSchema>> {
        const stdout = await this.runProcessor({
            operation: 'inspect_npm_dependencies',
            backendRef: input.backendRef,
            access: 'readOnly',
            network: 'none',
            signal: input.signal,
            env: {
                STORAGE_PATH: input.path,
            },
        });
        return parseProcessorJson(InspectNpmProcessorOutputSchema, stdout, 'npm dependency inspection');
    }

    async commitAndPushRepository(
        input: StorageCommitAndPushProcessorInput,
    ): Promise<z.infer<typeof CommitAndPushProcessorOutputSchema>> {
        const stdout = await this.runProcessor({
            operation: 'commit_and_push',
            evidence: readCredentialInvocationEvidence(input.git),
            backendRef: input.backendRef,
            access: 'readWrite',
            network: 'configured',
            signal: input.signal,
            env: {
                STORAGE_PATH: input.path,
                GIT_REPOSITORY_URL: input.repositoryUrl,
                GIT_COMMIT_MESSAGE: input.message,
                GIT_EXPECTED_HEAD_SHA: input.expectedHeadSha,
                GIT_TOKEN: input.git.password,
                GIT_AUTH_USER: input.git.username,
                GIT_ALLOWED_HTTPS_ORIGIN: repositoryCredentialOrigin(input.repositoryUrl),
                ...(input.branch ? {GIT_BRANCH: input.branch} : {}),
                ...((input.git.commitIdentity?.name ?? input.authorName)
                    ? {GIT_AUTHOR_NAME: input.git.commitIdentity?.name ?? input.authorName} : {}),
                ...((input.git.commitIdentity?.email ?? input.authorEmail)
                    ? {GIT_AUTHOR_EMAIL: input.git.commitIdentity?.email ?? input.authorEmail} : {}),
                ...this.proxyEnv(),
            },
        });
        return parseProcessorJson(CommitAndPushProcessorOutputSchema, stdout, 'repository commit/push');
    }

    async inspectRemoteHead(input: {
        backendRef: string;
        path: string;
        repositoryUrl: string;
        branch: string;
        git: StorageGitCredentials;
        signal?: AbortSignal;
    }): Promise<z.infer<typeof InspectRemoteHeadProcessorOutputSchema>> {
        const stdout = await this.runProcessor({
            operation: 'inspect_remote_head',
            evidence: readCredentialInvocationEvidence(input.git),
            backendRef: input.backendRef,
            access: 'readOnly',
            network: 'configured',
            signal: input.signal,
            env: {
                STORAGE_PATH: input.path,
                GIT_REPOSITORY_URL: input.repositoryUrl,
                GIT_BRANCH: input.branch,
                GIT_TOKEN: input.git.password,
                GIT_AUTH_USER: input.git.username,
                GIT_ALLOWED_HTTPS_ORIGIN: repositoryCredentialOrigin(input.repositoryUrl),
                ...this.proxyEnv(),
            },
        });
        return parseProcessorJson(InspectRemoteHeadProcessorOutputSchema, stdout, 'remote repository inspection');
    }

    async inspectWorkspace(input: {
        backendRef: string;
        path: string;
        baseBranch?: string;
        signal?: AbortSignal;
    }): Promise<WorkspaceInspection> {
        const stdout = await this.runProcessor({
            operation: 'inspect_workspace',
            backendRef: input.backendRef,
            access: 'readOnly',
            network: 'none',
            signal: input.signal,
            env: {
                STORAGE_PATH: input.path,
                ...(input.baseBranch ? {GIT_BASE_BRANCH: input.baseBranch} : {}),
            },
        });
        return parseProcessorJson(WorkspaceInspectionSchema, stdout, 'workspace inspection');
    }

    async readWorkspaceDiff(input: {
        backendRef: string;
        path: string;
        maxFiles?: number;
        maxFilePatchBytes?: number;
        maxTotalPatchBytes?: number;
        paths?: readonly string[];
        signal?: AbortSignal;
    }): Promise<StorageWorkspaceDiff> {
        const stdout = await this.runProcessor({
            operation: 'read_workspace_diff',
            backendRef: input.backendRef,
            access: 'readOnly',
            network: 'none',
            signal: input.signal,
            env: {
                STORAGE_PATH: input.path,
                ...(input.maxFiles === undefined
                    ? {}
                    : {DIFF_MAX_FILES: String(input.maxFiles)}),
                ...(input.maxFilePatchBytes === undefined
                    ? {}
                    : {DIFF_MAX_FILE_PATCH_BYTES: String(input.maxFilePatchBytes)}),
                ...(input.maxTotalPatchBytes === undefined
                    ? {}
                    : {DIFF_MAX_TOTAL_PATCH_BYTES: String(input.maxTotalPatchBytes)}),
                ...(input.paths === undefined || input.paths.length === 0
                    ? {}
                    : {DIFF_PATHS_JSON: JSON.stringify(input.paths)}),
            },
        });
        return parseProcessorJson(StorageWorkspaceDiffSchema, stdout, 'workspace diff');
    }

    async inspectWorkspaceRevision(input: {
        backendRef: string;
        path: string;
        signal?: AbortSignal;
    }): Promise<string> {
        const stdout = await this.runProcessor({
            operation: 'inspect_workspace_revision',
            backendRef: input.backendRef,
            access: 'readOnly',
            network: 'none',
            signal: input.signal,
            env: {
                STORAGE_PATH: input.path,
            },
        });
        const result = parseProcessorJson(
            WorkspaceRevisionProcessorOutputSchema,
            stdout,
            'workspace revision',
        );
        if (result.errors.length > 0) {
            throw new StorageWorkflowProcessorError(
                'workspace_revision_failed',
                `Storage workspace revision failed: ${result.errors.join('; ')}`,
            );
        }
        return result.workspaceRevision;
    }

    async runProjectCheck(input: {
        backendRef: string;
        path: string;
        checks: readonly StorageProjectCheck[];
        timeoutMs?: number;
        maxOutputBytes?: number;
        signal?: AbortSignal;
    }): Promise<StorageProjectCheckReport> {
        const stdout = await this.runProcessor({
            operation: 'run_project_check',
            backendRef: input.backendRef,
            access: 'readOnly',
            network: 'none',
            signal: input.signal,
            env: {
                STORAGE_PATH: input.path,
                PROJECT_CHECKS: [...input.checks].join(' '),
                ...(input.timeoutMs === undefined
                    ? {}
                    : {PROJECT_CHECK_TIMEOUT_MS: String(input.timeoutMs)}),
                ...(input.maxOutputBytes === undefined
                    ? {}
                    : {PROJECT_CHECK_OUTPUT_BYTES: String(input.maxOutputBytes)}),
            },
        });
        return parseProcessorJson(
            StorageProjectCheckReportSchema,
            stdout,
            'project check report',
        );
    }

    private async runProcessor(input: {
        operation:
            | 'checkout'
            | 'install_npm_dependencies'
            | 'inspect_npm_dependencies'
            | 'commit_and_push'
            | 'inspect_remote_head'
            | 'inspect_workspace'
            | 'inspect_workspace_revision'
            | 'read_workspace_diff'
            | 'run_project_check';
        backendRef: string;
        access: 'readOnly' | 'readWrite';
        network: 'configured' | 'none';
        env: Readonly<Record<string, string>>;
        npmCacheVolume?: string;
        signal?: AbortSignal;
        evidence?: CredentialInvocationEvidence;
    }): Promise<string> {
        const image = this.config.llmRuntimeDockerImage?.trim();
        if (!image) throw new Error('Storage processing requires llm.runtimeDockerImage.');
        const policy = this.config.llmRuntimePolicy;
        const containerName = `sprout-storage-${input.operation.replace(/_/g, '-')}-${randomUUID().slice(0, 12)}`;
        const envFileContents = serializeProcessorEnv({
            STORAGE_PROCESSOR_OPERATION: input.operation,
            ...input.env,
        });
        const isolatedCheck = input.operation === 'run_project_check';
        const mount = [
            'type=volume',
            `source=${input.backendRef}`,
            isolatedCheck ? 'target=/source-workspace' : 'target=/workspace',
            ...(input.access === 'readOnly' ? ['readonly'] : []),
        ].join(',');
        const npmCacheVolume = input.npmCacheVolume?.trim() ?? '';
        if (npmCacheVolume && !STORAGE_NPM_CACHE_VOLUME_PATTERN.test(npmCacheVolume)) {
            throw new Error('storages.npmCacheVolume must be a valid Docker volume name.');
        }
        const npmCacheMount = npmCacheVolume
            ? [
                '--mount',
                [
                    'type=volume',
                    `source=${npmCacheVolume}`,
                    `target=${STORAGE_NPM_CACHE_TARGET}`,
                ].join(','),
            ]
            : [];
        const envFile = await createProcessorEnvFile(envFileContents);
        try {
            const execute = async () => {
                const result = await this.runDocker([
                'run',
                '--rm',
                '--name',
                containerName,
                '--cap-drop=ALL',
                '--security-opt=no-new-privileges',
                '--memory',
                String(policy.resources.memoryBytes),
                '--pids-limit',
                String(policy.resources.pidsLimit),
                '--network',
                input.network === 'none' ? 'none' : this.config.storagesProcessorNetworkMode,
                '--mount',
                mount,
                ...npmCacheMount,
                '--env-file',
                envFile.path,
                '--entrypoint',
                isolatedCheck ? '/bin/bash' : STORAGE_PROCESSOR_ENTRYPOINT,
                image,
                ...(isolatedCheck ? ['-c', `cp -a /source-workspace/. /workspace/ && exec ${STORAGE_PROCESSOR_ENTRYPOINT}`] : []),
            ], containerName, input.signal);
            if (input.signal?.aborted) {
                if (input.signal.reason instanceof Error) throw input.signal.reason;
                throw new Error(abortMessage(input.signal));
            }
            if (result.code !== 0) {
                throw new Error(formatProcessorFailure(input.operation, result));
            }
                return result.stdout.trim();
            };
            if (!this.invocationHistory) return await execute();
            return await this.invocationHistory.invoke({operation: `storage.${input.operation}`, source: 'storage',
                attribution: {...input.evidence?.attribution, ...integrationInvocationContext.get()},
                connections: input.evidence?.connections ?? [], mutating: input.access === 'readWrite'}, execute);
        } finally {
            await envFile.remove();
        }
    }

    private runDocker(
        args: string[],
        containerName: string,
        signal: AbortSignal | undefined,
    ): Promise<DockerProcessResult> {
        return new Promise<DockerProcessResult>((resolve) => {
            if (signal?.aborted) {
                resolve({
                    code: null,
                    signal: 'SIGTERM',
                    stdout: '',
                    stderr: abortMessage(signal),
                });
                return;
            }
            let child: SpawnedProcess;
            try {
                child = this.processRunner.spawn('docker', args, {
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
            } catch (error) {
                resolve({
                    code: null,
                    signal: null,
                    stdout: '',
                    stderr: errorMessage(error),
                });
                return;
            }

            let stdout = '';
            let stderr = '';
            let outputExceeded = false;
            let abortReason: string | null = null;
            let settled = false;
            let cleanupPromise: Promise<void> | null = null;

            const append = (current: string, chunk: unknown): string => {
                const buffer = Buffer.from(String(chunk));
                const currentBytes = Buffer.byteLength(current, 'utf8');
                const remaining = STORAGE_PROCESSOR_OUTPUT_LIMIT_BYTES - currentBytes;
                if (remaining <= 0 || buffer.byteLength > remaining) {
                    outputExceeded = true;
                    child.kill('SIGKILL');
                    cleanupPromise ??= this.removeContainer(containerName);
                    return remaining <= 0 ? current : current + buffer.subarray(0, remaining).toString('utf8');
                }
                return current + buffer.toString('utf8');
            };
            child.stdout?.on('data', (chunk: unknown) => {
                stdout = append(stdout, chunk);
            });
            child.stderr?.on('data', (chunk: unknown) => {
                stderr = append(stderr, chunk);
            });

            const timeout = setTimeout(() => {
                abortReason = 'Storage processor timed out.';
                child.kill('SIGKILL');
                cleanupPromise ??= this.removeContainer(containerName);
            }, STORAGE_PROCESSOR_TIMEOUT_MS);
            timeout.unref();

            const onAbort = (): void => {
                abortReason = abortMessage(signal);
                child.kill('SIGKILL');
                cleanupPromise ??= this.removeContainer(containerName);
            };
            signal?.addEventListener('abort', onAbort, {once: true});

            const finish = async (result: DockerProcessResult): Promise<void> => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                signal?.removeEventListener('abort', onAbort);
                await cleanupPromise;
                resolve({
                    ...result,
                    stderr: [
                        result.stderr,
                        outputExceeded ? 'Storage processor output exceeded its size limit.' : '',
                        abortReason ?? '',
                    ].filter(Boolean).join('\n'),
                });
            };
            child.on('error', (error) => {
                void finish({code: null, signal: null, stdout, stderr: `${stderr}\n${error.message}`});
            });
            child.on('close', (code, processSignal) => {
                void finish({code, signal: processSignal, stdout, stderr});
            });
        });
    }

    private removeContainer(containerName: string): Promise<void> {
        return new Promise<void>((resolve) => {
            let child: SpawnedProcess;
            try {
                child = this.processRunner.spawn('docker', ['rm', '-f', containerName], {
                    stdio: 'ignore',
                });
            } catch {
                resolve();
                return;
            }
            let settled = false;
            const finish = (): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                resolve();
            };
            const timeout = setTimeout(() => {
                child.kill('SIGKILL');
                finish();
            }, STORAGE_PROCESSOR_CLEANUP_TIMEOUT_MS);
            timeout.unref();
            child.on('error', finish);
            child.on('close', finish);
        });
    }

    private proxyEnv(): Record<string, string> {
        const proxy = this.config.proxyUrl.trim();
        if (!proxy) return {};
        const noProxy = new Set(this.config.llmRuntimeNoProxyHosts.map((host) => host.trim()).filter(Boolean));
        return {
            HTTPS_PROXY: proxy,
            HTTP_PROXY: proxy,
            NO_PROXY: [...noProxy].join(','),
        };
    }

    private readTrustedNpmrc(): string {
        const configuredPath = this.config.llmRuntimeNpmrcPath.trim();
        if (!configuredPath) return '';
        let content: string;
        try {
            content = readFileSync(path.resolve(configuredPath), 'utf8');
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'ENOENT') return '';
            throw new Error(`Failed to read configured npmrc: ${errorMessage(error)}`);
        }
        const from = this.config.llmRuntimeNpmRegistryRewriteFrom.trim();
        const to = this.config.llmRuntimeNpmRegistryRewriteTo.trim();
        return from && to ? rewriteConfiguredRegistry(content, from, to) : content;
    }
}

export type StorageWorkflowProcessorErrorCode = 'workspace_revision_failed';

export class StorageWorkflowProcessorError extends Error {
    constructor(
        readonly code: StorageWorkflowProcessorErrorCode,
        message: string,
    ) {
        super(message);
        this.name = 'StorageWorkflowProcessorError';
    }
}

type DockerProcessResult = {
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
};

type ProcessorEnvFile = {
    path: string;
    remove(): Promise<void>;
};

async function createProcessorEnvFile(contents: string): Promise<ProcessorEnvFile> {
    const directory = await mkdtemp(path.join(tmpdir(), 'sprout-storage-env-'));
    try {
        await chmod(directory, 0o700);
        const envFilePath = path.join(directory, 'env');
        await writeFile(envFilePath, contents, {
            encoding: 'utf8',
            flag: 'wx',
            mode: 0o600,
        });
        await chmod(envFilePath, 0o600);
        return {
            path: envFilePath,
            remove: () => rm(directory, {recursive: true, force: true}),
        };
    } catch (error) {
        await rm(directory, {recursive: true, force: true});
        throw error;
    }
}

function serializeProcessorEnv(env: Readonly<Record<string, string>>): string {
    const keys = Object.keys(env).sort();
    const lines = keys.map((key) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            throw new Error(`Invalid storage processor environment key "${key}".`);
        }
        return `${key}__BASE64=${Buffer.from(env[key] ?? '', 'utf8').toString('base64')}`;
    });
    lines.push(`SPROUT_STORAGE_BASE64_ENV_KEYS=${keys.join(',')}`);
    return `${lines.join('\n')}\n`;
}

function parseProcessorJson<T>(
    schema: z.ZodType<T>,
    stdout: string,
    operation: string,
): T {
    let value: unknown;
    try {
        value = JSON.parse(stdout) as unknown;
    } catch {
        throw new Error(`Storage ${operation} processor returned invalid JSON.`);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
        throw new Error(`Storage ${operation} processor returned an invalid result: ${parsed.error.message}`);
    }
    return parsed.data;
}

function formatProcessorFailure(operation: string, result: DockerProcessResult): string {
    const status = result.code === null
        ? `signal ${result.signal ?? 'unknown'}`
        : `exit code ${result.code}`;
    const detail = (result.stderr.trim() || result.stdout.trim() || 'no process output').slice(-4_000);
    return `Storage ${operation} processor failed with ${status}: ${detail}`;
}

function abortMessage(signal: AbortSignal | undefined): string {
    if (!signal) return 'Storage processor was aborted.';
    return signal.reason instanceof Error
        ? signal.reason.message
        : typeof signal.reason === 'string' && signal.reason
            ? signal.reason
            : 'Storage processor was aborted.';
}

function rewriteConfiguredRegistry(content: string, from: string, to: string): string {
    const normalizedFrom = from.endsWith('/') ? from.slice(0, -1) : from;
    const normalizedTo = to.endsWith('/') ? to.slice(0, -1) : to;
    return content
        .split(`${normalizedFrom}/`).join(`${normalizedTo}/`)
        .split(normalizedFrom).join(normalizedTo);
}

function repositoryCredentialOrigin(baseUrl: string): string {
    if (!baseUrl.trim()) return '';
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('Configured Git repository URL must use HTTP or HTTPS.');
    }
    return parsed.origin;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
