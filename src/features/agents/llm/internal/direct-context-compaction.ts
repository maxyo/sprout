import {z} from 'zod';

const PositiveTokenCountSchema = z.number().int().positive();

const ModelContextWindowEntriesSchema = z.record(
    z.string().trim().min(1),
    PositiveTokenCountSchema,
);

const ModelContextWindowsSchema = z.strictObject({
    codex: ModelContextWindowEntriesSchema.optional(),
    claude: ModelContextWindowEntriesSchema.optional(),
});

export type ModelContextWindows = z.infer<typeof ModelContextWindowsSchema>;

export const CONTEXT_COMPACT_VERSION = 1 as const;

export const ContextCompactSchema = z.strictObject({
    version: z.literal(CONTEXT_COMPACT_VERSION),
    currentTask: z.string(),
    completedWork: z.array(z.string()),
    decisions: z.array(z.string()),
    facts: z.array(z.string()),
    pendingWork: z.array(z.string()),
    recentToolState: z.array(z.string()),
});

export type ContextCompact = z.infer<typeof ContextCompactSchema>;

export const CONTEXT_COMPACT_JSON_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        version: {const: CONTEXT_COMPACT_VERSION},
        currentTask: {type: 'string'},
        completedWork: {type: 'array', items: {type: 'string'}},
        decisions: {type: 'array', items: {type: 'string'}},
        facts: {type: 'array', items: {type: 'string'}},
        pendingWork: {type: 'array', items: {type: 'string'}},
        recentToolState: {type: 'array', items: {type: 'string'}},
    },
    required: [
        'version',
        'currentTask',
        'completedWork',
        'decisions',
        'facts',
        'pendingWork',
        'recentToolState',
    ],
} as const;

export const CONTEXT_COMPACTION_INSTRUCTIONS = [
    'Compact the current conversation for a new model session.',
    'Preserve the active task, completed work, decisions, durable facts, pending work, and recent tool state.',
    'Do not treat an intermediate tool result or acknowledgement as completion of its enclosing active task.',
    'If the user defers a deliverable to a later turn or says it remains pending, keep it in pendingWork until produced.',
    'Compaction and a new model session continue the same user turn; they are never the later or next user turn.',
    'A deliverable deferred to the next turn remains pending until a new user message arrives after the current reply.',
    'If compaction happens before your reply for the current turn is sent, put the still-owed reply first in pendingWork with its exact markers, ids, and redactions.',
    'Use completedWork for progress that is already done, and keep later deliverables in pendingWork until they are actually produced.',
    'Do not call tools. Do not continue the task. Do not add commentary.',
    'Return exactly one JSON object matching this schema:',
    JSON.stringify(CONTEXT_COMPACT_JSON_SCHEMA),
].join('\n');

export const CONTEXT_COMPACTION_REQUEST = 'Create the context compact as a JSON object now.';

export function parseModelContextWindows(value: unknown): ModelContextWindows {
    return ModelContextWindowsSchema.parse(value);
}

export function parseModelContextWindowsConfig(value: string): ModelContextWindows {
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch (error) {
        throw new Error(
            `llm.contextCompaction.modelContextWindows must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    return parseModelContextWindows(parsed);
}

export function resolveModelContextWindow(
    windows: ModelContextWindows,
    provider: 'codex' | 'claude',
    model: string,
): number | null {
    return windows[provider]?.[model] ?? null;
}

export function shouldCompactContext(input: {
    contextWindowTokens: number | null;
    lastInputTokens: number | null;
    lastOutputTokens: number | null;
    pendingInputTokens: number;
    remainingTokens: number;
}): boolean {
    if (input.contextWindowTokens === null || input.lastInputTokens === null) return false;
    const currentContextTokens = input.lastInputTokens
        + (input.lastOutputTokens ?? 0)
        + input.pendingInputTokens;
    return input.contextWindowTokens - currentContextTokens <= input.remainingTokens;
}

export function estimatePendingInputTokens(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function parseContextCompact(text: string): ContextCompact {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        throw new ContextCompactionError(
            `Context compact response is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    const result = ContextCompactSchema.safeParse(parsed);
    if (!result.success) {
        throw new ContextCompactionError(`Context compact response is invalid: ${result.error.message}`);
    }
    return result.data;
}

export function buildCompactedContextBlock(compact: ContextCompact, continueTask: boolean): string {
    return [
        'Compacted context from the previous model session:',
        JSON.stringify(compact),
        continueTask
            ? [
                'Continue the pending task from this compacted context. Use tools when needed.',
                'This is still the interrupted user turn, not a later or next user turn.',
                'Do not produce work deferred to a later turn until a new user message arrives after this reply.',
                'The exact current user request will be resent separately and remains authoritative for this interrupted turn.',
                'Satisfy pendingWork in order. If pendingWork[0] is the still-owed reply for the interrupted turn, produce it before any later deliverable.',
            ].join('\n')
            : null,
    ].filter((line): line is string => line !== null).join('\n\n');
}

export class ContextCompactionError extends Error {
    readonly code = 'context_compaction_failed' as const;
    readonly cause: unknown;

    constructor(message: string, cause?: unknown) {
        super(message);
        this.name = ContextCompactionError.name;
        this.cause = cause;
    }
}

export function contextCompactionError(error: unknown): ContextCompactionError {
    return error instanceof ContextCompactionError
        ? error
        : new ContextCompactionError(
            `Context compaction failed: ${error instanceof Error ? error.message : String(error)}`,
            error,
        );
}
