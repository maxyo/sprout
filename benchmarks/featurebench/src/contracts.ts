import {z} from 'zod';

export const FeatureBenchSplitSchema = z.enum(['fast', 'lite', 'full']);
export type FeatureBenchSplit = z.infer<typeof FeatureBenchSplitSchema>;

export const BenchmarkModeSchema = z.enum(['plan-develop', 'plan-develop-review-fix']);
export type BenchmarkMode = z.infer<typeof BenchmarkModeSchema>;

const RepoSettingsSchema = z.union([
    z.string(),
    z.record(z.string(), z.unknown()),
    z.null(),
]).optional();

const FeatureBenchInstanceValueSchema = z.object({
    instance_id: z.string().trim().min(1).max(512),
    problem_statement: z.string().min(1),
    image_name: z.string().trim().min(1).max(1_024),
    level: z.coerce.number().int().min(1).max(2),
    repo: z.string().trim().min(1).max(1_024),
    patch: z.string().nullable().optional(),
    test_patch: z.string().nullable().optional(),
    FAIL_TO_PASS: z.array(z.string()).default([]),
    PASS_TO_PASS: z.array(z.string()).default([]),
    repo_settings: RepoSettingsSchema,
}).passthrough();

export const FeatureBenchInstanceSchema = z.preprocess((value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    if (record.level !== undefined && record.level !== null) return value;
    const instanceId = typeof record.instance_id === 'string' ? record.instance_id : '';
    const match = /\.lv([12])$/u.exec(instanceId);
    return {...record, level: match?.[1] ?? 1};
}, FeatureBenchInstanceValueSchema);
export type FeatureBenchInstance = z.infer<typeof FeatureBenchInstanceSchema>;

export const DatasetMetadataSchema = z.object({
    dataset: z.literal('LiberCoders/FeatureBench'),
    requestedRevision: z.string().min(1),
    resolvedRevision: z.string().regex(/^[0-9a-f]{40}$/u),
    split: FeatureBenchSplitSchema,
    rows: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
}).strict();
export type DatasetMetadata = z.infer<typeof DatasetMetadataSchema>;

const CredentialSchema = z.object({
    provider: z.enum(['codex', 'claude']),
    runtimeMode: z.literal('agent'),
    credentialKind: z.enum(['openai_api_key', 'anthropic_api_key']),
}).strict().superRefine((value, context) => {
    const expected = value.provider === 'codex' ? 'openai_api_key' : 'anthropic_api_key';
    if (value.credentialKind !== expected) {
        context.addIssue({code: 'custom', path: ['credentialKind'], message: `${value.provider} requires ${expected}`});
    }
});

export const BenchmarkConfigSchema = z.object({
    dataset: z.object({
        name: z.literal('LiberCoders/FeatureBench'),
        revision: z.string().min(1),
        split: FeatureBenchSplitSchema,
    }).strict(),
    server: z.object({
        baseUrl: z.url(),
        requestTimeoutMs: z.number().int().min(1_000).max(3_600_000),
        image: z.string().trim().min(1),
        baseWorkerImage: z.string().trim().min(1),
    }).strict(),
    sprout: CredentialSchema,
    run: z.object({
        limit: z.number().int().min(1).max(500),
        offset: z.number().int().min(0).max(499),
        attempts: z.number().int().min(1).max(10),
        concurrency: z.number().int().min(1).max(8),
        mode: BenchmarkModeSchema,
    }).strict(),
}).strict();
export type BenchmarkConfig = z.infer<typeof BenchmarkConfigSchema>;

export type RuntimeSignature = {
    imageName: string;
    needGpu: boolean;
    shmBytes: number;
    numberOnce: number;
    environment: Record<string, string>;
    exports: string[];
    digest: string;
};

export type SproutTask = {
    key: string;
    title: string;
    description: string;
    target: null;
    acceptanceCriteria: Array<{id: string; description: string; verification: string}>;
    requirements: Array<{id: string; text: string}>;
    constraints: Array<{id: string; text: string}>;
    decisions: [];
    dependencies: [];
    references: [];
    artifacts: [];
    openQuestions: [];
};

export type TokenUsage = {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
};

const TokenUsageSchema = z.object({
    inputTokens: z.number().int().nonnegative(),
    cachedInputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
}).strict();

export const AgentRunTraceSchema = z.object({
    run: z.object({
        id: z.number().int().positive(),
        agent: z.string().min(1),
        provider: z.string().nullable(),
        model: z.string().nullable(),
        reasoningEffort: z.string().nullable(),
        credentialSource: z.string().nullable(),
        mode: z.enum(['direct', 'agent']).nullable(),
        status: z.string().min(1),
        continuationId: z.string().nullable(),
        scopeSource: z.string().nullable(),
        inputTokens: z.number().int().nonnegative().nullable(),
        cachedInputTokens: z.number().int().nonnegative().nullable(),
        outputTokens: z.number().int().nonnegative().nullable(),
        createdAt: z.iso.datetime(),
        updatedAt: z.iso.datetime(),
    }).passthrough(),
    continuation: z.object({
        continuationId: z.string().min(1),
        parentContinuationId: z.string().nullable(),
        usage: z.string().min(1),
        provider: z.string().min(1),
        model: z.string().min(1),
        runtimeMode: z.string().min(1),
        agentName: z.string().min(1),
        scopeId: z.string().nullable(),
        scopeSource: z.string().nullable(),
        principalUserId: z.string().nullable(),
        credentialOwnerUserId: z.string().nullable(),
        teamId: z.string().nullable(),
        credentialSource: z.string().nullable(),
        stateKind: z.string().nullable(),
        itemCount: z.number().int().nonnegative(),
        itemKinds: z.array(z.string()),
        filePaths: z.array(z.string()),
        totalContentBytes: z.number().int().nonnegative(),
        stateJson: z.string().nullable(),
        decodedText: z.string(),
        createdAt: z.iso.datetime(),
        expiresAt: z.iso.datetime(),
    }).passthrough().nullable(),
    toolCalls: z.array(z.object({
        id: z.number().int().positive(),
        runId: z.number().int().positive().nullable(),
        agentName: z.string().min(1),
        toolName: z.string().min(1),
        params: z.unknown(),
        response: z.unknown(),
        status: z.string().min(1),
        errorType: z.string().nullable(),
        durationMs: z.number().int().nonnegative().nullable(),
        createdAt: z.iso.datetime(),
    }).passthrough()),
}).passthrough();

