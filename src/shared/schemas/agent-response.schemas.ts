import Ajv2020, {
    type ErrorObject,
    type Options,
    type ValidateFunction,
} from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import {z} from 'zod';
import type {PullRequestPayload, RetryPolicyConfig, WorkerResult} from '../contracts/app.types';
import {DEFAULT_RETRY_POLICY} from '../utils/retry.utils';
import {isRecord} from '../utils/unknown.utils';

const MAX_RESPONSE_SCHEMA_ISSUES = 5;
const MAX_RESPONSE_SCHEMA_PATH_LENGTH = 512;
const MAX_RESPONSE_SCHEMA_ISSUE_MESSAGE_LENGTH = 512;
const MAX_RESPONSE_SCHEMA_ERROR_LENGTH = 2_048;

const responseSchemaAjv = createResponseSchemaAjv();
const compiledResponseSchemas = new WeakMap<
    Record<string, unknown>,
    ValidateFunction
>();

const OptionalTrimmedStringSchema = z.preprocess(trimOptionalString, z.string().optional());
const OptionalThreadTitleSchema = z.preprocess(trimOptionalString, z.string().min(1).max(60).optional());
const RequiredTrimmedStringSchema = z.preprocess(trimOptionalString, z.string().min(1));
const RequiredSuggestedPromptTitleSchema = z.preprocess(trimOptionalString, z.string().min(1).max(50));
const ResultPayloadSchema = z.preprocess(
    normalizeResultPayloadInput,
    z.union([
        z.string().min(1),
        z.record(z.string(), z.unknown()),
        z.array(z.unknown()),
    ]).nullish(),
);

const PullRequestSchema = z.object({
    repository: OptionalTrimmedStringSchema,
    title: RequiredTrimmedStringSchema,
    description: OptionalTrimmedStringSchema,
    sourceBranch: RequiredTrimmedStringSchema,
    targetBranch: RequiredTrimmedStringSchema,
    draft: z.boolean().nullish(),
    squash: z.boolean().nullish(),
    removeSourceBranch: z.boolean().nullish(),
    labels: z.array(RequiredTrimmedStringSchema).nullish(),
});

const SuggestedPromptSchema = z.object({
    title: RequiredSuggestedPromptTitleSchema,
    message: RequiredTrimmedStringSchema,
});

export const WorkerResultSchema = z.object({
    result: OptionalTrimmedStringSchema,
    nextStatus: OptionalTrimmedStringSchema,
    pullRequest: PullRequestSchema.nullish(),
    suggestedPrompts: z.array(SuggestedPromptSchema).nullish(),
    threadTitle: OptionalThreadTitleSchema,
});

const WorkerResultParseSchema = z.object({
    result: ResultPayloadSchema,
    nextStatus: OptionalTrimmedStringSchema,
    pullRequest: PullRequestSchema.nullish(),
    suggestedPrompts: z.array(SuggestedPromptSchema).nullish(),
    threadTitle: OptionalThreadTitleSchema,
}).refine(
    (value) => value.result !== undefined
        || value.nextStatus !== undefined
        || value.pullRequest !== undefined
        || value.suggestedPrompts !== undefined
        || value.threadTitle !== undefined,
    {message: 'Worker response must contain at least one result field.'},
);

type ParsedPullRequest = z.output<typeof PullRequestSchema>;
type ParsedWorkerResult = z.output<typeof WorkerResultParseSchema>;

const numberWithDefault = (defaultValue: number) =>
    z.preprocess((value) => parseNumberish(value), z.number().default(defaultValue));

export const RetryPolicySchema = z.object({
    maxAttempts: numberWithDefault(DEFAULT_RETRY_POLICY.maxAttempts).pipe(z.number().int().min(1)),
    initialDelayMs: numberWithDefault(DEFAULT_RETRY_POLICY.initialDelayMs).pipe(z.number().int().min(0)),
    maxDelayMs: numberWithDefault(DEFAULT_RETRY_POLICY.maxDelayMs).pipe(z.number().int().min(0)),
    backoffMultiplier: numberWithDefault(DEFAULT_RETRY_POLICY.backoffMultiplier).pipe(z.number().min(1)),
    jitterRatio: numberWithDefault(DEFAULT_RETRY_POLICY.jitterRatio).pipe(z.number().min(0).max(1)),
});

