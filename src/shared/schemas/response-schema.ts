import {z} from 'zod';
import type {WorkerResult} from '../contracts/app.types';
import {parseWorkerResultValue, WorkerResultSchema} from './agent-response.schemas';
import {isRecord} from '../utils/unknown.utils';

export type ResponseSchemaType = 'conversation' | 'worker';

export const STRUCTURED_RESPONSE_DELIVERY_CONTRACT = [
    'If a dedicated final-output tool such as StructuredOutput is available, submit the complete result as its arguments. '
        + 'A successful call ends the task immediately; never use it for diagnostics or placeholder answers.',
    'Otherwise, return exactly one JSON object and nothing else (no markdown, no prose, no code fences).',
    'Keep each schema property at its declared path and type. Never encode sibling fields as XML or JSON inside a string.',
    'After a validation error, correct the format and resubmit the full answer, preserving findings and evidence. '
        + 'Do not discard substantive content merely to satisfy the schema.',
].join('\n');

const SuggestedPromptSchema = z.object({
    title: z.string().min(1).max(50),
    message: z.string().min(1),
});

const ConversationResponseSchema = z.object({
    result: z.string().nullable().describe(
        'The literal message to send to the user, in the conversation language and addressed to them directly (second person). '
        + 'This is the exact reply text the user reads — NOT a description or summary of what you did. '
        + 'Wrong: "Greeted the user in Russian." / "Acknowledged the request." Right: the actual greeting / the actual answer.',
    ),
    suggestedPrompts: z.array(SuggestedPromptSchema).nullish().describe(
        'Optional 1-4 follow-up suggestions the user might tap next, each {title, message}. Use null when none apply.',
    ),
    threadTitle: z.string().min(1).max(60).nullish().describe(
        'Optional short chat title (<=60 chars). Set when a clearer title helps; otherwise null. No mentions/links/markdown.',
    ),
});

const SCHEMA_MAP: Record<ResponseSchemaType, z.ZodType> = {
    conversation: ConversationResponseSchema,
    worker: WorkerResultSchema,
};

const jsonCache = new Map<ResponseSchemaType, string>();

export function getResponseSchemaJson(type: ResponseSchemaType): string {
    const cached = jsonCache.get(type);
    if (cached) return cached;
    const jsonSchema = toStrictResponseJsonSchema(SCHEMA_MAP[type].toJSONSchema());
    delete jsonSchema['$schema'];
    const json = JSON.stringify(jsonSchema);
    jsonCache.set(type, json);
    return json;
}

export type ConversationResponse = z.infer<typeof ConversationResponseSchema>;
export type WorkerResponse = WorkerResult;

export function parseConversationResult(value: unknown): ConversationResponse {
    return ConversationResponseSchema.parse(value);
}

export function parseWorkerResult(value: unknown): WorkerResponse {
    return parseWorkerResultValue(value);
}

const WORKER_RESPONSE_CONTRACT = [
    STRUCTURED_RESPONSE_DELIVERY_CONTRACT,
    'Use this schema:',
    '- result: string|null — the human-readable answer, or a compact JSON string when the workflow prompt explicitly asks for structured data.',
    '- nextStatus: string|null',
    '- pullRequest: object|null',
    'pullRequest: { repository: string|null, title, description: string|null, sourceBranch, targetBranch, draft: boolean|null, squash: boolean|null, removeSourceBranch: boolean|null, labels: string[]|null } or null.',
    '- suggestedPrompts: array of {title, message}|null — follow-up suggestions.',
    '- threadTitle: string|null — a short thread title, up to 60 characters.',
    'If the task cannot be completed, explain why in `result` as text.',
].join('\n');

const CONVERSATION_RESPONSE_CONTRACT = [
    STRUCTURED_RESPONSE_DELIVERY_CONTRACT,
    'Use this schema:',
    '- result: string|null — the exact message the user will read, written in the conversation language and addressed to them directly (second person).',
    '- suggestedPrompts: array of {title, message}|null — follow-up suggestions. Put optional next actions here instead of appending them to `result`.',
    '- threadTitle: string|null — a short conversation title, up to 60 characters. Set it when a clearer title would help identify the discussion. Do not include mentions, links, markdown, code, or generic words like "help".',
    'CRITICAL: `result` is the literal reply sent to the user — NOT a description of what you did. Never write a third-person summary of your own action. Wrong: "Responded to the greeting" / "Asked the user for clarification". Right: the greeting reply itself / the actual clarifying question. If you cannot help, write the explanation addressed to the user in `result`.',
].join('\n');

export function getResponseContract(type: ResponseSchemaType): string {
    return type === 'conversation' ? CONVERSATION_RESPONSE_CONTRACT : WORKER_RESPONSE_CONTRACT;
}

function toStrictResponseJsonSchema(schema: unknown): Record<string, unknown> {
    const cloned = cloneJsonSchema(schema);
    normalizeStrictJsonSchema(cloned);
    return cloned;
}

function cloneJsonSchema(schema: unknown): Record<string, unknown> {
    const cloned: unknown = JSON.parse(JSON.stringify(schema));
    if (!isRecord(cloned)) {
        throw new Error('Response schema export did not produce a JSON object.');
    }
    return cloned;
}

function normalizeStrictJsonSchema(schema: unknown): unknown {
    if (Array.isArray(schema)) {
        return schema.map((entry) => normalizeStrictJsonSchema(entry));
    }
    if (!isRecord(schema)) return schema;

    normalizeComposite(schema, 'anyOf');
    normalizeComposite(schema, 'oneOf');
    normalizeComposite(schema, 'allOf');

    if (schema.items !== undefined) {
        schema.items = normalizeStrictJsonSchema(schema.items);
    }

    const properties = schema.properties;
    if (!isRecord(properties)) return schema;

    const originallyRequired = new Set(readStringArray(schema.required));
    const normalizedProperties: Record<string, unknown> = {};
    for (const [name, propertySchema] of Object.entries(properties)) {
        const normalizedProperty = normalizeStrictJsonSchema(propertySchema);
        normalizedProperties[name] = originallyRequired.has(name)
            ? normalizedProperty
            : ensureNullableJsonSchema(normalizedProperty);
    }
    schema.properties = normalizedProperties;
    schema.required = Object.keys(normalizedProperties);
    schema.additionalProperties = false;
    return schema;
}

function normalizeComposite(schema: Record<string, unknown>, key: 'anyOf' | 'oneOf' | 'allOf'): void {
    const value = schema[key];
    if (!Array.isArray(value)) return;
    schema[key] = value.map((entry) => normalizeStrictJsonSchema(entry));
}

function ensureNullableJsonSchema(schema: unknown): unknown {
    if (isNullableJsonSchema(schema)) return schema;
    return {anyOf: [schema, {type: 'null'}]};
}

function isNullableJsonSchema(schema: unknown): boolean {
    if (!isRecord(schema)) return false;
    if (schema.type === 'null') return true;
    if (Array.isArray(schema.type) && schema.type.includes('null')) return true;
    return hasNullableAlternative(schema.anyOf) || hasNullableAlternative(schema.oneOf);
}

function hasNullableAlternative(value: unknown): boolean {
    return Array.isArray(value) && value.some((entry) => isNullableJsonSchema(entry));
}

function readStringArray(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}
