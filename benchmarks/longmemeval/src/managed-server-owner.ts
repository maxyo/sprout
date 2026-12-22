import {randomBytes, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {z} from 'zod';

const OWNER_FILE = 'owner.json';
const CLAIM_PREFIX = 'owner.reaping-';
const CLAIM_SUFFIX = '.json';
const CLAIM_FILE_PATTERN = /^owner\.reaping-(\d{13})-([a-f0-9-]{36})\.json$/u;
const OWNER_FILE_MODE = 0o600;
const PRIVATE_DIRECTORY_MODE = 0o700;

export const MANAGED_RESOURCE_CREATION_GRACE_MS = 60_000;

const DockerObjectIdSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const ManagedOwnerPhaseSchema = z.enum([
    'allocated',
    'network_creating',
    'network_created',
    'container_creating',
    'container_created',
    'ready',
    'stopping',
]);
const ManagedHostIdentitySchema = z.object({
    pid: z.number().int().positive(),
    bootId: z.string().trim().min(1).max(128),
    processStartTicks: z.string().regex(/^\d+$/u),
}).strict();
const ManagedResourceSchema = z.object({
    name: z.string().trim().min(1).max(128),
    id: DockerObjectIdSchema.nullable(),
}).strict();
const ManagedOwnerRecordSchema = z.object({
    schemaVersion: z.literal(1),
    runId: z.uuid(),
    nonce: z.string().regex(/^[a-f0-9]{64}$/u),
    owner: ManagedHostIdentitySchema,
    phase: ManagedOwnerPhaseSchema,
    imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    container: ManagedResourceSchema,
    network: ManagedResourceSchema,
    createdAt: z.iso.datetime({offset: true}),
    updatedAt: z.iso.datetime({offset: true}),
}).strict();

export type ManagedOwnerPhase = z.infer<typeof ManagedOwnerPhaseSchema>;
export type ManagedHostIdentity = z.infer<typeof ManagedHostIdentitySchema>;
export type ManagedOwnerRecord = z.infer<typeof ManagedOwnerRecordSchema>;

export type ManagedDockerResource = Readonly<{
    id: string;
    labels: Readonly<Record<string, string>>;
}>;

/* eslint-disable no-unused-vars */
export type ManagedDockerOwnershipRuntime = Readonly<{
    inspectContainer(_reference: string): Promise<ManagedDockerResource | null>;
    inspectNetwork(_reference: string): Promise<ManagedDockerResource | null>;
    removeContainer(_id: string): Promise<void>;
    removeNetwork(_id: string): Promise<void>;
}>;

export type ManagedHostRuntime = Readonly<{
    identity: ManagedHostIdentity;
    now(): Date;
    processStartTicks(_pid: number): string | null;
}>;

export type ManagedOwnerHandle = Readonly<{
    record(): ManagedOwnerRecord;
    transition(_phase: ManagedOwnerPhase, _ids?: Readonly<{
        containerId?: string;
        networkId?: string;
    }>): void;
}>;
/* eslint-enable no-unused-vars */

export function createManagedHostRuntime(): ManagedHostRuntime {
    const bootId = readRequiredText('/proc/sys/kernel/random/boot_id', 'host boot id');
    const processStartTicks = readProcessStartTicks(process.pid);
    if (processStartTicks === null) {
        throw new Error('Managed benchmark could not read its own process start identity');
    }
    return {
        identity: ManagedHostIdentitySchema.parse({pid: process.pid, bootId, processStartTicks}),
        now: () => new Date(),
        processStartTicks: readProcessStartTicks,
    };
}

export function createManagedOwnerRecord(options: Readonly<{
    stateDirectory: string;
    runId: string;
    nonce: string;
    imageId: string;
    containerName: string;
    networkName: string;
    host: ManagedHostRuntime;
}>): ManagedOwnerHandle {
    assertPrivateDirectory(options.stateDirectory);
    const now = options.host.now().toISOString();
    let current = ManagedOwnerRecordSchema.parse({
        schemaVersion: 1,
        runId: options.runId,
        nonce: options.nonce,
        owner: options.host.identity,
        phase: 'allocated',
        imageId: options.imageId,
        container: {name: options.containerName, id: null},
        network: {name: options.networkName, id: null},
        createdAt: now,
        updatedAt: now,
    });
    const ownerFile = path.join(options.stateDirectory, OWNER_FILE);
    writeExclusiveJson(ownerFile, current);
    return {
        record: () => current,
        transition: (phase, ids = {}) => {
            const next = ManagedOwnerRecordSchema.parse({
                ...current,
                phase,
                container: {
                    ...current.container,
                    ...(ids.containerId === undefined
                        ? {}
                        : {id: DockerObjectIdSchema.parse(ids.containerId)}),
                },
                network: {
                    ...current.network,
                    ...(ids.networkId === undefined
                        ? {}
                        : {id: DockerObjectIdSchema.parse(ids.networkId)}),
                },
                updatedAt: options.host.now().toISOString(),
            });
            atomicWriteJson(ownerFile, next);
            current = next;
        },
    };
}

export async function reapStaleManagedState(options: Readonly<{
    stateRoot: string;
    docker: ManagedDockerOwnershipRuntime;
    host: ManagedHostRuntime;
    graceMs?: number;
    signal?: AbortSignal;
}>): Promise<void> {
    const graceMs = options.graceMs ?? MANAGED_RESOURCE_CREATION_GRACE_MS;
    if (!Number.isSafeInteger(graceMs) || graceMs < 0) {
        throw new Error('Managed resource creation grace must be a non-negative integer');
    }
    for (const entry of fs.readdirSync(options.stateRoot, {withFileTypes: true})) {
        options.signal?.throwIfAborted();
        if (!entry.name.startsWith('managed-')) continue;
        const stateDirectory = path.join(options.stateRoot, entry.name);
        let claim: ManagedOwnerClaim | null;
        try {
            if (!entry.isDirectory() || entry.isSymbolicLink()) {
                throw new Error(`Managed benchmark state entry is not a directory: ${stateDirectory}`);
            }
            assertPrivateDirectory(stateDirectory);
            claim = claimDeadOwner({
                stateDirectory,
                host: options.host,
                graceMs,
            });
        } catch (error) {
            if (isMissingPath(error) && !fs.existsSync(stateDirectory)) continue;
            throw error;
        }
        if (claim === null) continue;
        try {
            const outcome = await reapClaimedOwner({
                record: claim.record,
                docker: options.docker,
                now: options.host.now(),
                graceMs,
                signal: options.signal,
            });
            if (outcome === 'deferred') {
                restoreClaim(claim);
                continue;
            }
            fs.rmSync(stateDirectory, {recursive: true, force: false});
        } catch (error) {
            restoreClaim(claim);
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`Could not reap managed benchmark state ${stateDirectory}: ${detail}`);
        }
    }
}

