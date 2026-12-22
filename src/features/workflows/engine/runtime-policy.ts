import {z} from 'zod';

export const WorkflowRuntimeLimitsSchema = z.object({
    agentCalls: z.number().int().min(0).max(256),
    toolCalls: z.number().int().min(0).max(10_000),
    wallClockMs: z.number().int().min(0).max(86_400_000),
    contextBytes: z.number().int().min(0).max(33_554_432),
    outputBytes: z.number().int().min(0).max(16_777_216),
    payloadReadBytesPerItem: z.number().int().min(0).max(4_194_304),
    totalPayloadReadBytes: z.number().int().min(0).max(67_108_864),
    evidenceItems: z.number().int().min(0).max(10_000),
    parallelSteps: z.number().int().min(0).max(64),
    loopIterations: z.number().int().min(0).max(64),
    selectedItems: z.number().int().min(0).max(1_000),
}).strict();

export const WorkflowRuntimeRetrySchema = z.object({
    readOnlyRetries: z.number().int().min(0).max(3),
    agentOutputRetries: z.number().int().min(0).max(2),
    mutationRetries: z.number().int().min(0).max(1),
    initialBackoffMs: z.number().int().min(0).max(30_000),
    maxBackoffMs: z.number().int().min(0).max(300_000),
    multiplier: z.number().min(1).max(4),
}).strict().superRefine((retry, ctx) => {
    if (retry.maxBackoffMs < retry.initialBackoffMs) {
        ctx.addIssue({
            code: 'custom',
            message: 'maxBackoffMs must be greater than or equal to initialBackoffMs',
            path: ['maxBackoffMs'],
        });
    }
});

export const WorkflowRuntimeDependencyWaitSchema = z.object({
    maxSuspendedMs: z.number().int().min(0).max(86_400_000),
    wakeIntervalMs: z.number().int().min(5_000).max(300_000),
    leaseTtlMs: z.number().int().min(30_000).max(600_000),
    leaseRenewalIntervalMs: z.number().int().min(5_000).max(120_000),
    postTerminalArtifactRetentionMs: z.number().int().min(1).max(2_592_000_000),
}).strict().superRefine((wait, ctx) => {
    if (wait.leaseRenewalIntervalMs * 3 > wait.leaseTtlMs) {
        ctx.addIssue({
            code: 'custom',
            message: 'leaseRenewalIntervalMs * 3 must not exceed leaseTtlMs',
            path: ['leaseRenewalIntervalMs'],
        });
    }
});

export const WorkflowRuntimeExhaustionSchema = z.enum(['fail', 'partial_if_supported']);

const DEFAULT_LIMITS = {
    agentCalls: 0,
    toolCalls: 0,
    wallClockMs: 0,
    contextBytes: 0,
    outputBytes: 0,
    payloadReadBytesPerItem: 0,
    totalPayloadReadBytes: 0,
    evidenceItems: 0,
    parallelSteps: 0,
    loopIterations: 0,
    selectedItems: 0,
} as const;

const DEFAULT_RETRY = {
    readOnlyRetries: 0,
    agentOutputRetries: 0,
    mutationRetries: 0,
    initialBackoffMs: 0,
    maxBackoffMs: 0,
    multiplier: 1,
} as const;

const DEFAULT_DEPENDENCY_WAIT = {
    maxSuspendedMs: 0,
    wakeIntervalMs: 30_000,
    leaseTtlMs: 120_000,
    leaseRenewalIntervalMs: 30_000,
    postTerminalArtifactRetentionMs: 604_800_000,
} as const;

export const WorkflowRuntimePolicySchema = z.object({
    limits: WorkflowRuntimeLimitsSchema.default(DEFAULT_LIMITS),
    retry: WorkflowRuntimeRetrySchema.default(DEFAULT_RETRY),
    dependencyWait: WorkflowRuntimeDependencyWaitSchema.default(DEFAULT_DEPENDENCY_WAIT),
    exhaustion: WorkflowRuntimeExhaustionSchema.default('fail'),
}).strict();

const RuntimeLimitsReductionSchema = WorkflowRuntimeLimitsSchema.partial();
const RuntimeRetryReductionSchema = z.object({
    readOnlyRetries: z.number().int().min(0).max(3).optional(),
    agentOutputRetries: z.number().int().min(0).max(2).optional(),
    mutationRetries: z.number().int().min(0).max(1).optional(),
}).strict();
const RuntimeDependencyWaitReductionSchema = z.object({
    maxSuspendedMs: z.number().int().min(0).max(86_400_000).optional(),
}).strict();

