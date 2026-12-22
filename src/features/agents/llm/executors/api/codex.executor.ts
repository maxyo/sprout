import {createHash, randomUUID} from 'node:crypto';
import {z} from 'zod';
import {Inject, Injectable, Optional, forwardRef} from '@nestjs/common';
import {
    AxAIOpenAIResponsesBase,
    axAIOpenAIResponsesDefaultConfig,
    type AxAIFeatures,
    type AxAIOpenAIResponsesRequest,
    type AxChatResponse,
    type AxModelConfig,
} from '@ax-llm/ax';
import type {Dispatcher} from 'undici';
import {
    LlmContinuationStore,
} from '../../sessions/llm-continuation.store';
import {
    LlmContinuationResultSnapshotSchema,
    type LlmContinuationResultSnapshot,
} from '../../sessions/llm-continuation.types';
import {
    serializeLlmRawTraceError,
    toLlmRawTraceJsonValue,
    type ContinuationOutcome,
    type ContinuationRequest,
    LlmRawTraceCaptureError,
    type LlmRunContext,
    type LlmRunResult,
} from '../../contracts/executor.types';
import {McpToolCatalogService} from '../../../../mcp/server/mcp-tool-catalog.service';
import {
    ToolActionOccurrenceTracker,
    ToolResultReplayFence,
} from '../../../../mcp/server/tool-action-occurrence';
import type {ToolDispatchResult} from '../../../../mcp/server/mcp-tool-dispatch';
import type {McpSocketHandlerOverride} from '../../../../mcp/server/mcp-server.service';
import {AppConfig} from '../../../../../platform/config/app.config';
import {getRetryPolicy} from '../../../../../platform/config/config.helpers';
import {createProxyDispatcher} from '../../../../../shared/utils/http-proxy';
import {isRecord} from '../../../../../shared/utils/unknown.utils';
import {trimTrailingSlash} from '../../../../../shared/utils/string.utils';
import {isLikelyTransientError, withRetry} from '../../../../../shared/utils/retry.utils';
import type {RunTokenUsage} from '../../../../../shared/contracts/app.types';
import {getResponseSchemaJson} from '../../../../../shared/schemas/response-schema';
import {resolveLlmInstructionBundle} from '../../internal/llm-instructions';
import {resolveResponseSchemaType} from '../runtime/helpers';
import {parseTokenUsage} from '../../internal/token-usage';
import type {
    CliAgentMessageEvent,
    LlmExecutionEvent,
    CliResultEnvelopeEvent,
    CliSessionStartedEvent,
    CliToolCallStartedEvent,
    CliToolResultEvent,
    CliTurnCompletedEvent,
    CliTurnStartedEvent,
} from '../cli/stream-events';
import {
    BaseApiExecutorService,
    buildBareEvent,
    mergeTokenUsage,
} from './base.executor';
import {throwIfAborted} from '../../contracts/executor.errors';
import {
    ContinuationContractError,
    ContinuationCoordinator,
    ContinuationSourceUnavailableError,
} from '../../continuations/continuation-coordinator';
import {ContinuationOutcomeUncertainError} from '../../continuations/continuation.errors';
import {buildRuntimeContinuationAccess} from '../../continuations/continuation-access';
import {
    SCHEMA_RETRY_LIMIT,
    normalizeCustomResponseText,
    normalizeEnvelopeText,
    toMcpToolContext,
} from './api-executor.helpers';
import {expectOpenAiApiKey} from './credentials';
import {
    OpenAiWorkflowLlmParametersSchema,
    assertWorkflowLlmParametersSupport,
} from '../../contracts/workflow-llm-decision';
import {
    buildCompactedContextBlock,
    CONTEXT_COMPACTION_INSTRUCTIONS,
    CONTEXT_COMPACTION_REQUEST,
    CONTEXT_COMPACT_JSON_SCHEMA,
    ContextCompactionError,
    contextCompactionError,
    estimatePendingInputTokens,
    parseContextCompact,
    resolveModelContextWindow,
    shouldCompactContext,
} from '../../internal/direct-context-compaction';
import {
    collectFunctionCalls,
    collectText,
    createAxFetch,
    readString,
    toSanitizedApiError,
    toAxRequest,
    type ApiChatClient,
    type ApiChatMessage,
    type ApiChatOptions,
    type ApiChatRequest,
    type ApiChatResponse,
    type ApiFetch,
    type ApiFunctionSpec,
} from './ax-shared';
export type AxCodexClientParams = {
    apiKey: string;
    apiURL: string;
    model: string;
    timeoutMs: number;
    proxyDispatcher: Dispatcher | undefined;
    fetch?: ApiFetch;
    streamResponses?: boolean;
};
type OpenAiResponseCapture = {
    usage: unknown;
    functionCallIds: Map<string, string>;
    functionCallArguments: Map<string, unknown>;
};
const OpenAiFunctionCallSchema = z.object({
    type: z.literal('function_call'),
    id: z.string().optional(),
    call_id: z.string().optional(),
    arguments: z.string().min(1),
});
const OpenAiResponseErrorSchema = z.object({
    code: z.string().optional(),
    message: z.string().optional(),
});
const OpenAiFailureEventSchema = z.object({
    type: z.string().optional(),
    error: OpenAiResponseErrorSchema.nullish(),
    code: z.string().optional(),
    message: z.string().optional(),
    response: z.object({
        status: z.string().optional(),
        error: OpenAiResponseErrorSchema.nullish(),
    }).optional(),
});
type ActiveOpenAiRequest = {
    previousResponseId: string | null;
    instructions?: string;
    promptCacheKey?: string;
    responseFormat?: ApiChatRequest['responseFormat'];
    responseSchema?: Record<string, unknown>;
    reasoningEffort?: string;
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    seed?: number;
};
type OpenAiResponsesText = {
    readonly format?: {
        readonly type: 'text';
    } | {
        readonly type: 'json_object';
    } | {
        readonly type: 'json_schema';
        readonly name: string;
        readonly schema: Record<string, unknown>;
        readonly strict: boolean;
    } | null;
} | null;
type OpenAiResponsesRequest = Omit<AxAIOpenAIResponsesRequest<string>, 'reasoning' | 'text'> & {
    readonly max_output_tokens?: number;
    readonly reasoning?: {
        readonly effort?: string | null;
        readonly summary?: 'auto' | 'concise' | 'detailed' | null;
    } | null;
    readonly text?: OpenAiResponsesText;
    readonly seed?: number | null;
    readonly prompt_cache_key?: string;
};
class CodexProviderInvocationError extends Error {
    override readonly name = 'CodexProviderInvocationError';

