import {z} from 'zod';
import {Sha256DigestSchema, WorkflowStepIdSchema} from './common';

export const WorkflowRunStatusSchema = z.enum([
    'queued',
    'running',
    'waiting',
    'cancelling',
    'completed',
    'failed',
    'cancelled',
    'recovery_required',
]);

export const WorkflowRuntimeErrorCategorySchema = z.enum([
    'validation',
    'availability',
    'approval',
    'budget',
    'timeout',
    'cancelled',
    'execution',
    'provider',
    'recovery',
    'internal',
]);

export const WorkflowRuntimeErrorSchema = z.object({
    code: z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/),
    category: WorkflowRuntimeErrorCategorySchema,
    message: z.string().min(1).max(2_000),
    stepId: WorkflowStepIdSchema.nullable(),
    actionId: z.string().min(1).max(256).nullable(),
}).strict();

export const RuntimeErrorSummarySchema = WorkflowRuntimeErrorSchema;

export const WorkflowRecoveryDescriptorSchema = z.object({
    reason: z.string().min(1).max(2_000),
    actionId: z.string().min(1).max(256).nullable(),
    reconciliationRequired: z.literal(true),
    authoritativeLookup: z.string().min(1).max(1_000).nullable(),
}).strict();

export const WorkflowRuntimeMetadataSchema = z.object({
    catalogSnapshotHash: Sha256DigestSchema,
    workflowGraphHash: Sha256DigestSchema,
    executionEpoch: z.number().int().nonnegative(),
    createdAt: z.iso.datetime({offset: true}),
    startedAt: z.iso.datetime({offset: true}).nullable(),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
}).strict().superRefine((metadata, ctx) => {
    if (metadata.finishedAt !== null && metadata.startedAt === null) {
        ctx.addIssue({
            code: 'custom',
            message: 'finishedAt requires startedAt',
            path: ['finishedAt'],
        });
    }
    if (metadata.finishedAt === null && metadata.durationMs !== null) {
        ctx.addIssue({
            code: 'custom',
            message: 'durationMs requires finishedAt',
            path: ['durationMs'],
        });
    }
    if (metadata.startedAt !== null && metadata.finishedAt !== null
        && Date.parse(metadata.finishedAt) < Date.parse(metadata.startedAt)) {
        ctx.addIssue({
            code: 'custom',
            message: 'finishedAt must not be earlier than startedAt',
            path: ['finishedAt'],
        });
    }
});

const EnvelopeBaseShape = {
    runId: z.string().min(1).max(256),
    runtimeMetadata: WorkflowRuntimeMetadataSchema,
};

type NonTerminalStatus = 'queued' | 'running' | 'waiting' | 'cancelling';

function nonTerminalVariant(status: NonTerminalStatus) {
    return z.object({
        ...EnvelopeBaseShape,
        status: z.literal(status),
        output: z.null(),
        error: z.null(),
        recovery: z.null(),
    }).strict();
}

export function createWorkflowResultEnvelopeSchema<TOutputSchema extends z.ZodType>(
    outputSchema: TOutputSchema,
) {
    const completed = z.object({
        ...EnvelopeBaseShape,
        status: z.literal('completed'),
        output: outputSchema,
        error: z.null(),
        recovery: z.null(),
    }).strict();
    const failed = z.object({
        ...EnvelopeBaseShape,
        status: z.literal('failed'),
        output: z.null(),
        error: WorkflowRuntimeErrorSchema,
        recovery: z.null(),
    }).strict();
    const cancelled = z.object({
        ...EnvelopeBaseShape,
        status: z.literal('cancelled'),
        output: z.null(),
        error: WorkflowRuntimeErrorSchema.extend({
            category: z.literal('cancelled'),
        }),
        recovery: z.null(),
    }).strict();
    const recoveryRequired = z.object({
        ...EnvelopeBaseShape,
        status: z.literal('recovery_required'),
        output: z.null(),
        error: WorkflowRuntimeErrorSchema.extend({
            category: z.enum(['provider', 'recovery']),
        }),
        recovery: WorkflowRecoveryDescriptorSchema,
    }).strict();

    return z.discriminatedUnion('status', [
        nonTerminalVariant('queued'),
        nonTerminalVariant('running'),
        nonTerminalVariant('waiting'),
        nonTerminalVariant('cancelling'),
        completed,
        failed,
        cancelled,
        recoveryRequired,
    ]);
}

export const WorkflowResultEnvelopeSchema = createWorkflowResultEnvelopeSchema(z.unknown());

export type WorkflowRunStatus = z.infer<typeof WorkflowRunStatusSchema>;
export type WorkflowRuntimeError = z.infer<typeof WorkflowRuntimeErrorSchema>;
export type RuntimeErrorSummary = WorkflowRuntimeError;
export type WorkflowRecoveryDescriptor = z.infer<typeof WorkflowRecoveryDescriptorSchema>;
export type WorkflowRuntimeMetadata = z.infer<typeof WorkflowRuntimeMetadataSchema>;

export type WorkflowResultEnvelope<TOutput> =
    | {
        runId: string;
        status: 'queued' | 'running' | 'waiting' | 'cancelling';
        output: null;
        error: null;
        recovery: null;
        runtimeMetadata: WorkflowRuntimeMetadata;
    }
    | {
        runId: string;
        status: 'completed';
        output: TOutput;
        error: null;
        recovery: null;
        runtimeMetadata: WorkflowRuntimeMetadata;
    }
    | {
        runId: string;
        status: 'failed' | 'cancelled';
        output: null;
        error: WorkflowRuntimeError;
        recovery: null;
        runtimeMetadata: WorkflowRuntimeMetadata;
    }
    | {
        runId: string;
        status: 'recovery_required';
        output: null;
        error: WorkflowRuntimeError;
        recovery: WorkflowRecoveryDescriptor;
        runtimeMetadata: WorkflowRuntimeMetadata;
    };