export type AgentRunTrace = z.infer<typeof AgentRunTraceSchema>;

export const StageAgentRunSchema = z.object({
    runId: z.number().int().positive(),
    agent: z.string().min(1),
    workflowNodeId: z.string().nullable(),
    requestedRuntimeMode: z.enum(['direct', 'agent']),
    actualRuntimeMode: z.enum(['direct', 'agent']).nullable(),
    inputTokens: z.number().int().nonnegative().nullable(),
    cachedInputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    cachedInputStatus: z.enum(['unavailable', 'unsupported', 'zero', 'actual']).nullable(),
    cachedInputSource: z.string().nullable(),
    promptMetadata: z.unknown().nullable(),
    trace: AgentRunTraceSchema.nullable(),
    traceError: z.string().nullable(),
}).passthrough().refine(
    (value) => value.trace !== null || value.traceError !== null,
    'an agent run must contain a trace or a trace retrieval error',
);

export type StageAgentRun = z.infer<typeof StageAgentRunSchema>;

export type StageRecord = {
    workflow: string;
    status: 'completed' | 'failed' | 'launch_error' | 'skipped';
    output: unknown;
    error: string | null;
    durationMs: number | null;
    tokens: TokenUsage;
    workflowRunId: string | null;
    workflowConfigId: string | null;
    catalogSnapshotId: string | null;
    catalogSnapshotHash: string | null;
    workflowGraphHash: string | null;
    agentRuns: StageAgentRun[];
    agentRunsTruncated: boolean;
};

const StageRecordSchema = z.object({
    workflow: z.string().min(1),
    status: z.enum(['completed', 'failed', 'launch_error', 'skipped']),
    output: z.unknown(),
    error: z.string().nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    tokens: TokenUsageSchema,
    workflowRunId: z.uuid().nullable().default(null),
    workflowConfigId: z.string().min(1).nullable().default(null),
    catalogSnapshotId: z.string().min(1).nullable().default(null),
    catalogSnapshotHash: z.string().min(1).nullable().default(null),
    workflowGraphHash: z.string().min(1).nullable().default(null),
    agentRuns: z.array(StageAgentRunSchema).default([]),
    agentRunsTruncated: z.boolean().default(false),
}).strict();

const SproutTaskSchema = z.object({
    key: z.string().min(1),
    title: z.string().min(1).max(300),
    description: z.string().min(1).max(32_768),
    target: z.null(),
    acceptanceCriteria: z.array(z.object({
        id: z.uuid(),
        description: z.string().min(1).max(4_000),
        verification: z.string().min(1).max(4_000),
    }).strict()).max(128),
    requirements: z.array(z.object({id: z.uuid(), text: z.string().min(1).max(4_000)}).strict()).max(128),
    constraints: z.array(z.object({id: z.uuid(), text: z.string().min(1).max(4_000)}).strict()).max(128),
    decisions: z.tuple([]),
    dependencies: z.tuple([]),
    references: z.tuple([]),
    artifacts: z.tuple([]),
    openQuestions: z.tuple([]),
}).strict();

export type AttemptCheckpoint = {
    instanceId: string;
    attempt: number;
    mode: BenchmarkMode;
    status: 'running' | 'completed' | 'flow_failed';
    failureStage: string | null;
    task: SproutTask;
    branch: string;
    projectPath: string;
    stages: Record<string, StageRecord>;
    stageHistory: Record<string, StageRecord[]>;
    p0Patch: string | null;
    p1Patch: string | null;
    repairDisposition: 'not_requested' | 'applied' | 'no_actionable_findings' | 'blocked' | 'failed' | null;
};

export const AttemptCheckpointSchema: z.ZodType<AttemptCheckpoint> = z.object({
    instanceId: z.string().min(1),
    attempt: z.number().int().positive(),
    mode: BenchmarkModeSchema,
    status: z.enum(['running', 'completed', 'flow_failed']),
    failureStage: z.string().nullable(),
    task: SproutTaskSchema,
    branch: z.string().min(1),
    projectPath: z.string().min(1),
    stages: z.record(z.string(), StageRecordSchema),
    stageHistory: z.record(z.string(), z.array(StageRecordSchema)).default({}),
    p0Patch: z.string().nullable(),
    p1Patch: z.string().nullable(),
    repairDisposition: z.enum([
        'not_requested',
        'applied',
        'no_actionable_findings',
        'blocked',
        'failed',
    ]).nullable(),
}).strict();

export type Prediction = {
    instance_id: string;
    n_attempt: number;
    model_patch: string;
    agent: 'sprout';
    model: string;
    task_metadata: Record<string, unknown>;
    success: boolean;
    error: string | null;
};


export const PredictionSchema: z.ZodType<Prediction> = z.object({
    instance_id: z.string().min(1),
    n_attempt: z.number().int().positive(),
    model_patch: z.string(),
    agent: z.literal('sprout'),
    model: z.string().min(1),
    task_metadata: z.record(z.string(), z.unknown()),
    success: z.boolean(),
    error: z.string().nullable(),
}).strict();
