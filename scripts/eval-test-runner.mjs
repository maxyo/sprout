#!/usr/bin/env node
import {spawn, spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
    chmodSync,
    closeSync,
    constants,
    fstatSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    rmSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const DOCKER_CLEANUP_TIMEOUT_MS = 15_000;
const CHILD_SIGNAL_GRACE_MS = 15_000;
const CHILD_FORCE_KILL_GRACE_MS = 2_000;
const MAX_EVAL_RUN_MARKER_LENGTH = 32;
const DEFAULT_EVAL_IMAGE = 'sprout:eval';
const EVAL_SESSIONS_ROOT_PREFIX = 'sprout-es-';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVAL_ARTIFACTS_ROOT = path.resolve(SCRIPT_DIR, '..', 'test', 'eval', '.artifacts');
const EVAL_LANE_LOCKS_ROOT = path.join(EVAL_ARTIFACTS_ROOT, '.lane-locks');

const resolveRunMarker = (value) => {
    const marker = value.trim().toLowerCase();
    if (
        marker.length === 0
        || marker.length > MAX_EVAL_RUN_MARKER_LENGTH
        || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(marker)
    ) {
        throw new Error('invalid eval runner marker');
    }
    return marker;
};

const runMarker = resolveRunMarker(
    process.env.EVAL_RUNNER_MARKER_OVERRIDE ?? `sprout-${randomUUID().slice(0, 8)}`,
);
const parallelMode = (process.env.EVAL_ALLOW_PARALLEL ?? 'false').trim().toLowerCase() === 'true';
const dockerContainerPrefix = `sprout-eval-${runMarker}-`;
const dockerContainerNamePattern = new RegExp(`^${dockerContainerPrefix}[a-f0-9]{8}$`, 'u');

const acquireLaneLock = () => {
    mkdirSync(EVAL_LANE_LOCKS_ROOT, {recursive: true, mode: 0o700});
    const lockRootStats = lstatSync(EVAL_LANE_LOCKS_ROOT);
    if (!lockRootStats.isDirectory() || lockRootStats.isSymbolicLink()) {
        throw new Error('eval lane lock root must be a real directory');
    }
    const artifactRoot = path.join(EVAL_ARTIFACTS_ROOT, runMarker);
    const lockPath = path.join(EVAL_LANE_LOCKS_ROOT, `${runMarker}.lock`);
    const token = randomUUID();
    let descriptor;
    try {
        descriptor = openSync(
            lockPath,
            constants.O_CREAT
                | constants.O_EXCL
                | constants.O_RDWR
                | (constants.O_NOFOLLOW ?? 0),
            0o600,
        );
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
            throw new Error(
                `parallel eval lane marker "${runMarker}" is already active for its artifact root; `
                + `if no runner is alive, remove the stale lock at ${lockPath}`,
            );
        }
        throw error;
    }
    try {
        writeFileSync(descriptor, `${JSON.stringify({
            schemaVersion: 1,
            pid: process.pid,
            token,
            artifactRoot,
        })}\n`, 'utf8');
        fsyncSync(descriptor);
        const stats = fstatSync(descriptor);
        return {
            artifactRoot,
            descriptor,
            device: stats.dev,
            inode: stats.ino,
            lockPath,
            released: false,
            token,
        };
    } catch (error) {
        closeSync(descriptor);
        try {
            unlinkSync(lockPath);
        } catch (cleanupError) {
            void cleanupError;
        }
        throw error;
    }
};

const releaseLaneLock = (lock) => {
    if (lock === null || lock.released) return;
    lock.released = true;
    try {
        const stats = lstatSync(lock.lockPath);
        if (
            !stats.isFile()
            || stats.isSymbolicLink()
            || stats.dev !== lock.device
            || stats.ino !== lock.inode
        ) {
            process.stderr.write('eval cleanup left a lane lock whose ownership changed\n');
            return;
        }
        let owner;
        try {
            owner = JSON.parse(readFileSync(lock.lockPath, 'utf8'));
        } catch {
            process.stderr.write('eval cleanup left a lane lock with invalid ownership metadata\n');
            return;
        }
        if (
            typeof owner !== 'object'
            || owner === null
            || owner.token !== lock.token
            || owner.pid !== process.pid
            || owner.artifactRoot !== lock.artifactRoot
        ) {
            process.stderr.write('eval cleanup left a lane lock owned by another process\n');
            return;
        }
        unlinkSync(lock.lockPath);
    } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
            process.stderr.write('eval cleanup could not remove its owned lane lock\n');
        }
    } finally {
        closeSync(lock.descriptor);
    }
};

const laneLock = parallelMode ? acquireLaneLock() : null;
process.once('exit', () => releaseLaneLock(laneLock));
const evalSessionsRoot = mkdtempSync(
    path.join(tmpdir(), `${EVAL_SESSIONS_ROOT_PREFIX}${runMarker}-`),
);
chmodSync(evalSessionsRoot, 0o711);

