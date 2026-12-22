import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {BenchmarkConfigSchema, type BenchmarkConfig, type DatasetName} from './contracts';
import {acquireCampaignLease} from './campaign-lease';
import {mergeBenchmarkRuns} from './merge';
import {ARTIFACTS_ROOT, BENCHMARK_ROOT, resolveContainedPath} from './paths';
import {abortTerminationSignal, throwIfAborted} from './termination';
import {MANAGED_SERVER_ABORT_CLEANUP_BOUND_MS} from './docker';
import {
    BENCHMARK_ROOT_ENV,
    assertCurrentSubjectAdapter,
    createSubjectAdapterSnapshot,
    type SubjectAdapterSnapshot,
} from './adapter-integrity';
import {
    CAMPAIGN_CONFIG_PATH_ENV,
    CAMPAIGN_DATA_ROOT_ENV,
    CAMPAIGN_JUDGE_BUNDLE_ROOT_ENV,
    CAMPAIGN_MODELS_PATH_ENV,
    createCampaignInputSnapshot,
    type CampaignInputSnapshot,
} from './campaign-input-snapshot';
import {canonicalSha256} from './canonical-json';

export const CAMPAIGN_CHILD_TERMINATION_GRACE_MS =
    MANAGED_SERVER_ABORT_CLEANUP_BOUND_MS + 15_000;

/* eslint-disable no-unused-vars */
export type CampaignChildProcess = {
    once(event: 'error', listener: (error: Error) => void): unknown;
    once(
        event: 'exit',
        listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): unknown;
    kill(signal?: NodeJS.Signals): boolean;
};

type SpawnCampaignChild = (args: readonly string[]) => CampaignChildProcess;
/* eslint-enable no-unused-vars */

export type CampaignRuntime = Readonly<{
    spawnCli?: SpawnCampaignChild;
    terminationGraceMs?: number;
}>;

export type CampaignShard = {
    index: number;
    offset: number;
    limit: number;
    output: string;
};

export type CampaignExecutionContract = Readonly<{
    benchmarkConfigFingerprint: string;
    datasetSha256: string;
    modelContractFingerprint: string;
    runtimeImageId: string;
    judgeBundleSha256: string;
    subjectAdapterSha256: string;
    inputSnapshotSha256: string;
    agentName: string;
    provider: string;
    runtimeMode: BenchmarkConfig['sprout']['runtimeMode'];
    credentialKind: BenchmarkConfig['sprout']['credentialKind'];
    requestTimeoutMs: number;
}>;

export function planCampaignShards(options: {
    offset: number;
    count: number;
    shardSize: number;
    output: string;
}): CampaignShard[] {
    if (!Number.isInteger(options.offset) || options.offset < 0) {
        throw new Error('Campaign offset must be a non-negative integer');
    }
    if (!Number.isInteger(options.count) || options.count < 1) {
        throw new Error('Campaign count must be a positive integer');
    }
    if (!Number.isInteger(options.shardSize) || options.shardSize < 1 || options.shardSize > 20) {
        throw new Error('Campaign shard size must be an integer from 1 to 20');
    }
    if (path.isAbsolute(options.output)) throw new Error('--output must be relative to .artifacts');
    resolveContainedPath(ARTIFACTS_ROOT, options.output);
    const width = Math.max(4, String(options.offset + options.count - 1).length);
    const root = `${options.output}-shards`;
    const shards: CampaignShard[] = [];
    for (let consumed = 0; consumed < options.count; consumed += options.shardSize) {
        const offset = options.offset + consumed;
        shards.push({
            index: shards.length,
            offset,
            limit: Math.min(options.shardSize, options.count - consumed),
            output: `${root}/shard-${String(offset).padStart(width, '0')}`,
        });
    }
    return shards;
}

