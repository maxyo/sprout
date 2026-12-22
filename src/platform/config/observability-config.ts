import {z} from 'zod';

export const LogFileFrequencySchema = z.enum(['hourly', 'daily']);
export type LogFileFrequency = z.infer<typeof LogFileFrequencySchema>;

export const LogFileConfigSchema = z.object({
    enabled: z.boolean(),
    directory: z.string().trim(),
    maxSize: z.string().trim().regex(/^[1-9]\d*(?:k|m|g)$/i, 'log.file.maxSize must use k, m, or g units.'),
    frequency: LogFileFrequencySchema,
    retainedFiles: z.number().int().min(1).max(100),
}).strict();

export type LogFileConfig = z.infer<typeof LogFileConfigSchema>;

export const BuildMetadataConfigSchema = z.object({
    version: z.string().trim().max(128),
    revision: z.string().trim().max(128),
    buildTime: z.union([
        z.literal(''),
        z.iso.datetime({offset: true}),
    ]),
}).strict();

export type BuildMetadataConfig = z.infer<typeof BuildMetadataConfigSchema>;

export const HealthProbeNameSchema = z.enum([
    'config',
    'schema',
    'migration',
    'db',
    'dbWrite',
    'channel',
    'integration',
    'docker',
    'scheduler',
    'schedulerHeartbeat',
    'trigger',
    'disk',
    'workflowLease',
    'recoveryBacklog',
    'memory',
]);
export type HealthProbeName = z.infer<typeof HealthProbeNameSchema>;

export const HealthProbeSeveritySchema = z.enum(['blocking', 'degraded', 'informational']);
export type HealthProbeSeverity = z.infer<typeof HealthProbeSeveritySchema>;

export const HealthProbeRolloutSchema = z.enum(['shadow', 'enforced']);
export type HealthProbeRollout = z.infer<typeof HealthProbeRolloutSchema>;

const HealthProbeSettingsSchema = z.object({
    enabled: z.boolean(),
    severity: HealthProbeSeveritySchema,
    rollout: HealthProbeRolloutSchema,
    timeoutMs: z.number().int().min(10).max(30_000),
    cacheTtlMs: z.number().int().min(10).max(300_000),
    failureThreshold: z.number().int().min(1).max(20),
    recoveryThreshold: z.number().int().min(1).max(20),
}).strict();
export type HealthProbeSettings = z.infer<typeof HealthProbeSettingsSchema>;

const HealthProbeThresholdsSchema = z.object({
    dbWarningLatencyMs: z.number().int().min(1).max(30_000),
    dbBlockingLatencyMs: z.number().int().min(1).max(30_000),
    diskWarningFreePercent: z.number().min(0).max(100),
    diskBlockingFreePercent: z.number().min(0).max(100),
    inodeWarningFreePercent: z.number().min(0).max(100),
    inodeBlockingFreePercent: z.number().min(0).max(100),
    maxStaleWorkflowLeases: z.number().int().min(0).max(1_000_000),
    maxRecoveryRequiredRuns: z.number().int().min(0).max(1_000_000),
    schedulerHeartbeatMaxAgeMs: z.number().int().min(1_000).max(86_400_000),
}).strict().superRefine((thresholds, context) => {
    if (thresholds.dbWarningLatencyMs > thresholds.dbBlockingLatencyMs) {
        context.addIssue({
            code: 'custom',
            message: 'health.probes.thresholds.dbWarningLatencyMs must not exceed dbBlockingLatencyMs.',
            path: ['dbWarningLatencyMs'],
        });
    }
    if (thresholds.diskBlockingFreePercent > thresholds.diskWarningFreePercent) {
        context.addIssue({
            code: 'custom',
            message: 'health.probes.thresholds.diskBlockingFreePercent must not exceed diskWarningFreePercent.',
            path: ['diskBlockingFreePercent'],
        });
    }
    if (thresholds.inodeBlockingFreePercent > thresholds.inodeWarningFreePercent) {
        context.addIssue({
            code: 'custom',
            message: 'health.probes.thresholds.inodeBlockingFreePercent must not exceed inodeWarningFreePercent.',
            path: ['inodeBlockingFreePercent'],
        });
    }
});
export type HealthProbeThresholds = z.infer<typeof HealthProbeThresholdsSchema>;

const DEFAULT_LEGACY_PROBE: HealthProbeSettings = {
    enabled: true,
    severity: 'blocking',
    rollout: 'enforced',
    timeoutMs: 1_500,
    cacheTtlMs: 5_000,
    failureThreshold: 1,
    recoveryThreshold: 1,
};

