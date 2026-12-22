import {commandOutput} from './process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
    AttemptCheckpoint,
    BenchmarkConfig,
    FeatureBenchInstance,
    Prediction,
    RuntimeSignature,
} from './contracts';
import type {CredentialSeed} from './credentials';
import {runtimeSignature} from './dataset';
import {
    buildBaseImages,
    buildTaskWorker,
    dockerImageId,
    startManagedServer,
    type ManagedServer,
} from './docker';
import {FeatureBenchSproutClient} from './client';
import {openRunArtifacts, writeManifest, writePredictions, type RunArtifacts} from './artifacts';
import {runAttempt} from './orchestrator';
import {BENCHMARK_ROOT, REPOSITORY_ROOT, UPSTREAM_ROOT} from './paths';

export type BenchmarkManifest = {
    schemaVersion: 2;
    createdAt: string;
    completedAt: string;
    upstreamCommit: string;
    repositoryCommit: string;
    repositoryDirty: boolean;
    repositoryStatusSha256: string;
    benchmarkSourceSha256: string;
    dataset: {
        name: 'LiberCoders/FeatureBench';
        split: string;
        revision: string;
        sha256: string;
        selectedInstanceIds: string[];
    };
    sprout: BenchmarkConfig['sprout'];
    run: BenchmarkConfig['run'];
    executionPolicy: {
        cleanRoom: true;
        imageSourceSanitization: {
            testbed: 'remapped-to-workspace';
            backup: 'removed';
        };
        network: 'restricted-provider-only';
    };
    grader: {
        implementation: 'featurebench-official-fb-eval';
        deterministic: true;
        llmJudge: false;
        execution: 'host-harness';
    };
    images: {
        server: {tag: string; imageId: string};
        serverBase: {tag: string; imageId: string};
        workerBase: {tag: string; imageId: string};
        evalWorker: {tag: string; imageId: string};
    };
    runtimeSignatures: Array<RuntimeSignature & {
        sourceImageId: string;
        workerImage: string;
        workerImageId: string;
        serverImageId: string;
        serverLog: string;
    }>;
    models: Array<{provider: string | null; model: string | null; reasoningEffort: string | null}>;
    totals: {
        attempts: number;
        completed: number;
        flowFailed: number;
    };
};