    constructor(readonly invocationError: unknown) {
        super('Codex provider invocation failed.');
    }
}
const BASIC_FEATURES: AxAIFeatures = {
    functions: true,
    streaming: true,
    structuredOutputs: true,
    media: {
        images: {supported: false, formats: []},
        audio: {supported: false, formats: []},
        files: {supported: false, formats: [], uploadMethod: 'none'},
        urls: {supported: false, webSearch: false, contextFetching: false},
    },
    caching: {supported: false, types: []},
    thinking: false,
    multiTurn: true,
};
const BLOCKED_OPENAI_NATIVE_TOOL_TYPES = new Set([
    'web_search',
    'web_search_preview',
    'image_generation',
    'image_gen',
]);
const OPENAI_STRICT_SCHEMA_KEYWORDS = new Set([
    '$comment',
    '$defs',
    '$id',
    '$ref',
    '$schema',
    'additionalProperties',
    'anyOf',
    'const',
    'default',
    'description',
    'enum',
    'examples',
    'exclusiveMaximum',
    'exclusiveMinimum',
    'format',
    'items',
    'maxItems',
    'maximum',
    'minItems',
    'minimum',
    'multipleOf',
    'pattern',
    'properties',
    'readOnly',
    'required',
    'title',
    'type',
    'writeOnly',
    'definitions',
]);
const OPENAI_STRICT_SCHEMA_ANNOTATION_KEYWORDS = new Set([
    '$comment',
    'default',
    'description',
    'examples',
    'readOnly',
    'title',
    'writeOnly',
]);
const OPENAI_STRICT_SCHEMA_TYPES = new Set([
    'string',
    'number',
    'boolean',
    'integer',
    'object',
    'array',
    'null',
]);
const OPENAI_STRICT_STRING_FORMATS = new Set([
    'date-time',
    'time',
    'date',
    'duration',
    'email',
    'hostname',
    'ipv4',
    'ipv6',
    'uuid',
]);
const OPENAI_STRICT_MAX_OBJECT_NESTING_DEPTH = 10;
const OPENAI_STRICT_MAX_OBJECT_PROPERTIES = 5_000;
const OPENAI_STRICT_MAX_TOTAL_STRING_CHARACTERS = 120_000;
const OPENAI_STRICT_MAX_ENUM_VALUES = 1_000;
const OPENAI_STRICT_LARGE_ENUM_THRESHOLD = 250;
const OPENAI_STRICT_MAX_LARGE_ENUM_STRING_CHARACTERS = 15_000;
const CONTINUATIONS = new ContinuationCoordinator();
type OpenAiStrictSchemaBudget = {
    objectProperties: number;
    stringCharacters: number;
    enumValues: number;
};
export class AxCodexApiClient implements ApiChatClient {
    private readonly client: AxAIOpenAIResponsesBase<string, unknown, string, AxAIOpenAIResponsesRequest<string>>;
    private readonly capturedResponses = new Map<string, OpenAiResponseCapture>();
    private activeRequest: ActiveOpenAiRequest | null = null;
    private activeStreamResponseId: string | null = null;
    private activeResponseError: Error | null = null;
    private readonly streamResponses: boolean;
    constructor(params: AxCodexClientParams) {
        this.streamResponses = params.streamResponses ?? false;
        const config = {
            ...axAIOpenAIResponsesDefaultConfig(),
            model: params.model,
            stream: this.streamResponses,
        } as AxModelConfig & {model: string};
        this.client = new AxAIOpenAIResponsesBase<string, unknown, string, AxAIOpenAIResponsesRequest<string>>({
            apiKey: params.apiKey,
            apiURL: trimTrailingSlash(params.apiURL),
            config,
            options: {
                stream: this.streamResponses,
                timeout: params.timeoutMs,
                retry: {maxRetries: 0},
                fetch: createAxFetch({
                    fetch: params.fetch,
                    proxyDispatcher: params.proxyDispatcher,
                    assumeSseJsonResponse: this.streamResponses,
                    onJsonResponse: (payload) => {
                        this.captureOpenAiResponse(payload);
                    },
                }),
            },
            responsesReqUpdater: (request) => this.updateOpenAiRequest(request),
            supportFor: BASIC_FEATURES,
        });
    }
    async chat(request: ApiChatRequest, options: ApiChatOptions): Promise<ApiChatResponse> {
        this.activeRequest = {
            previousResponseId: request.previousResponseId ?? null,
            instructions: request.instructions,
            promptCacheKey: request.promptCacheKey,
            responseFormat: request.responseFormat,
            responseSchema: request.responseSchema,
            reasoningEffort: request.reasoningEffort,
            maxOutputTokens: request.maxOutputTokens,
            temperature: request.temperature,
            topP: request.topP,
            seed: request.seed,
        };
        try {
            try {
                const response = await this.client.chat(
                    toAxRequest(request),
                    {stream: this.streamResponses, abortSignal: options.signal, functionCallMode: 'native'},
                );
                const resolved = await resolveAxChatResponse(response);
                if (this.activeResponseError) throw this.activeResponseError;
                return this.toApiResponse(resolved);
            } catch (error) {
                throw toSanitizedApiError(this.activeResponseError ?? error);
            }
        } finally {
            this.activeRequest = null;
            this.activeStreamResponseId = null;
            this.activeResponseError = null;
        }
    }
    private updateOpenAiRequest(
        request: Readonly<AxAIOpenAIResponsesRequest<string>>,
    ): Readonly<AxAIOpenAIResponsesRequest<string>> {
        const active = this.activeRequest;
        if (!active) return request;
        let baseText: OpenAiResponsesText | undefined;
        if (active.responseSchema !== undefined) {
            baseText = {
                format: {
                    type: 'json_schema',
                    name: 'response',
                    schema: active.responseSchema,
                    strict: true,
                },
            };
        } else if (active.responseFormat === 'json_object') {
            baseText = {format: {type: 'json_object'}};
        } else {
            baseText = normalizeOpenAiResponsesText(request.text);
        }
        const updated: OpenAiResponsesRequest = {
            ...request,
            stream: this.streamResponses,
            tools: normalizeOpenAiTools(request.tools),
            previous_response_id: active.previousResponseId ?? undefined,
            instructions: active.instructions || request.instructions,
            prompt_cache_key: active.promptCacheKey,
            reasoning: active.reasoningEffort
                ? {...(request.reasoning ?? {}), effort: active.reasoningEffort}
                : request.reasoning,
            text: baseText,
            input: baseText?.format?.type === 'json_object'
                ? ensureJsonObjectWireInput(request.input)
                : request.input,
            // Not `request`: Ax fills in defaults that OpenAI rejects once reasoning is on.
            temperature: active.temperature,
            top_p: active.topP,
            seed: active.seed ?? request.seed,
            max_output_tokens: active.maxOutputTokens ?? request.max_output_tokens ?? undefined,
        };
        return updated as unknown as Readonly<AxAIOpenAIResponsesRequest<string>>;
    }
    private captureOpenAiResponse(payload: unknown): void {
        const parsed = OpenAiFailureEventSchema.safeParse(payload);
        if (parsed.success) {
            const event = parsed.data;
            const failure = event.response?.error ?? event.error
                ?? (event.type === 'error' ? event : null);
            if (event.type === 'error' || event.type === 'response.failed' || event.response?.status === 'failed') {
                this.activeResponseError ??= new Error(
                    `Codex provider response failed (${failure?.code ?? 'unknown'}): `
                    + (failure?.message ?? 'The provider did not complete the response.').slice(0, 2000),
                );
            }
        }
        if (!isRecord(payload)) return;
        const eventType = readString(payload.type);
        if (eventType.startsWith('response.')) {
            this.captureOpenAiStreamEvent(payload, eventType);
            return;
        }
        const id = readString(payload.id);
        if (!id) return;
        const capture = this.getOrCreateCapture(id);
        capture.usage = payload.usage;
        captureFunctionCallIds(capture.functionCallIds, payload.output);
        captureFunctionCallArguments(capture.functionCallArguments, payload.output);
    }
    private captureOpenAiStreamEvent(payload: Record<string, unknown>, eventType: string): void {
        const response = isRecord(payload.response) ? payload.response : null;
        const responseId = response ? readString(response.id) : '';
        if (response && responseId) {
            this.activeStreamResponseId = responseId;
            const capture = this.getOrCreateCapture(responseId);
            if ('usage' in response) {
                capture.usage = response.usage;
            }
            captureFunctionCallIds(capture.functionCallIds, response.output);
            captureFunctionCallArguments(capture.functionCallArguments, response.output);
        }
        if (eventType !== 'response.output_item.added' && eventType !== 'response.output_item.done') {
            return;
        }
        const streamResponseId = this.activeStreamResponseId;
        if (!streamResponseId) return;
        const item = payload.item;
        const capture = this.getOrCreateCapture(streamResponseId);
        captureFunctionCallIds(capture.functionCallIds, Array.isArray(item) ? item : [item]);
        if (eventType === 'response.output_item.done') {
            captureFunctionCallArguments(capture.functionCallArguments, [item]);
        }
    }
    private getOrCreateCapture(responseId: string): OpenAiResponseCapture {
        const existing = this.capturedResponses.get(responseId);
        if (existing) return existing;
        const created: OpenAiResponseCapture = {
            usage: null,
            functionCallIds: new Map(),
            functionCallArguments: new Map(),
        };
        this.capturedResponses.set(responseId, created);
        return created;
    }
    private toApiResponse(response: AxChatResponse): ApiChatResponse {
        const remoteId = response.remoteId ?? null;
        const captured = remoteId ? this.capturedResponses.get(remoteId) : undefined;
        return {
            text: collectText(response),
            remoteId,
            functionCalls: collectFunctionCalls(response, captured?.functionCallIds).map((call) => ({
                ...call,
                args: captured?.functionCallArguments.has(call.id)
                    ? captured.functionCallArguments.get(call.id)
                    : call.args,
            })),
            tokenUsage: parseTokenUsage(captured?.usage) ?? parseTokenUsage(response.modelUsage?.tokens),
        };
    }
}
function normalizeOpenAiResponsesText(
    text: AxAIOpenAIResponsesRequest<string>['text'] | undefined,
): OpenAiResponsesText | undefined {
    if (text === undefined || text === null) return text;
    const format = text.format;
    if (!format) return {};
    if (format.type === 'json_object') return {format: {type: 'json_object'}};
    if (format.type === 'text') return {format: {type: 'text'}};
    const schema = isRecord(format.json_schema) ? format.json_schema : undefined;
    return schema
        ? {format: {type: 'json_schema', name: 'response', schema, strict: true}}
        : undefined;
}
function captureFunctionCallIds(functionCallIds: Map<string, string>, output: unknown): void {
    const items = Array.isArray(output) ? output : [];
    for (const item of items) {
        if (!isRecord(item) || item.type !== 'function_call') continue;
        const axId = readString(item.id) || readString(item.call_id);
        const callId = readString(item.call_id) || axId;
        if (axId && callId) {
            functionCallIds.set(axId, callId);
        }
    }
}
function captureFunctionCallArguments(argumentsById: Map<string, unknown>, output: unknown): void {
    for (const item of Array.isArray(output) ? output : []) {
        const parsed = OpenAiFunctionCallSchema.safeParse(item);
        if (!parsed.success) continue;
        const call = parsed.data;
        const id = call.call_id || call.id;
        if (!id) continue;
        let args: unknown = call.arguments;
        try {
            args = JSON.parse(call.arguments) as unknown;
        } catch {
        }
        argumentsById.set(id, args);
    }
}
type AxChatResult = AxChatResponse['results'][number];
type AxChatFunctionCall = NonNullable<AxChatResult['functionCalls']>[number];
async function resolveAxChatResponse(
    response: AxChatResponse | ReadableStream<AxChatResponse>,
): Promise<AxChatResponse> {
    if (!isReadableAxChatStream(response)) {
        return response;
    }
    const chunks: AxChatResponse[] = [];
    const reader = response.getReader();
    void reader.closed.catch(() => undefined);
    try {
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    return mergeAxChatResponses(chunks);
}
function isReadableAxChatStream(
    response: AxChatResponse | ReadableStream<AxChatResponse>,
): response is ReadableStream<AxChatResponse> {
    return typeof ReadableStream !== 'undefined' && response instanceof ReadableStream;
}
function mergeAxChatResponses(chunks: readonly AxChatResponse[]): AxChatResponse {
    let sessionId: string | undefined;
    let remoteId: string | undefined;
    let modelUsage: AxChatResponse['modelUsage'];
    const results = new Map<string, AxChatResult>();
    for (const chunk of chunks) {
        sessionId = chunk.sessionId ?? sessionId;
        remoteId = chunk.remoteId ?? remoteId;
        modelUsage = chunk.modelUsage ?? modelUsage;
        chunk.results.forEach((result, offset) => {
            const key = result.id ?? `${result.index}:${offset}`;
            results.set(key, mergeAxChatResult(results.get(key), result));
        });
    }
    return {
        sessionId,
        remoteId,
        results: Array.from(results.values()),
        modelUsage,
    };
}
function mergeAxChatResult(existing: AxChatResult | undefined, next: AxChatResult): AxChatResult {
    if (!existing) return next;
    return {
        ...existing,
        ...next,
        content: mergeTextDelta(existing.content, next.content),
        thought: mergeTextDelta(existing.thought, next.thought),
        functionCalls: mergeFunctionCalls(existing.functionCalls, next.functionCalls),
    };
}
function mergeTextDelta(existing: string | undefined, next: string | undefined): string | undefined {
    if (existing === undefined) return next;
    if (next === undefined) return existing;
    return `${existing}${next}`;
}
function mergeFunctionCalls(
    existing: readonly AxChatFunctionCall[] | undefined,
    next: readonly AxChatFunctionCall[] | undefined,
): AxChatFunctionCall[] | undefined {
    if (!existing?.length) return next ? Array.from(next) : undefined;
    if (!next?.length) return Array.from(existing);
    const calls = new Map<string, AxChatFunctionCall>();
    for (const call of existing) {
        calls.set(call.id, call);
    }
    for (const call of next) {
        const current = calls.get(call.id);
        if (!current) {
            calls.set(call.id, call);
            continue;
        }
        calls.set(call.id, {
            ...current,
            ...call,
            function: {
                name: call.function.name || current.function.name,
                params: mergeFunctionParams(current.function.params, call.function.params),
            },
        });
    }
    return Array.from(calls.values());
}
function mergeFunctionParams(
    existing: AxChatFunctionCall['function']['params'],
    next: AxChatFunctionCall['function']['params'],
): AxChatFunctionCall['function']['params'] {
    if (existing === undefined) return next;
    if (next === undefined) return existing;
    if (typeof existing === 'string' && typeof next === 'string') {
        return `${existing}${next}`;
    }
    return next;
}
export function normalizeOpenAiTools(
    tools: AxAIOpenAIResponsesRequest<string>['tools'],
): AxAIOpenAIResponsesRequest<string>['tools'] {
    if (!tools) return tools;
    return tools
        .filter((tool) => !isBlockedOpenAiNativeTool(tool))
        .map((tool) => {
            const parameters = normalizeToolParameters(tool.parameters);
            return {
                ...tool,
                parameters,
                strict: isOpenAiStrictToolSchemaSupported(parameters),
            } as typeof tool;
        });
}
function isBlockedOpenAiNativeTool(tool: unknown): boolean {
    if (!isRecord(tool)) return false;
    const type = tool.type;
    return typeof type === 'string' && BLOCKED_OPENAI_NATIVE_TOOL_TYPES.has(type);
}
function normalizeToolParameters(parameters: unknown): object {
    if (!isRecord(parameters)) return {type: 'object', properties: {}};
    const normalized = normalizeJsonSchema(parameters);
    if (!isRecord(normalized)) return {type: 'object', properties: {}};
    return {
        ...normalized,
        type: 'object',
        properties: isRecord(normalized.properties) ? normalized.properties : {},
    };
}
function normalizeJsonSchema(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => normalizeJsonSchema(item));
    }
    if (!isRecord(value)) return value;
    const normalized = Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [key, normalizeJsonSchema(nested)]),
    ) as Record<string, unknown>;
    if (normalized.type === 'object' && !isRecord(normalized.properties)) {
        normalized.properties = {};
    }
    return normalized;
}
export type CodexApiClientFactory = (params: AxCodexClientParams) => ApiChatClient;
const defaultClientFactory: CodexApiClientFactory = (params) => new AxCodexApiClient(params);
@Injectable()
export class CodexApiExecutorService extends BaseApiExecutorService {
    private readonly clientFactory: CodexApiClientFactory;
    constructor(
        @Inject(forwardRef(() => McpToolCatalogService))
        private readonly catalog: McpToolCatalogService,
        private readonly sessions: LlmContinuationStore,
        private readonly config: AppConfig,
        @Optional() clientFactory?: CodexApiClientFactory,
    ) {
        super('CodexApi');
        this.clientFactory = clientFactory ?? defaultClientFactory;
    }
    protected async invoke(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
        throwIfAborted(context.signal);
        const accessToken = context.accessToken?.trim();
        expectOpenAiApiKey(accessToken);
        const model = context.model?.trim();
        if (!model) {
            throw new Error('CodexApiExecutor requires model after routing');
        }
        const workflowParameters = context.llmParameters === undefined
            ? undefined
            : OpenAiWorkflowLlmParametersSchema.parse(context.llmParameters);
        if (workflowParameters !== undefined) {
            assertWorkflowLlmParametersSupport({
                provider: 'openai',
                reasoningEffort: context.reasoningEffort ?? null,
                parameters: workflowParameters,
                mode: 'direct',
            });
        }
        const client = this.clientFactory({
            apiKey: accessToken,
            apiURL: this.config.codexApiBaseUrl,
            model,
            proxyDispatcher: createProxyDispatcher(this.config.proxyUrl),
            timeoutMs: this.config.llmApiTimeoutMs,
            streamResponses: true,
        });
        const events: LlmExecutionEvent[] = [];
        const continuationRequest = CONTINUATIONS.resolveRequest(context);
        const sourceContinuationId = CONTINUATIONS.sourceContinuationId(
            continuationRequest,
        );
        const continuationBinding = continuationRequest.kind === 'disabled'
            ? null
            : requireContinuationBinding(context);
        const continuationAccess = continuationBinding === null
            ? null
            : buildRuntimeContinuationAccess({
                provider: 'codex',
                model,
                mode: 'direct',
                continuationBinding,
                principalUserId: context.userId,
                credentialOwnerUserId: context.llmCredentialOwnerUserId,
                teamId: context.teamId,
                credentialSource: context.llmCredentialSource,
            });
        let restoredRemoteId: string | null = null;
        let restoredLastInputTokens: number | null = null;
        let restoredLastOutputTokens: number | null = null;
        if (sourceContinuationId !== null) {
            if (continuationAccess === null || continuationBinding === null) {
                throw new Error('Branch continuation access was not initialized.');
            }
            const restoredSession = await this.sessions.load({
                id: sourceContinuationId,
                usage: continuationBinding.usage,
                access: continuationAccess,
                stateKind: 'openai_responses_input',
                ...(continuationBinding.usage === 'interactive'
                    ? {
                        agentName: context.agent,
                        scopeId: context.scopeId ?? null,
                    }
                    : {}),
            });
            if (restoredSession === null) {
                throw new ContinuationSourceUnavailableError(
                    'OpenAI continuation state is unavailable.',
                    sourceContinuationId,
                );
            }
            if (restoredSession.state.remoteId === null) {
                throw new ContinuationContractError(
                    'OpenAI remote continuation state is invalid.',
                );
            }
            restoredRemoteId = restoredSession.state.remoteId;
            restoredLastInputTokens = restoredSession.state.lastInputTokens ?? null;
            restoredLastOutputTokens = restoredSession.state.lastOutputTokens ?? null;
        }
        throwIfAborted(context.signal);
        const localSessionId = continuationRequest.kind === 'disabled'
            ? null
            : this.sessions.allocateId();
        if (localSessionId !== null) {
            recordEvent(events, context, {
                kind: 'session_started',
                ...buildBareEvent('codex'),
                sessionId: localSessionId,
            } satisfies CliSessionStartedEvent);
        }
        const schemaType = resolveResponseSchemaType(context);
        const instructionBundle = resolveLlmInstructionBundle({
            systemPrompt: context.systemPrompt,
            responseContract: context.responseContract,
            responseSchema: context.responseSchema,
            responseSchemaType: schemaType,
        });
        const hasExplicitResponseContract = instructionBundle.responseContractSource === 'explicit';
        const schema = context.responseSchema ?? (!hasExplicitResponseContract
            ? JSON.parse(getResponseSchemaJson(schemaType)) as Record<string, unknown>
            : undefined);
        const providerResponseSchema = schema && isOpenAiStrictResponseSchemaSupported(schema)
            ? schema
            : undefined;
        const providerResponseFormat = schema && !providerResponseSchema
            ? 'json_object' as const
            : context.responseSchema
                ? 'json_schema' as const
                : undefined;
        const mcpContext = toMcpToolContext(context);
        const mcpOverride = toMcpCatalogOverride(context);
        const tools = await this.catalog.getToolSpecsForOpenAI(
            context.agent,
            mcpContext,
            mcpOverride,
        );
        throwIfAborted(context.signal);
        const functions = toApiFunctionSpecs(tools);
        const firstTurnMessages: ApiChatMessage[] = [{role: 'user', content: prompt}];
        let nextMessages: ApiChatMessage[] = firstTurnMessages;
        let previousResponseId: string | null = restoredRemoteId;
        let aggregatedUsage: RunTokenUsage | null = null;
        let finalText: string | null = null;
        let finalResponseId: string | null = null;
        let abort: AbortController | null = null;
        let schemaRetryCount = 0;
        let physicalAttempt = 0;
        const maxToolIterations = context.apiMaxToolIterations
            ?? this.config.llmApiMaxToolIterations;
        const maxModelTurns = maxToolIterations + SCHEMA_RETRY_LIMIT + 1;
        let toolIterationCount = 0;
        const providerMaxOutputTokens = workflowParameters?.maxOutputTokens;
        let remainingOutputTokens = minDefined(context.maxOutputTokens, providerMaxOutputTokens);
        let previousContextTokenUpperBound: number | null = sourceContinuationId ? null : 0;
        let lastContextInputTokens = restoredLastInputTokens;
        let lastContextOutputTokens = restoredLastOutputTokens;
        let pendingInputTokens = estimatePendingInputTokens(firstTurnMessages);
        let hasDispatched = false;
        let awaitingToolFollowup = false;
        let turnDirective: ToolDispatchResult['turnDirective'];
        const contextWindowTokens = resolveModelContextWindow(
            this.config.llmContextCompactionModelContextWindows,
            'codex',
            model,
        );
        const toolOccurrences = new ToolActionOccurrenceTracker();
        const toolReplayFence = new ToolResultReplayFence<{result: ToolDispatchResult; originInvocationId: string}>();
        const invokeProvider = async (
            request: ApiChatRequest,
            signal: AbortSignal,
            deliversPreparedMemory: boolean,
        ): Promise<ApiChatResponse> => {
            physicalAttempt += 1;
            const attempt = physicalAttempt;
            const exchangeId = randomUUID();
            const sessionId = localSessionId ?? sourceContinuationId;
            try {
                await context.rawTraceRecorder?.({
                    exchangeId,
                    kind: 'provider_request',
                    sessionId,
                    provider: context.provider ?? 'codex',
                    model,
                    runtime: 'api',
                    payload: toLlmRawTraceJsonValue({
                        physicalAttempt: attempt,
                        request,
                    }),
                });
            } catch (error) {
                throw new LlmRawTraceCaptureError('request', error);
            }
            let response: ApiChatResponse;
            try {
                if (deliversPreparedMemory) await context.onMemoryContextDelivery?.();
                response = await client.chat(request, {signal});
            } catch (error) {
                try {
                    await context.rawTraceRecorder?.({
                        exchangeId,
                        kind: 'provider_error',
                        sessionId,
                        provider: context.provider ?? 'codex',
                        model,
                        runtime: 'api',
                        payload: toLlmRawTraceJsonValue({
                            physicalAttempt: attempt,
                            error: serializeLlmRawTraceError(error),
                        }),
                    });
                } catch (captureError) {
                    this.logger.warn(
                        `Failed to persist Codex provider error trace: ${String(captureError)}`,
                    );
                }
                throw error;
            }
            try {
                await context.rawTraceRecorder?.({
                    exchangeId,
                    kind: 'provider_response',
                    sessionId,
                    provider: context.provider ?? 'codex',
                    model,
                    runtime: 'api',
                    payload: toLlmRawTraceJsonValue({
                        physicalAttempt: attempt,
                        response,
                    }),
                });
            } catch (error) {
                throw new LlmRawTraceCaptureError('response', error);
            }
            return response;
        };
        const invokeProviderWithRetry = async (
            request: ApiChatRequest,
            signal: AbortSignal,
            budgetLimits: {
                maxInputTokens: number | null;
                maxOutputTokens: number | null;
            },
            deliversPreparedMemory = true,
        ): Promise<ApiChatResponse> => {
            try {
                return await withRetry(
                    async () => {
                        let providerBudgetAttemptId: string | null = null;
                        if (context.providerBudget) {
                            const reservation = await context.providerBudget.reserve({
                                provider: context.provider ?? null,
                                model: context.model ?? null,
                                reasoningEffort: context.reasoningEffort ?? null,
                                mode: context.mode,
                                maxInputTokens: budgetLimits.maxInputTokens,
                                maxOutputTokens: budgetLimits.maxOutputTokens,
                                retry: physicalAttempt,
                            });
                            providerBudgetAttemptId = reservation.attemptId;
                        }
                        if (signal.aborted && providerBudgetAttemptId) {
                            await context.providerBudget?.release(providerBudgetAttemptId);
                            throwIfAborted(signal);
                        }
                        let response: ApiChatResponse;
                        try {
                            response = await invokeProvider(request, signal, deliversPreparedMemory);
                        } catch (error) {
                            if (providerBudgetAttemptId) {
                                if (
                                    error instanceof LlmRawTraceCaptureError
                                    && error.phase === 'request'
                                ) {
                                    await context.providerBudget?.release(
                                        providerBudgetAttemptId,
                                    );
                                } else {
                                    await context.providerBudget?.chargeUnknown(
                                        providerBudgetAttemptId,
                                    );
                                }
                            }
                            throw new CodexProviderInvocationError(error);
                        }
                        if (providerBudgetAttemptId && context.providerBudget) {
                            if (response.tokenUsage) {
                                try {
                                    await context.providerBudget.settle(
                                        providerBudgetAttemptId,
                                        response.tokenUsage,
                                    );
                                } catch (error) {
                                    await context.providerBudget.chargeUnknown(
                                        providerBudgetAttemptId,
                                    );
                                    throw error;
                                }
                            } else {
                                await context.providerBudget.chargeUnknown(
                                    providerBudgetAttemptId,
                                );
                            }
                        }
                        return response;
                    },
                    {
                        ...getRetryPolicy(this.config),
                        shouldRetry: (error) =>
                            error instanceof CodexProviderInvocationError
                            && !(error.invocationError instanceof LlmRawTraceCaptureError)
                            && isRetryableCodexTransportError(error.invocationError),
                    },
                );
            } catch (error) {
                if (error instanceof CodexProviderInvocationError) {
                    throw error.invocationError;
                }
                throw error;
            }
        };
        const compactContext = async (): Promise<void> => {
            const compactSourceMessages: ApiChatMessage[] = hasDispatched ? [...nextMessages] : [];
            const compactPreviousResponseId = previousResponseId;
            const compactAbort = this.trackAbort(context.signal);
            try {
                for (let semanticAttempt = 0; semanticAttempt < 2; semanticAttempt += 1) {
                    const compactOutputTokens = remainingOutputTokens === undefined
                        ? this.config.llmContextCompactionMaxOutputTokens
                        : Math.min(
                            remainingOutputTokens,
                            this.config.llmContextCompactionMaxOutputTokens,
                        );
                    if (compactOutputTokens <= 0) {
                        throw new Error('The shared output-token budget is exhausted.');
                    }
                    const request: ApiChatRequest = {
                        model,
                        messages: [
                            ...compactSourceMessages,
                            {role: 'user', content: CONTEXT_COMPACTION_REQUEST},
                        ],
                        functions: [],
                        functionCall: 'none',
                        instructions: CONTEXT_COMPACTION_INSTRUCTIONS,
                        responseFormat: 'json_schema',
                        responseSchema: CONTEXT_COMPACT_JSON_SCHEMA,
                        previousResponseId: compactPreviousResponseId,
                        maxOutputTokens: compactOutputTokens,
                    };
                    recordEvent(events, context, {
                        kind: 'turn_started',
                        ...buildBareEvent('codex', {phase: 'context_compaction'}),
                    } satisfies CliTurnStartedEvent);
                    const requestTokenUpperBound = Buffer.byteLength(
                        JSON.stringify(request),
                        'utf8',
                    );
                    const response = await invokeProviderWithRetry(
                        request,
                        compactAbort.signal,
                        {
                            maxInputTokens: compactPreviousResponseId
                                ? null
                                : requestTokenUpperBound,
                            maxOutputTokens: compactOutputTokens,
                        },
                        false,
                    );
                    aggregatedUsage = mergeTokenUsage(
                        aggregatedUsage,
                        response.tokenUsage,
                    );
                    const outputTokens = response.tokenUsage?.outputTokens;
                    if (remainingOutputTokens !== undefined) {
                        if (outputTokens === null || outputTokens === undefined) {
                            throw new Error(
                                'Compact response omitted output-token telemetry required '
                                + 'for the shared output cap.',
                            );
                        }
                        remainingOutputTokens = Math.max(
                            0,
                            remainingOutputTokens - outputTokens,
                        );
                    }
                    recordEvent(events, context, {
                        kind: 'turn_completed',
                        ...buildBareEvent('codex', {phase: 'context_compaction'}),
                        tokenUsage: response.tokenUsage,
                    } satisfies CliTurnCompletedEvent);
                    let compact;
                    try {
                        compact = parseContextCompact(response.text ?? '');
                    } catch (error) {
                        if (
                            !(error instanceof ContextCompactionError)
                            || semanticAttempt === 1
                        ) {
                            throw error;
                        }
                        continue;
                    }
                    const seed: ApiChatMessage = {
                        role: 'user',
                        content: buildCompactedContextBlock(
                            compact,
                            hasDispatched,
                        ),
                    };
                    previousResponseId = null;
                    nextMessages = [seed, ...firstTurnMessages];
                    previousContextTokenUpperBound = 0;
                    lastContextInputTokens = null;
                    lastContextOutputTokens = null;
                    pendingInputTokens = 0;
                    if (awaitingToolFollowup && hasDispatched) {
                        toolReplayFence.activate();
                    }
                    return;
                }
            } catch (error) {
                throw contextCompactionError(error);
            } finally {
                this.releaseAbort(compactAbort);
            }
        };
        try {
            for (let iter = 0; iter < maxModelTurns; iter += 1) {
                throwIfAborted(context.signal);
                if (continuationRequest.kind !== 'disabled' && shouldCompactContext({
                    contextWindowTokens,
                    lastInputTokens: lastContextInputTokens,
                    lastOutputTokens: lastContextOutputTokens,
                    pendingInputTokens,
                    remainingTokens: this.config.llmContextCompactionRemainingTokens,
                })) {
                    await compactContext();
                }
                abort = this.trackAbort(context.signal);
                const signal = abort.signal;
                recordEvent(events, context, {
                    kind: 'turn_started',
                    ...buildBareEvent('codex'),
                } satisfies CliTurnStartedEvent);
                const toolsEnabled = toolIterationCount < maxToolIterations;
                const request = {
                    model,
                    messages: providerResponseFormat === 'json_object'
                        ? ensureJsonObjectResponseHint(nextMessages)
                        : nextMessages,
                    functions: toolsEnabled ? functions : [],
                    functionCall: toolsEnabled && functions.length > 0
                        ? 'auto' as const
                        : 'none' as const,
                    instructions: instructionBundle.compiledInstructions,
                    promptCacheKey: promptCacheKey(
                        instructionBundle.compiledInstructions,
                    ),
                    ...(providerResponseFormat ? {responseFormat: providerResponseFormat} : {}),
                    ...(providerResponseSchema ? {responseSchema: providerResponseSchema} : {}),
                    previousResponseId,
                    ...(context.reasoningEffort ? {reasoningEffort: context.reasoningEffort} : {}),
                    ...(remainingOutputTokens !== undefined ? {maxOutputTokens: remainingOutputTokens} : {}),
                    ...(workflowParameters?.temperature !== undefined
                        ? {temperature: workflowParameters.temperature}
                        : {}),
                    ...(workflowParameters?.topP !== undefined
                        ? {topP: workflowParameters.topP}
                        : {}),
                    ...(workflowParameters?.seed !== undefined
                        ? {seed: workflowParameters.seed}
                        : {}),
                };
                const requestTokenUpperBound = Buffer.byteLength(JSON.stringify(request), 'utf8');
                const maxInputTokens = previousResponseId
                    ? previousContextTokenUpperBound === null
                        ? null
                        : previousContextTokenUpperBound + requestTokenUpperBound
                    : requestTokenUpperBound;
                const response = await invokeProviderWithRetry(request, signal, {
                    maxInputTokens,
                    maxOutputTokens: remainingOutputTokens ?? null,
                });
                this.releaseAbort(abort);
                abort = null;
                throwIfAborted(context.signal);
                const responseRemoteId = response.remoteId;
                if (localSessionId !== null && responseRemoteId === null) {
                    throw new ContinuationOutcomeUncertainError('artifact_capture');
                }
                finalResponseId = responseRemoteId;
                previousResponseId = responseRemoteId;
                aggregatedUsage = mergeTokenUsage(aggregatedUsage, response.tokenUsage);
                lastContextInputTokens = response.tokenUsage?.inputTokens ?? null;
                lastContextOutputTokens = response.tokenUsage?.outputTokens ?? null;
                pendingInputTokens = lastContextOutputTokens ?? 0;
                hasDispatched = true;
                const measuredContextTokens = response.tokenUsage
                    ? (response.tokenUsage.inputTokens ?? 0) + (response.tokenUsage.outputTokens ?? 0)
                    : null;
                if (measuredContextTokens !== null) {
                    previousContextTokenUpperBound = measuredContextTokens;
                } else if (previousContextTokenUpperBound !== null) {
                    // Provider omitted token telemetry for this turn. The server-side context
                    // after it is bounded above by the context we could prove before it, plus the
                    // request we just sent and the output we capped it to, so carry that
                    // conservative estimate forward instead of losing the bound entirely.
                    previousContextTokenUpperBound += requestTokenUpperBound + (remainingOutputTokens ?? 0);
                }
                if (remainingOutputTokens !== undefined) {
                    const outputTokens = response.tokenUsage?.outputTokens;
                    if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens) || outputTokens < 0) {
                        throw new Error(
                            'Codex response omitted output-token telemetry required to enforce the provider-side output cap.',
                        );
                    }
                    remainingOutputTokens = Math.max(0, remainingOutputTokens - outputTokens);
                }
                if (response.text) {
                    recordEvent(events, context, {
                        kind: 'agent_message',
                        ...buildBareEvent('codex'),
                        text: response.text,
                    } satisfies CliAgentMessageEvent);
                }
                recordEvent(events, context, {
                    kind: 'turn_completed',
                    ...buildBareEvent('codex'),
                    tokenUsage: response.tokenUsage,
                } satisfies CliTurnCompletedEvent);
                if (response.functionCalls.length === 0) {
                    awaitingToolFollowup = false;
                    const candidate = response.text ?? '';
                    const normalized = context.responseSchema
                        ? normalizeCustomResponseText(candidate, schema)
                        : hasExplicitResponseContract
                            ? normalizeCustomResponseText(candidate, undefined)
                            : normalizeEnvelopeText(schemaType, candidate);
                    if (normalized.error === null) {
                        finalText = normalized.text ?? candidate;
                        break;
                    }
                    if (schemaRetryCount >= SCHEMA_RETRY_LIMIT) {
                        throw new Error(
                            `Codex response did not match schema after ${schemaRetryCount} retries: ${normalized.error}`,
                        );
                    }
                    schemaRetryCount += 1;
                    if (remainingOutputTokens === 0) {
                        throw new Error('Codex response exhausted the provider-side output token cap before satisfying the response contract.');
                    }
                    const retryMessage: ApiChatMessage = {
                        role: 'user',
                        content: `Your previous reply did not match the required JSON schema (${normalized.error}). Reply again with strict JSON matching the required schema and nothing else.`,
                    };
                    pendingInputTokens += estimatePendingInputTokens([retryMessage]);
                    nextMessages = [retryMessage];
                    continue;
                }
                if (!toolsEnabled) {
                    throw new Error(
                        `Codex provider returned tool calls after the tool-use loop hit max `
                        + `iterations (${maxToolIterations}); no tool was dispatched.`,
                    );
                }
                toolIterationCount += 1;
                awaitingToolFollowup = true;
                toolReplayFence.beginRound();
                if (remainingOutputTokens === 0) {
                    throw new Error('Codex response exhausted the provider-side output token cap before completing tool execution.');
                }
                const followupMessages: ApiChatMessage[] = [];
                for (const call of response.functionCalls) {
                    throwIfAborted(context.signal);
                    recordEvent(events, context, {
                        kind: 'tool_call_started',
                        ...buildBareEvent('codex'),
                        toolKind: 'tool_use',
                        toolName: call.name,
                        toolId: call.id || null,
                        input: call.args,
                    } satisfies CliToolCallStartedEvent);
                    const replayed = toolReplayFence.replay(call.name, call.args);
                    const replayedResult = replayed?.result;
                    const actionInstanceId = replayed?.originInvocationId ?? toolOccurrences.next(call.name, call.args);
                    const result = replayedResult ?? await this.catalog.invokeTool(
                        context.agent,
                        call.name,
                        call.args,
                        {
                            ...mcpContext,
                            actionInstanceId,
                        },
                        mcpOverride,
                    );
                    turnDirective = result.turnDirective ?? turnDirective;
                    if (replayedResult !== undefined) await context.onMemoryToolReplay?.(call.name, result.content, call.id, replayed?.originInvocationId);
                    if (
                        replayedResult === undefined
                        && result.status === 'success'
                        && !result.isError
                    ) {
                        toolReplayFence.remember(call.name, call.args, {result, originInvocationId: actionInstanceId});
                    }
                    throwIfAborted(context.signal);
                    recordEvent(events, context, {
                        kind: 'tool_result',
                        ...buildBareEvent('codex'),
                        toolId: call.id || null,
                        output: result.content,
                        isError: result.isError,
                    } satisfies CliToolResultEvent);
                    followupMessages.push({
                        role: 'function',
                        functionId: call.id,
                        result: result.content,
                    });
                }
                nextMessages = followupMessages;
                pendingInputTokens += estimatePendingInputTokens(followupMessages);
            }
            if (finalText === null) {
                throw new Error(
                    `Codex tool-use loop hit max iterations (${maxToolIterations}).`,
                );
            }
            throwIfAborted(context.signal);
            let continuationSnapshot: LlmContinuationResultSnapshot | undefined;
            if (localSessionId !== null) {
                if (continuationAccess === null || continuationBinding === null) {
                    throw new Error('Active continuation access was not initialized.');
                }
                if (finalResponseId === null) {
                    throw new ContinuationOutcomeUncertainError('artifact_capture');
                }
                let persisted: LlmContinuationResultSnapshot;
                try {
                    persisted = await this.sessions.create({
                        id: localSessionId,
                        parentId: sourceContinuationId,
                        usage: continuationBinding.usage,
                        access: continuationAccess,
                        agentName: context.agent,
                        scopeId: context.scopeId ?? null,
                        expiryPolicy: context.continuationExpiryPolicy,
                        state: {
                            kind: 'openai_responses_input',
                            input: [],
                            remoteId: finalResponseId,
                            lastInputTokens: lastContextInputTokens,
                            lastOutputTokens: lastContextOutputTokens,
                        },
                    });
                } catch {
                    throw new ContinuationOutcomeUncertainError(
                        'snapshot_persistence',
                    );
                }
                try {
                    continuationSnapshot = toContinuationResultSnapshot(persisted);
                } catch {
                    throw new ContinuationOutcomeUncertainError('artifact_capture');
                }
            }
            const continuation = continuationOutcome(
                continuationRequest,
                localSessionId,
            );
            recordEvent(events, context, {
                kind: 'result_envelope',
                ...buildBareEvent('codex'),
                isError: false,
                finalText,
                sessionId: localSessionId,
                tokenUsage: aggregatedUsage,
            } satisfies CliResultEnvelopeEvent);
            const result: LlmRunResult = {
                output: finalText,
                sessionId: localSessionId,
                continuation,
                ...(continuationSnapshot ? {continuationSnapshot} : {}),
                events,
                ...(turnDirective ? {turnDirective} : {}),
            };
            if (aggregatedUsage) {
                result.tokenUsage = aggregatedUsage;
            }
            return result;
        } finally {
            this.releaseAbortIfTracked(abort);
        }
    }
}

