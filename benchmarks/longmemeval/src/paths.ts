import fs from 'node:fs';
import path from 'node:path';

export const BENCHMARK_ROOT = process.env.LONGMEMEVAL_BENCHMARK_ROOT === undefined
    ? path.resolve(__dirname, '..', '..')
    : path.resolve(process.env.LONGMEMEVAL_BENCHMARK_ROOT);
export const REPOSITORY_ROOT = path.resolve(BENCHMARK_ROOT, '..', '..');
export const UPSTREAM_ROOT = path.join(BENCHMARK_ROOT, 'upstream');
export const DATA_ROOT = path.join(BENCHMARK_ROOT, 'data');
export const ARTIFACTS_ROOT = path.join(BENCHMARK_ROOT, '.artifacts');
export const STATE_ROOT = path.join(BENCHMARK_ROOT, '.state');
export const CONFIG_PATH = process.env.LONGMEMEVAL_CONFIG_PATH === undefined
    ? path.join(BENCHMARK_ROOT, 'config', 'benchmark.json')
    : path.resolve(process.env.LONGMEMEVAL_CONFIG_PATH);

export function resolveContainedPath(root: string, candidate: string): string {
    const resolvedRoot = path.resolve(root);
    const resolved = path.resolve(root, candidate);
    const relative = path.relative(resolvedRoot, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`Path must stay under ${resolvedRoot}: ${candidate}`);
    }
    return resolved;
}

export function ensureBenchmarkDirectories(): void {
    for (const directory of [DATA_ROOT, ARTIFACTS_ROOT, STATE_ROOT]) {
        fs.mkdirSync(directory, {recursive: true, mode: 0o700});
        const stat = fs.lstatSync(directory);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw new Error(`Benchmark directory must be a real directory: ${directory}`);
        }
        if (typeof process.geteuid === 'function' && stat.uid !== process.geteuid()) {
            throw new Error(`Benchmark directory must be owned by the current user: ${directory}`);
        }
        fs.chmodSync(directory, 0o700);
        const privateStat = fs.lstatSync(directory);
        if ((privateStat.mode & 0o777) !== 0o700) {
            throw new Error(`Benchmark directory must be mode 0700: ${directory}`);
        }
    }
}
