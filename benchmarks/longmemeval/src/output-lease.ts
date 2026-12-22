import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {z} from 'zod';
import {STATE_ROOT} from './paths';

const LEASE_ROOT = path.join(STATE_ROOT, 'output-leases');
const OWNER_FILE = 'owner.json';
const RECLAIM_FILE = 'reclaim.lock';
const ACTIVE_LEASES = new WeakSet<object>();

const OutputLeasePurposeSchema = z.enum(['campaign', 'writer']);
export type OutputLeasePurpose = z.infer<typeof OutputLeasePurposeSchema>;

const OutputLeaseOwnerSchema = z.object({
    version: z.literal(1),
    purpose: OutputLeasePurposeSchema,
    pid: z.number().int().positive(),
    hostname: z.string().min(1).max(255),
    bootId: z.string().min(1).max(128).nullable(),
    processStartTicks: z.string().regex(/^\d+$/u).nullable(),
    nonce: z.uuid(),
    targetPath: z.string().min(1).max(4_096),
}).strict();

type OutputLeaseOwner = z.infer<typeof OutputLeaseOwnerSchema>;

export type OutputLease = Readonly<{
    purpose: OutputLeasePurpose;
    targetPath: string;
    release(): void;
}>;

export function acquireOutputLease(
    purpose: OutputLeasePurpose,
    targetPath: string,
): OutputLease {
    const canonicalTarget = path.resolve(targetPath);
    ensureLeaseRoot();
    const lockName = createHash('sha256').update(canonicalTarget).digest('hex');
    const leaseDirectory = path.join(LEASE_ROOT, `${lockName}.lock`);
    const owner = localOwner(purpose, canonicalTarget);

    acquireLeaseDirectory(leaseDirectory, canonicalTarget);
    try {
        fs.writeFileSync(
            path.join(leaseDirectory, OWNER_FILE),
            `${JSON.stringify(owner)}\n`,
            {encoding: 'utf8', flag: 'wx', mode: 0o600},
        );
    } catch (error) {
        fs.rmSync(leaseDirectory, {recursive: true, force: true});
        throw error;
    }

    let released = false;
    const lease: OutputLease = Object.freeze({
        purpose,
        targetPath: canonicalTarget,
        release: () => {
            if (released) return;
            const current = readOwner(leaseDirectory);
            if (current === null || current.nonce !== owner.nonce) {
                throw new Error(`${leaseLabel(purpose)} ownership changed before release.`);
            }
            if (fs.existsSync(path.join(leaseDirectory, RECLAIM_FILE))) {
                throw new Error(`${leaseLabel(purpose)} is being checked for stale recovery.`);
            }
            fs.rmSync(leaseDirectory, {recursive: true});
            released = true;
            ACTIVE_LEASES.delete(lease);
        },
    });
    ACTIVE_LEASES.add(lease);
    return lease;
}

function acquireLeaseDirectory(leaseDirectory: string, targetPath: string): void {
    try {
        fs.mkdirSync(leaseDirectory, {mode: 0o700});
        return;
    } catch (error) {
        if (!isFileSystemError(error, 'EEXIST')) throw error;
    }
    assertPrivateDirectory(leaseDirectory, 'Benchmark output lease');
    const existing = readOwner(leaseDirectory);
    if (
        existing?.targetPath === targetPath
        && isAutomaticallyRecoverable(existing)
    ) {
        if (claimAndRemoveStaleLease(leaseDirectory, existing)) {
            try {
                fs.mkdirSync(leaseDirectory, {mode: 0o700});
                return;
            } catch (error) {
                if (!isFileSystemError(error, 'EEXIST')) throw error;
            }
        }
    }
    throw new Error(
        `Benchmark output is already leased by another process: ${targetPath}. `
        + (existing?.purpose === 'campaign'
            ? 'A same-boot campaign lease is not reclaimed automatically because shard processes may survive their parent.'
            : 'An unverified stale lease requires explicit operator recovery after every associated process stops.'),
    );
}

function claimAndRemoveStaleLease(
    leaseDirectory: string,
    expectedOwner: OutputLeaseOwner,
): boolean {
    const claim = randomUUID();
    const claimFile = path.join(leaseDirectory, RECLAIM_FILE);
    try {
        fs.writeFileSync(claimFile, `${claim}\n`, {encoding: 'utf8', flag: 'wx', mode: 0o600});
    } catch (error) {
        if (isFileSystemError(error, 'EEXIST') || isFileSystemError(error, 'ENOENT')) return false;
        throw error;
    }
    const current = readOwner(leaseDirectory);
    if (
        current === null
        || current.nonce !== expectedOwner.nonce
        || current.purpose !== expectedOwner.purpose
        || !isAutomaticallyRecoverable(current)
    ) {
        removeOwnedClaim(claimFile, claim);
        return false;
    }
    const quarantine = `${leaseDirectory}.stale-${claim}`;
    try {
        fs.renameSync(leaseDirectory, quarantine);
    } catch (error) {
        if (isFileSystemError(error, 'ENOENT')) return false;
        throw error;
    }
    fs.rmSync(quarantine, {recursive: true, force: true});
    return true;
}