function continuationOutcome(
    request: ContinuationRequest,
    continuationId: string | null,
): ContinuationOutcome {
    if (request.kind === 'disabled') return {kind: 'none'};
    if (continuationId === null) {
        throw new Error('Active continuation did not allocate a child handle.');
    }
    return request.kind === 'branch'
        ? {
            kind: 'branched',
            sourceContinuationId: request.sourceContinuationId,
            continuationId,
        }
        : {kind: 'fresh', continuationId};
}

function requireContinuationBinding(
    context: LlmRunContext,
): NonNullable<LlmRunContext['continuationBinding']> {
    if (!context.continuationBinding) {
        throw new Error('Active continuation requires an explicit access binding.');
    }
    return context.continuationBinding;
}

function toContinuationResultSnapshot(
    snapshot: LlmContinuationResultSnapshot,
): LlmContinuationResultSnapshot {
    return LlmContinuationResultSnapshotSchema.parse({
        id: snapshot.id,
        stateDigest: snapshot.stateDigest,
        usage: snapshot.usage,
        expiresAt: snapshot.expiresAt,
        access: {teamId: snapshot.access.teamId},
    });
}
export function isRetryableCodexTransportError(error: unknown): boolean {
    if (error instanceof Error && error.name === 'AbortError') return false;
    const status = isRecord(error) && typeof error.status === 'number' ? error.status : null;
    if (status !== null) return status === 408 || status === 429 || status >= 500;
    return error instanceof TypeError || isLikelyTransientError(error);
}
function toMcpCatalogOverride(context: LlmRunContext): McpSocketHandlerOverride | undefined {
    if (!context.mcpAgentConfig && !context.mcpToolGrants
        && !context.mcpToolDefinitions && !context.mcpWorkflowRun
        && !context.mcpWorkflowName && !context.mcpIntegrationCredentials
        && !context.mcpBoundIntegrationCredentials
        && !context.mcpRuntimeToolBudget) return undefined;
    return {
        ...(context.mcpAgentConfig ? {agentConfig: context.mcpAgentConfig} : {}),
        ...(context.mcpToolGrants ? {toolGrants: context.mcpToolGrants} : {}),
        ...(context.mcpToolDefinitions
            ? {toolDefinitions: context.mcpToolDefinitions}
            : {}),
        ...(context.mcpWorkflowRun ? {workflowRun: context.mcpWorkflowRun} : {}),
        ...(context.mcpWorkflowName ? {workflowName: context.mcpWorkflowName} : {}),
        ...(context.mcpIntegrationCredentials ? {integrationCredentials: context.mcpIntegrationCredentials} : {}),
        ...(context.mcpBoundIntegrationCredentials
            ? {boundIntegrationCredentials: context.mcpBoundIntegrationCredentials}
            : {}),
        ...(context.mcpRuntimeToolBudget
            ? {runtimeToolBudget: context.mcpRuntimeToolBudget}
            : {}),
    };
}
function recordEvent(events: LlmExecutionEvent[], context: LlmRunContext, event: LlmExecutionEvent): void {
    const redactedEvent = redactContinuationEvent(event);
    events.push(redactedEvent);
    context.onEvent?.(redactedEvent);
}
function redactContinuationEvent(event: LlmExecutionEvent): LlmExecutionEvent {
    if (event.kind === 'session_started') {
        return {...event, sessionId: '[redacted]'};
    }
    if (event.kind === 'result_envelope' && event.sessionId !== null) {
        return {...event, sessionId: '[redacted]'};
    }
    return event;
}
function toApiFunctionSpecs(tools: Awaited<ReturnType<McpToolCatalogService['getToolSpecsForOpenAI']>>): ApiFunctionSpec[] {
    return tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
    }));
}

