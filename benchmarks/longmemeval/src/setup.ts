import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import {DatasetNameSchema, type DatasetName} from './contracts';
import {datasetPath, datasetUrl, loadDataset} from './dataset';
import {BENCHMARK_ROOT, REPOSITORY_ROOT, UPSTREAM_ROOT} from './paths';

export async function setupBenchmark(options: {
    datasets: DatasetName[];
    force: boolean;
}): Promise<void> {
    await ensureSubmodule();
    for (const name of options.datasets) {
        await downloadDataset(DatasetNameSchema.parse(name), options.force);
        const loaded = loadDataset(name);
        process.stdout.write(
            `validated ${name}: ${loaded.questions.length} questions, sha256=${loaded.sha256}\n`,
        );
    }
}

async function ensureSubmodule(): Promise<void> {
    if (fs.existsSync(`${UPSTREAM_ROOT}/src/evaluation/evaluate_qa.py`)) return;
    await runCommand('git', [
        '-C', REPOSITORY_ROOT,
        'submodule', 'update', '--init', '--depth', '1',
        'benchmarks/longmemeval/upstream',
    ]);
}

async function downloadDataset(name: DatasetName, force: boolean): Promise<void> {
    const destination = datasetPath(name);
    if (fs.existsSync(destination) && !force) {
        process.stdout.write(`dataset ${name} already exists: ${destination}\n`);
        return;
    }
    const temporary = `${destination}.download-${process.pid}`;
    const response = await fetch(datasetUrl(name), {redirect: 'follow'});
    if (!response.ok || response.body === null) {
        throw new Error(`Dataset download failed with HTTP ${response.status}: ${datasetUrl(name)}`);
    }
    process.stdout.write(`downloading ${name} to ${destination}\n`);
    const output = fs.createWriteStream(temporary, {mode: 0o600});
    try {
        for await (const chunk of response.body) {
            if (!output.write(Buffer.from(chunk))) await once(output, 'drain');
        }
        output.end();
        await once(output, 'finish');
        fs.renameSync(temporary, destination);
    } catch (error) {
        output.destroy();
        fs.rmSync(temporary, {force: true});
        throw error;
    }
}

function runCommand(command: string, args: string[], cwd = BENCHMARK_ROOT): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {cwd, stdio: 'inherit'});
        child.once('error', reject);
        child.once('exit', (code, signal) => {
            if (code === 0) resolve();
            else reject(new Error(`${command} failed with code=${String(code)} signal=${String(signal)}`));
        });
    });
}