export function createManagedOwnerNonce(): string {
    return randomBytes(32).toString('hex');
}

export async function resolveAmbiguousManagedResourceCreation(options: Readonly<{
    record: ManagedOwnerRecord;
    kind: 'container' | 'network';
    docker: ManagedDockerOwnershipRuntime;
    host: ManagedHostRuntime;
    graceMs?: number;
}>): Promise<ManagedDockerResource | null> {
    const graceMs = options.graceMs ?? MANAGED_RESOURCE_CREATION_GRACE_MS;
    if (!Number.isSafeInteger(graceMs) || graceMs < 0) {
        throw new Error('Managed resource creation grace must be a non-negative integer');
    }
    const declared = options.record[options.kind];
    const expectedPhase = options.kind === 'container' ? 'container_creating' : 'network_creating';
    if (declared.id !== null || options.record.phase !== expectedPhase) {
        throw new Error(`Managed ${options.kind} is not in an unresolved creation phase`);
    }
    const remainingFromOwnerRecord = Math.max(
        0,
        Date.parse(options.record.updatedAt) + graceMs - options.host.now().getTime(),
    );
    const waitBudgetMs = Math.min(graceMs, remainingFromOwnerRecord);
    const deadline = performance.now() + waitBudgetMs;
    const inspect = options.kind === 'container'
        ? options.docker.inspectContainer
        : options.docker.inspectNetwork;
    while (true) {
        const resource = await resolveOwnedResource({
            declared,
            kind: options.kind,
            record: options.record,
            inspect,
        });
        if (resource !== null) return resource;
        const remainingMs = deadline - performance.now();
        if (remainingMs <= 0) return null;
        await delay(Math.min(250, remainingMs));
    }
}

type ManagedOwnerClaim = Readonly<{
    ownerFile: string;
    claimFile: string;
    record: ManagedOwnerRecord;
}>;

