import path from 'node:path';
import {z} from 'zod';
import {ArtifactStore} from './artifacts';
import {RetrievalProfileSchema} from './contracts';
import {loadValidFixtureDataset} from './fixtures';
import {renderReportJson, renderStandaloneHtmlReport} from './report';
import {
    DEFAULT_TIMEOUT_MS,
    executeRun,
    resolveBenchmarkRoot,
    resolveRepositoryRoot,
    resolveRunPlan,
    type RunOptions,
} from './runner';
import {BENCH_IMAGE, buildImages} from './server';

const USAGE = [
    'Usage:',
    '  cli validate <fixtures-directory>',
    '  cli report <artifacts-root> <output-name>',
    '  cli build-image [--image <name>]',
    '  cli run --tier smoke|nightly|release [--profile fts|fts+vector] [--cases-dir <path>]',
    '          [--artifacts-root <path>] [--output <name>] [--case <id>]... [--trials <n>]',
    '          [--server-url <url>] [--image <name>] [--build] [--resume] [--dry-run]',
    '          [--timeout-ms <n>]',
].join('\n');

const RunFlagsSchema = z.object({
    tier: z.enum(['smoke', 'nightly', 'release']),
    profile: RetrievalProfileSchema.default('fts'),
    'cases-dir': z.string().min(1).default('cases'),
    'artifacts-root': z.string().min(1).default('.artifacts'),
    output: z.string().min(1).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u).optional(),
    case: z.array(z.string().min(1)).default([]),
    trials: z.coerce.number().int().min(1).max(100).optional(),
    'server-url': z.url().optional(),
    image: z.string().min(1).default(BENCH_IMAGE),
    build: z.boolean().default(false),
    resume: z.boolean().default(false),
    'dry-run': z.boolean().default(false),
    'timeout-ms': z.coerce.number().int().min(1_000).max(3_600_000).default(DEFAULT_TIMEOUT_MS),
}).strict();

const BuildImageFlagsSchema = z.object({
    image: z.string().min(1).default(BENCH_IMAGE),
    'eval-image': z.string().min(1).optional(),
}).strict();

const BOOLEAN_FLAGS = new Set(['build', 'resume', 'dry-run']);
const REPEATABLE_FLAGS = new Set(['case']);

export function parseFlags(argv: readonly string[]): Record<string, unknown> {
    const flags: Record<string, unknown> = {};
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index] ?? '';
        if (!token.startsWith('--')) throw new Error(`Unexpected argument ${token}\n${USAGE}`);
        const [name, inlineValue] = splitFlag(token.slice(2));
        if (BOOLEAN_FLAGS.has(name)) {
            if (inlineValue !== undefined) throw new Error(`Flag --${name} takes no value`);
            flags[name] = true;
            continue;
        }
        const value = inlineValue ?? argv[index + 1];
        if (inlineValue === undefined) index += 1;
        if (value === undefined || value.startsWith('--')) {
            throw new Error(`Flag --${name} needs a value`);
        }
        if (REPEATABLE_FLAGS.has(name)) {
            const existing = flags[name];
            flags[name] = Array.isArray(existing) ? [...existing, value] : [value];
            continue;
        }
        if (name in flags) throw new Error(`Flag --${name} was given twice`);
        flags[name] = value;
    }
    return flags;
}

function splitFlag(token: string): [string, string | undefined] {
    const separator = token.indexOf('=');
    if (separator < 0) return [token, undefined];
    return [token.slice(0, separator), token.slice(separator + 1)];
}

