import {z} from 'zod';

export const LocalMetricsSnapshotInputSchema = z.object({
    names: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
    sampleLimit: z.number().int().min(1).max(500).default(200),
}).strict();

export type LocalMetricsSnapshotInput = z.input<typeof LocalMetricsSnapshotInputSchema>;

const LocalMetricSampleSchema = z.object({
    name: z.string().min(1),
    labels: z.record(z.string(), z.string()),
    value: z.number(),
}).strict();

const LocalMetricSchema = z.object({
    name: z.string().min(1),
    help: z.string(),
    type: z.string().min(1),
    samples: z.array(LocalMetricSampleSchema),
}).strict();

export const LocalMetricsSnapshotSchema = z.object({
    generatedAt: z.iso.datetime(),
    sampleCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
    metrics: z.array(LocalMetricSchema),
}).strict();

export type LocalMetricsSnapshot = z.infer<typeof LocalMetricsSnapshotSchema>;