function ensureJsonObjectWireInput(
    input: OpenAiResponsesRequest['input'],
): OpenAiResponsesRequest['input'] {
    if (typeof input === 'string') return /\bjson\b/iu.test(input) ? input : `${input}\n\nRespond in JSON.`;
    return [...input, {type: 'message', role: 'user', content: [{type: 'input_text', text: 'Respond in JSON.'}]}];
}

function ensureJsonObjectResponseHint(messages: readonly ApiChatMessage[]): ApiChatMessage[] {
    if (messages.some((message) =>
        'content' in message
        && typeof message.content === 'string'
        && /\bjson\b/i.test(message.content)
    )) {
        return [...messages];
    }
    const next = [...messages];
    for (let index = next.length - 1; index >= 0; index -= 1) {
        const message = next[index];
        if (message.role !== 'user' || typeof message.content !== 'string') continue;
        next[index] = {
            ...message,
            content: `${message.content}\n\nRespond in JSON.`,
        };
        return next;
    }
    return [...messages, {role: 'user', content: 'Respond in JSON.'}];
}

function promptCacheKey(compiledInstructions: string): string {
    return createHash('sha256')
        .update(compiledInstructions, 'utf8')
        .digest('hex');
}

export function isOpenAiStrictResponseSchemaSupported(schema: Record<string, unknown>): boolean {
    const budget: OpenAiStrictSchemaBudget = {
        objectProperties: 0,
        stringCharacters: 0,
        enumValues: 0,
    };
    return schema.type === 'object'
        && !('anyOf' in schema)
        && isOpenAiStrictSchemaNodeSupported(schema, schema, true, new Set(), 0, budget);
}