export async function runBenchmark(options: {
    instances: FeatureBenchInstance[];
    datasetSha: string;
    datasetRevision: string;
    config: BenchmarkConfig;
    credential: CredentialSeed;
    output: string;
    resume: boolean;
    rebuild: boolean;
}): Promise<{artifacts: RunArtifacts; manifest: BenchmarkManifest; checkpoints: AttemptCheckpoint[]}> {
    const artifacts = openRunArtifacts(options.output);
    const createdAt = new Date().toISOString();
    await buildBaseImages(options.config, options.rebuild);
    const images = await resolvedBaseImages(options.config);
    const groups = groupByRuntime(options.instances);
    const results = new Map<string, AttemptCheckpoint>();
    const runtimeExecutions: BenchmarkManifest['runtimeSignatures'] = [];
    for (const group of groups) {
        const workerImage = await buildTaskWorker(options.config, group.signature, options.rebuild);
        const server = await startManagedServer(
            options.config,
            workerImage,
            group.signature,
            artifacts.sprout,
        );
        runtimeExecutions.push({
            ...group.signature,
            sourceImageId: await dockerImageId(group.signature.imageName),
            workerImage: workerImage.tag,
            workerImageId: workerImage.imageId,
            serverImageId: server.serverImageId,
            serverLog: path.relative(artifacts.root, server.logFile),
        });
        const disposeSignals = installSignalCleanup(server);
        try {
            const client = new FeatureBenchSproutClient(
                server.baseUrl,
                options.config.server.requestTimeoutMs,
                options.config.sprout,
            );
            await client.seedCredentials(options.credential);
            const jobs = group.instances.flatMap((instance) =>
                Array.from({length: options.config.run.attempts}, (_, index) => ({
                    instance,
                    attempt: index + 1,
                }))
            );
            await runConcurrent(jobs.map(({instance, attempt}) => async () => {
                    const checkpoint = await runAttempt({
                        instance,
                        attempt,
                    mode: options.config.run.mode,
                    datasetSha: options.datasetSha,
                    client,
                        artifacts,
                        resume: options.resume,
                    });
                    results.set(resultKey(instance.instance_id, attempt), checkpoint);
                    const completed = results.size;
                    const total = options.instances.length * options.config.run.attempts;
                    process.stdout.write(
                        `[${completed}/${total}] ${instance.instance_id} attempt=${attempt} ${checkpoint.status}\n`,
                    );
                }),
                options.config.run.concurrency,
            );
        } finally {
            disposeSignals();
            await server.stop();
        }
    }
    const checkpoints = options.instances.flatMap((instance) =>
        Array.from({length: options.config.run.attempts}, (_, index) => {
            const result = results.get(resultKey(instance.instance_id, index + 1));
            if (result === undefined) throw new Error(`Missing result for ${instance.instance_id} attempt ${index + 1}`);
            return result;
        })
    );
    writePredictions(artifacts.baseline, checkpoints.map((checkpoint) =>
        predictionForCheckpoint(checkpoint, 'p0', options.config.sprout.provider)
    ));
    if (options.config.run.mode === 'plan-develop-review-fix') {
        writePredictions(artifacts.reviewed, checkpoints.map((checkpoint) =>
            predictionForCheckpoint(checkpoint, 'p1', options.config.sprout.provider)
        ));
    }
    const manifest: BenchmarkManifest = {
        schemaVersion: 2,
        createdAt,
        completedAt: new Date().toISOString(),
        upstreamCommit: await gitCommit(UPSTREAM_ROOT),
        repositoryCommit: await gitCommit(REPOSITORY_ROOT),
        ...await repositoryState(),
        dataset: {
            name: 'LiberCoders/FeatureBench',
            split: options.config.dataset.split,
            revision: options.datasetRevision,
            sha256: options.datasetSha,
            selectedInstanceIds: options.instances.map(({instance_id}) => instance_id),
        },
        sprout: options.config.sprout,
        run: options.config.run,
        executionPolicy: {
            cleanRoom: true,
            imageSourceSanitization: {
                testbed: 'remapped-to-workspace',
                backup: 'removed',
            },
            network: 'restricted-provider-only',
        },
        grader: {
            implementation: 'featurebench-official-fb-eval',
            deterministic: true,
            llmJudge: false,
            execution: 'host-harness',
        },
        images,
        runtimeSignatures: runtimeExecutions,
        models: modelsUsed(checkpoints),
        totals: {
            attempts: checkpoints.length,
            completed: checkpoints.filter(({status}) => status === 'completed').length,
            flowFailed: checkpoints.filter(({status}) => status === 'flow_failed').length,
        },
    };
    writeManifest(artifacts, manifest);
    return {artifacts, manifest, checkpoints};
}

function groupByRuntime(instances: FeatureBenchInstance[]): Array<{
    signature: RuntimeSignature;
    instances: FeatureBenchInstance[];
}> {
    const groups = new Map<string, {signature: RuntimeSignature; instances: FeatureBenchInstance[]}>();
    for (const instance of instances) {
        const signature = runtimeSignature(instance);
        if (signature.needGpu) {
            throw new Error(`FeatureBench task ${instance.instance_id} requires a GPU; CPU-only v1 rejects it`);
        }
        const group = groups.get(signature.digest) ?? {signature, instances: []};
        group.instances.push(instance);
        groups.set(signature.digest, group);
    }
    return [...groups.values()];
}

async function runConcurrent(
    operations: Array<() => Promise<void>>,
    concurrency: number,
): Promise<void> {
    let cursor = 0;
    const workers = Array.from({
        length: Math.min(concurrency, Math.max(operations.length, 1)),
    }, async () => {
        while (cursor < operations.length) {
            const index = cursor;
            cursor += 1;
            const operation = operations[index];
            if (operation !== undefined) await operation();
        }
    });
    await Promise.all(workers);
}

export function predictionForCheckpoint(
    checkpoint: AttemptCheckpoint,
    phase: 'p0' | 'p1',
    provider: BenchmarkConfig['sprout']['provider'],
): Prediction {
    const patch = phase === 'p0'
        ? checkpoint.p0Patch ?? ''
        : checkpoint.p1Patch ?? checkpoint.p0Patch ?? '';
    return {
        instance_id: checkpoint.instanceId,
        n_attempt: checkpoint.attempt,
        model_patch: patch,
        agent: 'sprout',
        model: `sprout/${provider}`,
        task_metadata: {
            phase,
            mode: checkpoint.mode,
            flowStatus: checkpoint.status,
            failureStage: checkpoint.failureStage,
            repairDisposition: checkpoint.repairDisposition,
        },
        success: checkpoint.status === 'completed',
        error: checkpoint.status === 'flow_failed'
            ? `Sprout flow failed at ${checkpoint.failureStage ?? 'unknown stage'}`
            : null,
    };
}

