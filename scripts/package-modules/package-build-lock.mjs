import {randomUUID} from 'node:crypto';
import {
    mkdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

const PROJECT_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
);

export const PACKAGE_BUILD_LOCK_TOKEN_ENV =
    'SPROUT_PACKAGE_BUILD_LOCK_TOKEN';
export const PACKAGE_BUILD_LOCK_DIRECTORY = path.join(
    PROJECT_ROOT,
    'node_modules/.cache/sprout/package-build.lock',
);

const OWNER_FILE_NAME = 'owner.json';
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_MALFORMED_OWNER_STALE_MS = 30_000;

function readLinuxProcessIdentity(hostPid) {
    try {
        const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
        const stat = readFileSync(`/proc/${hostPid}/stat`, 'utf8');
        const commandEnd = stat.lastIndexOf(') ');
        if (commandEnd < 0) return null;
        const fieldsAfterCommand = stat.slice(commandEnd + 2).trim().split(/\s+/u);
        const startTimeTicks = fieldsAfterCommand[19];
        if (!bootId || startTimeTicks === undefined || !/^\d+$/u.test(startTimeTicks)) {
            return null;
        }
        return `linux:${bootId}:${hostPid}:${startTimeTicks}`;
    } catch {
        return null;
    }
}

function currentProcessIdentity() {
    try {
        const status = readFileSync('/proc/self/status', 'utf8');
        const namespacePids = status
            .split('\n')
            .find((line) => line.startsWith('NSpid:'))
            ?.slice('NSpid:'.length)
            .trim()
            .split(/\s+/u);
        const hostPid = Number(namespacePids?.[0]);
        if (Number.isInteger(hostPid) && hostPid > 0) {
            const identity = readLinuxProcessIdentity(hostPid);
            if (identity !== null) return identity;
        }
    } catch {
    }
    return `pid:${process.pid}`;
}

function processIdentityIsAlive(identity) {
    const linux = /^linux:([^:]+):(\d+):(\d+)$/u.exec(identity);
    if (linux !== null) {
        const hostPid = Number(linux[2]);
        return readLinuxProcessIdentity(hostPid) === identity;
    }
    const portable = /^pid:(\d+)$/u.exec(identity);
    return portable !== null && processIsAlive(Number(portable[1]));
}

function readOwner(lockDirectory) {
    try {
        const value = JSON.parse(
            readFileSync(path.join(lockDirectory, OWNER_FILE_NAME), 'utf8'),
        );
        if (
            value === null
            || typeof value !== 'object'
            || Array.isArray(value)
            || !Number.isInteger(value.pid)
            || value.pid <= 0
            || typeof value.token !== 'string'
            || value.token === ''
            || typeof value.startedAt !== 'string'
            || typeof value.processIdentity !== 'string'
            || value.processIdentity === ''
        ) {
            return null;
        }
        return value;
    } catch {
        return null;
    }
}

function processIsAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error?.code !== 'ESRCH';
    }
}

export function hasInheritedPackageBuildLock(options = {}) {
    const lockDirectory = options.lockDirectory
        ?? PACKAGE_BUILD_LOCK_DIRECTORY;
    const environment = options.environment ?? process.env;
    const token = environment[PACKAGE_BUILD_LOCK_TOKEN_ENV];
    if (typeof token !== 'string' || token === '') return false;
    const owner = readOwner(lockDirectory);
    return owner !== null
        && owner.token === token
        && processIdentityIsAlive(owner.processIdentity);
}

function restoreEnvironmentMarker(environment, token, previousToken) {
    if (environment[PACKAGE_BUILD_LOCK_TOKEN_ENV] !== token) return;
    if (previousToken === undefined) {
        delete environment[PACKAGE_BUILD_LOCK_TOKEN_ENV];
    } else {
        environment[PACKAGE_BUILD_LOCK_TOKEN_ENV] = previousToken;
    }
}

function removeOwnedLock(lockDirectory, token) {
    const owner = readOwner(lockDirectory);
    if (owner?.token !== token) return;
    rmSync(lockDirectory, {force: true, recursive: true});
}

function staleLock(lockDirectory, malformedOwnerStaleMs) {
    const owner = readOwner(lockDirectory);
    if (owner !== null) return !processIdentityIsAlive(owner.processIdentity);
    try {
        return Date.now() - statSync(lockDirectory).mtimeMs
            > malformedOwnerStaleMs;
    } catch {
        return false;
    }
}

export async function acquirePackageBuildLock(options = {}) {
    const lockDirectory = options.lockDirectory
        ?? PACKAGE_BUILD_LOCK_DIRECTORY;
    const environment = options.environment ?? process.env;
    if (hasInheritedPackageBuildLock({lockDirectory, environment})) {
        return {
            inherited: true,
            release() {},
            token: environment[PACKAGE_BUILD_LOCK_TOKEN_ENV],
        };
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const pollIntervalMs = options.pollIntervalMs
        ?? DEFAULT_POLL_INTERVAL_MS;
    const malformedOwnerStaleMs = options.malformedOwnerStaleMs
        ?? DEFAULT_MALFORMED_OWNER_STALE_MS;
    const deadline = Date.now() + timeoutMs;
    const previousToken = environment[PACKAGE_BUILD_LOCK_TOKEN_ENV];
    mkdirSync(path.dirname(lockDirectory), {recursive: true});

    while (true) {
        const token = randomUUID();
        try {
            mkdirSync(lockDirectory);
            try {
                writeFileSync(
                    path.join(lockDirectory, OWNER_FILE_NAME),
                    `${JSON.stringify({
                        pid: process.pid,
                        processIdentity: currentProcessIdentity(),
                        startedAt: new Date().toISOString(),
                        token,
                    })}\n`,
                    'utf8',
                );
            } catch (error) {
                rmSync(lockDirectory, {force: true, recursive: true});
                throw error;
            }
            environment[PACKAGE_BUILD_LOCK_TOKEN_ENV] = token;
            let released = false;
            return {
                inherited: false,
                release() {
                    if (released) return;
                    released = true;
                    restoreEnvironmentMarker(environment, token, previousToken);
                    removeOwnedLock(lockDirectory, token);
                },
                token,
            };
        } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
        }

        if (staleLock(lockDirectory, malformedOwnerStaleMs)) {
            rmSync(lockDirectory, {force: true, recursive: true});
            continue;
        }
        if (Date.now() >= deadline) {
            throw new Error('Timed out waiting for the package build lock');
        }
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
}

export async function withPackageBuildLock(operation, options = {}) {
    const lease = await acquirePackageBuildLock(options);
    try {
        return await operation(lease);
    } finally {
        lease.release();
    }
}
