import {Logger} from '@nestjs/common';
import {publishCliProcessDiagnostic} from '../../../../../platform/diagnostics/agent-runtime-diagnostics';
import {randomUUID} from 'node:crypto';
import type {LlmExecutor, LlmRunContext, LlmRunResult} from '../../contracts/executor.types';
import type {WorkerRuntimeConfig} from '../../../../../shared/contracts/app.types';
import type {ProcessRunnerService, SpawnedProcess} from '../../../../../platform/process-runner/process-runner.service';
import {toErrorMessage, wait} from '../../internal/errors';
import {
    StaleSessionError,
    StructuredOutputRetryExhaustedError,
    isStaleSessionMessage,
    throwIfAborted,
    toRunAbortedError,
} from '../../contracts/executor.errors';
import {MAX_PROCESS_OUTPUT_BYTES, PROCESS_REAP_GRACE_MS} from '../runtime/constants';
import {
    cleanupInvocation,
    normalizeOptionalString,
    prepareCurrentProcessWritableTree,
    prepareWorkerWritableTree,
} from '../runtime/helpers';
import {releaseCliRunDirectoryQuietly} from '../runtime/cli-run-directory';
import {
    enforceManagedRuntimePolicy,
    resolveManagedRuntimeMemoryBytes,
    resolveManagedRuntimeNetwork,
} from '../runtime/runtime-policy';
import type {AgentEgressBackend} from '../runtime/egress/egress-backend';
import type {AgentEgressRegistry} from '../runtime/egress/agent-egress.registry';
import {AgentEgressService} from '../runtime/egress/agent-egress.service';
import {
    buildDockerInvocation,
    createDockerHomeMount,
    resolveDockerContext,
} from '../runtime/docker';
import type {
    CliExecutorAdapter,
    DockerStorageMount,
    Invocation,
    ParsedInvocationOutput,
    ProcessResult,
} from '../runtime/types';
import type {CliSessionArtifactsService} from '../../sessions/cli-session-artifacts.service';
import {
    isClaudeStructuredOutputRetryExhausted,
    parseCliStreamEventsLine,
} from './stream-parser';
import type {LlmExecutionEvent} from './stream-events';
import {
    AgentRuntimeMountSchema,
    type AgentRuntimeMount,
} from '../../../../agent-configs/schemas/agent-config.schema';
import type {
    StoragePinLease,
    StorageRequester,
    StorageService,
} from '../../../../storages';
import {
    ContinuationCoordinator,
    ContinuationSourceUnavailableError,
} from '../../continuations/continuation-coordinator';
import type {ContinuationRequest} from '../../continuations/continuation.contracts';
import {buildRuntimeContinuationAccess} from '../../continuations/continuation-access';
import {ContinuationOutcomeUncertainError} from '../../continuations/continuation.errors';
import {CliMcpDurableControl} from './mcp-durable-control';
import type {
    LlmContinuationAccess,
    LlmContinuationResultSnapshot,
} from '../../sessions/llm-continuation.types';
type CliContinuationUsage = 'interactive' | 'workflow';
export type CliAgentExecutorOptions = {
    adapter: CliExecutorAdapter;
    timeoutMs: number;
    runtime: WorkerRuntimeConfig;
    processRunner: ProcessRunnerService;
    sessionArtifacts: CliSessionArtifactsService;
    storageService: StorageService;
    egressBackend?: AgentEgressBackend;
    egressRegistry?: AgentEgressRegistry;
};

