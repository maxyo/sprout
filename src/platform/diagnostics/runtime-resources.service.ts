import {Inject, Injectable, Optional} from '@nestjs/common';
import {readFile, statfs} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {performance} from 'node:perf_hooks';
import {AppConfig} from '../config/app.config';
import {
    RuntimeResourcesSnapshotSchema,
    type ResourceReading,
    type ResourceUnavailableReason,
    type RuntimeResourcesSnapshot,
} from './runtime-resources.types';

export const RUNTIME_RESOURCES_OPTIONS = Symbol('RUNTIME_RESOURCES_OPTIONS');

export interface RuntimeResourcesOptions {
    procRoot?: string;
    cgroupRoot?: string;
    constrainedMemory?: () => number | undefined;
    availableMemory?: () => number | undefined;
}

type TextReadResult =
    | {status: 'available'; value: string}
    | {status: 'unavailable'; reason: ResourceUnavailableReason};

type AvailableCgroupResources = Extract<RuntimeResourcesSnapshot['cgroup'], {status: 'available'}>;

@Injectable()
export class RuntimeResourcesService {
    private readonly procRoot: string;
    private readonly cgroupRoot: string;
    private readonly constrainedMemory: () => number | undefined;
    private readonly availableMemory: () => number | undefined;

    constructor(
        private readonly config: AppConfig,
        @Optional() @Inject(RUNTIME_RESOURCES_OPTIONS) options?: RuntimeResourcesOptions,
    ) {
        this.procRoot = options?.procRoot ?? '/proc';
        this.cgroupRoot = options?.cgroupRoot ?? '/sys/fs/cgroup';
        this.constrainedMemory = options?.constrainedMemory ?? (() => process.constrainedMemory());
        this.availableMemory = options?.availableMemory ?? (() => process.availableMemory());
    }

    async snapshot(): Promise<RuntimeResourcesSnapshot> {
        const memory = process.memoryUsage();
        const cpu = process.cpuUsage();
        const usage = process.resourceUsage();
        const loadAverage = os.loadavg();
        const [cgroup, filesystem] = await Promise.all([
            this.readCgroup(),
            this.readFilesystem(),
        ]);
        return RuntimeResourcesSnapshotSchema.parse({
            capturedAt: new Date().toISOString(),
            scope: 'process_container',
            process: {
                pid: process.pid,
                uptimeSeconds: process.uptime(),
                cpuUserSeconds: cpu.user / 1_000_000,
                cpuSystemSeconds: cpu.system / 1_000_000,
                rssBytes: memory.rss,
                heapTotalBytes: memory.heapTotal,
                heapUsedBytes: memory.heapUsed,
                externalBytes: memory.external,
                arrayBuffersBytes: memory.arrayBuffers,
                maxRssBytes: usage.maxRSS * 1024,
                filesystemReads: usage.fsRead,
                filesystemWrites: usage.fsWrite,
                voluntaryContextSwitches: usage.voluntaryContextSwitches,
                involuntaryContextSwitches: usage.involuntaryContextSwitches,
                eventLoopUtilization: performance.eventLoopUtilization().utilization,
                constrainedMemoryBytes: optionalLimitReading(this.constrainedMemory()),
                availableMemoryBytes: optionalNumberReading(this.availableMemory()),
            },
            cgroup,
            filesystem,
            osView: {
                logicalCpuCount: Math.max(1, os.cpus().length),
                availableParallelism: os.availableParallelism(),
                loadAverage1m: loadAverage[0] ?? 0,
                loadAverage5m: loadAverage[1] ?? 0,
                loadAverage15m: loadAverage[2] ?? 0,
                totalMemoryBytes: os.totalmem(),
                freeMemoryBytes: os.freemem(),
            },
        });
    }

    private async readCgroup(): Promise<RuntimeResourcesSnapshot['cgroup']> {
        const membership = await readText(path.join(this.procRoot, 'self/cgroup'));
        if (membership.status === 'unavailable') return membership;
        const lines = membership.value.split(/\r?\n/u).filter(Boolean);
        const v2 = lines
            .map(parseCgroupMembership)
            .find((entry) => entry !== null && entry.hierarchy === '0' && entry.controllers.length === 0);
        if (v2) return this.readCgroupV2(v2.relativePath);
        const v1 = lines.map(parseCgroupMembership).filter(isCgroupMembership);
        if (v1.length === 0) return unavailable('not_supported');
        return this.readCgroupV1(v1);
    }