export function isOpenAiStrictToolSchemaSupported(schema: object): boolean {
    return isRecord(schema) && isOpenAiStrictResponseSchemaSupported(schema);
}

function isOpenAiStrictSchemaNodeSupported(
    schema: Record<string, unknown>,
    rootSchema: Record<string, unknown>,
    root: boolean = false,
    ancestors: ReadonlySet<object> = new Set(),
    objectNestingDepth: number = 0,
    budget: OpenAiStrictSchemaBudget = {
        objectProperties: 0,
        stringCharacters: 0,
        enumValues: 0,
    },
): boolean {
    if (ancestors.has(schema)) return false;
    const nestedAncestors = new Set(ancestors).add(schema);
    if (Object.keys(schema).some((keyword) => !OPENAI_STRICT_SCHEMA_KEYWORDS.has(keyword))) {
        return false;
    }
    if (!root && ('$id' in schema || '$schema' in schema)) return false;
    if (
        ('$id' in schema && typeof schema.$id !== 'string')
        || ('$schema' in schema && typeof schema.$schema !== 'string')
    ) {
        return false;
    }
    if ('$ref' in schema) {
        if (!isSupportedOpenAiLocalRef(schema.$ref, rootSchema)) return false;
        if (
            Object.keys(schema).some(
                (keyword) => keyword !== '$ref'
                    && !OPENAI_STRICT_SCHEMA_ANNOTATION_KEYWORDS.has(keyword),
            )
        ) {
            return false;
        }
    }
    if (!isOpenAiStrictSchemaTypeSupported(schema.type)) return false;
    const nestedObjectDepth = schemaTypeIncludes(schema.type, 'object')
        ? objectNestingDepth + 1
        : objectNestingDepth;
    if (nestedObjectDepth > OPENAI_STRICT_MAX_OBJECT_NESTING_DEPTH) return false;
    if (!consumeOpenAiStrictSchemaBudget(schema, budget)) return false;
    if (
        schema.type === undefined
        && !('$ref' in schema)
        && !('anyOf' in schema)
    ) {
        return false;
    }
    if ('enum' in schema && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
        return false;
    }
    if (
        ('required' in schema || 'additionalProperties' in schema)
        && !schemaTypeIncludes(schema.type, 'object')
    ) {
        return false;
    }
    if (
        'format' in schema
        && (
            !schemaTypeIncludes(schema.type, 'string')
            || typeof schema.format !== 'string'
            || !OPENAI_STRICT_STRING_FORMATS.has(schema.format)
        )
    ) {
        return false;
    }
    if ('pattern' in schema && (!schemaTypeIncludes(schema.type, 'string') || typeof schema.pattern !== 'string')) {
        return false;
    }
    if (!areOpenAiNumericConstraintsSupported(schema)) return false;
    if (!areOpenAiArrayConstraintsSupported(schema)) return false;
    const properties = schema.properties;
    if (properties !== undefined) {
        if (!schemaTypeIncludes(schema.type, 'object') || !isRecord(properties)) return false;
        if (!allSchemaMapEntriesSupported(
            properties,
            rootSchema,
            nestedAncestors,
            nestedObjectDepth,
            budget,
        )) return false;
    }
    if (schemaTypeIncludes(schema.type, 'object')) {
        if (!isRecord(properties) || schema.additionalProperties !== false) return false;
        if (!Array.isArray(schema.required) || !schema.required.every((name) => typeof name === 'string')) {
            return false;
        }
        const required = new Set(schema.required);
        if (required.size !== schema.required.length || required.size !== Object.keys(properties).length) return false;
        if (!Object.keys(properties).every((name) => required.has(name))) return false;
    }
    if (schemaTypeIncludes(schema.type, 'array')) {
        if (
            !isRecord(schema.items)
            || !isOpenAiStrictSchemaNodeSupported(
                schema.items,
                rootSchema,
                false,
                nestedAncestors,
                nestedObjectDepth,
                budget,
            )
        ) {
            return false;
        }
    } else if ('items' in schema) {
        return false;
    }
    if ('anyOf' in schema) {
        if (
            !Array.isArray(schema.anyOf)
            || schema.anyOf.length === 0
            || !schema.anyOf.every(
                (entry) => isRecord(entry)
                    && isOpenAiStrictSchemaNodeSupported(
                        entry,
                        rootSchema,
                        false,
                        nestedAncestors,
                        nestedObjectDepth,
                        budget,
                    ),
            )
        ) {
            return false;
        }
    }
    for (const definitionsKey of ['$defs', 'definitions'] as const) {
        const definitions = schema[definitionsKey];
        if (
            definitions !== undefined
            && (
                !isRecord(definitions)
                || !allSchemaMapEntriesSupported(
                    definitions,
                    rootSchema,
                    nestedAncestors,
                    nestedObjectDepth,
                    budget,
                )
            )
        ) {
            return false;
        }
    }
    return true;
}