function claimDeadOwner(options: Readonly<{
    stateDirectory: string;
    host: ManagedHostRuntime;
    graceMs: number;
}>): ManagedOwnerClaim | null {
    const ownerFile = path.join(options.stateDirectory, OWNER_FILE);
    const claimFiles = fs.readdirSync(options.stateDirectory)
        .filter((name) => name.startsWith(CLAIM_PREFIX) && name.endsWith(CLAIM_SUFFIX));
    if (fs.existsSync(ownerFile) && claimFiles.length > 0) {
        throw new Error(`Managed benchmark state has conflicting owner claims: ${options.stateDirectory}`);
    }
    if (!fs.existsSync(ownerFile)) {
        if (claimFiles.length === 0) {
            const ageMs = options.host.now().getTime() - fs.statSync(options.stateDirectory).mtimeMs;
            if (ageMs <= options.graceMs) return null;
            if (fs.readdirSync(options.stateDirectory).length === 0) {
                try {
                    fs.rmdirSync(options.stateDirectory);
                    return null;
                } catch (error) {
                    if (isMissingPath(error) || isFileSystemError(error, 'ENOTEMPTY')) return null;
                    throw error;
                }
            }
            throw new Error(
                `Managed benchmark state has no owner record after creation grace: ${options.stateDirectory}`,
            );
        }
        if (claimFiles.length !== 1) {
            throw new Error(`Managed benchmark state has ambiguous owner claims: ${options.stateDirectory}`);
        }
        const claimName = claimFiles[0] ?? '';
        const claimedAtMs = parseClaimedAt(claimName);
        const ageMs = options.host.now().getTime() - claimedAtMs;
        if (ageMs <= options.graceMs) return null;
        const previousClaim = path.join(options.stateDirectory, claimName);
        const record = readOwnerRecord(previousClaim);
        return moveClaim(
            previousClaim,
            ownerFile,
            options.stateDirectory,
            options.host.now(),
            record,
        );
    }

    const record = readOwnerRecord(ownerFile);
    const liveness = ownerLiveness(record.owner, options.host);
    if (liveness === 'live') return null;
    if (liveness === 'unknown') {
        throw new Error(`Managed benchmark owner liveness is unknown: ${options.stateDirectory}`);
    }
    return moveClaim(ownerFile, ownerFile, options.stateDirectory, options.host.now(), record);
}

