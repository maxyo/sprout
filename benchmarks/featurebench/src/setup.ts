import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import type {BenchmarkConfig, FeatureBenchSplit} from './contracts';
import {datasetPaths} from './dataset';
import {BENCHMARK_ROOT, DATA_ROOT, REPOSITORY_ROOT, UPSTREAM_ROOT} from './paths';

export async function setupBenchmark(
    config: BenchmarkConfig,
    split: FeatureBenchSplit,
    force: boolean,
): Promise<void> {
    const paths = datasetPaths(split);
    if (!force && fs.existsSync(paths.data) && fs.existsSync(paths.metadata)) {
        process.stdout.write(`FeatureBench ${split} data already exists; use --force to refresh\n`);
        return;
    }
    if (!fs.existsSync(path.join(UPSTREAM_ROOT, 'pyproject.toml'))) {
        throw new Error('FeatureBench upstream submodule is missing; run git submodule update --init');
    }
    fs.mkdirSync(DATA_ROOT, {recursive: true});
    await run('uv', ['sync', '--project', UPSTREAM_ROOT, '--frozen'], REPOSITORY_ROOT);
    await run('uv', [
        'run', '--project', UPSTREAM_ROOT,
        'python', path.join(BENCHMARK_ROOT, 'scripts', 'export_dataset.py'),
        '--dataset', config.dataset.name,
        '--revision', config.dataset.revision,
        '--split', split,
        '--output', paths.data,
        '--metadata', paths.metadata,
    ], REPOSITORY_ROOT);
}

function run(command: string, args: string[], cwd: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {cwd, stdio: 'inherit'});
        child.once('error', reject);
        child.once('exit', (code, signal) => {
            if (code === 0) resolve();
            else reject(new Error(`${command} failed with code=${String(code)} signal=${String(signal)}`));
        });
    });
}