function isOpenAiStrictSchemaTypeSupported(type: unknown): boolean {
    if (type === undefined) return true;
    if (typeof type === 'string') return OPENAI_STRICT_SCHEMA_TYPES.has(type);
    if (
        !Array.isArray(type)
        || type.length !== 2
        || !type.every((entry) => typeof entry === 'string' && OPENAI_STRICT_SCHEMA_TYPES.has(entry))
    ) {
        return false;
    }
    const types = new Set(type);
    return types.size === 2 && types.has('null');
}

function schemaTypeIncludes(type: unknown, expected: string): boolean {
    return type === expected || Array.isArray(type) && type.includes(expected);
}

function allSchemaMapEntriesSupported(
    entries: Record<string, unknown>,
    rootSchema: Record<string, unknown>,
    ancestors: ReadonlySet<object>,
    objectNestingDepth: number,
    budget: OpenAiStrictSchemaBudget,
): boolean {
    return Object.values(entries).every(
        (entry) => isRecord(entry)
            && isOpenAiStrictSchemaNodeSupported(
                entry,
                rootSchema,
                false,
                ancestors,
                objectNestingDepth,
                budget,
            ),
    );
}

function consumeOpenAiStrictSchemaBudget(
    schema: Record<string, unknown>,
    budget: OpenAiStrictSchemaBudget,
): boolean {
    const propertyNames = isRecord(schema.properties)
        ? Object.keys(schema.properties)
        : [];
    budget.objectProperties += propertyNames.length;
    budget.stringCharacters += totalStringCharacters(propertyNames);

    for (const definitionsKey of ['$defs', 'definitions'] as const) {
        const definitions = schema[definitionsKey];
        if (isRecord(definitions)) {
            budget.stringCharacters += totalStringCharacters(Object.keys(definitions));
        }
    }

    if (Array.isArray(schema.enum)) {
        budget.enumValues += schema.enum.length;
        const enumStringCharacters = totalStringCharacters(
            schema.enum.filter((value): value is string => typeof value === 'string'),
        );
        budget.stringCharacters += enumStringCharacters;
        if (
            schema.enum.length > OPENAI_STRICT_LARGE_ENUM_THRESHOLD
            && enumStringCharacters > OPENAI_STRICT_MAX_LARGE_ENUM_STRING_CHARACTERS
        ) {
            return false;
        }
    }
    if (typeof schema.const === 'string') {
        budget.stringCharacters += schema.const.length;
    }

    return budget.objectProperties <= OPENAI_STRICT_MAX_OBJECT_PROPERTIES
        && budget.stringCharacters <= OPENAI_STRICT_MAX_TOTAL_STRING_CHARACTERS
        && budget.enumValues <= OPENAI_STRICT_MAX_ENUM_VALUES;
}

