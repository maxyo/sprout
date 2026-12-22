import fs from 'node:fs';
import path from 'node:path';
import {
    CaseCheckpointSchema,
    RunManifestSchema,
    type CaseCheckpoint,
    type CaseId,
    type RetrievalProfile,
    type RunManifest,
} from './contracts';
import {assertManifestIntegrity} from './manifest';

export class ArtifactStore {
    readonly outputDirectory: string;

    constructor(artifactsRoot: string, outputName: string) {
        this.outputDirectory = resolveContainedPath(artifactsRoot, outputName);
        fs.mkdirSync(path.join(this.outputDirectory, 'checkpoints'), {recursive: true});
    }

    saveManifest(manifest: RunManifest): void {
        const parsed = RunManifestSchema.parse(manifest);
        assertManifestIntegrity(parsed);
        writeJsonAtomic(path.join(this.outputDirectory, 'manifest.json'), parsed);
    }

    loadManifest(): RunManifest | null {
        const file = path.join(this.outputDirectory, 'manifest.json');
        if (!fs.existsSync(file)) return null;
        const manifest = RunManifestSchema.parse(readJson(file));
        assertManifestIntegrity(manifest);
        return manifest;
    }

    saveCheckpoint(checkpoint: CaseCheckpoint): void {
        const parsed = CaseCheckpointSchema.parse(checkpoint);
        writeJsonAtomic(this.checkpointFile(
            parsed.caseId,
            parsed.retrievalProfile,
            parsed.trial,
        ), parsed);
    }

    loadCheckpoint(options: {
        caseId: CaseId;
        profile: RetrievalProfile;
        trial: number;
        runFingerprint: string;
    }): CaseCheckpoint | null {
        const file = this.checkpointFile(options.caseId, options.profile, options.trial);
        if (!fs.existsSync(file)) return null;
        const checkpoint = CaseCheckpointSchema.parse(readJson(file));
        if (checkpoint.runFingerprint !== options.runFingerprint) {
            throw new Error(
                `Checkpoint fingerprint mismatch for ${options.caseId}/${options.profile}/${options.trial}`,
            );
        }
        return checkpoint;
    }

    listCheckpoints(runFingerprint: string): CaseCheckpoint[] {
        const directory = path.join(this.outputDirectory, 'checkpoints');
        if (!fs.existsSync(directory)) return [];
        const checkpoints = fs.readdirSync(directory)
            .filter((name) => name.endsWith('.json'))
            .sort()
            .map((name) => CaseCheckpointSchema.parse(readJson(path.join(directory, name))));
        const mismatch = checkpoints.find((checkpoint) => checkpoint.runFingerprint !== runFingerprint);
        if (mismatch !== undefined) {
            throw new Error(`Checkpoint ${mismatch.caseId} uses a different run fingerprint`);
        }
        return checkpoints;
    }

    writeJsonReport(report: unknown): string {
        const file = path.join(this.outputDirectory, 'report.json');
        writeJsonAtomic(file, report);
        return file;
    }

    writeHtmlReport(html: string): string {
        const file = path.join(this.outputDirectory, 'report.html');
        writeTextAtomic(file, html);
        return file;
    }

    private checkpointFile(caseId: CaseId, profile: RetrievalProfile, trial: number): string {
        const id = String(caseId).replace(/[^A-Za-z0-9._-]+/gu, '_');
        const normalizedProfile = profile.replace('+', '-');
        return path.join(this.outputDirectory, 'checkpoints', `${id}.${normalizedProfile}.${trial}.json`);
    }
}

export function resolveContainedPath(root: string, relative: string): string {
    if (path.isAbsolute(relative)) throw new Error('Artifact output must be relative');
    const absoluteRoot = path.resolve(root);
    const resolved = path.resolve(absoluteRoot, relative);
    if (resolved === absoluteRoot || !resolved.startsWith(`${absoluteRoot}${path.sep}`)) {
        throw new Error(`Artifact output escapes ${absoluteRoot}: ${relative}`);
    }
    return resolved;
}

function readJson(file: string): unknown {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
}

function writeJsonAtomic(file: string, value: unknown): void {
    writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeTextAtomic(file: string, value: string): void {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, value, {encoding: 'utf8', mode: 0o600});
    fs.renameSync(temporary, file);
}
