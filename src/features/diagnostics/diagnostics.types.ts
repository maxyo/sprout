import {z} from 'zod';
import {FileLogSinkStatusSchema} from '../../platform/observability/application-log.contracts';
import {HealthDependencySchema} from '../../platform/health/health.types';

export const ApplicationMetadataSchema = z.object({
    name: z.string().min(1),
    version: z.string().min(1),
    revision: z.string().min(1).nullable(),
    buildTime: z.iso.datetime().nullable(),
    nodeVersion: z.string().min(1),
    platform: z.string().min(1),
    architecture: z.string().min(1),
    pid: z.number().int().positive(),
    uptimeSeconds: z.number().nonnegative(),
}).strict();

export type ApplicationMetadata = z.infer<typeof ApplicationMetadataSchema>;

const HealthCheckSummarySchema = z.object({
    status: z.enum(['up', 'down']),
    checkedAt: z.iso.datetime(),
}).strict();

const ReadinessSummarySchema = HealthCheckSummarySchema.extend({
    probes: z.record(z.string(), HealthDependencySchema),
}).strict();

const MetricsProbeSchema = z.object({
    status: z.enum(['up', 'degraded']),
    sampleCount: z.number().int().nonnegative().optional(),
}).strict();

export const ApplicationStatusSchema = z.object({
    status: z.enum(['up', 'degraded', 'down']),
    checkedAt: z.iso.datetime(),
    application: ApplicationMetadataSchema,
    health: z.object({
        live: HealthCheckSummarySchema,
        startup: ReadinessSummarySchema,
        ready: ReadinessSummarySchema,
    }).strict(),
    logging: FileLogSinkStatusSchema,
    metrics: MetricsProbeSchema,
}).strict();

export type ApplicationStatus = z.infer<typeof ApplicationStatusSchema>;