function totalStringCharacters(values: readonly string[]): number {
    return values.reduce((total, value) => total + value.length, 0);
}

function areOpenAiNumericConstraintsSupported(schema: Record<string, unknown>): boolean {
    for (const keyword of [
        'exclusiveMaximum',
        'exclusiveMinimum',
        'maximum',
        'minimum',
        'multipleOf',
    ] as const) {
        if (!(keyword in schema)) continue;
        if (!schemaTypeIncludes(schema.type, 'number') && !schemaTypeIncludes(schema.type, 'integer')) {
            return false;
        }
        const value = schema[keyword];
        if (typeof value !== 'number' || !Number.isFinite(value)) return false;
        if (keyword === 'multipleOf' && value <= 0) return false;
    }
    return true;
}

function areOpenAiArrayConstraintsSupported(schema: Record<string, unknown>): boolean {
    for (const keyword of ['minItems', 'maxItems'] as const) {
        if (!(keyword in schema)) continue;
        const value = schema[keyword];
        if (
            !schemaTypeIncludes(schema.type, 'array')
            || typeof value !== 'number'
            || !Number.isInteger(value)
            || value < 0
        ) {
            return false;
        }
    }
    return !(
        typeof schema.minItems === 'number'
        && typeof schema.maxItems === 'number'
        && schema.minItems > schema.maxItems
    );
}

