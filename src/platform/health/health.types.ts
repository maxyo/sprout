import {z} from 'zod';
import {HealthProbeRolloutSchema, HealthProbeSeveritySchema} from '../config/observability-config';

export const HealthDependencyStatusSchema = z.enum(['up', 'down', 'disabled']);
export type HealthDependencyStatus = z.infer<typeof HealthDependencyStatusSchema>;

export const HealthProbeReasonCodeSchema = z.enum([
    'ok',
    'disabled',
    'config_invalid',
    'db_not_initialized',
    'db_unavailable',
    'db_locked',
    'db_busy',
    'db_slow',
    'db_latency_warning',
    'schema_unavailable',
    'schema_mismatch',
    'migration_mismatch',
    'channel_missing',
    'dependency_unavailable',
    'docker_image_missing',
    'docker_unavailable',
    'docker_timeout',
    'scheduler_missing',
    'scheduler_heartbeat_unavailable',
    'scheduler_heartbeat_stale',
    'trigger_unavailable',
    'disk_unavailable',
    'disk_pressure_warning',
    'disk_pressure_critical',
    'inode_pressure_warning',
    'inode_pressure_critical',
    'workflow_state_unavailable',
    'stale_workflow_leases',
    'recovery_backlog_unsafe',
    'memory_unavailable',
    'probe_timeout',
    'probe_error',
    'stale_cache',
]);
export type HealthProbeReasonCode = z.infer<typeof HealthProbeReasonCodeSchema>;

export const HealthProbeDetailsSchema = z.object({
    registered: z.number().int().nonnegative().optional(),
    providers: z.number().int().nonnegative().optional(),
    mode: z.string().max(32).optional(),
    pollIntervalMs: z.number().int().nonnegative().optional(),
    latencyMs: z.number().nonnegative().optional(),
    pendingMigrations: z.boolean().optional(),
    availablePercent: z.number().min(0).max(100).optional(),
    inodeAvailablePercent: z.number().min(0).max(100).optional(),
    staleLeases: z.number().int().nonnegative().optional(),
    recoveryRequired: z.number().int().nonnegative().optional(),
    oldestAgeMs: z.number().int().nonnegative().optional(),
    threshold: z.number().nonnegative().optional(),
    lastKnownStatus: HealthDependencyStatusSchema.optional(),
    capability: z.string().max(64).optional(),
    required: z.boolean().optional(),
    memoryEntities: z.number().int().nonnegative().optional(),
    memoryRelations: z.number().int().nonnegative().optional(),
    memoryVectorEnabled: z.boolean().optional(),
    memoryHistoryEnabled: z.boolean().optional(),
    memoryActiveGraphs: z.number().int().nonnegative().optional(),
    memoryFailedGraphs: z.number().int().nonnegative().optional(),
}).strict();
export type HealthProbeDetails = z.infer<typeof HealthProbeDetailsSchema>;

export const HealthDependencySchema = z.object({
    status: HealthDependencyStatusSchema,
    observedStatus: HealthDependencyStatusSchema,
    severity: HealthProbeSeveritySchema,
    reasonCode: HealthProbeReasonCodeSchema,
    observedAt: z.iso.datetime(),
    durationMs: z.number().nonnegative(),
    stale: z.boolean(),
    rollout: HealthProbeRolloutSchema,
    details: HealthProbeDetailsSchema,
}).strict();
export type HealthDependency = z.infer<typeof HealthDependencySchema>;

export const HealthResponseSchema = z.object({
    status: z.enum(['up', 'down']),
    uptimeSeconds: z.number().nonnegative(),
    checkedAt: z.iso.datetime(),
    phase: z.enum(['live', 'startup', 'readiness']).optional(),
    dependencies: z.record(z.string(), HealthDependencySchema).optional(),
}).strict();
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
