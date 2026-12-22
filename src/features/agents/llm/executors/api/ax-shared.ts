import type {
    AxChatRequest,
    AxChatResponse,
    AxFunctionJSONSchema,
} from '@ax-llm/ax';
import type {Dispatcher} from 'undici';
import type {RunTokenUsage} from '../../../../../shared/contracts/app.types';
import {isRecord} from '../../../../../shared/utils/unknown.utils';
export type ApiChatMessage = AxChatRequest['chatPrompt'][number];
const MAX_ERROR_BODY_CHARS = 64 * 1024;
const MAX_SSE_BUFFER_CHARS = 1 * 1024 * 1024;
function truncateForLogging(text: string, limit: number): string {
    if (text.length <= limit) return text;
    return `${text.slice(0, limit)}…(${text.length - limit} chars truncated)`;
}
export type ApiFunctionSpec = {
    name: string;
    description: string;
    parameters?: Record<string, unknown>;
};
export type ApiFunctionCall = {
    id: string;
    name: string;
    args: unknown;
};
export type ApiChatRequest = {
    model: string;
    messages: ApiChatMessage[];
    functions?: ApiFunctionSpec[];
    functionCall?: 'none' | 'auto' | 'required';
    instructions?: string;
    promptCacheKey?: string;
    responseFormat?: 'json_object' | 'json_schema';
    responseSchema?: Record<string, unknown>;
    previousResponseId?: string | null;
    reasoningEffort?: string;
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    seed?: number;
};
export type ApiChatResponse = {
    text: string | null;
    remoteId: string | null;
    functionCalls: ApiFunctionCall[];
    tokenUsage: RunTokenUsage | null;
};
export type ApiChatOptions = {
    signal: AbortSignal;
};
export interface ApiChatClient {
    chat(request: ApiChatRequest, options: ApiChatOptions): Promise<ApiChatResponse>;
}
export type ApiFetch = typeof fetch;
type AxServiceErrorLike = {
    name?: unknown;
    message?: unknown;
    url?: unknown;
    status?: unknown;
    statusText?: unknown;
    responseBody?: unknown;
    errorId?: unknown;
};
export type CreateAxFetchOptions = {
    fetch?: ApiFetch;
    proxyDispatcher: Dispatcher | undefined;
    onJsonResponse?: (payload: unknown) => void;
    assumeSseJsonResponse?: boolean;
    stripRequestBodyKeys?: readonly string[];
};
export function toAxRequest(request: ApiChatRequest): AxChatRequest {
    return {
        chatPrompt: request.messages,
        model: request.model,
        functions: request.functions?.map(toAxFunction),
        functionCall: request.functionCall ?? 'auto',
        ...(request.responseFormat ? {
            responseFormat: {
                type: request.responseFormat,
                ...(request.responseFormat === 'json_schema' && request.responseSchema
                    ? {schema: request.responseSchema}
                    : {}),
            },
        } : {}),
    };
}
export function collectText(response: AxChatResponse): string | null {
    const parts: string[] = [];
    for (const result of response.results) {
        if (typeof result.content === 'string' && result.content.trim()) {
            parts.push(result.content.trim());
        }
    }
    return parts.length > 0 ? parts.join('\n') : null;
}
export function collectFunctionCalls(
    response: AxChatResponse,
    idMap: ReadonlyMap<string, string> = new Map(),
): ApiFunctionCall[] {
    const calls: ApiFunctionCall[] = [];
    for (const result of response.results) {
        const functionCalls = result.functionCalls ?? [];
        for (const call of functionCalls) {
            const axId = readString(call.id);
            calls.push({
                id: idMap.get(axId) ?? axId,
                name: call.function.name,
                args: parseFunctionArgs(call.function.params),
            });
        }
    }
    return calls;
}
export function createAxFetch(options: CreateAxFetchOptions): ApiFetch {
    const baseFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    return async (input, init) => {
        const scrubbed = stripJsonBodyKeys(init, options.stripRequestBodyKeys);
        const response = await baseFetch(
            input,
            withDispatcher(scrubbed, options.proxyDispatcher),
        );
        if (!response.ok) {
            return await rebuildResponseForErrorLogging(response, options.onJsonResponse);
        }
        if (options.onJsonResponse) {
            await captureResponsePayloads(
                response,
                options.onJsonResponse,
                options.assumeSseJsonResponse ?? false,
            );
        }
        return response;
    };
}
async function rebuildResponseForErrorLogging(
    response: Response,
    onJsonResponse: ((payload: unknown) => void) | undefined,
): Promise<Response> {
    let bodyText: string;
    try {
        bodyText = await readResponseTextCapped(response, MAX_ERROR_BODY_CHARS);
    } catch {
        return response;
    }
    if (onJsonResponse) {
        const contentType = response.headers.get('content-type') ?? '';
        if (contentType.toLowerCase().includes('json')) {
            try {
                onJsonResponse(JSON.parse(bodyText));
            } catch {
            }
        }
    }
    return buildRepeatableBodyResponse(response, bodyText);
}
async function readResponseTextCapped(response: Response, limit: number): Promise<string> {
    const reader = response.clone().body?.getReader();
    if (!reader) {
        return truncateForLogging(await response.text(), limit);
    }
    void reader.closed.catch(() => undefined);
    const decoder = new TextDecoder();
    let text = '';
    try {
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            text += decoder.decode(value, {stream: true});
            if (text.length >= limit) {
                text = truncateForLogging(text, limit);
                break;
            }
        }
    } finally {
        reader.releaseLock();
    }
    return text;
}
function buildRepeatableBodyResponse(response: Response, bodyText: string): Response {
    const replay = new Response(bodyText, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
    Object.defineProperties(replay, {
        text: {
            value: () => Promise.resolve(bodyText),
        },
        json: {
            value: () => Promise.resolve(JSON.parse(bodyText) as unknown),
        },
        clone: {
            value: () => buildRepeatableBodyResponse(response, bodyText),
        },
    });
    return replay;
}
export class LlmApiProviderError extends Error {
    readonly url: string | null;
    readonly status: number | null;
    readonly statusText: string | null;
    readonly responseBody: unknown;
    readonly providerErrorId: string | null;
    readonly retryAfterMs: number | null;
    readonly originalError: unknown;
    constructor(message: string, details: {
        url: string | null;
        status: number | null;
        statusText: string | null;
        responseBody: unknown;
        providerErrorId: string | null;
        retryAfterMs?: number | null;
        originalError: unknown;
    }) {
        super(message);
        this.name = 'LlmApiProviderError';
        this.url = details.url;
        this.status = details.status;
        this.statusText = details.statusText;
        this.responseBody = details.responseBody;
        this.providerErrorId = details.providerErrorId;
        this.retryAfterMs = details.retryAfterMs ?? null;
        this.originalError = details.originalError;
        this.stack = this.toString();
    }
    toString(): string {
        return [
            `${this.name}: ${this.message}`,
            this.url ? `URL: ${this.url}` : null,
            this.status !== null
                ? `HTTP Status: ${this.status}${this.statusText ? ` ${this.statusText}` : ''}`
                : null,
            `Provider Response Body: ${formatLogValue(this.responseBody)}`,
            this.providerErrorId ? `Provider Error ID: ${this.providerErrorId}` : null,
        ].filter((line): line is string => line !== null).join('\n');
    }
}
export function toSanitizedApiError(error: unknown): Error {
    if (error instanceof LlmApiProviderError) return error;
    if (!isAxServiceError(error)) {
        return error instanceof Error ? error : new Error(formatLogValue(error));
    }
    const wrappedResponseBody = unwrapAxResponseBody(error.responseBody);
    const responseBody = parseMaybeJsonString(wrappedResponseBody);
    const status = readNumber(error.status) ?? readNestedHttpStatus(error.responseBody);
    const statusText = readString(error.statusText) || readNestedHttpStatusText(error.responseBody);
    const providerMessage = extractProviderErrorMessage(responseBody);
    const baseMessage = readString(error.message) || 'LLM API request failed';
    const message = providerMessage ? `${baseMessage}: ${providerMessage}` : baseMessage;
    return new LlmApiProviderError(message, {
        url: readString(error.url) || null,
        status: status ?? null,
        statusText: statusText || null,
        responseBody,
        providerErrorId: readString(error.errorId) || null,
        originalError: error,
    });
}
export function readString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}
function toAxFunction(spec: ApiFunctionSpec): NonNullable<AxChatRequest['functions']>[number] {
    return {
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters as AxFunctionJSONSchema | undefined,
    };
}
function parseFunctionArgs(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    try {
        return JSON.parse(value) as unknown;
    } catch {
        return value;
    }
}
function stripJsonBodyKeys(
    init: RequestInit | undefined,
    keys: readonly string[] | undefined,
): RequestInit | undefined {
    if (!init || !keys || keys.length === 0) return init;
    const body = init.body;
    if (typeof body !== 'string' || body.length === 0) return init;
    const trimmed = body.trimStart();
    if (!trimmed.startsWith('{')) return init;
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return init;
    }
    if (!isRecord(parsed)) return init;
    let mutated = false;
    for (const key of keys) {
        if (key in parsed) {
            Reflect.deleteProperty(parsed, key);
            mutated = true;
        }
    }
    if (!mutated) return init;
    return {...init, body: JSON.stringify(parsed)};
}
function isAxServiceError(error: unknown): error is AxServiceErrorLike {
    if (!isRecord(error)) return false;
    const name = readString(error.name);
    return name.startsWith('AxAIService') || ('responseBody' in error && 'url' in error);
}
function unwrapAxResponseBody(value: unknown): unknown {
    if (isRecord(value) && 'responseBody' in value) {
        return value.responseBody;
    }
    return value;
}
function parseMaybeJsonString(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
    try {
        return JSON.parse(trimmed) as unknown;
    } catch {
        return value;
    }
}
function extractProviderErrorMessage(value: unknown): string | null {
    if (typeof value === 'string') return value.trim() || null;
    if (!isRecord(value)) return null;
    const direct = readString(value.message)
        || readString(value.error_description)
        || readString(value.detail);
    if (direct) return direct;
    if (typeof value.error === 'string') return value.error;
    if (isRecord(value.error)) {
        return readString(value.error.message)
            || readString(value.error.detail)
            || readString(value.error.code)
            || null;
    }
    return null;
}
function readNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function readNestedHttpStatus(value: unknown): number | null {
    return isRecord(value) ? readNumber(value.httpStatus) : null;
}
function readNestedHttpStatusText(value: unknown): string {
    return isRecord(value) ? readString(value.httpStatusText) : '';
}
function formatLogValue(value: unknown): string {
    const raw = typeof value === 'string' ? value : safeStringify(value);
    const maxLength = 8000;
    if (raw.length <= maxLength) return raw;
    return `${raw.slice(0, maxLength)}…[truncated]`;
}
function safeStringify(value: unknown): string {
    try {
        const serialized: unknown = JSON.stringify(value, null, 2);
        return typeof serialized === 'string' ? serialized : String(value);
    } catch {
        return String(value);
    }
}
type RequestInitWithDispatcher = RequestInit & {
    dispatcher?: Dispatcher;
};
function withDispatcher(init: RequestInit | undefined, dispatcher: Dispatcher | undefined): RequestInit | undefined {
    if (!dispatcher) return init;
    return {...init, dispatcher} as RequestInitWithDispatcher;
}
async function captureResponsePayloads(
    response: Response,
    onJsonResponse: (payload: unknown) => void,
    assumeSseJsonResponse: boolean,
): Promise<void> {
    const contentType = response.headers.get('content-type') ?? '';
    const normalized = contentType.toLowerCase();
    if (normalized.includes('json')) {
        await captureJsonResponse(response, onJsonResponse);
        return;
    }
    if (normalized.includes('event-stream') || assumeSseJsonResponse) {
        await captureSseJsonResponse(response, onJsonResponse);
    }
}
async function captureJsonResponse(response: Response, onJsonResponse: (payload: unknown) => void): Promise<void> {
    try {
        onJsonResponse(await response.clone().json() as unknown);
    } catch {
    }
}
async function captureSseJsonResponse(response: Response, onJsonResponse: (payload: unknown) => void): Promise<void> {
    const reader = response.clone().body?.getReader();
    if (!reader) return;
    void reader.closed.catch(() => undefined);
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, {stream: true});
            buffer = consumeSseFrames(buffer, onJsonResponse);
            if (buffer.length > MAX_SSE_BUFFER_CHARS) {
                buffer = buffer.slice(-MAX_SSE_BUFFER_CHARS);
            }
        }
        buffer += decoder.decode();
        consumeSseFrames(`${buffer}\n\n`, onJsonResponse);
    } catch {
    } finally {
        reader.releaseLock();
    }
}
function consumeSseFrames(buffer: string, onJsonResponse: (payload: unknown) => void): string {
    const normalized = buffer.replace(/\r\n/g, '\n');
    const frames = normalized.split('\n\n');
    const tail = frames.pop() ?? '';
    for (const frame of frames) {
        const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice('data:'.length).trimStart())
            .join('\n')
            .trim();
        if (!data || data === '[DONE]') continue;
        try {
            onJsonResponse(JSON.parse(data) as unknown);
        } catch {
        }
    }
    return tail;
}
