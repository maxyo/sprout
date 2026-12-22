import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {parseArguments, integerValue, valueOf, valuesOf} from './args';
import {HttpSproutClient} from './client';
import {benchmarkConfigFingerprint, runBenchmarkCampaign} from './campaign';
import {BenchmarkConfigSchema, DatasetNameSchema, QuestionTypeSchema} from './contracts';
import {loadConfig} from './config';
import {loadCredentialSeed} from './credentials';
import {loadDataset, selectQuestions} from './dataset';
import {
    buildSproutBenchmarkImage,
    resolveManagedServerImageContract,
    startManagedServer,
    type ManagedServer,
    type ManagedServerImageContract,
} from './docker';
import {FormationJobMonitor} from './formation';
import {mergeBenchmarkRuns} from './merge';
import {
    ARTIFACTS_ROOT,
    ensureBenchmarkDirectories,
    resolveContainedPath,
    UPSTREAM_ROOT,
} from './paths';
import {generateSproutDiagnosticHtmlReport, generateSproutHtmlReport} from './report';
import {prepareBenchmarkRun, runBenchmark} from './runner';
import {setupBenchmark} from './setup';
import {
    prepareSproutEvaluation,
    loadEvaluationSource,
    resolveSproutEvaluationLeaseTarget,
    runSproutEvaluator,
} from './sprout-evaluator';
import {
    LONGMEM_RETRIEVAL_CONTRACT,
    assertConfigUsesModelProvider,
    loadModelBindings,
    modelContractFingerprint,
    type ModelBindings,
} from './models';
import {acquireOutputLease, type OutputLease} from './output-lease';
import {
    createRetryableCleanup,
    throwIfAborted,
    withProcessTermination,
} from './termination';
import {
    assertCurrentSubjectAdapter,
    createSubjectAdapterSnapshot,
    currentSubjectAdapterContract,
} from './adapter-integrity';
import {createCampaignInputSnapshot} from './campaign-input-snapshot';