function isSupportedOpenAiLocalRef(
    value: unknown,
    rootSchema: Record<string, unknown>,
): boolean {
    if (value === '#') return true;
    if (typeof value !== 'string' || !value.startsWith('#/')) return false;
    const segments = parseLocalJsonPointer(value);
    if (
        !segments
        || segments.length < 2
        || segments[0] !== '$defs' && segments[0] !== 'definitions'
    ) {
        return false;
    }
    let current: unknown = rootSchema;
    for (const segment of segments) {
        if (Array.isArray(current)) {
            if (!/^(0|[1-9]\d*)$/u.test(segment)) return false;
            current = current[Number(segment)];
        } else if (isRecord(current)) {
            if (!Object.prototype.hasOwnProperty.call(current, segment)) return false;
            current = current[segment];
        } else {
            return false;
        }
    }
    return isRecord(current);
}

function parseLocalJsonPointer(value: string): string[] | null {
    try {
        return value.slice(2).split('/').map((encoded) => {
            const segment = decodeURIComponent(encoded);
            if (/~(?:[^01]|$)/u.test(segment)) {
                throw new TypeError('Invalid JSON Pointer escape.');
            }
            return segment.replace(/~1/gu, '/').replace(/~0/gu, '~');
        });
    } catch {
        return null;
    }
}

function minDefined(left: number | undefined, right: number | undefined): number | undefined {
    if (left === undefined) return right;
    if (right === undefined) return left;
    return Math.min(left, right);
}