export function parseWorkerResult(input: string): WorkerResult | null {
    const parsed = parseBySchema(input, WorkerResultParseSchema);
    return parsed ? normalizeWorkerResult(parsed) : null;
}

export function parseWorkerResultValue(input: unknown): WorkerResult {
    return normalizeWorkerResult(WorkerResultParseSchema.parse(input));
}

/**
 * Strip leading BOM + common markdown wrappers the LLM sometimes adds even
 * when the prompt explicitly forbids them ("```json\n{...}\n```" being the
 * most common case). Returns the inner payload or the original string when no
 * wrapper is detected. Idempotent for already-clean input.
 */
function stripPayloadWrappers(input: string): string {
    let text = input;
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    text = text.trim();
    const fenceMatch = text.match(/^```(?:json|JSON)?\s*\n?([\s\S]*?)\n?\s*```$/);
    if (fenceMatch) return fenceMatch[1].trim();
    return text;
}

export function parseRetryPolicy(input: unknown, fallback?: Partial<RetryPolicyConfig>): RetryPolicyConfig {
    const merged = {
        ...DEFAULT_RETRY_POLICY,
        ...(fallback ?? {}),
        ...(typeof input === 'object' && input !== null ? input : {}),
    };
    return RetryPolicySchema.parse(merged);
}

export function parseFirstJsonObject(input: string): Record<string, unknown> | null {
    for (let start = 0; start < input.length; start++) {
        if (input[start] !== '{') continue;
        const parsed = parseJsonObjectAt(input, start);
        if (parsed) return parsed;
    }
    return null;
}

export function parseJsonObject(input: string): Record<string, unknown> | null {
    return parseJsonRecord(input.trim());
}

const MAX_WRAPPED_JSON_OBJECT_BYTES = 1024 * 1024;

export function parseSingleWrappedJsonObject(input: string): Record<string, unknown> | null {
    const trimmed = input.trim();
    const direct = parseJsonRecord(trimmed.charCodeAt(0) === 0xFEFF ? trimmed.slice(1).trimStart() : trimmed);
    if (direct) return direct;
    if (Buffer.byteLength(input, 'utf8') > MAX_WRAPPED_JSON_OBJECT_BYTES) return null;

    const fencedObjects = [...input.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/giu)];
    if (fencedObjects.length !== 1) return null;
    const [fence] = fencedObjects;
    const payload = fence[1];
    const start = fence.index;

    const parsed = parseJsonRecord(payload.trim());
    if (!parsed) return null;

    const outsideFence = `${input.slice(0, start)}${input.slice(start + fence[0].length)}`;
    if (outsideFence.includes('```') || parseFirstJsonObject(outsideFence)) return null;
    return parsed;
}

export function validateJsonValueAgainstSchema(value: unknown, schema: Record<string, unknown>): string | null {
    try {
        let compiled = compiledResponseSchemas.get(schema);
        if (!compiled) {
            compiled = responseSchemaAjv.compile(schema);
            compiledResponseSchemas.set(schema, compiled);
        }
        if (compiled(value)) return null;
        return formatResponseSchemaErrors(compiled.errors ?? []);
    } catch (error) {
        return truncateMessage(
            `invalid response schema: ${error instanceof Error ? error.message : String(error)}`,
            MAX_RESPONSE_SCHEMA_ERROR_LENGTH,
        );
    }
}

function createResponseSchemaAjv(): Ajv2020 {
    const options: Options = {
        addUsedSchema: false,
        allErrors: true,
        allowUnionTypes: true,
        coerceTypes: false,
        ownProperties: true,
        strictSchema: true,
        strictTypes: false,
        strictTuples: false,
        strictRequired: false,
        unevaluated: true,
        validateFormats: true,
    };
    const ajv = new Ajv2020(options);
    addFormats(ajv);
    return ajv;
}

