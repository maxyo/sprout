import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {
    chmodSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    opendirSync,
    readFileSync,
    renameSync,
    rmSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {z} from 'zod';

const CLI_RUNS_DIRECTORY = '_docker-runs';
const CLI_RUN_SECRET_ENV_DIRECTORY = '_secret-env';
const MAX_SWEEP_CANDIDATES = 256;
const MAX_MARKER_BYTES = 4096;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const DOCKER_INSPECT_TIMEOUT_MS = 5_000;
const DOCKER_INSPECT_MAX_BYTES = 1024 * 1024;
const CURRENT_PROCESS_INSTANCE_ID = randomUUID();
const execFileAsync = promisify(execFile);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const CONTAINER_NAME_PATTERN = /^sprout-[A-Za-z0-9_.-]{1,220}-[0-9a-f]{8}$/u;

export const CLI_RUN_MARKER_FILE = '.sprout-cli-run.json';
export const CLI_RUN_DOCKER_LABEL = 'sprout.cli-run';

const CliRunMarkerSchema = z.object({
    version: z.literal(1),
    lifecycle: z.literal('active'),
    directoryId: z.string().regex(UUID_PATTERN),
    artifactNonce: z.uuid(),
    ownerPid: z.number().int().positive().max(2_147_483_647),
    ownerInstanceId: z.uuid(),
    containerName: z.string().regex(CONTAINER_NAME_PATTERN).nullable(),
}).strict();

type CliRunMarker = z.infer<typeof CliRunMarkerSchema>;
type ActiveCliRun = {
    cleanupRoot: string;
    runsRoot: string;
    marker: CliRunMarker;
};
export type DockerContainerState = {
    state: 'running' | 'terminal' | 'unknown';
    artifactNonce: string | null;
};
export type DockerContainerInspector = () => Promise<Map<string, DockerContainerState> | null>;
export type CliRunSweepResult = {
    scanned: number;
    removed: number;
    skipped: number;
    errors: number;
};

const ACTIVE_CLI_RUNS = new Map<string, ActiveCliRun>();

export function createCliRunArtifactDirectory(
    sessionsDir: string,
    providerName: 'codex' | 'claude',
    subdir: string,
): {hostDir: string; cleanupRoot: string; artifactNonce: string} {
    if (!/^[a-z][a-z0-9-]{0,63}$/u.test(subdir)) {
        throw new Error('CLI run artifact subdirectory is invalid');
    }
    const runsRoot = resolveCliRunsRoot(sessionsDir, true);
    const directoryId = randomUUID();
    const cleanupRoot = resolveDirectChild(runsRoot, directoryId);
    const artifactNonce = randomUUID();
    mkdirSync(cleanupRoot, {mode: 0o700});
    chmodSync(cleanupRoot, 0o700);
    const marker: CliRunMarker = {
        version: 1,
        lifecycle: 'active',
        directoryId,
        artifactNonce,
        ownerPid: process.pid,
        ownerInstanceId: CURRENT_PROCESS_INSTANCE_ID,
        containerName: null,
    };
    try {
        writeFileSync(markerPath(cleanupRoot), JSON.stringify(marker), {encoding: 'utf8', flag: 'wx', mode: 0o600});
        const hostDir = path.join(cleanupRoot, providerName, subdir);
        mkdirSync(hostDir, {recursive: true, mode: 0o700});
        chmodSync(hostDir, 0o700);
        ACTIVE_CLI_RUNS.set(cleanupRoot, {cleanupRoot, runsRoot, marker});
        return {hostDir, cleanupRoot, artifactNonce};
    } catch (error) {
        removeExactDirectoryQuietly(runsRoot, cleanupRoot);
        throw error;
    }
}

export function bindCliRunContainer(cleanupRoot: string, containerName: string): void {
    const resolved = path.resolve(cleanupRoot);
    const active = ACTIVE_CLI_RUNS.get(resolved);
    if (!active || !CONTAINER_NAME_PATTERN.test(containerName)) {
        throw new Error('CLI run container binding is invalid');
    }
    const marker = {...active.marker, containerName};
    writeMarkerAtomically(resolved, marker);
    active.marker = marker;
}

export function createCliRunSecretEnvDirectory(cleanupRoot: string): string {
    const resolved = path.resolve(cleanupRoot);
    if (!ACTIVE_CLI_RUNS.has(resolved)) {
        throw new Error('CLI secret environment requires an active run directory');
    }
    const secretRoot = path.join(resolved, CLI_RUN_SECRET_ENV_DIRECTORY);
    assertContained(resolved, secretRoot);
    mkdirSync(secretRoot, {recursive: true, mode: 0o700});
    chmodSync(secretRoot, 0o700);
    const directory = mkdtempSync(path.join(secretRoot, 'sprout-envfile-'));
    chmodSync(directory, 0o700);
    return directory;
}

export function releaseCliRunDirectory(cleanupRoot: string): void {
    const resolved = path.resolve(cleanupRoot);
    const active = ACTIVE_CLI_RUNS.get(resolved);
    if (!active) return;
    ACTIVE_CLI_RUNS.delete(resolved);
    removeExactDirectory(active.runsRoot, resolved, active.marker);
}

export function releaseCliRunDirectoryQuietly(cleanupRoot: string): void {
    try {
        releaseCliRunDirectory(cleanupRoot);
    } catch {
    }
}

export class CliRunDirectorySweeper {
    private readonly sessionsDir: string;
    private readonly inspectContainers: DockerContainerInspector;
    private readonly intervalMs: number;
    private timer: ReturnType<typeof setInterval> | null = null;
    private activeSweep: Promise<CliRunSweepResult> | null = null;
    private candidateDirectory: ReturnType<typeof opendirSync> | null = null;
    private candidateRunsRoot: string | null = null;

    constructor(
        sessionsDir: string,
        options: {inspectContainers?: DockerContainerInspector; intervalMs?: number} = {},
    ) {
        this.sessionsDir = sessionsDir;
        this.inspectContainers = options.inspectContainers ?? inspectDockerContainers;
        this.intervalMs = Math.max(10, options.intervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
    }

    async start(): Promise<CliRunSweepResult> {
        const result = await this.sweep();
        if (!this.timer) {
            this.timer = setInterval(() => {
                void this.sweep();
            }, this.intervalMs);
            this.timer.unref();
        }
        return result;
    }

    async stop(): Promise<void> {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        this.closeCandidateDirectory();
        await this.activeSweep;
    }

    sweep(): Promise<CliRunSweepResult> {
        if (this.activeSweep) return this.activeSweep;
        const pending = this.runSweep();
        this.activeSweep = pending;
        return pending.finally(() => {
            if (this.activeSweep === pending) this.activeSweep = null;
        });
    }

    private async runSweep(): Promise<CliRunSweepResult> {
        const result: CliRunSweepResult = {scanned: 0, removed: 0, skipped: 0, errors: 0};
        const runsRoot = resolveCliRunsRoot(this.sessionsDir, false);
        if (!runsRoot) {
            this.closeCandidateDirectory();
            return result;
        }
        const candidates = this.collectCandidates(runsRoot, result);
        const containerCandidates: Array<{path: string; marker: CliRunMarker}> = [];
        for (const candidate of candidates) {
            if (ACTIVE_CLI_RUNS.has(candidate)) {
                result.skipped += 1;
                continue;
            }
            const marker = readMarker(candidate);
            if (!marker || marker.directoryId !== path.basename(candidate)) {
                result.skipped += 1;
                continue;
            }
            if (isMarkerOwnerLive(candidate, marker)) {
                result.skipped += 1;
                continue;
            }
            if (marker.containerName) {
                containerCandidates.push({path: candidate, marker});
                continue;
            }
            removeCandidate(runsRoot, candidate, marker, result);
        }
        if (containerCandidates.length === 0) return result;
        let containers: Map<string, DockerContainerState> | null;
        try {
            containers = await this.inspectContainers();
        } catch {
            containers = null;
        }
        if (containers === null) {
            result.skipped += containerCandidates.length;
            return result;
        }
        for (const candidate of containerCandidates) {
            const container = containers.get(candidate.marker.containerName ?? '');
            if (container
                && (container.artifactNonce !== candidate.marker.artifactNonce || container.state !== 'terminal')) {
                result.skipped += 1;
                continue;
            }
            removeCandidate(runsRoot, candidate.path, candidate.marker, result);
        }
        return result;
    }

    private collectCandidates(runsRoot: string, result: CliRunSweepResult): string[] {
        if (this.candidateRunsRoot !== runsRoot) this.closeCandidateDirectory();
        const candidates: string[] = [];
        try {
            this.candidateDirectory ??= opendirSync(runsRoot);
            this.candidateRunsRoot = runsRoot;
            while (result.scanned < MAX_SWEEP_CANDIDATES) {
                const entry = this.candidateDirectory.readSync();
                if (!entry) {
                    this.closeCandidateDirectory();
                    break;
                }
                result.scanned += 1;
                if (!entry.isDirectory() || !UUID_PATTERN.test(entry.name)) continue;
                const candidate = resolveDirectChild(runsRoot, entry.name);
                try {
                    const stat = lstatSync(candidate);
                    if (stat.isDirectory() && !stat.isSymbolicLink()) candidates.push(candidate);
                } catch {
                    result.errors += 1;
                }
            }
        } catch {
            result.errors += 1;
            this.closeCandidateDirectory();
        }
        return candidates;
    }

    private closeCandidateDirectory(): void {
        try {
            this.candidateDirectory?.closeSync();
        } catch {
        }
        this.candidateDirectory = null;
        this.candidateRunsRoot = null;
    }
}

function resolveCliRunsRoot(sessionsDir: string, create: true): string;
function resolveCliRunsRoot(sessionsDir: string, create: false): string | null;
function resolveCliRunsRoot(sessionsDir: string, create: boolean): string | null {
    const normalized = sessionsDir.trim();
    if (!normalized) {
        if (create) throw new Error('CLI runtime sessions directory is not configured');
        return null;
    }
    const sessionsRoot = path.resolve(normalized);
    const runsRoot = path.join(sessionsRoot, CLI_RUNS_DIRECTORY);
    assertContained(sessionsRoot, runsRoot);
    if (create) {
        mkdirSync(sessionsRoot, {recursive: true, mode: 0o700});
        const sessionsStat = lstatSync(sessionsRoot);
        if (!sessionsStat.isDirectory() || sessionsStat.isSymbolicLink()) {
            throw new Error('CLI runtime sessions directory is unsafe');
        }
        mkdirSync(runsRoot, {recursive: true, mode: 0o700});
        const stat = lstatSync(runsRoot);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
            throw new Error('CLI run directory root is unsafe');
        }
        chmodSync(runsRoot, 0o700);
        return runsRoot;
    }
    try {
        const sessionsStat = lstatSync(sessionsRoot);
        if (!sessionsStat.isDirectory() || sessionsStat.isSymbolicLink()) return null;
        const stat = lstatSync(runsRoot);
        return stat.isDirectory() && !stat.isSymbolicLink() ? runsRoot : null;
    } catch {
        return null;
    }
}

function readMarker(cleanupRoot: string): CliRunMarker | null {
    const filePath = markerPath(cleanupRoot);
    try {
        const stat = lstatSync(filePath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_MARKER_BYTES) return null;
        return CliRunMarkerSchema.parse(JSON.parse(readFileSync(filePath, 'utf8')));
    } catch {
        return null;
    }
}

function isMarkerOwnerLive(cleanupRoot: string, marker: CliRunMarker): boolean {
    if (marker.ownerPid === process.pid) {
        return marker.ownerInstanceId === CURRENT_PROCESS_INSTANCE_ID
            && ACTIVE_CLI_RUNS.has(cleanupRoot);
    }
    try {
        process.kill(marker.ownerPid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
}

function removeCandidate(
    runsRoot: string,
    candidate: string,
    marker: CliRunMarker,
    result: CliRunSweepResult,
): void {
    try {
        removeExactDirectory(runsRoot, candidate, marker);
        result.removed += 1;
    } catch {
        result.errors += 1;
    }
}

function removeExactDirectory(runsRoot: string, cleanupRoot: string, marker: CliRunMarker): void {
    const resolved = resolveDirectChild(runsRoot, path.basename(cleanupRoot));
    if (resolved !== cleanupRoot || !UUID_PATTERN.test(path.basename(resolved))) {
        throw new Error('CLI run cleanup target is invalid');
    }
    const before = lstatSync(resolved);
    if (!before.isDirectory() || before.isSymbolicLink()) {
        throw new Error('CLI run cleanup target is unsafe');
    }
    const persistedMarker = readMarker(resolved);
    if (!persistedMarker
        || persistedMarker.directoryId !== marker.directoryId
        || persistedMarker.artifactNonce !== marker.artifactNonce) {
        throw new Error('CLI run cleanup marker changed');
    }
    const current = lstatSync(resolved);
    if (current.dev !== before.dev || current.ino !== before.ino || current.isSymbolicLink()) {
        throw new Error('CLI run cleanup target changed');
    }
    rmSync(resolved, {recursive: true, force: false, maxRetries: 0});
}

function removeExactDirectoryQuietly(runsRoot: string, cleanupRoot: string): void {
    try {
        const resolved = resolveDirectChild(runsRoot, path.basename(cleanupRoot));
        const stat = lstatSync(resolved);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return;
        rmSync(resolved, {recursive: true, force: false, maxRetries: 0});
    } catch {
    }
}

function writeMarkerAtomically(cleanupRoot: string, marker: CliRunMarker): void {
    const parsed = CliRunMarkerSchema.parse(marker);
    const target = markerPath(cleanupRoot);
    const temporary = path.join(cleanupRoot, `.sprout-cli-run-${randomUUID()}.tmp`);
    assertContained(cleanupRoot, temporary);
    try {
        writeFileSync(temporary, JSON.stringify(parsed), {encoding: 'utf8', flag: 'wx', mode: 0o600});
        renameSync(temporary, target);
    } catch (error) {
        try {
            unlinkSync(temporary);
        } catch {
        }
        throw error;
    }
}

function markerPath(cleanupRoot: string): string {
    const result = path.join(cleanupRoot, CLI_RUN_MARKER_FILE);
    assertContained(cleanupRoot, result);
    return result;
}

function resolveDirectChild(parent: string, name: string): string {
    const resolvedParent = path.resolve(parent);
    const resolved = path.resolve(resolvedParent, name);
    if (path.dirname(resolved) !== resolvedParent) {
        throw new Error('CLI run directory escaped its fixed root');
    }
    return resolved;
}

function assertContained(parent: string, target: string): void {
    const resolvedParent = path.resolve(parent);
    const resolvedTarget = path.resolve(target);
    if (resolvedTarget === resolvedParent || resolvedTarget.startsWith(`${resolvedParent}${path.sep}`)) return;
    throw new Error('CLI runtime path escaped its fixed root');
}

async function inspectDockerContainers(): Promise<Map<string, DockerContainerState> | null> {
    let stdout: string;
    try {
        const result = await execFileAsync('docker', [
            'ps',
            '-a',
            '--no-trunc',
            '--format',
            `{{.Names}}|{{.State}}|{{.Label "${CLI_RUN_DOCKER_LABEL}"}}`,
        ], {
            encoding: 'utf8',
            timeout: DOCKER_INSPECT_TIMEOUT_MS,
            maxBuffer: DOCKER_INSPECT_MAX_BYTES,
        });
        stdout = result.stdout;
    } catch {
        return null;
    }
    const containers = new Map<string, DockerContainerState>();
    for (const line of stdout.split(/\r?\n/u)) {
        const [name, state, artifactNonce] = line.split('|');
        if (!name || !CONTAINER_NAME_PATTERN.test(name)) continue;
        containers.set(name, {
            state: state === 'running'
                ? 'running'
                : state === 'exited' || state === 'dead'
                    ? 'terminal'
                    : 'unknown',
            artifactNonce: artifactNonce && z.uuid().safeParse(artifactNonce).success
                ? artifactNonce
                : null,
        });
    }
    return containers;
}
