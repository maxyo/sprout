import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {AttemptCheckpointSchema, PredictionSchema, type AttemptCheckpoint, type Prediction} from './contracts';
import {ARTIFACTS_ROOT} from './paths';

export type RunArtifacts = {
    root: string;
    checkpoints: string;
    baseline: string;
    reviewed: string;
    sprout: string;
};

export function openRunArtifacts(output: string): RunArtifacts {
    if (!output || path.isAbsolute(output) || output.split(/[\\/]/u).some((part) => part === '..')) {
        throw new Error('--output must be a safe path relative to .artifacts');
    }
    const root = path.join(ARTIFACTS_ROOT, output);
    const checkpoints = path.join(root, 'tasks');
    const baseline = path.join(root, 'plan-develop');
    const reviewed = path.join(root, 'plan-develop-review-fix');
    const sprout = path.join(root, 'sprout');
    fs.mkdirSync(checkpoints, {recursive: true});
    fs.mkdirSync(baseline, {recursive: true});
    fs.mkdirSync(reviewed, {recursive: true});
    fs.mkdirSync(sprout, {recursive: true});
    return {root, checkpoints, baseline, reviewed, sprout};
}

export function checkpointPath(artifacts: RunArtifacts, instanceId: string, attempt: number): string {
    const safe = safeInstanceName(instanceId);
    return path.join(artifacts.checkpoints, `${safe}-attempt-${attempt}.json`);
}

export function readCheckpoint(
    artifacts: RunArtifacts,
    instanceId: string,
    attempt: number,
): AttemptCheckpoint | null {
    const file = checkpointPath(artifacts, instanceId, attempt);
    if (!fs.existsSync(file)) return null;
    const parsed = AttemptCheckpointSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown);
    if (parsed.instanceId !== instanceId || parsed.attempt !== attempt) {
        throw new Error(`Checkpoint identity mismatch: ${file}`);
    }
    return parsed;
}

export function writeCheckpoint(artifacts: RunArtifacts, checkpoint: AttemptCheckpoint): void {
    const validated = AttemptCheckpointSchema.parse(checkpoint);
    const file = checkpointPath(artifacts, checkpoint.instanceId, checkpoint.attempt);
    atomicJson(file, validated);
    const taskDirectory = path.join(
        artifacts.checkpoints,
        `${safeInstanceName(checkpoint.instanceId)}-attempt-${checkpoint.attempt}`,
    );
    fs.mkdirSync(taskDirectory, {recursive: true});
    if (validated.p0Patch !== null) fs.writeFileSync(path.join(taskDirectory, 'p0.diff'), validated.p0Patch);
    if (validated.p1Patch !== null) fs.writeFileSync(path.join(taskDirectory, 'p1.diff'), validated.p1Patch);
    const traces = path.join(taskDirectory, 'traces');
    fs.mkdirSync(traces, {recursive: true});
    for (const [stageName, attempts] of Object.entries(validated.stageHistory)) {
        attempts.forEach((stage, index) => {
            atomicJson(path.join(
                traces,
                `${safeArtifactName(stageName)}-run-${index + 1}.json`,
            ), stage);
        });
    }
}

function safeInstanceName(instanceId: string): string {
    const readable = instanceId.replace(/[^A-Za-z0-9._-]/gu, '-').slice(0, 160);
    const suffix = createHash('sha256').update(instanceId).digest('hex').slice(0, 12);
    return `${readable}-${suffix}`;
}

function safeArtifactName(value: string): string {
    const safe = value.replace(/[^A-Za-z0-9._-]/gu, '-').slice(0, 100);
    if (!safe) throw new Error(`Unsafe empty artifact name derived from ${value}`);
    return safe;
}

export function writePredictions(directory: string, predictions: Prediction[]): string {
    const file = path.join(directory, 'output.jsonl');
    const payload = predictions.map((prediction) => JSON.stringify(PredictionSchema.parse(prediction))).join('\n');
    fs.writeFileSync(file, payload.length === 0 ? '' : `${payload}\n`, 'utf8');
    return file;
}

export function writeManifest(artifacts: RunArtifacts, manifest: unknown): string {
    const file = path.join(artifacts.root, 'manifest.json');
    atomicJson(file, manifest);
    return file;
}

function atomicJson(file: string, value: unknown): void {
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(temporary, file);
}