function removeOwnedClaim(claimFile: string, claim: string): void {
    try {
        if (fs.readFileSync(claimFile, 'utf8').trim() === claim) fs.unlinkSync(claimFile);
    } catch {
        return;
    }
}

function isProvenDead(owner: OutputLeaseOwner): boolean {
    if (owner.hostname !== os.hostname()) return false;
    const currentBootId = readRequiredText('/proc/sys/kernel/random/boot_id');
    if (owner.bootId === null || currentBootId === null) return false;
    if (owner.bootId !== currentBootId) return true;
    if (owner.processStartTicks === null) return false;
    const currentProcess = readProcessStartTicks(owner.pid);
    return currentProcess.kind === 'missing'
        || (currentProcess.kind === 'known' && currentProcess.value !== owner.processStartTicks);
}

function isAutomaticallyRecoverable(owner: OutputLeaseOwner): boolean {
    if (owner.purpose === 'writer') return isProvenDead(owner);
    if (owner.hostname !== os.hostname()) return false;
    const currentBootId = readRequiredText('/proc/sys/kernel/random/boot_id');
    return owner.bootId !== null
        && currentBootId !== null
        && owner.bootId !== currentBootId;
}

export function assertOutputLease(
    lease: OutputLease,
    purpose: OutputLeasePurpose,
    targetPath: string,
): void {
    const canonicalTarget = path.resolve(targetPath);
    if (
        !ACTIVE_LEASES.has(lease)
        || lease.purpose !== purpose
        || lease.targetPath !== canonicalTarget
    ) {
        throw new Error(
            `Active ${leaseLabel(purpose).toLowerCase()} does not cover ${canonicalTarget}.`,
        );
    }
}

export function assertOutputLeaseTarget(lease: OutputLease, targetPath: string): void {
    const canonicalTarget = path.resolve(targetPath);
    if (!ACTIVE_LEASES.has(lease) || lease.targetPath !== canonicalTarget) {
        throw new Error(`Active benchmark output lease does not cover ${canonicalTarget}.`);
    }
}

function localOwner(purpose: OutputLeasePurpose, targetPath: string): OutputLeaseOwner {
    const bootId = readRequiredText('/proc/sys/kernel/random/boot_id');
    const processStartTicks = readProcessStartTicks(process.pid);
    return OutputLeaseOwnerSchema.parse({
        version: 1,
        purpose,
        pid: process.pid,
        hostname: os.hostname(),
        bootId,
        processStartTicks: processStartTicks.kind === 'known' ? processStartTicks.value : null,
        nonce: randomUUID(),
        targetPath,
    });
}

function readOwner(leaseDirectory: string): OutputLeaseOwner | null {
    try {
        const ownerFile = path.join(leaseDirectory, OWNER_FILE);
        const stat = fs.lstatSync(ownerFile);
        if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o777) !== 0o600) {
            return null;
        }
        const parsed = OutputLeaseOwnerSchema.safeParse(JSON.parse(
            fs.readFileSync(ownerFile, 'utf8'),
        ) as unknown);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

function ensureLeaseRoot(): void {
    fs.mkdirSync(STATE_ROOT, {recursive: true, mode: 0o700});
    makePrivateDirectory(STATE_ROOT, 'Benchmark state root');
    try {
        fs.mkdirSync(LEASE_ROOT, {mode: 0o700});
    } catch (error) {
        if (!isFileSystemError(error, 'EEXIST')) throw error;
    }
    makePrivateDirectory(LEASE_ROOT, 'Benchmark output lease root');
}

function makePrivateDirectory(directory: string, label: string): void {
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`${label} must be a real directory: ${directory}`);
    }
    fs.chmodSync(directory, 0o700);
    assertPrivateDirectory(directory, label);
}

function assertPrivateDirectory(directory: string, label: string): void {
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o777) !== 0o700) {
        throw new Error(`${label} must be a mode-0700 real directory: ${directory}`);
    }
}

type ProcessStart =
    | Readonly<{kind: 'known'; value: string}>
    | Readonly<{kind: 'missing' | 'unknown'}>;

function readProcessStartTicks(pid: number): ProcessStart {
    try {
        const stat = fs.readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
        const commandEnd = stat.lastIndexOf(') ');
        if (commandEnd < 0) return {kind: 'unknown'};
        const fieldsAfterCommand = stat.slice(commandEnd + 2).trim().split(/\s+/u);
        const startTicks = fieldsAfterCommand[19];
        return startTicks !== undefined && /^\d+$/u.test(startTicks)
            ? {kind: 'known', value: startTicks}
            : {kind: 'unknown'};
    } catch (error) {
        return isFileSystemError(error, 'ENOENT')
            ? {kind: 'missing'}
            : {kind: 'unknown'};
    }
}

function readRequiredText(file: string): string | null {
    try {
        const value = fs.readFileSync(file, 'utf8').trim();
        return value.length > 0 ? value : null;
    } catch {
        return null;
    }
}

function isFileSystemError(error: unknown, code: string): boolean {
    return error instanceof Error
        && 'code' in error
        && (error as NodeJS.ErrnoException).code === code;
}

function leaseLabel(purpose: OutputLeasePurpose): string {
    return purpose === 'campaign' ? 'Campaign output' : 'Benchmark output writer';
}