async function main(): Promise<void> {
    ensureBenchmarkDirectories();
    const args = parseArguments(process.argv.slice(2));
    switch (args.command) {
        case 'setup': {
            if (args.flags.has('with-judge')) {
                throw new Error('--with-judge was removed with the unsafe official evaluator backend');
            }
            const datasetValues = valuesOf(args, 'dataset');
            const datasets = datasetValues.length === 0
                ? [DatasetNameSchema.parse('oracle')]
                : datasetValues.flatMap((value) => value.split(',')).map((value) => DatasetNameSchema.parse(value));
            await setupBenchmark({
                datasets,
                force: args.flags.has('force'),
            });
            return;
        }
        case 'sprout-build': {
            const config = loadConfig();
            loadModelBindings();
            await buildSproutBenchmarkImage(config.server.image);
            return;
        }
        case 'validate': {
            const config = loadConfig();
            const models = loadModelBindings();
            assertConfigUsesModelProvider(config.sprout.provider, models);
            const loaded = loadDataset(config.dataset);
            process.stdout.write(
                `valid: ${loaded.questions.length} questions, upstream=${UPSTREAM_ROOT}, `
                + `sha256=${loaded.sha256}, models=${modelContractFingerprint(models)}, `
                + `retrieval=${LONGMEM_RETRIEVAL_CONTRACT.profile}\n`,
            );
            return;
        }
        case 'evaluate': {
            const base = loadConfig();
            const dataset = DatasetNameSchema.parse(valueOf(args, 'dataset') ?? base.dataset);
            const hypotheses = valueOf(args, 'hypotheses');
            if (hypotheses === undefined) {
                throw new Error('--hypotheses must be relative to benchmarks/longmemeval/.artifacts');
            }
            const backend = valueOf(args, 'backend') ?? 'sprout';
            if (backend !== 'sprout') {
                throw new Error('--backend must be sprout; the unsafe official backend was removed');
            }
            if (valueOf(args, 'judge') !== undefined) {
                throw new Error('--judge is not supported; models.json defines the Sprout judge');
            }
            const config = configWithRuntimeOverrides(base, args, dataset);
            const models = loadModelBindings();
            assertConfigUsesModelProvider(config.sprout.provider, models);
            const loaded = loadDataset(dataset);
            const evaluationLeaseTarget = resolveSproutEvaluationLeaseTarget(hypotheses);
            await withLeasedOperation(evaluationLeaseTarget, async (signal, writerLease) => {
                const source = loadEvaluationSource({
                    hypotheses,
                    datasetName: dataset,
                    datasetSha256: loaded.sha256,
                    questions: loaded.questions,
                    models,
                    writerLease,
                });
                const imageContract = await resolveManagedServerImageContract(
                    config.server.image,
                    signal,
                );
                const prepared = prepareSproutEvaluation({
                    hypotheses,
                    datasetName: dataset,
                    datasetSha256: loaded.sha256,
                    questions: loaded.questions,
                    models,
                    requestedRuntimeMode: config.sprout.runtimeMode,
                    imageContract,
                    source,
                    resume: args.flags.has('resume'),
                    writerLease,
                });
                const context = prepared.complete
                    ? null
                    : await openSproutContext(config, models, imageContract, signal);
                try {
                    const summary = await runSproutEvaluator({
                        hypotheses,
                        questions: loaded.questions,
                        datasetSha256: loaded.sha256,
                        imageContract,
                        config,
                        client: context?.client ?? null,
                        resume: args.flags.has('resume'),
                        models,
                        signal,
                        writerLease,
                        prepared,
                    });
                    const report = generateSproutHtmlReport({
                        hypotheses,
                        datasetName: dataset,
                        datasetSha256: loaded.sha256,
                        questions: loaded.questions,
                        config,
                        models,
                        writerLease,
                    });
                    process.stdout.write(
                        `accuracy=${summary.correct}/${summary.total} (${summary.accuracy.toFixed(4)})\n`
                        + `judgeTokens=${JSON.stringify(summary.tokens)}\n`
                        + `results=${summary.outputFile}\n`
                        + `report=${report.reportFile}\n`,
                    );
                } finally {
                    await context?.close();
                }
            });
            return;
        }
        case 'report': {
            const hypotheses = valueOf(args, 'hypotheses');
            if (hypotheses === undefined) {
                throw new Error('--hypotheses must be relative to benchmarks/longmemeval/.artifacts');
            }
            if (args.flags.has('diagnostic')) {
                const report = generateSproutDiagnosticHtmlReport({hypotheses});
                process.stdout.write(
                    `report=${report.reportFile}\n`
                    + `failed=${report.failed}\n`,
                );
                return;
            }
            const base = loadConfig();
            const dataset = DatasetNameSchema.parse(valueOf(args, 'dataset') ?? base.dataset);
            const loaded = loadDataset(dataset);
            const config = configWithRuntimeOverrides(base, args, dataset);
            const models = loadModelBindings();
            const report = generateSproutHtmlReport({
                hypotheses,
                datasetName: dataset,
                datasetSha256: loaded.sha256,
                questions: loaded.questions,
                config,
                models,
            });
            process.stdout.write(
                `report=${report.reportFile}\n`
                + `accuracy=${report.correct}/${report.total}\n`,
            );
            return;
        }
        case 'merge': {
            const inputs = valuesOf(args, 'input');
            const output = valueOf(args, 'output');
            if (output === undefined) throw new Error('merge requires --output');
            const manifest = mergeBenchmarkRuns({inputs, output});
            process.stdout.write(
                `merged=${manifest.totals.completed} shards=${manifest.campaign?.shardCount ?? 0}\n`
                + `artifacts=${path.join(ARTIFACTS_ROOT, output)}\n`,
            );
            return;
        }
        case 'campaign': {
            const base = loadConfig();
            const dataset = DatasetNameSchema.parse(valueOf(args, 'dataset') ?? base.dataset);
            const offset = integerValue(valueOf(args, 'offset'), base.run.offset, '--offset');
            const requestedCount = integerValue(valueOf(args, 'limit'), base.run.limit, '--limit');
            const shardSize = integerValue(valueOf(args, 'shard-size'), 1, '--shard-size');
            const workers = integerValue(valueOf(args, 'workers'), 3, '--workers');
            const output = valueOf(args, 'output');
            if (output === undefined) throw new Error('campaign requires --output');
            const loaded = loadDataset(dataset);
            const selectedCount = selectQuestions(loaded.questions, {
                limit: requestedCount,
                offset,
                questionTypes: [],
                perType: null,
            }).length;
            if (selectedCount !== requestedCount) {
                throw new Error(
                    `Campaign requested ${requestedCount} questions at offset ${offset}, `
                    + `but the dataset contains only ${selectedCount}`,
                );
            }
            if (selectedCount > 20 && !args.flags.has('allow-expensive-run')) {
                throw new Error(
                    `Refusing to launch ${selectedCount} questions without --allow-expensive-run`,
                );
            }
            const models = loadModelBindings();
            assertConfigUsesModelProvider(base.sprout.provider, models);
            const imageContract = await resolveManagedServerImageContract(
                base.server.image,
                undefined,
            );
            const subjectAdapter = currentSubjectAdapterContract();
            const inputSnapshot = createCampaignInputSnapshot({
                dataset,
                benchmarkConfigFingerprint: benchmarkConfigFingerprint(base),
                datasetSha256: loaded.sha256,
                modelContractFingerprint: modelContractFingerprint(models),
                judgeBundleSha256: imageContract.judgeBundleSha256,
            });
            const port = Number(new URL(base.server.baseUrl).port || 80);
            const manifest = await withProcessTermination((signal) => runBenchmarkCampaign({
                dataset,
                offset,
                count: selectedCount,
                shardSize,
                workers,
                basePort: integerValue(valueOf(args, 'base-port'), port, '--base-port'),
                output,
                resume: args.flags.has('resume'),
                executionContract: {
                    benchmarkConfigFingerprint: benchmarkConfigFingerprint(base),
                    datasetSha256: loaded.sha256,
                    modelContractFingerprint: modelContractFingerprint(models),
                    runtimeImageId: imageContract.imageId,
                    judgeBundleSha256: imageContract.judgeBundleSha256,
                    subjectAdapterSha256: subjectAdapter.sha256,
                    inputSnapshotSha256: inputSnapshot.sha256,
                    agentName: base.sprout.agentName,
                    provider: base.sprout.provider,
                    runtimeMode: base.sprout.runtimeMode,
                    credentialKind: base.sprout.credentialKind,
                    requestTimeoutMs: base.server.requestTimeoutMs,
                },
                signal,
            }));
            process.stdout.write(
                `campaign=${manifest.totals.completed} shards=${manifest.campaign?.shardCount ?? 0}\n`
                + `artifacts=${path.join(ARTIFACTS_ROOT, output)}\n`,
            );
            return;
        }
        case 'run': {
            await runCommand(args);
            return;
        }
        case 'help':
            printHelp();
            return;
        default:
            throw new Error(`Unknown command: ${args.command}`);
    }
}

