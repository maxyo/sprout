import {z} from 'zod';

const NameSchema = z.string().min(1).max(256);
const TimestampSchema = z.iso.datetime({offset: true});
export const EvalWorkflowDiagnosticsRequestSchema = z.object({
    runId: z.uuid(), userId: z.string().min(6).max(256).regex(/^eval:/u),
}).strict();
export const EvalStepExecutionDiagnosticSchema = z.object({
    state: z.enum(['applied', 'not_applied', 'recovery_required']),
    actionRef: z.object({
        actionSetId: z.uuid(), actionId: z.literal('invoke'), toolId: NameSchema,
        requestDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    }).strict().nullable(),
    failure: z.object({code: z.string().max(128), message: z.string().max(1500)}).strict().nullable(),
    recovery: z.object({authoritativeLookup: z.string().max(4096).nullable()}).strict().nullable(),
}).strict();
export const EvalWorkflowDiagnosticStepSchema = z.object({
    workflowRunId: z.uuid(), workflowName: NameSchema, stateScope: NameSchema,
    stepId: NameSchema, stepAttemptId: z.number().int().positive(), attempt: z.number().int().positive(),
    status: NameSchema, kind: NameSchema,
    outcome: z.enum(['applied', 'not_applied', 'recovery_required', 'skipped']).nullable(),
    startedAt: TimestampSchema, finishedAt: TimestampSchema.nullable(),
    error: z.string().max(1500).nullable(), execution: EvalStepExecutionDiagnosticSchema.nullable(),
}).strict();
export const EvalWorkflowDiagnosticsSchema = z.object({
    rootRunId: z.uuid(), capturedAt: TimestampSchema,
    phase: z.enum(['before_cleanup', 'terminal', 'requested']),
    complete: z.boolean(), truncated: z.boolean(), missing: z.array(z.string().max(256)).max(128),
    runs: z.array(z.object({
        runId: z.uuid(), parentRunId: z.uuid().nullable(), workflowName: NameSchema, status: NameSchema,
        startedAt: TimestampSchema.nullable(), finishedAt: TimestampSchema.nullable(),
        error: z.string().max(1500).nullable(),
    }).strict()).max(64),
    steps: z.array(EvalWorkflowDiagnosticStepSchema).max(128),
}).strict();

export type EvalWorkflowDiagnosticsRequest = z.infer<typeof EvalWorkflowDiagnosticsRequestSchema>;
export type EvalWorkflowDiagnostics = z.infer<typeof EvalWorkflowDiagnosticsSchema>;
export type EvalStepExecutionDiagnostic = z.infer<typeof EvalStepExecutionDiagnosticSchema>;
