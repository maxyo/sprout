import {z} from 'zod';

const NameSchema = z.string().min(1).max(256);
const CaptureNameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u)
    .refine((name) => !['constructor', 'prototype'].includes(name));
const RunStatusSchema = z.enum(['queued', 'running', 'waiting', 'cancelling', 'completed', 'failed', 'cancelled', 'recovery_required']);
export const EvalWorkflowCheckpointSpecSchema = z.object({
    kind: z.literal('question_set'),
    workflowName: NameSchema,
    stepId: NameSchema,
    captures: z.array(z.object({
        name: CaptureNameSchema,
        workflowName: NameSchema,
        stepId: NameSchema,
        occurrence: z.enum(['first', 'latest']),
    }).strict()).min(1).max(8),
}).strict().refine((value) => new Set(value.captures.map(({name}) => name)).size === value.captures.length,
    'Checkpoint capture names must be unique.');

export const EvalCheckpointQuestionSchema = z.object({
    id: NameSchema,
    prompt: z.string().min(1).max(16_384),
    required: z.boolean(),
});
export const EvalWorkflowCheckpointObservationSchema = z.object({
    kind: z.literal('question_set'),
    observedAt: z.iso.datetime(),
    rootRunId: z.uuid(),
    runs: z.array(z.object({
        runId: z.uuid(), parentRunId: z.uuid().nullable(), workflowName: NameSchema, status: RunStatusSchema,
    }).strict()).min(1).max(64),
    pending: z.object({
        workflowRunId: z.uuid(), workflowName: NameSchema, stepId: NameSchema,
        stepType: z.literal('questionSet'), stepAttemptId: z.number().int().positive(),
        questionSetId: z.uuid(), revision: z.number().int().positive(), status: z.literal('open'),
        waitRequestIds: z.array(z.uuid()).min(1).max(32),
        questions: z.array(EvalCheckpointQuestionSchema).min(1).max(32),
    }).strict(),
    captures: z.record(CaptureNameSchema, z.object({
        workflowRunId: z.uuid(), workflowName: NameSchema, stepId: NameSchema,
        stepAttemptId: z.number().int().positive(), startedAt: z.iso.datetime(), output: z.json(),
    }).strict()),
}).strict().refine((value) => Object.keys(value.captures).length <= 8
    && Buffer.byteLength(JSON.stringify(value), 'utf8') <= 128 * 1024,
    'Checkpoint evidence exceeds its capture or byte limit.').superRefine((value, ctx) => {
    const runs = new Map(value.runs.map((run) => [run.runId, run]));
    const root = runs.get(value.rootRunId);
    if (runs.size !== value.runs.length || root?.parentRunId !== null || root.status !== 'waiting'
        || runs.get(value.pending.workflowRunId)?.status !== 'waiting') {
        ctx.addIssue({code: 'custom', message: 'Checkpoint requires an unambiguous waiting root and question owner.'});
    }
    for (const run of runs.values()) {
        const seen = new Set<string>();
        let current: typeof run | undefined = run;
        while (current !== undefined && current.parentRunId !== null && !seen.has(current.runId)) {
            seen.add(current.runId);
            current = runs.get(current.parentRunId);
        }
        if (current?.runId !== value.rootRunId) ctx.addIssue({code: 'custom', message: 'Checkpoint contains an unrelated or cyclic run.'});
    }
    if (Object.values(value.captures).some((capture) => runs.get(capture.workflowRunId)?.workflowName !== capture.workflowName)
        || runs.get(value.pending.workflowRunId)?.workflowName !== value.pending.workflowName) {
        ctx.addIssue({code: 'custom', message: 'Checkpoint evidence must match its persisted workflow owner.'});
    }
});

export const EvalWorkflowCheckpointCleanupSchema = z.object({
    requested: z.literal(true), ok: z.boolean(),
    rootStatus: RunStatusSchema.nullable(),
    runs: z.array(z.object({runId: z.uuid(), status: RunStatusSchema.nullable()}).strict()).max(64),
    error: z.string().max(2000).nullable(),
}).strict().refine((value) => !value.ok || (value.rootStatus === 'cancelled' && value.error === null
    && value.runs.length > 0 && value.runs.every(({status}) => status === 'completed' || status === 'cancelled')),
    'Successful cleanup requires verified cancellation without failed or active descendants.');
export const EvalWorkflowCheckpointResultSchema = z.object({
    observation: EvalWorkflowCheckpointObservationSchema,
    cleanup: EvalWorkflowCheckpointCleanupSchema,
}).strict().refine(({observation, cleanup}) => {
    const observed = new Set(observation.runs.map(({runId}) => runId));
    const cleaned = new Set(cleanup.runs.map(({runId}) => runId));
    return cleaned.size === cleanup.runs.length && observed.size === cleaned.size
        && [...observed].every((runId) => cleaned.has(runId))
        && cleanup.runs.find(({runId}) => runId === observation.rootRunId)?.status === cleanup.rootStatus;
}, 'Cleanup must report every observed run and the exact root status.');

export type EvalWorkflowCheckpointSpec = z.infer<typeof EvalWorkflowCheckpointSpecSchema>;
export type EvalWorkflowCheckpointObservation = z.infer<typeof EvalWorkflowCheckpointObservationSchema>;
export type EvalWorkflowCheckpointCleanup = z.infer<typeof EvalWorkflowCheckpointCleanupSchema>;
export type EvalWorkflowCheckpointResult = z.infer<typeof EvalWorkflowCheckpointResultSchema>;
