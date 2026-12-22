import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
    DatasetMetadataSchema,
    FeatureBenchInstanceSchema,
    type DatasetMetadata,
    type FeatureBenchInstance,
    type FeatureBenchSplit,
    type RuntimeSignature,
} from './contracts';
import {DATA_ROOT} from './paths';

export type LoadedDataset = {
    instances: FeatureBenchInstance[];
    metadata: DatasetMetadata;
};

export function datasetPaths(split: FeatureBenchSplit): {data: string; metadata: string} {
    return {
        data: path.join(DATA_ROOT, `${split}.jsonl`),
        metadata: path.join(DATA_ROOT, `${split}.metadata.json`),
    };
}

export function loadDataset(split: FeatureBenchSplit): LoadedDataset {
    const paths = datasetPaths(split);
    if (!fs.existsSync(paths.data) || !fs.existsSync(paths.metadata)) {
        throw new Error(`FeatureBench ${split} data is missing; run npm run setup -- --split ${split}`);
    }
    const source = fs.readFileSync(paths.data, 'utf8');
    const sha256 = createHash('sha256').update(source).digest('hex');
    const metadata = DatasetMetadataSchema.parse(JSON.parse(fs.readFileSync(paths.metadata, 'utf8')) as unknown);
    if (metadata.sha256 !== sha256) throw new Error(`FeatureBench ${split} dataset checksum mismatch`);
    const instances = source
        .split(/\r?\n/u)
        .filter((line) => line.trim().length > 0)
        .map((line, index) => {
            try {
                return FeatureBenchInstanceSchema.parse(JSON.parse(line) as unknown);
            } catch (error) {
                throw new Error(`Invalid FeatureBench row ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
            }
        });
    if (instances.length !== metadata.rows) throw new Error('FeatureBench metadata row count mismatch');
    const ids = new Set(instances.map(({instance_id}) => instance_id));
    if (ids.size !== instances.length) throw new Error('FeatureBench dataset contains duplicate instance_id values');
    return {instances, metadata};
}

export function selectInstances(
    instances: FeatureBenchInstance[],
    options: {
        taskIds: string[];
        repos: string[];
        levels: number[];
        offset: number;
        limit: number;
    },
): FeatureBenchInstance[] {
    const taskIds = new Set(options.taskIds);
    const repos = new Set(options.repos);
    const levels = new Set(options.levels);
    const selected = instances.filter((instance) =>
        (taskIds.size === 0 || taskIds.has(instance.instance_id))
        && (repos.size === 0 || repos.has(instance.repo))
        && (levels.size === 0 || levels.has(instance.level))
    );
    if (taskIds.size > 0) {
        const missing = [...taskIds].filter((id) => !selected.some(({instance_id}) => instance_id === id));
        if (missing.length > 0) throw new Error(`Unknown or filtered FeatureBench task(s): ${missing.join(', ')}`);
    }
    return selected.slice(options.offset, options.offset + options.limit);
}

export function runtimeSignature(instance: FeatureBenchInstance): RuntimeSignature {
    const settings = parseRepoSettings(instance.repo_settings);
    const dockerSpecs = recordValue(settings.docker_specs);
    const runArgs = recordValue(dockerSpecs.run_args);
    const cuda = runArgs.cuda_visible_num ?? runArgs.cuda_visible_devices;
    const needGpu = typeof cuda === 'number' ? cuda > 0 : Boolean(cuda);
    const numberOnce = typeof runArgs.number_once === 'number'
        && Number.isSafeInteger(runArgs.number_once)
        && runArgs.number_once > 0
        ? runArgs.number_once
        : 1;
    const environment: Record<string, string> = {};
    const exports: string[] = [];
    const customArgs = Array.isArray(dockerSpecs.custom_docker_args)
        ? dockerSpecs.custom_docker_args
        : [];
    for (const raw of customArgs) {
        if (typeof raw !== 'string') continue;
        if (raw.startsWith('-e ')) {
            const pair = raw.slice(3);
            const separator = pair.indexOf('=');
            if (separator <= 0) continue;
            const key = pair.slice(0, separator).trim();
            if (isProxyKey(key)) continue;
            assertEnvironmentKey(key);
            environment[key] = pair.slice(separator + 1);
        } else if (raw.startsWith('-ee ')) {
            const pair = raw.slice(4);
            const separator = pair.indexOf('=');
            if (separator <= 0) continue;
            const key = pair.slice(0, separator).trim();
            if (isProxyKey(key)) continue;
            assertEnvironmentKey(key);
            exports.push(`export ${key}=${shellQuote(pair.slice(separator + 1))}`);
        }
    }
    const signature = {
        imageName: normalizeImageName(instance.image_name),
        needGpu,
        shmBytes: parseByteSize(runArgs.shm_size),
        numberOnce,
        environment: Object.fromEntries(Object.entries(environment).sort(([left], [right]) => left.localeCompare(right))),
        exports: [...exports].sort(),
    };
    return {
        ...signature,
        digest: createHash('sha256').update(JSON.stringify(signature)).digest('hex'),
    };
}

export function normalizeImageName(value: string): string {
    const normalized = value.trim().toLowerCase();
    if (!normalized) throw new Error('FeatureBench image_name is empty');
    const first = normalized.split('/', 1)[0] ?? '';
    return first.includes('.') || first.includes(':') || first === 'localhost'
        ? normalized
        : `docker.io/${normalized}`;
}

export function parseByteSize(value: unknown): number {
    if (value === undefined || value === null || value === '') return 64 * 1024 * 1024;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
    if (typeof value !== 'string') throw new Error(`Unsupported FeatureBench shm_size: ${String(value)}`);
    const match = /^(\d+)([kmgt]?)(?:i?b)?$/iu.exec(value.trim());
    if (match === null) throw new Error(`Unsupported FeatureBench shm_size: ${value}`);
    const amount = Number(match[1]);
    const power = ['', 'k', 'm', 'g', 't'].indexOf((match[2] ?? '').toLowerCase());
    const bytes = amount * 1024 ** power;
    if (!Number.isSafeInteger(bytes) || bytes < 64 * 1024 * 1024 || bytes > 64 * 1024 ** 3) {
        throw new Error(`FeatureBench shm_size is outside Sprout policy bounds: ${value}`);
    }
    return bytes;
}

function parseRepoSettings(value: FeatureBenchInstance['repo_settings']): Record<string, unknown> {
    if (value === undefined || value === null || value === '') return {};
    if (typeof value === 'string') {
        const parsed = JSON.parse(value) as unknown;
        return recordValue(parsed);
    }
    return value;
}

function recordValue(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
}

function isProxyKey(key: string): boolean {
    return ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'].includes(key);
}

function assertEnvironmentKey(key: string): void {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
        throw new Error(`Invalid FeatureBench runtime environment key: ${key}`);
    }
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/gu, `'"'"'`)}'`;
}
