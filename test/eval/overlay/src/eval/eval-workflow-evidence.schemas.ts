import {z} from 'zod';
import {EvalStepExecutionDiagnosticSchema} from './eval-workflow-diagnostics.schemas';

const EvalIdentitySchema = z.string().min(6).max(256).regex(/^eval:/u);
const NameSchema = z.string().min(1).max(256);
const FieldPathSchema = z.string().min(1).max(256)
    .regex(/^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*$/u)
    .refine((path) => !path.split('.').some((part) =>
        ['__proto__', 'constructor', 'prototype', 'prompt', 'systemPrompt', 'credential', 'credentials'].includes(part)),
    'field path must select evidence, not prompts or credentials');
const StepSelectorSchema = z.object({
    workflowName: NameSchema,
    stepId: NameSchema,
    inputFields: z.array(FieldPathSchema).max(16).default([]),
    outputFields: z.array(FieldPathSchema).max(16).default([]),
    required: z.boolean().default(false),
}).strict();

export const EvalWorkflowEvidenceRequestSchema = z.object({
    runId: z.uuid(),
    userId: EvalIdentitySchema,
    teamId: EvalIdentitySchema,
    steps: z.array(StepSelectorSchema).max(32).default([]),
    memoryEntities: z.array(NameSchema).max(20).default([]),
    workspace: z.object({
        workflowName: NameSchema.optional(),
        workflowNames: z.array(NameSchema).min(1).max(8).optional(),
        stepId: NameSchema,
        outputPath: FieldPathSchema.optional(),
    }).strict().refine((value) => value.workflowName !== undefined || value.workflowNames !== undefined,
        'workspace requires workflowName or workflowNames').optional(),
}).strict();

const ValueSchema = z.unknown();
const ProjectionSchema = z.record(z.string(), ValueSchema).nullable();
const NullableNameSchema = NameSchema.nullable();
const TimestampSchema = z.iso.datetime();
const StorageSchema = z.object({
    name: NameSchema,
    owner: z.object({kind: z.literal('workflow'), id: z.uuid()}).strict(),
}).strict();
export const EvalWorkflowEvidenceResponseSchema = z.object({
    rootRunId: z.uuid(),
    complete: z.boolean(),
    truncated: z.boolean(),
    missing: z.array(z.string().max(512)).max(512),
    runs: z.array(z.object({
        runId: z.uuid(), parentRunId: z.uuid().nullable(), workflowName: NameSchema,
        status: NameSchema, startedAt: TimestampSchema.nullable(), finishedAt: TimestampSchema.nullable(),
    }).strict()).max(64),
    agents: z.array(z.object({
        runId: z.number().int().positive(), workflowRunId: z.uuid(), traceWorkflowRunId: z.uuid().optional(), workflowName: NullableNameSchema,
        stateScope: NullableNameSchema, stepId: NullableNameSchema,
        stepAttemptId: z.number().int().positive().nullable(), agent: NameSchema,
        provider: NullableNameSchema, model: NullableNameSchema, reasoningEffort: NullableNameSchema,
        runtimeMode: NameSchema, status: NameSchema,
        inputTokens: z.number().nullable(), cachedInputTokens: z.number().nullable(), outputTokens: z.number().nullable(),
    }).strict()).max(256),
    modelDecisions: z.array(z.object({
        workflowRunId: z.uuid(), workflowName: NameSchema, stepId: NameSchema, agent: NameSchema,
        provider: NameSchema, model: NameSchema, reasoningEffort: NullableNameSchema,
        runtimeMode: NameSchema, profile: NullableNameSchema, independenceGroupId: NullableNameSchema,
        agentConfigDigest: NameSchema,
    }).strict()).max(2048),
    steps: z.array(z.object({
        workflowRunId: z.uuid(), workflowName: NameSchema, stateScope: NameSchema,
        stepId: NameSchema, stepAttemptId: z.number().int().positive(), attempt: z.number().int().positive(),
        status: NameSchema, kind: NameSchema, toolName: NullableNameSchema,
        outcome: z.enum(['applied', 'not_applied', 'recovery_required', 'skipped']).nullable().optional(),
        execution: EvalStepExecutionDiagnosticSchema.nullable().optional(),
        error: z.string().max(1500).nullable().optional(),
        startedAt: TimestampSchema, finishedAt: TimestampSchema.nullable(),
        input: ProjectionSchema, output: ProjectionSchema,
    }).strict()).max(512),
    memory: z.object({
        entries: z.array(z.object({
            entity: NameSchema, id: NameSchema, data: ValueSchema, system: ValueSchema,
            createdAt: TimestampSchema, updatedAt: TimestampSchema,
        }).strict()).max(200),
        truncated: z.boolean(),
    }).strict(),
    workspaces: z.array(z.object({
        workflowRunId: z.uuid(), workflowName: NameSchema, stateScope: NameSchema,
        stepId: NameSchema, stepAttemptId: z.number().int().positive(),
        startedAt: TimestampSchema, finishedAt: TimestampSchema.nullable(),
        storage: StorageSchema, path: z.string().min(1).max(1024), observation: ValueSchema,
    }).strict()).max(64),
}).strict();

export type EvalWorkflowEvidenceRequest = z.infer<typeof EvalWorkflowEvidenceRequestSchema>;
export type EvalWorkflowEvidenceResponse = z.infer<typeof EvalWorkflowEvidenceResponseSchema>;