export async function runBenchmarkCampaign(options: {
    dataset: DatasetName;
    offset: number;
    count: number;
    shardSize: number;
    workers: number;
    basePort: number;
    output: string;
    resume: boolean;
    executionContract: CampaignExecutionContract;
    signal?: AbortSignal;
}, runtime: CampaignRuntime = {}): Promise<ReturnType<typeof mergeBenchmarkRuns>> {
    if (!Number.isInteger(options.workers) || options.workers < 1 || options.workers > 8) {
        throw new Error('Campaign workers must be an integer from 1 to 8');
    }
    if (
        !Number.isInteger(options.basePort)
        || options.basePort < 1
        || options.basePort + options.workers - 1 > 65_535
    ) {
        throw new Error('Campaign base port cannot provide one valid port per worker');
    }
    throwIfAborted(options.signal);
    const mergedOutputDirectory = resolveContainedPath(ARTIFACTS_ROOT, options.output);
    const lease = acquireCampaignLease(mergedOutputDirectory);
    try {
        throwIfAborted(options.signal);
        if (fs.existsSync(mergedOutputDirectory)) {
            throw new Error(
                `Campaign merged output already exists and is non-resumable: ${mergedOutputDirectory}. `
                + 'Reuse it for evaluation/reporting, or choose a new --output; --resume continues '
                + 'source shards only and requires the merged output to be absent.',
            );
        }
        const shards = planCampaignShards(options);
        assertExecutionContract(options.executionContract);
        assertCurrentSubjectAdapter(options.executionContract.subjectAdapterSha256);
        const inputSnapshot = createCampaignInputSnapshot({
            dataset: options.dataset,
            benchmarkConfigFingerprint: options.executionContract.benchmarkConfigFingerprint,
            datasetSha256: options.executionContract.datasetSha256,
            modelContractFingerprint: options.executionContract.modelContractFingerprint,
            judgeBundleSha256: options.executionContract.judgeBundleSha256,
        });
        if (inputSnapshot.sha256 !== options.executionContract.inputSnapshotSha256) {
            throw new Error('Campaign input snapshot differs from its execution contract');
        }
        const adapterSnapshot = runtime.spawnCli === undefined
            ? createSubjectAdapterSnapshot()
            : null;
        if (
            adapterSnapshot !== null
            && adapterSnapshot.contract.sha256 !== options.executionContract.subjectAdapterSha256
        ) {
            throw new Error('Campaign subject adapter snapshot differs from its execution contract');
        }
        const workerCount = Math.min(options.workers, shards.length);
        const processes = new CampaignProcessGroup(
            options.signal,
            runtime.spawnCli ?? ((args) => spawnCli(
                requireSnapshot(adapterSnapshot),
                inputSnapshot,
                args,
            )),
            runtime.terminationGraceMs ?? CAMPAIGN_CHILD_TERMINATION_GRACE_MS,
        );
        try {
            const outcomes = await Promise.allSettled(Array.from(
                {length: workerCount},
                (_, workerIndex) => runWorker(
                    shards,
                    workerIndex,
                    workerCount,
                    options,
                    processes,
                ),
            ));
            throwIfAborted(options.signal);
            const failures = outcomes.flatMap((outcome, workerIndex) => (
                outcome.status === 'rejected'
                    ? [`worker ${workerIndex + 1}: ${errorMessage(outcome.reason)}`]
                    : []
            ));
            if (failures.length > 0) {
                throw new Error(
                    `Campaign stopped with ${failures.length} failed worker(s): `
                    + failures.join('; '),
                );
            }
            processes.throwIfStopped();
            return mergeBenchmarkRuns({
                inputs: shards.map((shard) => shard.output),
                output: options.output,
                writerLease: lease,
            });
        } finally {
            processes.dispose();
        }
    } finally {
        lease.release();
    }
}