function formatResponseSchemaErrors(errors: readonly ErrorObject[]): string {
    if (errors.length === 0) return '$: response does not match schema';
    const formatted = errors
        .slice(0, MAX_RESPONSE_SCHEMA_ISSUES)
        .map(formatResponseSchemaError);
    if (errors.length > formatted.length) {
        formatted.push('additional validation issues omitted');
    }
    return truncateMessage(formatted.join('; '), MAX_RESPONSE_SCHEMA_ERROR_LENGTH);
}

function formatResponseSchemaError(error: ErrorObject): string {
    const path = truncateMessage(
        responseSchemaErrorPath(error),
        MAX_RESPONSE_SCHEMA_PATH_LENGTH,
    );
    const message = truncateMessage(
        responseSchemaErrorMessage(error),
        MAX_RESPONSE_SCHEMA_ISSUE_MESSAGE_LENGTH,
    );
    return `${path}: ${message}`;
}

function responseSchemaErrorPath(error: ErrorObject): string {
    const basePath = formatJsonPointerPath(error.instancePath);
    if (error.keyword === 'required') {
        return appendJsonPath(basePath, readErrorStringParameter(error, 'missingProperty'));
    }
    if (error.keyword === 'additionalProperties') {
        return appendJsonPath(basePath, readErrorStringParameter(error, 'additionalProperty'));
    }
    if (error.keyword === 'unevaluatedProperties') {
        return appendJsonPath(basePath, readErrorStringParameter(error, 'unevaluatedProperty'));
    }
    return basePath;
}

function responseSchemaErrorMessage(error: ErrorObject): string {
    if (error.keyword === 'type') {
        const expectedType = readErrorStringParameter(error, 'type');
        if (expectedType !== undefined) return `expected ${expectedType}`;
    }
    if (error.keyword === 'required') return 'required property is missing';
    if (
        error.keyword === 'additionalProperties'
        || error.keyword === 'unevaluatedProperties'
    ) {
        return 'unexpected property';
    }
    return error.message ?? `${error.keyword} validation failed`;
}

function readErrorStringParameter(
    error: ErrorObject,
    key: string,
): string | undefined {
    if (!isRecord(error.params)) return undefined;
    const value = error.params[key];
    return typeof value === 'string' ? value : undefined;
}

function formatJsonPointerPath(instancePath: string): string {
    if (instancePath.length === 0) return '$';
    return instancePath
        .split('/')
        .slice(1)
        .map(decodeJsonPointerSegment)
        .reduce(appendJsonPath, '$');
}

function decodeJsonPointerSegment(segment: string): string {
    return segment.replace(/~1/gu, '/').replace(/~0/gu, '~');
}

function appendJsonPath(path: string, segment: string | undefined): string {
    if (segment === undefined) return path;
    if (/^(?:0|[1-9]\d*)$/u.test(segment)) return `${path}[${segment}]`;
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment)) return `${path}.${segment}`;
    return `${path}[${JSON.stringify(segment)}]`;
}