export function resolveRunOptions(argv: readonly string[]): RunOptions {
    const parsed = RunFlagsSchema.safeParse(parseFlags(argv));
    if (!parsed.success) {
        throw new Error(`Invalid run flags: ${parsed.error.issues.map((issue) =>
            `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}\n${USAGE}`);
    }
    const flags = parsed.data;
    if (flags.output === undefined && !flags['dry-run']) {
        throw new Error(`--output is required unless --dry-run is given\n${USAGE}`);
    }
    return {
        tier: flags.tier,
        profile: flags.profile,
        casesDir: flags['cases-dir'],
        artifactsRoot: flags['artifacts-root'],
        outputName: flags.output ?? 'dry-run',
        caseIds: flags.case,
        ...(flags.trials === undefined ? {} : {trials: flags.trials}),
        ...(flags['server-url'] === undefined ? {} : {serverUrl: flags['server-url']}),
        image: flags.image,
        build: flags.build,
        resume: flags.resume,
        dryRun: flags['dry-run'],
        timeoutMs: flags['timeout-ms'],
    };
}

async function runCommand(argv: readonly string[]): Promise<void> {
    const options = resolveRunOptions(argv);
    if (options.dryRun) {
        const plan = resolveRunPlan(options);
        process.stdout.write(`${JSON.stringify({
            tier: plan.tier,
            profile: plan.profile,
            runId: plan.runId,
            caseIds: plan.caseIds,
            skippedCaseIds: plan.skippedCaseIds,
            cells: plan.cells,
            env: plan.env,
            manifestIdentity: plan.manifestIdentity,
            manifestIdentityFingerprint: plan.manifestIdentityFingerprint,
        }, null, 2)}\n`);
        return;
    }
    const benchmarkRoot = resolveBenchmarkRoot();
    if (options.build) {
        await buildImages({
            repositoryRoot: resolveRepositoryRoot(benchmarkRoot),
            image: options.image,
        });
    }
    const summary = await executeRun({...options, benchmarkRoot});
    process.stdout.write(`${JSON.stringify({
        runId: summary.manifest.runId,
        runFingerprint: summary.manifest.runFingerprint,
        checkpoints: summary.checkpoints.length,
        gateFailures: summary.gateFailures,
        skipped: summary.skipped,
        report: summary.reportHtml,
        reportJson: summary.reportJson,
    }, null, 2)}\n`);
    if (summary.gateFailures > 0) process.exitCode = 1;
}

async function buildImageCommand(argv: readonly string[]): Promise<void> {
    const parsed = BuildImageFlagsSchema.safeParse(parseFlags(argv));
    if (!parsed.success) throw new Error(`Invalid build-image flags\n${USAGE}`);
    const benchmarkRoot = resolveBenchmarkRoot();
    const built = await buildImages({
        repositoryRoot: resolveRepositoryRoot(benchmarkRoot),
        image: parsed.data.image,
        ...(parsed.data['eval-image'] === undefined ? {} : {evalImage: parsed.data['eval-image']}),
    });
    process.stdout.write(`${JSON.stringify(built, null, 2)}\n`);
}

function validateCommand(argv: readonly string[]): void {
    const [directory, ...rest] = argv;
    if (directory === undefined || rest.length > 0) throw new Error(USAGE);
    const dataset = loadValidFixtureDataset(path.resolve(directory));
    process.stdout.write(`${JSON.stringify({
        fixtureCount: dataset.fixtures.length,
        datasetSha256: dataset.sha256,
    }, null, 2)}\n`);
}

function reportCommand(argv: readonly string[]): void {
    const [artifactsRoot, outputName, ...rest] = argv;
    if (artifactsRoot === undefined || outputName === undefined || rest.length > 0) {
        throw new Error(USAGE);
    }
    const store = new ArtifactStore(path.resolve(artifactsRoot), outputName);
    const manifest = store.loadManifest();
    if (manifest === null) throw new Error(`Manifest is missing in ${store.outputDirectory}`);
    const checkpoints = store.listCheckpoints(manifest.runFingerprint);
    const html = store.writeHtmlReport(renderStandaloneHtmlReport({manifest, checkpoints}));
    const json = store.writeJsonReport(renderReportJson({manifest, checkpoints}));
    process.stdout.write(`${html}\n${json}\n`);
}

async function main(): Promise<void> {
    const [command, ...argv] = process.argv.slice(2);
    switch (command) {
        case 'validate': return validateCommand(argv);
        case 'report': return reportCommand(argv);
        case 'run': return runCommand(argv);
        case 'build-image': return buildImageCommand(argv);
        default: throw new Error(USAGE);
    }
}

// Guarded so the flag parser can be unit-tested by importing this module.
if (require.main === module) {
    void main().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`${message}\n`);
        process.exitCode = 1;
    });
}