export const WorkflowRuntimePolicyReductionSchema = z.object({
    limits: RuntimeLimitsReductionSchema.optional(),
    retry: RuntimeRetryReductionSchema.optional(),
    dependencyWait: RuntimeDependencyWaitReductionSchema.optional(),
    exhaustion: WorkflowRuntimeExhaustionSchema.optional(),
}).strict();

export const WorkflowRuntimePolicyOverrideSchema = WorkflowRuntimePolicyReductionSchema;

export type WorkflowRuntimePolicy = z.infer<typeof WorkflowRuntimePolicySchema>;
export type WorkflowRuntimePolicyReduction = z.infer<typeof WorkflowRuntimePolicyReductionSchema>;
export type WorkflowRuntimePolicyOverride = WorkflowRuntimePolicyReduction;

export const DEFAULT_WORKFLOW_RUNTIME_POLICY: WorkflowRuntimePolicy =
    WorkflowRuntimePolicySchema.parse({});

export function createWorkflowRuntimePolicy(input: unknown = {}): WorkflowRuntimePolicy {
    return WorkflowRuntimePolicySchema.parse(input);
}

export function reduceWorkflowRuntimePolicy(
    baseline: WorkflowRuntimePolicy,
    ...reductions: readonly WorkflowRuntimePolicyReduction[]
): WorkflowRuntimePolicy {
    let effective = WorkflowRuntimePolicySchema.parse(baseline);
    for (const candidate of reductions) {
        const reduction = WorkflowRuntimePolicyReductionSchema.parse(candidate);
        effective = WorkflowRuntimePolicySchema.parse({
            limits: reduceNumericRecord(effective.limits, reduction.limits),
            retry: {
                ...effective.retry,
                readOnlyRetries: minimumRetry(effective.retry.readOnlyRetries, reduction.retry?.readOnlyRetries),
                agentOutputRetries: minimumRetry(
                    effective.retry.agentOutputRetries,
                    reduction.retry?.agentOutputRetries,
                ),
                mutationRetries: minimumRetry(effective.retry.mutationRetries, reduction.retry?.mutationRetries),
            },
            dependencyWait: {
                ...effective.dependencyWait,
                maxSuspendedMs: minimum(
                    effective.dependencyWait.maxSuspendedMs,
                    reduction.dependencyWait?.maxSuspendedMs,
                ),
            },
            exhaustion: effective.exhaustion === 'fail' || reduction.exhaustion === 'fail'
                ? 'fail'
                : 'partial_if_supported',
        });
    }
    return effective;
}

export function resolveWorkflowRuntimePolicy(
    reductions: readonly WorkflowRuntimePolicyReduction[],
    baseline: WorkflowRuntimePolicy = DEFAULT_WORKFLOW_RUNTIME_POLICY,
): WorkflowRuntimePolicy {
    return reduceWorkflowRuntimePolicy(baseline, ...reductions);
}

export function resolveDeclaredWorkflowRuntimePolicy(
    declaration: WorkflowRuntimePolicyReduction | undefined,
): WorkflowRuntimePolicy {
    const parsed = WorkflowRuntimePolicyReductionSchema.parse(declaration ?? {});
    return WorkflowRuntimePolicySchema.parse({
        limits: {
            ...DEFAULT_LIMITS,
            ...parsed.limits,
        },
        retry: {
            ...DEFAULT_RETRY,
            ...parsed.retry,
        },
        dependencyWait: {
            ...DEFAULT_DEPENDENCY_WAIT,
            ...parsed.dependencyWait,
        },
        exhaustion: parsed.exhaustion ?? DEFAULT_WORKFLOW_RUNTIME_POLICY.exhaustion,
    });
}

function minimum(current: number, requested: number | undefined): number {
    if (requested === undefined || requested === 0) return current;
    if (current === 0) return requested;
    return Math.min(current, requested);
}

function minimumRetry(current: number, requested: number | undefined): number {
    return requested === undefined ? current : Math.min(current, requested);
}

function reduceNumericRecord<T extends Record<string, number>>(
    current: T,
    reduction: Partial<T> | undefined,
): T {
    if (reduction === undefined) return {...current};
    const result = {...current};
    for (const key of Object.keys(current) as Array<keyof T>) {
        const requested = reduction[key];
        if (typeof requested === 'number') result[key] = minimum(current[key], requested) as T[keyof T];
    }
    return result;
}
