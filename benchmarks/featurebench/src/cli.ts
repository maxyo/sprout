import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {parseArguments, integerValue, valueOf, valuesOf, type ParsedArguments} from './args';
import {openRunArtifacts} from './artifacts';
import {loadConfig} from './config';
import {
    BenchmarkConfigSchema,
    BenchmarkModeSchema,
    FeatureBenchSplitSchema,
    type BenchmarkConfig,
    type FeatureBenchInstance,
} from './contracts';
import {loadCredentialSeed} from './credentials';
import {loadDataset, runtimeSignature, selectInstances} from './dataset';
import {buildBaseImages, buildTaskWorker} from './docker';
import {evaluateBenchmark} from './evaluator';
import {ARTIFACTS_ROOT, UPSTREAM_ROOT} from './paths';
import {generateReport} from './report';
import {runBenchmark} from './runner';
import {setupBenchmark} from './setup';
import {featureBenchDocuments, featureBenchTask} from './task-adapter';

async function main(): Promise<void> {
    const args = parseArguments(process.argv.slice(2));
    switch (args.command) {
        case 'setup': {
            const config = loadConfig();
            const split = FeatureBenchSplitSchema.parse(valueOf(args, 'split') ?? config.dataset.split);
            await setupBenchmark(config, split, args.flags.has('force'));
            return;
        }
        case 'build': {
            const config = configWithOverrides(loadConfig(), args);
            const loaded = loadDataset(config.dataset.split);
            const instances = selectedInstances(loaded.instances, config, args, false);
            if (instances.length === 0) throw new Error('FeatureBench selection is empty');
            await buildBaseImages(config, args.flags.has('rebuild'));
            const signatures = new Map(instances.map((instance) => {
                const signature = runtimeSignature(instance);
                return [signature.digest, signature] as const;
            }));
            for (const signature of signatures.values()) {
                await buildTaskWorker(config, signature, args.flags.has('rebuild'));
            }
            process.stdout.write(`built=${signatures.size} task worker image(s)\n`);
            return;
        }
        case 'validate': {
            const config = configWithOverrides(loadConfig(), args);
            const loaded = loadDataset(config.dataset.split);
            const instances = selectedInstances(loaded.instances, config, args, true);
            if (instances.length === 0) throw new Error('FeatureBench selection is empty');
            for (const instance of instances) {
                featureBenchTask(instance, loaded.metadata.sha256);
                featureBenchDocuments(instance);
                const signature = runtimeSignature(instance);
                if (signature.needGpu) {
                    throw new Error(`${instance.instance_id} requires a GPU; CPU-only v1 rejects it`);
                }
            }
            process.stdout.write(
                `valid=${instances.length} split=${loaded.metadata.split} `
                + `revision=${loaded.metadata.resolvedRevision} upstream=${UPSTREAM_ROOT}\n`,
            );
            return;
        }
        case 'run': {
            await runCommand(args);
            return;
        }
        case 'evaluate': {
            const output = requiredOutput(args);
            const config = configWithOverrides(loadConfig(), args);
            const artifacts = openRunArtifacts(output);
            const loaded = loadRunDataset(artifacts.root);
            await evaluateBenchmark({
                artifacts,
                metadata: loaded.metadata,
                concurrency: config.run.concurrency,
                force: args.flags.has('force'),
            });
            const report = generateReport(artifacts);
            process.stdout.write(`report=${report.htmlFile}\njson=${report.jsonFile}\n`);
            return;
        }
        case 'report': {
            const artifacts = openRunArtifacts(requiredOutput(args));
            assertRunExists(artifacts.root);
            const report = generateReport(artifacts);
            process.stdout.write(`report=${report.htmlFile}\njson=${report.jsonFile}\n`);
            return;
        }
        case 'help':
            printHelp();
            return;
        default:
            throw new Error(`Unknown command: ${args.command}`);
    }
}

async function runCommand(args: ParsedArguments): Promise<void> {
    const config = configWithOverrides(loadConfig(), args);
    const loaded = loadDataset(config.dataset.split);
    const instances = selectedInstances(loaded.instances, config, args, false);
    if (instances.length === 0) throw new Error('FeatureBench selection is empty');
    const totalAttempts = instances.length * config.run.attempts;
    for (const instance of instances) {
        featureBenchTask(instance, loaded.metadata.sha256);
        featureBenchDocuments(instance);
        if (runtimeSignature(instance).needGpu) {
            throw new Error(`${instance.instance_id} requires a GPU; CPU-only v1 rejects it`);
        }
    }
    if (totalAttempts > 5 && !args.flags.has('allow-expensive-run')) {
        throw new Error(`Refusing to launch ${totalAttempts} attempts without --allow-expensive-run`);
    }
    const output = valueOf(args, 'output') ?? defaultOutput(config);
    const result = await runBenchmark({
        instances,
        datasetSha: loaded.metadata.sha256,
        datasetRevision: loaded.metadata.resolvedRevision,
        config,
        credential: loadCredentialSeed(config.sprout),
        output,
        resume: args.flags.has('resume'),
        rebuild: args.flags.has('rebuild'),
    });
    await evaluateBenchmark({
        artifacts: result.artifacts,
        metadata: loaded.metadata,
        concurrency: config.run.concurrency,
        force: args.flags.has('force-eval'),
    });
    const report = generateReport(result.artifacts);
    process.stdout.write(
        `completed=${result.manifest.totals.completed} flowFailed=${result.manifest.totals.flowFailed}\n`
        + `artifacts=${path.join(ARTIFACTS_ROOT, output)}\nreport=${report.htmlFile}\n`,
    );
}