async function runCommand(args: ReturnType<typeof parseArguments>): Promise<void> {
    const base = loadConfig();
    const expectedConfigFingerprint = valueOf(args, 'expected-config-fingerprint');
    const currentConfigFingerprint = benchmarkConfigFingerprint(base);
    if (
        expectedConfigFingerprint !== undefined
        && expectedConfigFingerprint !== currentConfigFingerprint
    ) {
        throw new Error(
            `Campaign benchmark config changed after planning: `
            + `${currentConfigFingerprint} != ${expectedConfigFingerprint}`,
        );
    }
    const dataset = DatasetNameSchema.parse(valueOf(args, 'dataset') ?? base.dataset);
    const limit = integerValue(valueOf(args, 'limit'), base.run.limit, '--limit');
    const offset = integerValue(valueOf(args, 'offset'), base.run.offset, '--offset');
    const concurrency = integerValue(
        valueOf(args, 'concurrency'),
        base.run.concurrency,
        '--concurrency',
    );
    const perTypeRaw = valueOf(args, 'per-type');
    const perType = perTypeRaw === undefined ? null : integerValue(perTypeRaw, 0, '--per-type');
    const questionTypes = valuesOf(args, 'question-type')
        .flatMap((value) => value.split(','))
        .map((value) => QuestionTypeSchema.parse(value));
    const config = configWithRuntimeOverrides({
        ...base,
        run: {limit, offset, concurrency},
    }, args, dataset);
    if (config.run.concurrency !== 1) {
        throw new Error('LongMemEval formation runs require --concurrency 1 for token attribution');
    }
    const models = loadModelBindings();
    assertConfigUsesModelProvider(config.sprout.provider, models);
    const loaded = loadDataset(dataset);
    const expectedDatasetSha256 = valueOf(args, 'expected-dataset-sha256');
    if (expectedDatasetSha256 !== undefined && expectedDatasetSha256 !== loaded.sha256) {
        throw new Error(
            `Campaign dataset changed after planning: ${loaded.sha256} != ${expectedDatasetSha256}`,
        );
    }
    const expectedModelFingerprint = valueOf(args, 'expected-model-contract-fingerprint');
    const currentModelFingerprint = modelContractFingerprint(models);
    if (
        expectedModelFingerprint !== undefined
        && expectedModelFingerprint !== currentModelFingerprint
    ) {
        throw new Error(
            `Campaign models.json changed after planning: `
            + `${currentModelFingerprint} != ${expectedModelFingerprint}`,
        );
    }
    const questions = selectQuestions(loaded.questions, {
        limit,
        offset,
        questionTypes,
        perType,
    });
    if (questions.length === 0) throw new Error('Question selection is empty');
    if (questions.length > 20 && !args.flags.has('allow-expensive-run')) {
        throw new Error(
            `Refusing to launch ${questions.length} questions without --allow-expensive-run`,
        );
    }
    const output = valueOf(args, 'output')
        ?? `${dataset}-${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomUUID().slice(0, 8)}`;
    if (path.isAbsolute(output)) throw new Error('--output must be relative to .artifacts');

    const outputDirectory = resolveContainedPath(ARTIFACTS_ROOT, output);
    await withLeasedOperation(outputDirectory, async (signal, writerLease) => {
        const subjectAdapter = createSubjectAdapterSnapshot().contract;
        const expectedSubjectAdapter = valueOf(args, 'expected-subject-adapter-sha256');
        if (expectedSubjectAdapter !== undefined) {
            assertCurrentSubjectAdapter(expectedSubjectAdapter);
        }
        const imageContract = await resolveManagedServerImageContract(config.server.image, signal);
        const expectedJudgeBundle = valueOf(args, 'expected-judge-bundle-sha256');
        if (
            expectedJudgeBundle !== undefined
            && expectedJudgeBundle !== imageContract.judgeBundleSha256
        ) {
            throw new Error(
                `Campaign judge bundle changed after planning: `
                + `${imageContract.judgeBundleSha256} != ${expectedJudgeBundle}`,
            );
        }
        const expectedCampaignInput = valueOf(args, 'expected-campaign-input-sha256');
        if (expectedCampaignInput !== undefined) {
            const inputSnapshot = createCampaignInputSnapshot({
                dataset,
                benchmarkConfigFingerprint: currentConfigFingerprint,
                datasetSha256: loaded.sha256,
                modelContractFingerprint: currentModelFingerprint,
                judgeBundleSha256: imageContract.judgeBundleSha256,
            });
            if (inputSnapshot.sha256 !== expectedCampaignInput) {
                throw new Error(
                    `Campaign input snapshot changed after planning: `
                    + `${inputSnapshot.sha256} != ${expectedCampaignInput}`,
                );
            }
        }
        const runOptions = {
            datasetName: dataset,
            datasetSha256: loaded.sha256,
            questions,
            config,
            output,
            resume: args.flags.has('resume'),
            models,
            runtimeImageId: imageContract.imageId,
            judgeBundleSha256: imageContract.judgeBundleSha256,
            subjectAdapterSha256: subjectAdapter.sha256,
            campaignInputSha256: expectedCampaignInput ?? null,
            selectionStrategy: perType === null ? 'deterministic_stratified' : 'per_stratum',
            signal,
            writerLease,
        } as const;
        const prepared = prepareBenchmarkRun(runOptions);
        const context = prepared.complete
            ? null
            : await openSproutContext(config, models, imageContract, signal);
        let manifest: Awaited<ReturnType<typeof runBenchmark>>;
        try {
            manifest = await runBenchmark({
                ...runOptions,
                client: context?.client ?? null,
                formationJobs: context?.formationJobs ?? null,
                prepared,
            });
        } finally {
            await context?.close();
        }
        process.stdout.write(
            `completed=${manifest.totals.completed} failed=${manifest.totals.failed}\n`
            + `formation=${JSON.stringify(manifest.totals.formation)}\n`
            + `formationTokens=${JSON.stringify(manifest.totals.formationTokens)}\n`
            + `artifacts=${path.join(ARTIFACTS_ROOT, output)}\n`,
        );
        if (manifest.totals.failed > 0) process.exitCode = 1;
    });
}