async function gitCommit(directory: string): Promise<string> {
    return (await commandOutput('git', ['rev-parse', 'HEAD'], {cwd: directory})).trim();
}

async function repositoryState(): Promise<Pick<
    BenchmarkManifest,
    'repositoryDirty' | 'repositoryStatusSha256' | 'benchmarkSourceSha256'
>> {
    const status = await commandOutput(
        'git',
        ['status', '--porcelain=v1', '--untracked-files=all'],
        {cwd: REPOSITORY_ROOT},
    );
    return {
        repositoryDirty: status.trim().length > 0,
        repositoryStatusSha256: createHash('sha256').update(status).digest('hex'),
        benchmarkSourceSha256: hashBenchmarkSource(),
    };
}

function hashBenchmarkSource(): string {
    const hash = createHash('sha256');
    const excluded = new Set(['.artifacts', '.state', 'dist', 'node_modules', 'upstream']);
    const visit = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, {withFileTypes: true})
            .sort((left, right) => left.name.localeCompare(right.name))) {
            if (entry.isDirectory() && excluded.has(entry.name)) continue;
            const file = path.join(directory, entry.name);
            const relative = path.relative(BENCHMARK_ROOT, file);
            if (entry.isDirectory() && !entry.isSymbolicLink()) {
                visit(file);
            } else if (entry.isFile()) {
                hash.update(relative).update('\0').update(fs.readFileSync(file)).update('\0');
            } else if (entry.isSymbolicLink()) {
                hash.update(relative).update('\0').update(fs.readlinkSync(file)).update('\0');
            }
        }
    };
    visit(BENCHMARK_ROOT);
    return hash.digest('hex');
}

async function resolvedBaseImages(config: BenchmarkConfig): Promise<BenchmarkManifest['images']> {
    const serverBase = `${config.server.image}-base`;
    const evalWorker = `${config.server.baseWorkerImage}-eval`;
    return {
        server: {tag: config.server.image, imageId: await dockerImageId(config.server.image)},
        serverBase: {tag: serverBase, imageId: await dockerImageId(serverBase)},
        workerBase: {
            tag: config.server.baseWorkerImage,
            imageId: await dockerImageId(config.server.baseWorkerImage),
        },
        evalWorker: {tag: evalWorker, imageId: await dockerImageId(evalWorker)},
    };
}

function modelsUsed(checkpoints: AttemptCheckpoint[]): BenchmarkManifest['models'] {
    const unique = new Map<string, BenchmarkManifest['models'][number]>();
    for (const checkpoint of checkpoints) {
        for (const attempts of Object.values(checkpoint.stageHistory)) {
            for (const stage of attempts) {
                for (const agentRun of stage.agentRuns) {
                    const run = agentRun.trace?.run;
                    const value = {
                        provider: run?.provider ?? null,
                        model: run?.model ?? null,
                        reasoningEffort: run?.reasoningEffort ?? null,
                    };
                    unique.set(JSON.stringify(value), value);
                }
            }
        }
    }
    return [...unique.values()];
}

function resultKey(instanceId: string, attempt: number): string {
    return `${instanceId}\u0000${attempt}`;
}

function installSignalCleanup(server: ManagedServer): () => void {
    type Signal = 'SIGINT' | 'SIGTERM';
    let active = true;
    const stop = (signal: Signal): void => {
        if (!active) return;
        dispose();
        void server.stop().finally(() => process.kill(process.pid, signal));
    };
    const handlers: Record<Signal, () => void> = {
        SIGINT: () => stop('SIGINT'),
        SIGTERM: () => stop('SIGTERM'),
    };
    const dispose = (): void => {
        if (!active) return;
        active = false;
        process.removeListener('SIGINT', handlers.SIGINT);
        process.removeListener('SIGTERM', handlers.SIGTERM);
    };
    process.once('SIGINT', handlers.SIGINT);
    process.once('SIGTERM', handlers.SIGTERM);
    return dispose;
}