    private async readCgroupV2(relativePath: string): Promise<RuntimeResourcesSnapshot['cgroup']> {
        const directory = resolveWithin(this.cgroupRoot, relativePath);
        if (!directory) return unavailable('invalid_data');
        const [memoryCurrent, memoryLimit, cpuStat, cpuMax, pidsCurrent, pidsLimit] = await Promise.all([
            readText(path.join(directory, 'memory.current')),
            readText(path.join(directory, 'memory.max')),
            readText(path.join(directory, 'cpu.stat')),
            readText(path.join(directory, 'cpu.max')),
            readText(path.join(directory, 'pids.current')),
            readText(path.join(directory, 'pids.max')),
        ]);
        return {
            status: 'available',
            version: 'v2',
            memoryCurrentBytes: parseNumberReading(memoryCurrent),
            memoryLimitBytes: parseLimitReading(memoryLimit),
            cpuUsageSeconds: parseNamedNumberReading(cpuStat, 'usage_usec', 1_000_000),
            cpuQuotaCores: parseCpuMaxReading(cpuMax),
            pidsCurrent: parseNumberReading(pidsCurrent),
            pidsLimit: parseLimitReading(pidsLimit),
        };
    }

    private async readCgroupV1(
        memberships: readonly CgroupMembership[],
    ): Promise<AvailableCgroupResources> {
        const memory = memberships.find((entry) => entry.controllers.includes('memory'));
        const cpu = memberships.find((entry) => entry.controllers.includes('cpu'));
        const cpuacct = memberships.find((entry) => entry.controllers.includes('cpuacct')) ?? cpu;
        const pids = memberships.find((entry) => entry.controllers.includes('pids'));
        const [memoryCurrent, memoryLimit, cpuUsage, cpuQuota, cpuPeriod, pidsCurrent, pidsLimit] = await Promise.all([
            this.readV1ControllerFile(memory, 'memory', 'memory.usage_in_bytes'),
            this.readV1ControllerFile(memory, 'memory', 'memory.limit_in_bytes'),
            this.readV1ControllerFile(cpuacct, 'cpuacct', 'cpuacct.usage'),
            this.readV1ControllerFile(cpu, 'cpu', 'cpu.cfs_quota_us'),
            this.readV1ControllerFile(cpu, 'cpu', 'cpu.cfs_period_us'),
            this.readV1ControllerFile(pids, 'pids', 'pids.current'),
            this.readV1ControllerFile(pids, 'pids', 'pids.max'),
        ]);
        return {
            status: 'available',
            version: 'v1',
            memoryCurrentBytes: parseNumberReading(memoryCurrent),
            memoryLimitBytes: parseV1LimitReading(memoryLimit),
            cpuUsageSeconds: parseNumberReading(cpuUsage, 1_000_000_000),
            cpuQuotaCores: parseCpuQuotaReading(cpuQuota, cpuPeriod),
            pidsCurrent: parseNumberReading(pidsCurrent),
            pidsLimit: parseLimitReading(pidsLimit),
        };
    }

    private async readV1ControllerFile(
        membership: CgroupMembership | undefined,
        controller: string,
        fileName: string,
    ): Promise<TextReadResult> {
        if (!membership) return unavailable('not_found');
        const bases = [
            path.join(this.cgroupRoot, membership.controllers.join(',')),
            path.join(this.cgroupRoot, controller),
            this.cgroupRoot,
        ];
        const candidates = bases
            .map((base) => resolveWithin(base, membership.relativePath))
            .filter((directory): directory is string => directory !== null)
            .map((directory) => path.join(directory, fileName));
        if (candidates.length === 0) return unavailable('invalid_data');
        return readFirstText(candidates);
    }

    private async readFilesystem(): Promise<RuntimeResourcesSnapshot['filesystem']> {
        let currentPath = path.resolve(path.dirname(this.config.storagePath));
        for (;;) {
            try {
                const stats = await statfs(currentPath, {bigint: true});
                const totalBytes = safeBigIntNumber(stats.blocks * stats.bsize);
                const freeBytes = safeBigIntNumber(stats.bfree * stats.bsize);
                const availableBytes = safeBigIntNumber(stats.bavail * stats.bsize);
                const totalInodes = safeBigIntNumber(stats.files);
                const freeInodes = safeBigIntNumber(stats.ffree);
                if (
                    totalBytes === null
                    || freeBytes === null
                    || availableBytes === null
                    || totalInodes === null
                    || freeInodes === null
                ) {
                    return unavailable('invalid_data');
                }
                return {status: 'available', totalBytes, freeBytes, availableBytes, totalInodes, freeInodes};
            } catch (error) {
                if (isErrno(error, 'ENOENT') && path.dirname(currentPath) !== currentPath) {
                    currentPath = path.dirname(currentPath);
                    continue;
                }
                return unavailable(errorReason(error));
            }
        }
    }
}

interface CgroupMembership {
    hierarchy: string;
    controllers: string[];
    relativePath: string;
}