async function runWorker(
    shards: readonly CampaignShard[],
    workerIndex: number,
    workerCount: number,
    options: Readonly<{
        dataset: DatasetName;
        basePort: number;
        resume: boolean;
        executionContract: CampaignExecutionContract;
    }>,
    processes: CampaignProcessGroup,
): Promise<void> {
    for (let index = workerIndex; index < shards.length; index += workerCount) {
        processes.throwIfStopped();
        const shard = shards[index];
        if (shard === undefined) continue;
        const port = options.basePort + workerIndex;
        process.stdout.write(
            `[campaign ${shard.index + 1}/${shards.length}] offset=${shard.offset} `
            + `limit=${shard.limit} port=${port}\n`,
        );
        await processes.run([
            'run',
            '--dataset', options.dataset,
            '--limit', String(shard.limit),
            '--offset', String(shard.offset),
            '--output', shard.output,
            '--server-url', `http://127.0.0.1:${port}`,
            '--server-image', options.executionContract.runtimeImageId,
            '--request-timeout-ms', String(options.executionContract.requestTimeoutMs),
            '--agent', options.executionContract.agentName,
            '--provider', options.executionContract.provider,
            '--runtime-mode', options.executionContract.runtimeMode,
            '--credential-kind', options.executionContract.credentialKind,
            '--expected-config-fingerprint',
            options.executionContract.benchmarkConfigFingerprint,
            '--expected-dataset-sha256', options.executionContract.datasetSha256,
            '--expected-model-contract-fingerprint',
            options.executionContract.modelContractFingerprint,
            '--expected-judge-bundle-sha256', options.executionContract.judgeBundleSha256,
            '--expected-subject-adapter-sha256', options.executionContract.subjectAdapterSha256,
            '--expected-campaign-input-sha256', options.executionContract.inputSnapshotSha256,
            ...(options.resume ? ['--resume'] : []),
        ]);
    }
}

function assertExecutionContract(contract: CampaignExecutionContract): void {
    if (!/^[a-f0-9]{64}$/u.test(contract.benchmarkConfigFingerprint)) {
        throw new Error('Campaign requires an exact benchmark config fingerprint snapshot');
    }
    if (!/^[a-f0-9]{64}$/u.test(contract.datasetSha256)) {
        throw new Error('Campaign requires an exact dataset SHA-256 snapshot');
    }
    if (!/^[a-f0-9]{64}$/u.test(contract.modelContractFingerprint)) {
        throw new Error('Campaign requires an exact models.json fingerprint snapshot');
    }
    if (!/^sha256:[a-f0-9]{64}$/u.test(contract.runtimeImageId)) {
        throw new Error('Campaign requires an immutable runtime image id snapshot');
    }
    if (!/^[a-f0-9]{64}$/u.test(contract.judgeBundleSha256)) {
        throw new Error('Campaign requires an embedded judge bundle digest snapshot');
    }
    if (!/^[a-f0-9]{64}$/u.test(contract.subjectAdapterSha256)) {
        throw new Error('Campaign requires a subject adapter digest snapshot');
    }
    if (!/^[a-f0-9]{64}$/u.test(contract.inputSnapshotSha256)) {
        throw new Error('Campaign requires an immutable input snapshot digest');
    }
    if (
        !Number.isInteger(contract.requestTimeoutMs)
        || contract.requestTimeoutMs < 1_000
        || contract.requestTimeoutMs > 3_600_000
    ) {
        throw new Error('Campaign requires a valid request timeout snapshot');
    }
}

export function benchmarkConfigFingerprint(config: BenchmarkConfig): string {
    const parsed = BenchmarkConfigSchema.parse(config);
    return canonicalSha256(parsed);
}

class CampaignProcessGroup {
    private readonly active = new Map<CampaignChildProcess, NodeJS.Timeout | null>();
    private readonly abortHandler: (() => void) | null;
    private readonly spawnChild: SpawnCampaignChild;
    private stopped: Error | null = null;
    private forwardedSignal: NodeJS.Signals = 'SIGTERM';

    constructor(
        private readonly signal: AbortSignal | undefined,
        spawnChild: SpawnCampaignChild,
        private readonly terminationGraceMs: number,
    ) {
        this.spawnChild = spawnChild;
        if (!Number.isFinite(terminationGraceMs) || terminationGraceMs < 0) {
            throw new Error('Campaign child termination grace must be non-negative');
        }
        this.abortHandler = signal === undefined ? null : () => {
            const reason = signal.reason instanceof Error
                ? signal.reason
                : new Error('Benchmark campaign aborted');
            this.stop(reason, abortTerminationSignal(signal));
        };
        if (signal?.aborted === true) this.abortHandler?.();
        else if (this.abortHandler !== null) {
            signal?.addEventListener('abort', this.abortHandler, {once: true});
        }
    }