function truncateMessage(message: string, maxLength: number): string {
    const normalized = message.replace(/\s+/gu, ' ').trim();
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`;
}

function parseJsonObjectAt(input: string, start: number): Record<string, unknown> | null {
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let index = start; index < input.length; index++) {
        const char = input[index];
        if (inString) {
            if (escaped) {
                escaped = false;
                continue;
            }
            if (char === '\\') {
                escaped = true;
                continue;
            }
            if (char === '"') {
                inString = false;
            }
            continue;
        }

        if (char === '"') {
            inString = true;
            continue;
        }

        if (char === '{') {
            depth += 1;
            continue;
        }

        if (char !== '}') continue;
        depth -= 1;
        if (depth !== 0) continue;

        return parseJsonRecord(input.slice(start, index + 1));
    }

    return null;
}

function trimOptionalString(value: unknown): unknown {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeResultPayloadInput(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function parseNumberish(value: unknown): unknown {
    if (typeof value === 'number') return value;
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : value;
}

function parseJsonRecord(value: string): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(value);
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function normalizeWorkerResult(value: ParsedWorkerResult): WorkerResult {
    const result: WorkerResult = {};
    const resultText = normalizeResultPayload(value.result);
    if (resultText !== undefined) result.result = resultText;
    if (value.nextStatus !== undefined) result.nextStatus = value.nextStatus;
    const pullRequest = normalizePullRequest(value.pullRequest);
    if (pullRequest) result.pullRequest = pullRequest;
    if (value.suggestedPrompts !== undefined) result.suggestedPrompts = value.suggestedPrompts;
    if (value.threadTitle !== undefined) result.threadTitle = value.threadTitle;
    return result;
}

function normalizeResultPayload(value: ParsedWorkerResult['result']): string | undefined {
    if (value === undefined || value === null) return undefined;
    return typeof value === 'string' ? value : JSON.stringify(value);
}

function normalizePullRequest(value: ParsedPullRequest | null | undefined): PullRequestPayload | undefined {
    if (!value) return undefined;
    const pullRequest: PullRequestPayload = {
        title: value.title,
        sourceBranch: value.sourceBranch,
        targetBranch: value.targetBranch,
    };
    if (value.repository !== undefined) pullRequest.repository = value.repository;
    if (value.description !== undefined) pullRequest.description = value.description;
    if (value.draft !== undefined && value.draft !== null) pullRequest.draft = value.draft;
    if (value.squash !== undefined && value.squash !== null) pullRequest.squash = value.squash;
    if (value.removeSourceBranch !== undefined && value.removeSourceBranch !== null) {
        pullRequest.removeSourceBranch = value.removeSourceBranch;
    }
    if (value.labels !== undefined && value.labels !== null) pullRequest.labels = value.labels;
    return pullRequest;
}

function parseBySchema<T>(
    input: string,
    schema: z.ZodType<T>,
): T | null {
    // Stage 1: assume the LLM honoured "exactly one JSON object and nothing
    // else" — strip BOM + ``` fences and try JSON.parse on the whole thing.
    // This is the fast path and avoids the brace-scanner entirely when input
    // is clean. Handles correctly-formatted JSON even when the string field
    // contains characters that break our hand-rolled tokenizer.
    const stripped = stripPayloadWrappers(input);
    if (stripped.startsWith('{') && stripped.endsWith('}')) {
        const direct = tryParseRecord(stripped);
        if (direct) {
            const parsed = schema.safeParse(direct);
            if (parsed.success) return parsed.data;
        }
    }

    // Stage 2: walk every `{` and balance braces (existing tokenizer).
    // Handles prose-wrapped JSON like "Here is your result: { ... }".
    for (let start = 0; start < input.length; start++) {
        if (input[start] !== '{') continue;
        const raw = parseJsonObjectAt(input, start);
        if (!raw) continue;
        const parsed = schema.safeParse(raw);
        if (parsed.success) return parsed.data;
    }

    // Stage 3: greedy retry — anchor at the first `{` and try every closing
    // `}` from end backwards. Recovers when the tokenizer's quote tracking
    // gets fooled by an unescaped `"` inside a string field (a common LLM
    // failure mode that's invisible to a JSON-only scanner). O(n²) worst
    // case but bounded by JSON.parse cost and only runs after stages 1-2.
    const firstBrace = input.indexOf('{');
    if (firstBrace >= 0) {
        let cursor = input.length;
        while (cursor > firstBrace + 1) {
            const closeBrace = input.lastIndexOf('}', cursor - 1);
            if (closeBrace <= firstBrace) break;
            const slice = input.slice(firstBrace, closeBrace + 1);
            const candidate = tryParseRecord(slice);
            if (candidate) {
                const parsed = schema.safeParse(candidate);
                if (parsed.success) return parsed.data;
            }
            cursor = closeBrace;
        }
    }

    return null;
}

function tryParseRecord(value: string): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(value);
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}
