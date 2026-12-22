import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {BenchmarkConfigSchema, type DatasetName} from './contracts';
import {canonicalSha256} from './canonical-json';
import {datasetPath} from './dataset';
import {ModelBindingsSchema, modelContractFingerprint} from './models';
import {BENCHMARK_ROOT, CONFIG_PATH, STATE_ROOT} from './paths';

export const CAMPAIGN_CONFIG_PATH_ENV = 'LONGMEMEVAL_CONFIG_PATH';
export const CAMPAIGN_MODELS_PATH_ENV = 'LONGMEMEVAL_MODELS_PATH';
export const CAMPAIGN_DATA_ROOT_ENV = 'LONGMEMEVAL_DATA_ROOT';
export const CAMPAIGN_JUDGE_BUNDLE_ROOT_ENV = 'LONGMEMEVAL_JUDGE_BUNDLE_ROOT';

const DATASET_FILE: Record<DatasetName, string> = {
    oracle: 'longmemeval_oracle.json',
    s: 'longmemeval_s_cleaned.json',
};

export type CampaignInputSnapshot = Readonly<{
    sha256: string;
    root: string;
    configPath: string;
    modelsPath: string;
    dataRoot: string;
    judgeBundleRoot: string;
}>;

export function createCampaignInputSnapshot(options: Readonly<{
    dataset: DatasetName;
    benchmarkConfigFingerprint: string;
    datasetSha256: string;
    modelContractFingerprint: string;
    judgeBundleSha256: string;
}>): CampaignInputSnapshot {
    const modelsFile = process.env[CAMPAIGN_MODELS_PATH_ENV] === undefined
        ? path.join(BENCHMARK_ROOT, 'models.json')
        : path.resolve(process.env[CAMPAIGN_MODELS_PATH_ENV]);
    const judgeRoot = process.env[CAMPAIGN_JUDGE_BUNDLE_ROOT_ENV] === undefined
        ? BENCHMARK_ROOT
        : path.resolve(process.env[CAMPAIGN_JUDGE_BUNDLE_ROOT_ENV]);
    const files = [
        {relative: 'config/benchmark.json', source: CONFIG_PATH},
        {relative: 'models.json', source: modelsFile},
        {relative: `data/${DATASET_FILE[options.dataset]}`, source: datasetPath(options.dataset)},
        {
            relative: 'agents/longmemeval-judge.md',
            source: path.join(judgeRoot, 'agents', 'longmemeval-judge.md'),
        },
        {
            relative: 'agents/longmemeval-judge.yaml',
            source: path.join(judgeRoot, 'agents', 'longmemeval-judge.yaml'),
        },
    ] as const;
    const sourceBytes = files.map((file) => ({...file, bytes: readRealFile(file.source)}));
    assertInputContracts(options, sourceBytes);
    const sha256 = digestSnapshot(sourceBytes);
    const snapshotsRoot = path.join(STATE_ROOT, 'campaign-inputs');
    ensurePrivateDirectory(snapshotsRoot);
    const root = path.join(snapshotsRoot, sha256);
    if (!fs.existsSync(root)) {
        const staging = path.join(snapshotsRoot, `.staging-${randomUUID()}`);
        fs.mkdirSync(staging, {mode: 0o700});
        try {
            for (const file of sourceBytes) {
                const destination = path.join(staging, file.relative);
                fs.mkdirSync(path.dirname(destination), {recursive: true, mode: 0o700});
                fs.writeFileSync(destination, file.bytes, {mode: 0o600, flag: 'wx'});
            }
            try {
                fs.renameSync(staging, root);
            } catch (error) {
                if (!isFileSystemError(error, 'EEXIST') && !isFileSystemError(error, 'ENOTEMPTY')) {
                    throw error;
                }
            }
        } finally {
            fs.rmSync(staging, {recursive: true, force: true});
        }
    }
    const snapshotBytes = files.map((file) => ({
        ...file,
        bytes: readRealFile(path.join(root, file.relative)),
    }));
    if (digestSnapshot(snapshotBytes) !== sha256) {
        throw new Error(`Campaign input snapshot ${sha256} failed content verification`);
    }
    assertInputContracts(options, snapshotBytes);
    return Object.freeze({
        sha256,
        root,
        configPath: path.join(root, 'config', 'benchmark.json'),
        modelsPath: path.join(root, 'models.json'),
        dataRoot: path.join(root, 'data'),
        judgeBundleRoot: root,
    });
}

function assertInputContracts(
    options: Readonly<{
        dataset: DatasetName;
        benchmarkConfigFingerprint: string;
        datasetSha256: string;
        modelContractFingerprint: string;
        judgeBundleSha256: string;
    }>,
    files: ReadonlyArray<Readonly<{relative: string; bytes: Buffer}>>,
): void {
    const lookup = new Map(files.map((file) => [file.relative, file.bytes]));
    const config = BenchmarkConfigSchema.parse(JSON.parse(
        requireBytes(lookup, 'config/benchmark.json').toString('utf8'),
    ) as unknown);
    if (canonicalSha256(config) !== options.benchmarkConfigFingerprint) {
        throw new Error('Campaign config snapshot differs from its execution contract');
    }
    const models = ModelBindingsSchema.parse(JSON.parse(
        requireBytes(lookup, 'models.json').toString('utf8'),
    ) as unknown);
    if (modelContractFingerprint(models) !== options.modelContractFingerprint) {
        throw new Error('Campaign models snapshot differs from its execution contract');
    }
    const dataset = requireBytes(lookup, `data/${DATASET_FILE[options.dataset]}`);
    if (createHash('sha256').update(dataset).digest('hex') !== options.datasetSha256) {
        throw new Error('Campaign dataset snapshot differs from its execution contract');
    }
    const judgeHash = createHash('sha256');
    for (const relative of ['agents/longmemeval-judge.md', 'agents/longmemeval-judge.yaml']) {
        judgeHash.update(relative);
        judgeHash.update('\0');
        judgeHash.update(requireBytes(lookup, relative));
        judgeHash.update('\0');
    }
    if (judgeHash.digest('hex') !== options.judgeBundleSha256) {
        throw new Error('Campaign judge bundle snapshot differs from its execution contract');
    }
}

function digestSnapshot(files: ReadonlyArray<Readonly<{relative: string; bytes: Buffer}>>): string {
    const hash = createHash('sha256');
    for (const file of [...files].sort((left, right) => left.relative.localeCompare(right.relative))) {
        hash.update(file.relative);
        hash.update('\0');
        hash.update(file.bytes);
        hash.update('\0');
    }
    return hash.digest('hex');
}

function requireBytes(values: ReadonlyMap<string, Buffer>, relative: string): Buffer {
    const value = values.get(relative);
    if (value === undefined) throw new Error(`Campaign snapshot is missing ${relative}`);
    return value;
}

function readRealFile(file: string): Buffer {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
        throw new Error(`Campaign snapshot input must be a single-link regular file: ${file}`);
    }
    return fs.readFileSync(file);
}

function ensurePrivateDirectory(directory: string): void {
    fs.mkdirSync(directory, {recursive: true, mode: 0o700});
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`Campaign snapshot root must be a real directory: ${directory}`);
    }
    if (typeof process.geteuid === 'function' && stat.uid !== process.geteuid()) {
        throw new Error(`Campaign snapshot root must be owned by the current user: ${directory}`);
    }
    fs.chmodSync(directory, 0o700);
}

function isFileSystemError(error: unknown, code: string): boolean {
    return error instanceof Error
        && 'code' in error
        && (error as NodeJS.ErrnoException).code === code;
}