function parseCgroupMembership(line: string): CgroupMembership | null {
    const firstSeparator = line.indexOf(':');
    const secondSeparator = line.indexOf(':', firstSeparator + 1);
    if (firstSeparator < 0 || secondSeparator < 0) return null;
    const hierarchy = line.slice(0, firstSeparator);
    const controllerList = line.slice(firstSeparator + 1, secondSeparator);
    const relativePath = line.slice(secondSeparator + 1);
    if (!relativePath) return null;
    return {
        hierarchy,
        controllers: controllerList ? controllerList.split(',').filter(Boolean) : [],
        relativePath,
    };
}

function isCgroupMembership(value: CgroupMembership | null): value is CgroupMembership {
    return value !== null;
}

async function readText(filePath: string): Promise<TextReadResult> {
    try {
        return {status: 'available', value: (await readFile(filePath, 'utf8')).trim()};
    } catch (error) {
        return unavailable(errorReason(error));
    }
}

async function readFirstText(candidates: readonly string[]): Promise<TextReadResult> {
    let lastResult: TextReadResult = unavailable('not_found');
    for (const candidate of candidates) {
        const result = await readText(candidate);
        if (result.status === 'available') return result;
        lastResult = result;
        if (result.reason !== 'not_found') return result;
    }
    return lastResult;
}

function parseNumberReading(result: TextReadResult, divisor = 1): ResourceReading {
    if (result.status === 'unavailable') return result;
    const value = Number(result.value);
    if (!Number.isFinite(value) || value < 0 || !Number.isFinite(value / divisor)) {
        return unavailable('invalid_data');
    }
    return available(value / divisor);
}

function parseLimitReading(result: TextReadResult): ResourceReading {
    if (result.status === 'unavailable') return result;
    if (result.value === 'max') return {status: 'unlimited'};
    return parseNumberReading(result);
}

function parseV1LimitReading(result: TextReadResult): ResourceReading {
    if (result.status === 'unavailable') return result;
    try {
        const value = BigInt(result.value);
        if (value < BigInt(0) || value > BigInt(Number.MAX_SAFE_INTEGER)) return {status: 'unlimited'};
        return available(Number(value));
    } catch {
        return unavailable('invalid_data');
    }
}

function parseNamedNumberReading(result: TextReadResult, name: string, divisor: number): ResourceReading {
    if (result.status === 'unavailable') return result;
    const line = result.value.split(/\r?\n/u).find((candidate) => candidate.startsWith(`${name} `));
    if (!line) return unavailable('invalid_data');
    return parseNumberReading({status: 'available', value: line.slice(name.length + 1).trim()}, divisor);
}

function parseCpuMaxReading(result: TextReadResult): ResourceReading {
    if (result.status === 'unavailable') return result;
    const [quota, period] = result.value.split(/\s+/u);
    if (quota === 'max') return {status: 'unlimited'};
    return ratioReading(quota, period);
}

function parseCpuQuotaReading(quota: TextReadResult, period: TextReadResult): ResourceReading {
    if (quota.status === 'unavailable') return quota;
    if (period.status === 'unavailable') return period;
    if (quota.value === '-1') return {status: 'unlimited'};
    return ratioReading(quota.value, period.value);
}

function ratioReading(numeratorText: string | undefined, denominatorText: string | undefined): ResourceReading {
    const numerator = Number(numeratorText);
    const denominator = Number(denominatorText);
    if (!Number.isFinite(numerator) || numerator < 0 || !Number.isFinite(denominator) || denominator <= 0) {
        return unavailable('invalid_data');
    }
    return available(numerator / denominator);
}

function optionalLimitReading(value: number | undefined): ResourceReading {
    if (value === undefined) return unavailable('not_supported');
    if (value === 0) return {status: 'unlimited'};
    return optionalNumberReading(value);
}

function optionalNumberReading(value: number | undefined): ResourceReading {
    if (value === undefined) return unavailable('not_supported');
    return Number.isSafeInteger(value) && value >= 0
        ? available(value)
        : unavailable('invalid_data');
}

function available(value: number): ResourceReading {
    return {status: 'available', value};
}

function unavailable(reason: ResourceUnavailableReason): {status: 'unavailable'; reason: ResourceUnavailableReason} {
    return {status: 'unavailable', reason};
}

function resolveWithin(root: string, relativePath: string): string | null {
    const resolvedRoot = path.resolve(root);
    const resolved = path.resolve(resolvedRoot, stripLeadingSeparators(relativePath));
    return resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`) ? resolved : null;
}

function stripLeadingSeparators(value: string): string {
    return value.replace(/^[/\\]+/u, '');
}

function safeBigIntNumber(value: bigint): number | null {
    if (value < BigInt(0) || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
}

function errorReason(error: unknown): ResourceUnavailableReason {
    if (isErrno(error, 'ENOENT')) return 'not_found';
    if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return 'permission_denied';
    if (isErrno(error, 'ENOSYS')) return 'not_supported';
    return 'io_error';
}

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
    return error instanceof Error && 'code' in error && error.code === code;
}
