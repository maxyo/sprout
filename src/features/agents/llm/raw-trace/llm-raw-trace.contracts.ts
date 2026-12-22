import {z} from 'zod';
import {
    LLM_RAW_TRACE_EVENT_KINDS,
    type LlmRawTraceEventKind,
    type LlmRawTraceRuntime,
} from '../../../../platform/persistence/entities/llm-raw-trace-event.entity';

export const LlmRawTraceJsonValueSchema = z.json();
export const LlmRawTraceEventKindSchema = z.enum(LLM_RAW_TRACE_EVENT_KINDS);
export const LlmRawTraceRuntimeSchema = z.enum(['api', 'cli']);

export type LlmRawTraceJsonValue = z.infer<typeof LlmRawTraceJsonValueSchema>;
export type {LlmRawTraceEventKind, LlmRawTraceRuntime};

const NonBlankStringSchema = z.string().min(1).refine(
    (value) => value.trim().length > 0,
    {message: 'Expected a non-blank string.'},
);

export const LlmRawTraceAppendInputSchema = z.strictObject({
    runId: z.number().int().positive().nullable(),
    workflowRunId: NonBlankStringSchema.nullable(),
    exchangeId: NonBlankStringSchema.nullable(),
    kind: LlmRawTraceEventKindSchema,
    sessionId: NonBlankStringSchema.nullable(),
    provider: NonBlankStringSchema.nullable(),
    model: NonBlankStringSchema.nullable(),
    runtime: LlmRawTraceRuntimeSchema.nullable(),
    payload: LlmRawTraceJsonValueSchema,
}).superRefine((value, context) => {
    if (value.runId === null && value.workflowRunId === null) {
        context.addIssue({
            code: 'custom',
            message: 'At least one of runId or workflowRunId is required.',
            path: ['runId'],
        });
    }
    if (value.kind !== 'run_context' && value.exchangeId === null) {
        context.addIssue({
            code: 'custom',
            message: `exchangeId is required for ${value.kind} events.`,
            path: ['exchangeId'],
        });
    }
});

export const LlmRawTraceListInputSchema = z.strictObject({
    runIds: z.array(z.number().int().positive()).optional(),
    workflowRunIds: z.array(NonBlankStringSchema).optional(),
}).superRefine((value, context) => {
    if ((value.runIds?.length ?? 0) === 0 && (value.workflowRunIds?.length ?? 0) === 0) {
        context.addIssue({
            code: 'custom',
            message: 'At least one runId or workflowRunId is required.',
            path: ['runIds'],
        });
    }
});

export const LlmRawTracePurgeInputSchema = z.strictObject({
    cutoff: z.date(),
    limit: z.number().int().min(1).max(1_000),
});

export type LlmRawTraceAppendInput = Readonly<{
    runId: number | null;
    workflowRunId: string | null;
    exchangeId: string | null;
    kind: LlmRawTraceEventKind;
    sessionId: string | null;
    provider: string | null;
    model: string | null;
    runtime: LlmRawTraceRuntime | null;
    payload: unknown;
}>;

export type LlmRawTraceListInput = Readonly<{
    runIds?: readonly number[];
    workflowRunIds?: readonly string[];
}>;

export type LlmRawTracePurgeInput = z.input<typeof LlmRawTracePurgeInputSchema>;

export type LlmRawTraceEvent = Readonly<{
    id: number;
    runId: number | null;
    workflowRunId: string | null;
    exchangeId: string | null;
    kind: LlmRawTraceEventKind;
    sessionId: string | null;
    provider: string | null;
    model: string | null;
    runtime: LlmRawTraceRuntime | null;
    payload: LlmRawTraceJsonValue;
    createdAt: Date;
}>;