const DEFAULT_SATURATION_PROBE: HealthProbeSettings = {
    ...DEFAULT_LEGACY_PROBE,
    rollout: 'shadow',
    cacheTtlMs: 30_000,
    failureThreshold: 2,
    recoveryThreshold: 2,
};

const HEALTH_PROBE_NAMES = HealthProbeNameSchema.options;

export const DEFAULT_HEALTH_PROBE_POLICY = Object.freeze({
    probes: {
        config: {...DEFAULT_LEGACY_PROBE},
        schema: {...DEFAULT_LEGACY_PROBE},
        migration: {...DEFAULT_LEGACY_PROBE},
        db: {...DEFAULT_LEGACY_PROBE},
        dbWrite: {...DEFAULT_SATURATION_PROBE},
        channel: {...DEFAULT_LEGACY_PROBE},
        integration: {...DEFAULT_LEGACY_PROBE},
        docker: {...DEFAULT_LEGACY_PROBE, cacheTtlMs: 30_000},
        scheduler: {...DEFAULT_LEGACY_PROBE},
        schedulerHeartbeat: {...DEFAULT_SATURATION_PROBE, enabled: false},
        trigger: {...DEFAULT_LEGACY_PROBE},
        disk: {...DEFAULT_SATURATION_PROBE},
        workflowLease: {...DEFAULT_SATURATION_PROBE},
        recoveryBacklog: {...DEFAULT_SATURATION_PROBE},
        memory: {...DEFAULT_SATURATION_PROBE, severity: 'degraded'},
    },
    thresholds: {
        dbWarningLatencyMs: 100,
        dbBlockingLatencyMs: 500,
        diskWarningFreePercent: 10,
        diskBlockingFreePercent: 5,
        inodeWarningFreePercent: 10,
        inodeBlockingFreePercent: 5,
        maxStaleWorkflowLeases: 0,
        maxRecoveryRequiredRuns: 0,
        schedulerHeartbeatMaxAgeMs: 90_000,
    },
});

export type HealthProbePolicy = {
    probes: Record<HealthProbeName, HealthProbeSettings>;
    thresholds: HealthProbeThresholds;
};

const HealthProbePolicyInputSchema = z.object({
    probes: z.partialRecord(HealthProbeNameSchema, HealthProbeSettingsSchema.partial()).optional(),
    thresholds: z.object({
        dbWarningLatencyMs: z.number().int().optional(),
        dbBlockingLatencyMs: z.number().int().optional(),
        diskWarningFreePercent: z.number().optional(),
        diskBlockingFreePercent: z.number().optional(),
        inodeWarningFreePercent: z.number().optional(),
        inodeBlockingFreePercent: z.number().optional(),
        maxStaleWorkflowLeases: z.number().int().optional(),
        maxRecoveryRequiredRuns: z.number().int().optional(),
        schedulerHeartbeatMaxAgeMs: z.number().int().optional(),
    }).strict().optional(),
}).strict();

export function parseHealthProbePolicy(input: unknown): HealthProbePolicy {
    const overrides = HealthProbePolicyInputSchema.parse(input ?? {});
    const probes = Object.fromEntries(HEALTH_PROBE_NAMES.map((name) => [
        name,
        HealthProbeSettingsSchema.parse({
            ...DEFAULT_HEALTH_PROBE_POLICY.probes[name],
            ...overrides.probes?.[name],
        }),
    ])) as Record<HealthProbeName, HealthProbeSettings>;
    const thresholds = HealthProbeThresholdsSchema.parse({
        ...DEFAULT_HEALTH_PROBE_POLICY.thresholds,
        ...overrides.thresholds,
    });
    return {probes, thresholds};
}

export function parseHealthProbePolicyConfig(value: string): HealthProbePolicy {
    const trimmed = value.trim();
    let parsed: unknown = {};
    if (trimmed.length > 0) {
        try {
            parsed = JSON.parse(trimmed) as unknown;
        } catch (error) {
            throw new Error(`health.probes must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return parseHealthProbePolicy(parsed);
}

export const PrometheusEndpointConfigSchema = z.object({
    enabled: z.boolean(),
}).strict();

export function validateObservabilityConfig(input: {
    build: BuildMetadataConfig;
    logFile: LogFileConfig;
    prometheusEndpoint: {enabled: boolean};
    healthProbes: HealthProbePolicy;
}): void {
    BuildMetadataConfigSchema.parse(input.build);
    LogFileConfigSchema.parse(input.logFile);
    PrometheusEndpointConfigSchema.parse(input.prometheusEndpoint);
    parseHealthProbePolicy(input.healthProbes);
}