const parseChildArgs = () => {
    const rawArgs = process.env.EVAL_RUNNER_CHILD_ARGS;
    if (rawArgs === undefined) {
        return [
            '-r',
            'ts-node/register',
            '--test',
            '--test-concurrency=1',
            'test/eval/run-cases.eval.test.ts',
        ];
    }
    try {
        const parsed = JSON.parse(rawArgs);
        if (!Array.isArray(parsed) || !parsed.every((value) => typeof value === 'string')) {
            throw new TypeError('expected an array of strings');
        }
        return parsed;
    } catch (error) {
        throw new Error(
            `invalid eval runner child args: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
};

const dockerCommand = (args, options = {}) => spawnSync('docker', args, {
    encoding: options.encoding,
    env: {
        ...process.env,
        EVAL_RUN_MARKER: runMarker,
        EVAL_SESSIONS_ROOT: evalSessionsRoot,
    },
    maxBuffer: 1024 * 1024,
    stdio: options.encoding ? undefined : 'ignore',
    timeout: DOCKER_CLEANUP_TIMEOUT_MS,
});

const listOwnedEvalContainers = () => {
    const result = dockerCommand(
        ['ps', '-a', '--filter', `name=${dockerContainerPrefix}`, '--format', '{{.Names}}'],
        {encoding: 'utf8'},
    );
    if (result.status !== 0 || !result.stdout) return [];
    return result.stdout
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((name) => dockerContainerNamePattern.test(name));
};

const validateOwnedSessionsRoot = () => {
    const resolvedRoot = path.resolve(evalSessionsRoot);
    const resolvedTmp = path.resolve(tmpdir());
    if (path.dirname(resolvedRoot) !== resolvedTmp) return false;
    if (!path.basename(resolvedRoot).startsWith(`${EVAL_SESSIONS_ROOT_PREFIX}${runMarker}-`)) {
        return false;
    }
    try {
        const stats = lstatSync(resolvedRoot);
        return stats.isDirectory() && !stats.isSymbolicLink();
    } catch {
        return false;
    }
};

const repairOwnedSessionsPermissions = () => {
    if (!validateOwnedSessionsRoot()) return;
    const image = process.env.EVAL_DOCKER_IMAGE?.trim() || DEFAULT_EVAL_IMAGE;
    dockerCommand([
        'run',
        '--rm',
        '--entrypoint',
        'chmod',
        '-v',
        `${evalSessionsRoot}:${evalSessionsRoot}`,
        image,
        '-R',
        'a+rwx',
        evalSessionsRoot,
    ]);
};

const cleanupEvalArtifacts = () => {
    for (const name of listOwnedEvalContainers()) {
        dockerCommand(['exec', name, 'chmod', '-R', 'a+rwx', evalSessionsRoot]);
        dockerCommand(['rm', '-f', name]);
    }
    if (!validateOwnedSessionsRoot()) return;
    repairOwnedSessionsPermissions();
    try {
        rmSync(evalSessionsRoot, {recursive: true, force: true});
    } catch {
        process.stderr.write('eval cleanup could not remove its owned sessions directory\n');
    }
};

const signalExitCode = (signal) => signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1;
const child = spawn(process.execPath, parseChildArgs(), {
    stdio: 'inherit',
    env: {
        ...process.env,
        SPROUT_EVAL_RUN: '1',
        EVAL_RUN_MARKER: runMarker,
        EVAL_SESSIONS_ROOT: evalSessionsRoot,
    },
});

let exitStarted = false;
let requestedSignalExitCode = null;
let forceKillTimer = null;
let forceExitTimer = null;
const exitAfterCleanup = (code) => {
    if (exitStarted) return;
    exitStarted = true;
    if (forceKillTimer !== null) clearTimeout(forceKillTimer);
    if (forceExitTimer !== null) clearTimeout(forceExitTimer);
    cleanupEvalArtifacts();
    releaseLaneLock(laneLock);
    process.exit(code);
};

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
        if (requestedSignalExitCode !== null || exitStarted) return;
        requestedSignalExitCode = signalExitCode(signal);
        if (child.exitCode !== null) {
            exitAfterCleanup(requestedSignalExitCode);
            return;
        }
        child.kill(signal);
        forceKillTimer = setTimeout(() => {
            if (child.exitCode !== null) return;
            child.kill('SIGKILL');
            forceExitTimer = setTimeout(
                () => exitAfterCleanup(requestedSignalExitCode ?? 1),
                CHILD_FORCE_KILL_GRACE_MS,
            );
        }, CHILD_SIGNAL_GRACE_MS);
    });
}

child.once('exit', (code, signal) => {
    exitAfterCleanup(requestedSignalExitCode ?? code ?? signalExitCode(signal));
});

child.once('error', (error) => {
    process.stderr.write(`eval runner child failed: ${error.message}\n`);
    exitAfterCleanup(1);
});
