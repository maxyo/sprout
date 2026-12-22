import fs from 'node:fs';
import path from 'node:path';
import type {DatasetMetadata} from './contracts';
import type {RunArtifacts} from './artifacts';
import {runCommand} from './process';
import {UPSTREAM_ROOT} from './paths';

export type EvaluationResult = {
    phase: 'p0' | 'p1';
    predictions: string;
    report: string;
};

export async function evaluateBenchmark(options: {
    artifacts: RunArtifacts;
    metadata: DatasetMetadata;
    concurrency: number;
    force: boolean;
}): Promise<EvaluationResult[]> {
    const candidates: Array<{phase: 'p0' | 'p1'; directory: string}> = [
        {phase: 'p0', directory: options.artifacts.baseline},
        {phase: 'p1', directory: options.artifacts.reviewed},
    ];
    const results: EvaluationResult[] = [];
    for (const candidate of candidates) {
        const predictions = path.join(candidate.directory, 'output.jsonl');
        if (!fs.existsSync(predictions) || fs.statSync(predictions).size === 0) continue;
        const taskIds = predictionTaskIds(predictions);
        const args = [
            'run', '--project', UPSTREAM_ROOT,
            'fb', 'eval',
            '--predictions-path', predictions,
            '--dataset', options.metadata.dataset,
            '--data-version', options.metadata.resolvedRevision,
            '--split', options.metadata.split,
            '--n-concurrent', String(options.concurrency),
            '--include-failed',
        ];
        if (options.force && taskIds.length > 0) args.push('--force-rerun', ...taskIds);
        await runCommand('uv', args, {cwd: UPSTREAM_ROOT});
        const report = path.join(candidate.directory, 'report.json');
        if (!fs.existsSync(report)) throw new Error(`FeatureBench did not produce ${report}`);
        results.push({phase: candidate.phase, predictions, report});
    }
    if (results.length === 0) throw new Error('No prediction files found to evaluate');
    return results;
}

function predictionTaskIds(file: string): string[] {
    const ids = new Set<string>();
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/u)) {
        if (!line.trim()) continue;
        const value = JSON.parse(line) as unknown;
        if (value !== null && typeof value === 'object' && 'instance_id' in value
            && typeof value.instance_id === 'string') {
            ids.add(value.instance_id);
        }
    }
    return [...ids];
}