export class CliAgentExecutor implements LlmExecutor {
    private readonly timeoutMs: number;
    private readonly isTimeoutEnabled: boolean;
    private readonly runtime: WorkerRuntimeConfig;
    private readonly processRunner: ProcessRunnerService;
    private readonly adapter: CliExecutorAdapter;
    private readonly sessionArtifacts: CliSessionArtifactsService;
    private readonly storageService: StorageService;
    private readonly egressBackend?: AgentEgressBackend;
    private readonly egressRegistry?: AgentEgressRegistry;
    private readonly logger: Logger;
    private readonly continuations = new ContinuationCoordinator();
    private readonly activeInvocations: Map<SpawnedProcess, Invocation> = new Map();
    private isShuttingDown = false;
    constructor(options: CliAgentExecutorOptions) {
        this.adapter = options.adapter;
        this.timeoutMs = options.timeoutMs;
        this.isTimeoutEnabled = options.timeoutMs > 0;
        this.runtime = options.runtime;
        this.processRunner = options.processRunner;
        this.sessionArtifacts = options.sessionArtifacts;
        this.logger = new Logger(`${options.adapter.name}CliExecutor`);
        this.storageService = options.storageService;
        this.egressBackend = options.egressBackend;
        this.egressRegistry = options.egressRegistry;
    }
    async run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
        const startedAt = Date.now();
        if (this.isShuttingDown) {
            throw new Error(`${this.adapter.name} executor is shutting down`);
        }
        throwIfAborted(context.signal);
        this.rejectBoundedTokenRun(context.maxOutputTokens);
        const continuationUsage = resolveCliContinuationUsage(context);
        const continuationRequest = this.continuations.resolveRequest(context);
        const continuationBinding = {
            usage: continuationUsage,
            bindingDigest: context.continuationBinding?.bindingDigest ?? null,
        };
        const continuationAccess = continuationRequest.kind === 'disabled'
            ? null
            : buildRuntimeContinuationAccess({
                provider: this.adapter.provider,
                model: context.model ?? '',
                mode: 'agent',
                continuationBinding,
                principalUserId: context.userId ?? null,
                credentialOwnerUserId: context.llmCredentialOwnerUserId ?? null,
                teamId: context.teamId ?? null,
                credentialSource: context.llmCredentialSource ?? null,
            });
        const runtime = resolveAgentRuntime(this.runtime, context);
        const resolvedMounts = await this.resolveStorageMounts(context);
        const control = new CliMcpDurableControl();
        const invocationContext = context.mcpSocketHandler === undefined ? context : {
            ...context, mcpSocketHandler: control.wrap(context.mcpSocketHandler),
        };
        let outcome: {result: LlmRunResult} | {error: Error};
        try {
            outcome = {
                result: await this.execPrompt(
                    prompt,
                    invocationContext,
                    continuationRequest,
                    continuationAccess,
                    continuationUsage,
                    runtime,
                    resolvedMounts.mounts,
                    control,
                ),
            };
        } catch (error) {
            this.logger.error(JSON.stringify({
                event: 'agent_execution_failure',
                provider: this.adapter.provider,
                durationMs: Math.max(0, Date.now() - startedAt),
                error: toErrorMessage(error),
            }));
            emitRuntimeFailureEvent(this.adapter.provider, error, context.onEvent);
            outcome = {
                error: error instanceof Error ? error : new Error(toErrorMessage(error)),
            };
        } finally {
            control.close();
        }
        const releaseError = await releaseStorageLeases(resolvedMounts.leases);
        if ('error' in outcome) throw outcome.error;
        if (releaseError) throw releaseError;
        return outcome.result;
    }
    private async resolveStorageMounts(context: LlmRunContext): Promise<{
        mounts: DockerStorageMount[];
        leases: StoragePinLease[];
    }> {
        const requested = context.runtimeMounts === undefined
            ? []
            : AgentRuntimeMountSchema.array().max(32).parse(context.runtimeMounts);
        if (requested.length === 0) return {mounts: [], leases: []};
        const requester = buildStorageRequester(context);
        const consumerId = `agent-runtime:${this.adapter.provider}:${randomUUID()}`;
        const leases: StoragePinLease[] = [];
        try {
            for (const mount of requested) {
                const lease = await this.storageService.resolveAndPin({
                    requester,
                    reference: {
                        ...(mount.id === undefined ? {} : {id: mount.id}),
                        name: mount.name,
                        ...(mount.owner ? {owner: mount.owner} : {}),
                    },
                    consumerId,
                    access: mount.access,
                });
                leases.push(lease);
            }
            return {
                leases,
                mounts: requested.map((mount, index) => toDockerStorageMount(mount, leases[index])),
            };
        } catch (error) {
            await releaseStorageLeases(leases);
            throw error;
        }
    }
    private rejectBoundedTokenRun(maxOutputTokens: number | undefined): void {
        if (maxOutputTokens === undefined) return;
        throw new Error(
            `${this.adapter.name} agent mode cannot enforce maxOutputTokens=${String(maxOutputTokens)} `
            + 'as an aggregate provider-side hard cap; bounded agent execution was refused before spawn.',
        );
    }
    async shutdown(): Promise<void> {
        this.isShuttingDown = true;
        for (const [child, invocation] of [...this.activeInvocations]) {
            if (invocation.dockerContainerName) {
                this.dockerKillContainer(invocation.dockerContainerName);
            }
            if (!child.killed) {
                this.signalChild(child, 'SIGTERM');
            }
        }
        await wait(250);
        for (const child of [...this.activeInvocations.keys()]) {
            this.signalChild(child, 'SIGKILL');
        }
    }
    private signalChild(child: SpawnedProcess, signal: NodeJS.Signals): void {
        const pid = child.pid;
        if (typeof pid === 'number' && pid > 0) {
            try {
                process.kill(-pid, signal);
                return;
            } catch {
            }
        }
        try {
            child.kill(signal);
        } catch {
        }
    }
    private async execPrompt(
        prompt: string,
        context: LlmRunContext,
        continuationRequest: ContinuationRequest,
        continuationAccess: LlmContinuationAccess | null,
        continuationUsage: CliContinuationUsage,
        runtime: WorkerRuntimeConfig,
        resolvedMounts: readonly DockerStorageMount[],
        control: CliMcpDurableControl,
    ): Promise<LlmRunResult> {
        const prepared = await this.buildInvocation(
            prompt,
            context,
            continuationRequest,
            continuationAccess,
            continuationUsage,
            runtime,
            resolvedMounts,
        );
        const {invocation, nativeSourceSessionId} = prepared;
        let outcome: {result: LlmRunResult} | {error: Error};
        try {
            this.prepareSessionArtifactsForWorker(invocation);
            const prevalidation: {output?: ParsedInvocationOutput} = {};
            const processResult = await this.runProcess(invocation, context, control);
            publishCliProcessDiagnostic({runId: context.parentRunId ?? null,
                provider: this.adapter.provider, exitCode: processResult.code, stderr: processResult.stderr});
            if (processResult.code === 0) {
                prevalidation.output = this.adapter.parseOutput(
                    invocation.outputMode,
                    processResult.stdout,
                );
            }
            this.prepareSessionArtifactsForHost(invocation);
            if (processResult.code !== 0) {
                const stderrSnippet = processResult.stderr.trim();
                const stdoutSnippet = processResult.stdout.trim();
                const diagnosticSessionIds = [
                    ...(nativeSourceSessionId ? [nativeSourceSessionId] : []),
                    ...collectCliSessionIds(invocation.outputMode, processResult.stdout),
                    ...collectCliSessionIds(invocation.outputMode, processResult.stderr),
                ];
                const message = formatCliFailureMessage(
                    this.adapter.name,
                    invocation,
                    processResult,
                    diagnosticSessionIds,
                );
                const sourceNativeSessionId = normalizeOptionalString(nativeSourceSessionId);
                if (sourceNativeSessionId && isStaleSessionMessage(`${stderrSnippet}\n${stdoutSnippet}`)) {
                    const sourceContinuationId = continuationRequest.kind === 'branch'
                        ? continuationRequest.sourceContinuationId
                        : sourceNativeSessionId;
                    throw new StaleSessionError(message, sourceContinuationId);
                }
                if (
                    this.adapter.provider === 'claude'
                    && isClaudeStructuredOutputRetryExhausted(processResult.stdout)
                ) {
                    throw new StructuredOutputRetryExhaustedError(message);
                }
                throw new Error(message);
            }
            const parsedOutput = prevalidation.output
                ?? this.adapter.parseOutput(invocation.outputMode, processResult.stdout);
            const nativeCompletedSessionId = normalizeOptionalString(parsedOutput.sessionId)
                ?? this.parseSessionId(processResult.stdout)
                ?? this.parseSessionId(processResult.stderr)
                ?? null;
            const completed: LlmRunResult = {
                output: parsedOutput.output,
                sessionId: null,
            };
            if (parsedOutput.tokenUsage) {
                completed.tokenUsage = parsedOutput.tokenUsage;
            }
            const events = [
                ...(parsedOutput.events ?? []),
                ...(processResult.events ?? []),
            ].map(redactCliSessionEvent);
            if (events.length > 0) {
                completed.events = events;
            }
            if (continuationRequest.kind === 'disabled') {
                completed.continuation = {kind: 'none'};
            } else {
                if (!nativeCompletedSessionId) {
                    throw new Error(`${this.adapter.name} CLI did not return a native session id`);
                }
                if (continuationRequest.kind === 'branch'
                    && nativeCompletedSessionId === nativeSourceSessionId) {
                    throw new Error(`${this.adapter.name} CLI did not create an independent child session`);
                }
                if (!continuationAccess) {
                    throw new Error('CLI continuation access was not resolved');
                }
                let continuationSnapshot: LlmContinuationResultSnapshot;
                try {
                    continuationSnapshot = await this.captureSessionArtifacts(
                        invocation,
                        context,
                        continuationRequest,
                        continuationAccess,
                        continuationUsage,
                        nativeCompletedSessionId,
                    );
                } catch (error) {
                    if (error instanceof ContinuationOutcomeUncertainError) throw error;
                    throw new ContinuationOutcomeUncertainError('artifact_capture');
                }
                const continuationId = continuationSnapshot.id;
                completed.sessionId = continuationId;
                completed.continuationSnapshot = continuationSnapshot;
                completed.continuation = continuationRequest.kind === 'branch'
                    ? {
                        kind: 'branched',
                        sourceContinuationId: continuationRequest.sourceContinuationId,
                        continuationId,
                    }
                    : {kind: 'fresh', continuationId};
            }
            outcome = {result: completed};
        } catch (error) {
            outcome = {
                error: error instanceof Error ? error : new Error(toErrorMessage(error)),
            };
        }
        this.prepareSessionArtifactsForHostQuietly(invocation);
        const cleanupError = await cleanupInvocation(invocation);
        if (cleanupError) {
            this.logger.warn(JSON.stringify({
                event: 'cli_run_directory_cleanup_deferred',
                provider: this.adapter.provider,
            }));
        }
        if ('error' in outcome) throw outcome.error;
        return outcome.result;
    }
    private parseSessionId(output: string): string | null {
        const pattern = this.adapter.sessionIdPattern;
        if (!pattern) return null;
        const parsed = output.matchAll(pattern).next().value?.[1];
        return normalizeOptionalString(parsed);
    }
    private prepareSessionArtifactsForWorker(invocation: Invocation): void {
        if (!invocation.sessionArtifactDir || !invocation.sessionArtifactOwner) return;
        prepareWorkerWritableTree(invocation.sessionArtifactDir, invocation.sessionArtifactOwner);
    }
    private prepareSessionArtifactsForHost(invocation: Invocation): void {
        if (!invocation.sessionArtifactDir || !invocation.sessionArtifactOwner) return;
        prepareCurrentProcessWritableTree(invocation.sessionArtifactDir);
    }
    private prepareSessionArtifactsForHostQuietly(invocation: Invocation): void {
        try {
            this.prepareSessionArtifactsForHost(invocation);
        } catch {
        }
    }
    private async captureSessionArtifacts(
        invocation: Invocation,
        context: LlmRunContext,
        request: Exclude<ContinuationRequest, {kind: 'disabled'}>,
        access: LlmContinuationAccess,
        usage: CliContinuationUsage,
        nativeSessionId: string,
    ): Promise<LlmContinuationResultSnapshot> {
        const artifactDir = invocation.sessionArtifactDir;
        if (!artifactDir) throw new Error('CLI session artifact directory was not created');
        return await this.sessionArtifacts.capture({
            parentId: request.kind === 'branch' ? request.sourceContinuationId : null,
            usage,
            access,
            nativeSessionId,
            agentName: context.agent,
            scopeId: normalizeOptionalString(context.scopeId),
            expiryPolicy: context.continuationExpiryPolicy,
            artifactDir,
            projectCwd: invocation.sessionArtifactCwd,
        });
    }
    private async buildInvocation(
        prompt: string,
        context: LlmRunContext,
        continuationRequest: ContinuationRequest,
        continuationAccess: LlmContinuationAccess | null,
        continuationUsage: CliContinuationUsage,
        runtime: WorkerRuntimeConfig,
        resolvedMounts: readonly DockerStorageMount[],
    ): Promise<{invocation: Invocation; nativeSourceSessionId: string | null}> {
        const outputMode = this.adapter.provider === 'codex' ? 'codex_jsonl' : 'claude_json';
        const baseDockerContext = resolveDockerContext(
            runtime,
            this.adapter.provider,
            context,
            prompt,
            null,
            resolvedMounts,
        );
        const egress = await this.egress(runtime).provision({
            runId: baseDockerContext.runId,
            provider: this.adapter.provider,
            network: runtime.policy.network,
        });
        let homeMount: ReturnType<typeof createDockerHomeMount> | null = null;
        try {
            homeMount = createDockerHomeMount(
                runtime,
                baseDockerContext,
                this.adapter.getDockerHomeMountTarget(runtime, baseDockerContext),
            );
            let nativeSourceSessionId: string | null = null;
            if (continuationRequest.kind === 'branch') {
                if (!continuationAccess) throw new Error('CLI continuation access was not resolved');
                const hydrated = await this.sessionArtifacts.hydrate({
                    continuationId: continuationRequest.sourceContinuationId,
                    usage: continuationUsage,
                    access: continuationAccess,
                    agentName: context.agent,
                    scopeId: normalizeOptionalString(context.scopeId),
                    artifactDir: homeMount.hostDir,
                    projectCwd: baseDockerContext.cwd,
                });
                if (!hydrated) {
                    throw new ContinuationSourceUnavailableError(
                        `${this.adapter.name} continuation source is unavailable`,
                        continuationRequest.sourceContinuationId,
                    );
                }
                nativeSourceSessionId = hydrated.nativeSessionId;
            }
            const dockerContext = {
                ...baseDockerContext,
                sessionId: nativeSourceSessionId,
                sessionMode: continuationRequest.kind,
            };
            const invocation = await buildDockerInvocation(
                runtime,
                this.adapter.provider,
                outputMode,
                dockerContext,
                homeMount,
                egress,
            );
            return {invocation, nativeSourceSessionId};
        } catch (error) {
            try {
                await egress.release();
            } catch {
            }
            if (homeMount) releaseCliRunDirectoryQuietly(homeMount.cleanupRoot);
            throw error;
        }
    }
    // The reduced policy differs per run, so the service is built from the effective runtime
    // rather than injected once. Callers may still supply a backend for tests.
    private egress(runtime: WorkerRuntimeConfig): AgentEgressBackend {
        return this.egressBackend ?? new AgentEgressService(runtime, this.egressRegistry);
    }
    private async runProcess(invocation: Invocation, context: LlmRunContext, control: CliMcpDurableControl): Promise<ProcessResult> {
        let memoryDelivery = Promise.resolve();
        const result = await new Promise<ProcessResult>((resolve, reject) => {
            const signal = context.signal;
            if (signal?.aborted) {
                reject(toRunAbortedError(signal));
                return;
            }
            let child: SpawnedProcess;
            try {
                const spawnOptions: Parameters<ProcessRunnerService['spawn']>[2] = {
                    stdio: ['ignore', 'pipe', 'pipe'],
                    detached: true,
                };
                if (invocation.env || invocation.unsetEnv) {
                    const unset = new Set(invocation.unsetEnv ?? []);
                    const filtered: Record<string, string | undefined> = {};
                    for (const [key, value] of Object.entries(invocation.env ?? {})) {
                        if (!unset.has(key)) filtered[key] = value;
                    }
                    spawnOptions.env = filtered;
                }
                child = this.processRunner.spawn(invocation.command, invocation.args, spawnOptions);
            } catch (error) {
                reject(error instanceof Error ? error : new Error(toErrorMessage(error)));
                return;
            }
            if (!child.stdout || !child.stderr) {
                this.terminateChild(child, invocation);
                reject(new Error('Spawned process must expose stdout and stderr streams.'));
                return;
            }
            const stdout = child.stdout;
            const stderr = child.stderr;
            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];
            let stdoutSize = 0;
            let stderrSize = 0;
            let stdoutLineBuffer = '';
            let settled = false;
            let pendingError: Error | null = null;
            let reapHandle: ReturnType<typeof setTimeout> | undefined;
            let removeAbortListener: (() => void) | undefined;
            const settle = (resolveResult: () => void) => {
                if (settled) return;
                settled = true;
                control.close();
                if (timeoutHandle) clearTimeout(timeoutHandle);
                if (reapHandle) clearTimeout(reapHandle);
                removeAbortListener?.();
                this.activeInvocations.delete(child);
                if (pendingError) {
                    reject(pendingError);
                    return;
                }
                resolveResult();
            };
            const abort = (error: Error) => {
                if (settled || pendingError) return;
                pendingError = error;
                if (timeoutHandle) clearTimeout(timeoutHandle);
                reapHandle = setTimeout(() => {
                    pendingError = new Error(
                        `${error.message}; process failed to terminate within ${PROCESS_REAP_GRACE_MS}ms`,
                    );
                    settle(() => undefined);
                }, PROCESS_REAP_GRACE_MS);
                this.terminateChild(child, invocation);
            };
            const timeoutHandle = this.isTimeoutEnabled
                ? setTimeout(() => {
                    abort(new Error(`${this.adapter.name} command timed out`));
                }, this.timeoutMs)
                : undefined;
            this.activeInvocations.set(child, invocation);
            if (signal) {
                const onAbort = () => {
                    abort(toRunAbortedError(signal));
                };
                signal.addEventListener('abort', onAbort, {once: true});
                removeAbortListener = () => {
                    signal.removeEventListener('abort', onAbort);
                };
                if (signal.aborted) abort(toRunAbortedError(signal));
            }
            control.observe(abort);
            if (child.pid !== undefined) {
                memoryDelivery = context.onMemoryContextDelivery?.() ?? Promise.resolve();
                void memoryDelivery.catch((error: unknown) => {
                    abort(error instanceof Error ? error : new Error(toErrorMessage(error)));
                });
            }
            stdout.on('data', (chunk: Buffer) => {
                if (stdoutSize + chunk.length > MAX_PROCESS_OUTPUT_BYTES) {
                    abort(new Error('Process stdout exceeded memory limit'));
                    return;
                }
                stdoutChunks.push(chunk);
                stdoutSize += chunk.length;
                stdoutLineBuffer = emitCliStreamEvents(
                    invocation.outputMode,
                    stdoutLineBuffer,
                    chunk.toString('utf8'),
                    context.onEvent,
                );
            });
            stderr.on('data', (chunk: Buffer) => {
                if (stderrSize + chunk.length > MAX_PROCESS_OUTPUT_BYTES) {
                    abort(new Error('Process stderr exceeded memory limit'));
                    return;
                }
                stderrChunks.push(chunk);
                stderrSize += chunk.length;
            });
            stdout.on('error', (error) => {
                abort(new Error(`stdout stream error: ${toErrorMessage(error)}`));
            });
            stderr.on('error', (error) => {
                abort(new Error(`stderr stream error: ${toErrorMessage(error)}`));
            });
            child.on('error', (error) => {
                if (pendingError) return;
                pendingError = error;
                settle(() => undefined);
            });
            child.on('close', (code, signal) => {
                if (stdoutLineBuffer) {
                    emitCliStreamEventLine(invocation.outputMode, stdoutLineBuffer, context.onEvent);
                    stdoutLineBuffer = '';
                }
                settle(() => {
                    resolve({
                        code,
                        signal,
                        stdout: Buffer.concat(stdoutChunks).toString('utf8').trim(),
                        stderr: Buffer.concat(stderrChunks).toString('utf8').trim(),
                    });
                });
            });
        });
        await memoryDelivery;
        return result;
    }
    private terminateChild(child: SpawnedProcess, invocation: Invocation): void {
        if (invocation.dockerContainerName) {
            this.dockerKillContainer(invocation.dockerContainerName);
        }
        const pid = child.pid;
        if (typeof pid === 'number' && pid > 0) {
            try {
                process.kill(-pid, 'SIGKILL');
                return;
            } catch {
            }
        }
        try {
            child.kill('SIGKILL');
        } catch {
        }
    }
    private dockerKillContainer(containerName: string): void {
        try {
            const killer = this.processRunner.spawn('docker', ['kill', containerName], {
                stdio: ['ignore', 'ignore', 'ignore'],
            });
            killer.on('error', () => undefined);
        } catch {
        }
    }
}
function buildStorageRequester(context: LlmRunContext): StorageRequester {
    const workflowRunId = normalizeOptionalString(
        context.mcpWorkflowRun?.rootWorkflowRunId ?? context.mcpWorkflowRun?.id,
    );
    const userId = normalizeOptionalString(context.userId);
    const teamId = normalizeOptionalString(context.teamId);
    const agentId = typeof context.parentRunId === 'number'
        ? String(context.parentRunId)
        : null;
    const requester: StorageRequester = {
        ...(workflowRunId ? {workflowRunId} : {}),
        ...(userId ? {userId} : {}),
        ...(teamId ? {teamId} : {}),
        ...(agentId ? {agentId} : {}),
    };
    if (Object.keys(requester).length === 0) {
        throw new Error('Agent runtime storage mounts require a workflow, user, team, or persisted agent principal.');
    }
    return requester;
}
function toDockerStorageMount(
    requested: AgentRuntimeMount,
    lease: StoragePinLease | undefined,
): DockerStorageMount {
    if (!lease) throw new Error(`Storage "${requested.name}" did not produce a lifecycle lease.`);
    return {
        storageId: lease.storageId,
        backendRef: lease.backendRef,
        target: requested.target,
        access: requested.access,
    };
}
async function releaseStorageLeases(leases: readonly StoragePinLease[]): Promise<Error | null> {
    let firstError: Error | null = null;
    for (const lease of [...leases].reverse()) {
        try {
            await lease.release();
        } catch (error) {
            firstError ??= new Error(`Failed to release storage lifecycle pin ${lease.pinId}: ${toErrorMessage(error)}`);
        }
    }
    return firstError;
}
function formatCliFailureMessage(
    adapterName: string,
    invocation: Invocation,
    result: ProcessResult,
    sensitiveIds: readonly string[],
): string {
    return [
        `${adapterName} exited with code ${result.code ?? 'unknown'}`,
        result.signal ? `signal: ${result.signal}` : null,
        invocation.dockerContainerName ? `container: ${invocation.dockerContainerName}` : null,
        result.stderr.trim()
            ? `stderr: ${redactCliDiagnostic(result.stderr.trim(), sensitiveIds).slice(-4000)}`
            : null,
        result.stdout.trim()
            ? `stdout: ${redactCliDiagnostic(result.stdout.trim(), sensitiveIds).slice(-4000)}`
            : null,
    ].filter((part): part is string => part !== null).join('\n');
}
function emitCliStreamEvents(
    outputMode: string,
    previousBuffer: string,
    chunk: string,
    onEvent: LlmRunContext['onEvent'] | undefined,
): string {
    if (!onEvent || (outputMode !== 'codex_jsonl' && outputMode !== 'claude_json')) {
        return previousBuffer;
    }
    const combined = `${previousBuffer}${chunk}`;
    const lines = combined.split(/\r?\n/);
    const nextBuffer = lines.pop() ?? '';
    for (const line of lines) {
        for (const event of parseCliStreamEventsLine(outputMode, line)) {
            onEvent(redactCliSessionEvent(event));
        }
    }
    return nextBuffer;
}
function emitCliStreamEventLine(
    outputMode: string,
    line: string,
    onEvent: LlmRunContext['onEvent'] | undefined,
): void {
    if (!onEvent || (outputMode !== 'codex_jsonl' && outputMode !== 'claude_json')) return;
    for (const event of parseCliStreamEventsLine(outputMode, line)) {
        onEvent(redactCliSessionEvent(event));
    }
}
function redactCliDiagnostic(value: string, sensitiveIds: readonly string[]): string {
    let redacted = value
        .replace(
            /("(?:thread_id|threadId|session_id|sessionId|response_id|responseId|previous_response_id)"\s*:\s*")[^"]*(")/giu,
            '$1[redacted]$2',
        )
        .replace(/\bsession id:\s*[^\s]+/giu, 'session id: [redacted]')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, '[redacted-id]');
    for (const sensitiveId of sensitiveIds) {
        if (!sensitiveId) continue;
        redacted = redacted.split(sensitiveId).join('[redacted-id]');
    }
    return redacted;
}
function redactCliSessionEvent(event: LlmExecutionEvent): LlmExecutionEvent {
    const raw = redactCliRawValue(event.raw) as Record<string, unknown>;
    if (event.kind === 'session_started') return {...event, sessionId: '[redacted]', raw};
    if (event.kind === 'system_init') {
        return {...event, sessionId: event.sessionId === null ? null : '[redacted]', raw};
    }
    if (event.kind === 'result_envelope') {
        return {...event, sessionId: event.sessionId === null ? null : '[redacted]', raw};
    }
    return {...event, raw};
}
function collectCliSessionIds(outputMode: string, output: string): string[] {
    if (outputMode !== 'codex_jsonl' && outputMode !== 'claude_json') return [];
    const ids = new Set<string>();
    for (const line of output.split(/\r?\n/u)) {
        for (const event of parseCliStreamEventsLine(outputMode, line)) {
            if ('sessionId' in event && typeof event.sessionId === 'string' && event.sessionId.trim()) {
                ids.add(event.sessionId);
            }
        }
    }
    return [...ids];
}
function redactCliRawValue(value: unknown, key?: string): unknown {
    if (key && /^(?:thread_id|threadId|session_id|sessionId|response_id|responseId|previous_response_id)$/u.test(key)) {
        return '[redacted]';
    }
    if (Array.isArray(value)) return value.map((item) => redactCliRawValue(item));
    if (typeof value === 'object' && value !== null) {
        return Object.fromEntries(
            Object.entries(value).map(([entryKey, entryValue]) => [
                entryKey,
                redactCliRawValue(entryValue, entryKey),
            ]),
        );
    }
    if (typeof value === 'string') return redactCliDiagnostic(value, []);
    return value;
}
function emitRuntimeFailureEvent(
    provider: 'codex' | 'claude',
    error: unknown,
    onEvent: LlmRunContext['onEvent'] | undefined,
): void {
    if (!onEvent) return;
    const message = error instanceof Error ? error.message : String(error);
    const failureType = classifyRuntimeFailure(message);
    onEvent({
        kind: 'runtime_failure',
        provider,
        timestamp: new Date().toISOString(),
        failureType,
        raw: {failureType},
    });
}
function classifyRuntimeFailure(message: string): 'policy_denied' | 'oom' | 'timeout' | 'quota' | 'network_denied' | 'unsupported_capability' | 'unknown' {
    if (/policy denies|invalid managed runtime policy/i.test(message)) return 'policy_denied';
    if (/out of memory|oom|memory limit|exit(?:ed)? (?:with )?(?:code )?137/i.test(message)) return 'oom';
    if (/timed out|timeout/i.test(message)) return 'timeout';
    if (/quota|no space left|disk limit/i.test(message)) return 'quota';
    if (/network (?:is )?(?:denied|disabled|unavailable|unreachable)|network access denied|egress denied|egress forwarder|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED/i.test(message)) return 'network_denied';
    if (/unsupported (?:runtime )?capability/i.test(message)) return 'unsupported_capability';
    return 'unknown';
}
function resolveAgentRuntime(
    runtime: WorkerRuntimeConfig,
    context: LlmRunContext,
): WorkerRuntimeConfig {
    const policy = enforceManagedRuntimePolicy(runtime.policy);
    const mcplsEnabled = context.runtimeMcplsEnabled === true;
    const memoryBytes = resolveManagedRuntimeMemoryBytes(policy, context.runtimeMemoryBytes, mcplsEnabled);
    const effectivePolicy = context.runtimeMemoryBytes === undefined
        ? policy
        : {
            ...policy,
            resources: {
                ...policy.resources,
                ...(mcplsEnabled
                    ? {
                        memoryBytes: Math.min(memoryBytes, policy.resources.memoryBytes),
                        mcplsMemoryBytes: memoryBytes,
                    }
                    : {memoryBytes}),
            },
        };
    const network = resolveManagedRuntimeNetwork(policy, context.runtimeNetwork);
    return {...runtime, policy: {...effectivePolicy, network}};
}

function resolveCliContinuationUsage(context: LlmRunContext): CliContinuationUsage {
    const usage = context.continuationBinding?.usage ?? 'interactive';
    if (usage === 'formation_attempt') {
        throw new Error('CLI continuations do not support formation_attempt usage.');
    }
    return usage;
}