function moveClaim(
    source: string,
    ownerFile: string,
    stateDirectory: string,
    claimedAt: Date,
    record: ManagedOwnerRecord,
): ManagedOwnerClaim | null {
    const timestamp = String(claimedAt.getTime()).padStart(13, '0');
    const claimFile = path.join(
        stateDirectory,
        `${CLAIM_PREFIX}${timestamp}-${randomUUID()}${CLAIM_SUFFIX}`,
    );
    try {
        fs.renameSync(source, claimFile);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    return {
        ownerFile,
        claimFile,
        record,
    };
}

function parseClaimedAt(name: string): number {
    const match = CLAIM_FILE_PATTERN.exec(name);
    const value = match?.[1];
    if (value === undefined) {
        throw new Error(`Managed benchmark owner claim name is malformed: ${name}`);
    }
    const claimedAt = Number(value);
    if (!Number.isSafeInteger(claimedAt) || claimedAt < 0) {
        throw new Error(`Managed benchmark owner claim timestamp is invalid: ${name}`);
    }
    return claimedAt;
}

function restoreClaim(claim: Readonly<{ownerFile: string; claimFile: string}>): void {
    if (fs.existsSync(claim.ownerFile)) {
        throw new Error(`Cannot restore managed owner claim because owner.json reappeared: ${claim.ownerFile}`);
    }
    fs.renameSync(claim.claimFile, claim.ownerFile);
}

function ownerLiveness(
    owner: ManagedHostIdentity,
    host: ManagedHostRuntime,
): 'live' | 'dead' | 'unknown' {
    if (owner.bootId !== host.identity.bootId) return 'dead';
    try {
        const startTicks = host.processStartTicks(owner.pid);
        if (startTicks === null) return 'dead';
        return startTicks === owner.processStartTicks ? 'live' : 'dead';
    } catch {
        return 'unknown';
    }
}

async function reapClaimedOwner(options: Readonly<{
    record: ManagedOwnerRecord;
    docker: ManagedDockerOwnershipRuntime;
    now: Date;
    graceMs: number;
    signal?: AbortSignal;
}>): Promise<'reaped' | 'deferred'> {
    const ageMs = options.now.getTime() - Date.parse(options.record.updatedAt);
    options.signal?.throwIfAborted();
    const container = await resolveOwnedResource({
        declared: options.record.container,
        kind: 'container',
        record: options.record,
        inspect: options.docker.inspectContainer,
    });
    if (
        container === null
        && options.record.container.id === null
        && options.record.phase === 'container_creating'
        && ageMs <= options.graceMs
    ) {
        return 'deferred';
    }
    if (container !== null) await options.docker.removeContainer(container.id);

    options.signal?.throwIfAborted();
    const network = await resolveOwnedResource({
        declared: options.record.network,
        kind: 'network',
        record: options.record,
        inspect: options.docker.inspectNetwork,
    });
    if (
        network === null
        && options.record.network.id === null
        && options.record.phase === 'network_creating'
        && ageMs <= options.graceMs
    ) {
        return 'deferred';
    }
    if (network !== null) await options.docker.removeNetwork(network.id);
    return 'reaped';
}

async function resolveOwnedResource(options: Readonly<{
    declared: Readonly<{name: string; id: string | null}>;
    kind: 'container' | 'network';
    record: ManagedOwnerRecord;
    /* eslint-disable-next-line no-unused-vars */
    inspect(_reference: string): Promise<ManagedDockerResource | null>;
}>): Promise<ManagedDockerResource | null> {
    const resource = await options.inspect(options.declared.id ?? options.declared.name);
    if (resource === null) return null;
    const id = DockerObjectIdSchema.parse(resource.id);
    if (options.declared.id !== null && id !== options.declared.id) {
        throw new Error(`Managed ${options.kind} id changed while reconciling owner record`);
    }
    if (
        resource.labels['sprout.longmemeval.managed'] !== 'true'
        || resource.labels['sprout.longmemeval.run'] !== options.record.runId
        || resource.labels['sprout.longmemeval.nonce'] !== options.record.nonce
    ) {
        throw new Error(`Managed ${options.kind} ownership labels do not match owner record`);
    }
    return {...resource, id};
}

function readOwnerRecord(file: string): ManagedOwnerRecord {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== OWNER_FILE_MODE) {
        throw new Error(`Managed benchmark owner record must be a mode-0600 regular file: ${file}`);
    }
    return ManagedOwnerRecordSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown);
}

function writeExclusiveJson(file: string, value: ManagedOwnerRecord): void {
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: OWNER_FILE_MODE,
    });
    fs.chmodSync(file, OWNER_FILE_MODE);
}

function atomicWriteJson(file: string, value: ManagedOwnerRecord): void {
    const temporary = `${file}.tmp-${randomUUID()}`;
    try {
        writeExclusiveJson(temporary, value);
        fs.renameSync(temporary, file);
        fs.chmodSync(file, OWNER_FILE_MODE);
    } catch (error) {
        fs.rmSync(temporary, {force: true});
        throw error;
    }
}

function assertPrivateDirectory(directory: string): void {
    const stat = fs.lstatSync(directory);
    if (
        !stat.isDirectory()
        || stat.isSymbolicLink()
        || (stat.mode & 0o777) !== PRIVATE_DIRECTORY_MODE
    ) {
        throw new Error(`Managed benchmark state directory must be mode 0700: ${directory}`);
    }
}

function readRequiredText(file: string, label: string): string {
    const value = fs.readFileSync(file, 'utf8').trim();
    if (value.length === 0) throw new Error(`Managed benchmark ${label} is empty`);
    return value;
}

function readProcessStartTicks(pid: number): string | null {
    let source: string;
    try {
        source = fs.readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    const commandEnd = source.lastIndexOf(') ');
    if (commandEnd < 0) throw new Error(`Could not parse process identity for pid ${String(pid)}`);
    const fieldsFromState = source.slice(commandEnd + 2).trim().split(/\s+/u);
    const startTicks = fieldsFromState[19];
    if (startTicks === undefined || !/^\d+$/u.test(startTicks)) {
        throw new Error(`Could not parse process start ticks for pid ${String(pid)}`);
    }
    return startTicks;
}

function isMissingPath(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isFileSystemError(error: unknown, code: string): boolean {
    return error instanceof Error
        && 'code' in error
        && (error as NodeJS.ErrnoException).code === code;
}

function delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