function configWithRuntimeOverrides(
    base: ReturnType<typeof loadConfig>,
    args: ReturnType<typeof parseArguments>,
    dataset: ReturnType<typeof DatasetNameSchema.parse>,
): ReturnType<typeof loadConfig> {
    if (args.flags.has('external-server')) {
        throw new Error(
            'LongMemEval does not accept external Sprout servers because their runtime and '
            + 'in-flight work cannot be attested or safely recovered.',
        );
    }
    const baseUrl = valueOf(args, 'server-url') ?? base.server.baseUrl;
    const requestTimeoutMs = integerValue(
        valueOf(args, 'request-timeout-ms'),
        base.server.requestTimeoutMs,
        '--request-timeout-ms',
    );
    return BenchmarkConfigSchema.parse({
        ...base,
        dataset,
        server: {
            ...base.server,
            baseUrl,
            requestTimeoutMs,
            ...(valueOf(args, 'server-image') === undefined
                ? {}
                : {image: valueOf(args, 'server-image')}),
        },
        sprout: {
            ...base.sprout,
            ...(valueOf(args, 'agent') === undefined ? {} : {agentName: valueOf(args, 'agent')}),
            ...(valueOf(args, 'provider') === undefined ? {} : {provider: valueOf(args, 'provider')}),
            ...(valueOf(args, 'runtime-mode') === undefined
                ? {}
                : {runtimeMode: valueOf(args, 'runtime-mode')}),
            ...(valueOf(args, 'credential-kind') === undefined
                ? {}
                : {credentialKind: valueOf(args, 'credential-kind')}),
        },
    });
}

