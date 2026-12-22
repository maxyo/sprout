import {z} from 'zod';

export const ResourceUnavailableReasonSchema = z.enum([
    'not_supported',
    'not_found',
    'permission_denied',
    'invalid_data',
    'io_error',
]);

const AvailableResourceReadingSchema = z.object({
    status: z.literal('available'),
    value: z.number().nonnegative(),
}).strict();

const UnlimitedResourceReadingSchema = z.object({
    status: z.literal('unlimited'),
}).strict();

const UnavailableResourceReadingSchema = z.object({
    status: z.literal('unavailable'),
    reason: ResourceUnavailableReasonSchema,
}).strict();

export const ResourceReadingSchema = z.discriminatedUnion('status', [
    AvailableResourceReadingSchema,
    UnlimitedResourceReadingSchema,
    UnavailableResourceReadingSchema,
]);

const ProcessResourcesSchema = z.object({
    pid: z.number().int().positive(),
    uptimeSeconds: z.number().nonnegative(),
    cpuUserSeconds: z.number().nonnegative(),
    cpuSystemSeconds: z.number().nonnegative(),
    rssBytes: z.number().nonnegative(),
    heapTotalBytes: z.number().nonnegative(),
    heapUsedBytes: z.number().nonnegative(),
    externalBytes: z.number().nonnegative(),
    arrayBuffersBytes: z.number().nonnegative(),
    maxRssBytes: z.number().nonnegative(),
    filesystemReads: z.number().nonnegative(),
    filesystemWrites: z.number().nonnegative(),
    voluntaryContextSwitches: z.number().nonnegative(),
    involuntaryContextSwitches: z.number().nonnegative(),
    eventLoopUtilization: z.number().nonnegative(),
    constrainedMemoryBytes: ResourceReadingSchema,
    availableMemoryBytes: ResourceReadingSchema,
}).strict();

const CgroupResourcesSchema = z.discriminatedUnion('status', [
    z.object({
        status: z.literal('available'),
        version: z.enum(['v1', 'v2']),
        memoryCurrentBytes: ResourceReadingSchema,
        memoryLimitBytes: ResourceReadingSchema,
        cpuUsageSeconds: ResourceReadingSchema,
        cpuQuotaCores: ResourceReadingSchema,
        pidsCurrent: ResourceReadingSchema,
        pidsLimit: ResourceReadingSchema,
    }).strict(),
    z.object({
        status: z.literal('unavailable'),
        reason: ResourceUnavailableReasonSchema,
    }).strict(),
]);

const FilesystemResourcesSchema = z.discriminatedUnion('status', [
    z.object({
        status: z.literal('available'),
        totalBytes: z.number().nonnegative(),
        freeBytes: z.number().nonnegative(),
        availableBytes: z.number().nonnegative(),
        totalInodes: z.number().nonnegative(),
        freeInodes: z.number().nonnegative(),
    }).strict(),
    z.object({
        status: z.literal('unavailable'),
        reason: ResourceUnavailableReasonSchema,
    }).strict(),
]);

const OsViewResourcesSchema = z.object({
    logicalCpuCount: z.number().int().positive(),
    availableParallelism: z.number().int().positive(),
    loadAverage1m: z.number().nonnegative(),
    loadAverage5m: z.number().nonnegative(),
    loadAverage15m: z.number().nonnegative(),
    totalMemoryBytes: z.number().nonnegative(),
    freeMemoryBytes: z.number().nonnegative(),
}).strict();

export const RuntimeResourcesSnapshotSchema = z.object({
    capturedAt: z.iso.datetime(),
    scope: z.literal('process_container'),
    process: ProcessResourcesSchema,
    cgroup: CgroupResourcesSchema,
    filesystem: FilesystemResourcesSchema,
    osView: OsViewResourcesSchema,
}).strict();

export type ResourceUnavailableReason = z.infer<typeof ResourceUnavailableReasonSchema>;
export type ResourceReading = z.infer<typeof ResourceReadingSchema>;
export type RuntimeResourcesSnapshot = z.infer<typeof RuntimeResourcesSnapshotSchema>;