function configWithOverrides(base: BenchmarkConfig, args: ParsedArguments): BenchmarkConfig {
    const split = FeatureBenchSplitSchema.parse(valueOf(args, 'split') ?? base.dataset.split);
    const mode = BenchmarkModeSchema.parse(valueOf(args, 'mode') ?? base.run.mode);
    return BenchmarkConfigSchema.parse({
        ...base,
        dataset: {...base.dataset, split},
        server: {
            ...base.server,
            ...(valueOf(args, 'base-url') === undefined ? {} : {baseUrl: valueOf(args, 'base-url')}),
        },
        sprout: {
            ...base.sprout,
            ...(valueOf(args, 'provider') === undefined ? {} : {provider: valueOf(args, 'provider')}),
            ...(valueOf(args, 'credential-kind') === undefined
                ? {}
                : {credentialKind: valueOf(args, 'credential-kind')}),
        },
        run: {
            ...base.run,
            mode,
            limit: integerValue(valueOf(args, 'limit'), base.run.limit, '--limit'),
            offset: integerValue(valueOf(args, 'offset'), base.run.offset, '--offset'),
            attempts: integerValue(valueOf(args, 'attempts'), base.run.attempts, '--attempts'),
            concurrency: integerValue(
                valueOf(args, 'concurrency'), base.run.concurrency, '--concurrency',
            ),
        },
    });
}

function selectedInstances(
    instances: FeatureBenchInstance[],
    config: BenchmarkConfig,
    args: ParsedArguments,
    validateAllByDefault: boolean,
): FeatureBenchInstance[] {
    const levels = valuesOf(args, 'level').flatMap(csvValues).map((raw) => {
        const level = Number(raw);
        if (!Number.isInteger(level) || (level !== 1 && level !== 2)) {
            throw new Error('--level must be 1 or 2');
        }
        return level;
    });
    const limit = validateAllByDefault && valueOf(args, 'limit') === undefined
        ? instances.length
        : config.run.limit;
    return selectInstances(instances, {
        taskIds: valuesOf(args, 'task-id').flatMap(csvValues),
        repos: valuesOf(args, 'repo').flatMap(csvValues),
        levels,
        offset: config.run.offset,
        limit,
    });
}

function csvValues(value: string): string[] {
    return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function requiredOutput(args: ParsedArguments): string {
    const output = valueOf(args, 'output');
    if (output === undefined) throw new Error('--output is required');
    return output;
}

const RunManifestDatasetSchema = z.object({
    dataset: z.object({
        name: z.literal('LiberCoders/FeatureBench'),
        split: FeatureBenchSplitSchema,
        revision: z.string().regex(/^[0-9a-f]{40}$/u),
        sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    }).passthrough(),
}).passthrough();

function loadRunDataset(root: string): ReturnType<typeof loadDataset> {
    const file = assertRunExists(root);
    const manifest = RunManifestDatasetSchema.parse(
        JSON.parse(fs.readFileSync(file, 'utf8')) as unknown,
    );
    const loaded = loadDataset(manifest.dataset.split);
    if (loaded.metadata.sha256 !== manifest.dataset.sha256
        || loaded.metadata.resolvedRevision !== manifest.dataset.revision) {
        throw new Error('Run manifest does not match the local immutable FeatureBench dataset snapshot');
    }
    return loaded;
}

function assertRunExists(root: string): string {
    const file = path.join(root, 'manifest.json');
    if (!fs.existsSync(file)) throw new Error(`FeatureBench run manifest was not found: ${file}`);
    return file;
}

function defaultOutput(config: BenchmarkConfig): string {
    const timestamp = new Date().toISOString().replace(/[:.]/gu, '-');
    return `${config.dataset.split}-${config.run.mode}-${timestamp}-${randomUUID().slice(0, 8)}`;
}

function printHelp(): void {
    process.stdout.write(`FeatureBench adapter for Sprout

Commands:
  setup [--split fast|lite|full] [--force]
  build [selection options] [--rebuild]
  validate [selection options]
  run [selection options] [--mode plan-develop|plan-develop-review-fix]
      [--attempts N] [--concurrency N] [--output NAME] [--resume]
      [--provider codex|claude] [--credential-kind KIND]
      [--base-url http://127.0.0.1:PORT]
      [--rebuild] [--force-eval] [--allow-expensive-run]
  evaluate --output NAME [--split fast|lite|full] [--concurrency N] [--force]
  report --output NAME

Selection options:
  --split fast|lite|full  --limit N  --offset N
  --task-id ID[,ID]      --repo OWNER/REPO[,OWNER/REPO]  --level 1|2
`);
}

void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
});