type SproutContext = Readonly<{
    client: HttpSproutClient;
    formationJobs: FormationJobMonitor;
    imageId: string;
    judgeBundleSha256: string;
    close(): Promise<void>;
}>;

/* eslint-disable no-unused-vars */
type LeasedOperation<T> = (
    signal: AbortSignal,
    writerLease: OutputLease,
) => Promise<T>;

/* eslint-enable no-unused-vars */

async function withLeasedOperation<T>(
    writerTarget: string,
    operation: LeasedOperation<T>,
): Promise<T> {
    return withProcessTermination(async (signal) => {
        throwIfAborted(signal);
        const writerLease = acquireOutputLease('writer', writerTarget);
        try {
            return await operation(signal, writerLease);
        } finally {
            writerLease.release();
        }
    });
}

async function openSproutContext(
    config: ReturnType<typeof loadConfig>,
    models: ModelBindings,
    imageContract: ManagedServerImageContract,
    signal?: AbortSignal,
): Promise<SproutContext> {
    let managed: ManagedServer | null = null;
    const stopManaged = createRetryableCleanup(async () => {
        signal?.removeEventListener('abort', abortHandler);
        await managed?.stop();
    });
    const abortHandler = (): void => {
        void stopManaged().catch(() => undefined);
    };
    try {
        managed = await startManagedServer({
            image: config.server.image,
            imageContract,
            baseUrl: config.server.baseUrl,
            runtimeMode: config.sprout.runtimeMode,
            models,
            signal,
        });
        throwIfAborted(signal);
        signal?.addEventListener('abort', abortHandler, {once: true});
        const client = new HttpSproutClient(
            config.server.baseUrl,
            config.server.requestTimeoutMs,
            managed.authorizationToken,
        );
        await client.seedCredentials(loadCredentialSeed(config.sprout));
        return {
            client,
            formationJobs: new FormationJobMonitor(client),
            imageId: managed.imageId,
            judgeBundleSha256: managed.judgeBundleSha256,
            close: stopManaged,
        };
    } catch (error) {
        await stopManaged();
        throw error;
    }
}

function printHelp(): void {
    process.stdout.write(`LongMemEval adapter for Sprout

Commands:
  setup [--dataset oracle|s] [--force]
  sprout-build
  validate
  run [--dataset oracle|s] [--limit N] [--offset N] [--per-type N]
      [--question-type TYPE] [--concurrency N] [--output NAME] [--resume]
      [--server-url URL] [--allow-expensive-run]
  evaluate --hypotheses RUN/hypotheses.jsonl [--dataset oracle|s]
      [--backend sprout] [--resume] [--server-url URL]
  report --hypotheses RUN/hypotheses.jsonl [--dataset oracle|s] [--diagnostic]
  merge --input SHARD [--input SHARD ...] --output CAMPAIGN
  campaign [--dataset oracle|s] [--offset N] [--limit N] [--shard-size 1..20]
      [--workers 1..8] [--base-port PORT] --output CAMPAIGN [--resume]
      [--allow-expensive-run]

Merged campaign outputs are non-resumable; --resume continues their source shards before merge.
`);
}

void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
});