    run(args: readonly string[]): Promise<void> {
        this.throwIfStopped();
        return new Promise((resolve, reject) => {
            let child: CampaignChildProcess;
            try {
                child = this.spawnChild(args);
            } catch (error) {
                const failure = asError(error, 'Campaign child could not be started');
                this.stop(failure, 'SIGTERM');
                reject(failure);
                return;
            }
            let settled = false;
            const finish = (error: Error | null): void => {
                if (settled) return;
                settled = true;
                const timer = this.active.get(child);
                if (timer !== undefined && timer !== null) clearTimeout(timer);
                this.active.delete(child);
                if (error === null) resolve();
                else reject(error);
            };
            child.once('error', (error) => {
                const failure = asError(error, 'Campaign child failed to start');
                finish(failure);
                this.stop(failure, 'SIGTERM');
            });
            child.once('exit', (code, signal) => {
                if (code === 0 && this.stopped === null) {
                    finish(null);
                    return;
                }
                const failure = this.stopped ?? new Error(
                    `Campaign shard failed with code=${String(code)} signal=${String(signal)}`,
                );
                finish(failure);
                this.stop(failure, 'SIGTERM');
            });
            this.active.set(child, null);
            if (this.stopped !== null) this.terminate(child, this.forwardedSignal);
        });
    }

    throwIfStopped(): void {
        if (this.stopped !== null) throw this.stopped;
        throwIfAborted(this.signal);
    }

    dispose(): void {
        if (this.abortHandler !== null) {
            this.signal?.removeEventListener('abort', this.abortHandler);
        }
        for (const timer of this.active.values()) {
            if (timer !== null) clearTimeout(timer);
        }
    }

    private stop(reason: Error, signal: NodeJS.Signals): void {
        if (this.stopped !== null) return;
        this.stopped = reason;
        this.forwardedSignal = signal;
        for (const child of this.active.keys()) this.terminate(child, signal);
    }

    private terminate(child: CampaignChildProcess, signal: NodeJS.Signals): void {
        const previous = this.active.get(child);
        if (previous !== undefined && previous !== null) clearTimeout(previous);
        try {
            child.kill(signal);
        } catch {
            // The exit/error event still owns reaping and settlement.
        }
        if (!this.active.has(child)) return;
        const timer = setTimeout(() => {
            if (!this.active.has(child)) return;
            try {
                child.kill('SIGKILL');
            } catch {
                // The exit/error event still owns reaping and settlement.
            }
        }, this.terminationGraceMs);
        this.active.set(child, timer);
    }
}

function spawnCli(
    snapshot: SubjectAdapterSnapshot,
    inputs: CampaignInputSnapshot,
    args: readonly string[],
): CampaignChildProcess {
    return spawn(process.execPath, [snapshot.cliFile, ...args], {
        cwd: process.cwd(),
        stdio: 'inherit',
        env: {
            ...process.env,
            [BENCHMARK_ROOT_ENV]: BENCHMARK_ROOT,
            [CAMPAIGN_CONFIG_PATH_ENV]: inputs.configPath,
            [CAMPAIGN_MODELS_PATH_ENV]: inputs.modelsPath,
            [CAMPAIGN_DATA_ROOT_ENV]: inputs.dataRoot,
            [CAMPAIGN_JUDGE_BUNDLE_ROOT_ENV]: inputs.judgeBundleRoot,
        },
    });
}

function requireSnapshot(snapshot: SubjectAdapterSnapshot | null): SubjectAdapterSnapshot {
    if (snapshot === null) throw new Error('Campaign subject adapter snapshot is unavailable');
    return snapshot;
}

function asError(error: unknown, fallback: string): Error {
    return error instanceof Error ? error : new Error(fallback);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
