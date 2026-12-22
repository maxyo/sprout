import {forwardRef, Inject, Injectable, Optional} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {Dispatcher} from 'undici';
import {z} from 'zod';
import {AppConfig} from '../../../../../platform/config/app.config';
import {getRetryPolicy} from '../../../../../platform/config/config.helpers';
import type {RunTokenUsage} from '../../../../../shared/contracts/app.types';
import {getResponseSchemaJson} from '../../../../../shared/schemas/response-schema';
import {createProxyDispatcher} from '../../../../../shared/utils/http-proxy';
import {abortableSleep} from '../../../../../shared/utils/sleep.util';
import {isRecord} from '../../../../../shared/utils/unknown.utils';
import {isLikelyTransientError, withRetry} from '../../../../../shared/utils/retry.utils';
import {McpToolCatalogService} from '../../../../mcp/server/mcp-tool-catalog.service';
import type {McpSocketHandlerOverride} from '../../../../mcp/server/mcp-server.service';
import {
    ToolActionOccurrenceTracker,
    ToolResultReplayFence,
} from '../../../../mcp/server/tool-action-occurrence';
import type {ToolDispatchResult} from '../../../../mcp/server/mcp-tool-dispatch';
import {
    LlmRawTraceCaptureError,
    serializeLlmRawTraceError,
    toLlmRawTraceJsonValue,
    type ContinuationOutcome,
    type ContinuationRequest,
    type LlmRunContext,
    type LlmRunResult,
} from '../../contracts/executor.types';
import {throwIfAborted} from '../../contracts/executor.errors';
import {
    ContinuationCoordinator,
    ContinuationSourceUnavailableError,
} from '../../continuations/continuation-coordinator';
import {ContinuationOutcomeUncertainError} from '../../continuations/continuation.errors';
import {buildRuntimeContinuationAccess} from '../../continuations/continuation-access';
import {
    AnthropicWorkflowLlmParametersSchema,
    assertWorkflowLlmParametersSupport,
} from '../../contracts/workflow-llm-decision';
import {resolveLlmInstructionBundle} from '../../internal/llm-instructions';
import {
    LlmContinuationStore,
} from '../../sessions/llm-continuation.store';
import {
    LlmContinuationResultSnapshotSchema,
    type AnthropicMessageHistoryItem,
    type LlmContinuationResultSnapshot,
} from '../../sessions/llm-continuation.types';
import type {
    CliAgentMessageEvent,
    CliResultEnvelopeEvent,
    CliSessionStartedEvent,
    CliToolCallStartedEvent,
    CliToolResultEvent,
    CliTurnCompletedEvent,
    CliTurnStartedEvent,
    LlmExecutionEvent,
} from '../cli/stream-events';
import {resolveResponseSchemaType} from '../runtime/helpers';
import {
    SCHEMA_RETRY_LIMIT,
    normalizeCustomResponseText,
    normalizeEnvelopeText,
    toMcpToolContext,
} from './api-executor.helpers';
import {
    BaseApiExecutorService,
    buildBareEvent,
    mergeTokenUsage,
} from './base.executor';
import {expectAnthropicApiKey} from './credentials';
import {LlmApiProviderError} from './ax-shared';
import {
    buildCompactedContextBlock,
    CONTEXT_COMPACTION_INSTRUCTIONS,
    CONTEXT_COMPACTION_REQUEST,
    ContextCompactionError,
    contextCompactionError,
    estimatePendingInputTokens,
    parseContextCompact,
    resolveModelContextWindow,
    shouldCompactContext,
} from '../../internal/direct-context-compaction';

export const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
export const DEFAULT_ANTHROPIC_MAX_OUTPUT_TOKENS = 8_192;
const ANTHROPIC_API_VERSION = '2023-06-01';
const MAX_ANTHROPIC_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_ANTHROPIC_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_ANTHROPIC_ERROR_BODY_CHARS = 64 * 1024;
const CONTINUATIONS = new ContinuationCoordinator();

const AnthropicTextBlockSchema = z.looseObject({
    type: z.literal('text'),
    text: z.string(),
});
const AnthropicToolUseBlockSchema = z.looseObject({
    type: z.literal('tool_use'),
    id: z.string().min(1).max(512),
    name: z.string().min(1).max(512),
    input: z.record(z.string(), z.unknown()),
});
const AnthropicResponseContentBlockSchema = z.discriminatedUnion('type', [
    AnthropicTextBlockSchema,
    AnthropicToolUseBlockSchema,
]);
const AnthropicMessagesResponseSchema = z.looseObject({
    id: z.string().min(1).max(512),
    type: z.literal('message'),
    role: z.literal('assistant'),
    model: z.string().min(1).max(512),
    content: z.array(AnthropicResponseContentBlockSchema).max(4_096),
    stop_reason: z.string().nullable(),
    usage: z.looseObject({
        input_tokens: z.number().int().nonnegative(),
        output_tokens: z.number().int().nonnegative(),
        cache_creation_input_tokens: z.number().int().nonnegative().optional(),
        cache_read_input_tokens: z.number().int().nonnegative().optional(),
    }),
});

export type AnthropicTextBlock = z.infer<typeof AnthropicTextBlockSchema>;
export type AnthropicToolUseBlock = z.infer<typeof AnthropicToolUseBlockSchema>;
export type AnthropicResponseContentBlock = z.infer<typeof AnthropicResponseContentBlockSchema>;
export type AnthropicToolResultBlock = {
    type: 'tool_result';
    tool_use_id: string;
    content: string;
    is_error?: boolean;
};
export type AnthropicMessage =
    | {
        role: 'user';
        content: Array<AnthropicTextBlock | AnthropicToolResultBlock>;
    }
    | {
        role: 'assistant';
        content: AnthropicResponseContentBlock[];
    };
export type AnthropicSystemTextBlock = {
    type: 'text';
    text: string;
    cache_control: {
        type: 'ephemeral';
    };
};
export type AnthropicMessagesRequest = {
    model: string;
    max_tokens: number;
    messages: AnthropicMessage[];
    system?: string | AnthropicSystemTextBlock[];
    tools?: Array<{
        name: string;
        description: string;
        input_schema: Record<string, unknown>;
    }>;
    temperature?: number;
    top_p?: number;
    top_k?: number;
    stop_sequences?: string[];
};
export type AnthropicMessagesResponse = {
    id: string;
    model: string;
    content: AnthropicResponseContentBlock[];
    stopReason: string | null;
    tokenUsage: RunTokenUsage;
};
export type AnthropicApiOptions = {
    signal: AbortSignal;
};
export interface AnthropicApiClient {
    createMessage(
        request: AnthropicMessagesRequest,
        options: AnthropicApiOptions,
    ): Promise<AnthropicMessagesResponse>;
}
export type AnthropicApiClientParams = {
    accessToken: string;
    apiURL: string;
    timeoutMs: number;
    proxyDispatcher: Dispatcher | undefined;
    fetch?: typeof fetch;
};

export class AnthropicMessagesClient implements AnthropicApiClient {
    private readonly fetcher: typeof fetch;

    constructor(private readonly params: AnthropicApiClientParams) {
        this.fetcher = params.fetch ?? globalThis.fetch.bind(globalThis);
    }

    async createMessage(
        request: AnthropicMessagesRequest,
        options: AnthropicApiOptions,
    ): Promise<AnthropicMessagesResponse> {
        throwIfAborted(options.signal);
        const requestController = new AbortController();
        const onAbort = (): void => {
            requestController.abort(options.signal.reason);
        };
        options.signal.addEventListener('abort', onAbort, {once: true});
        const timeoutError = new Error(
            `Anthropic API request timed out after ${this.params.timeoutMs}ms.`,
        );
        const timeout = setTimeout(() => {
            requestController.abort(timeoutError);
        }, this.params.timeoutMs);
        try {
            const requestBody = JSON.stringify(request);
            if (Buffer.byteLength(requestBody, 'utf8') > MAX_ANTHROPIC_REQUEST_BYTES) {
                throw new Error(
                    `Anthropic API request exceeded ${MAX_ANTHROPIC_REQUEST_BYTES} bytes.`,
                );
            }
            const init: RequestInit & {dispatcher?: Dispatcher} = {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                    'content-type': 'application/json',
                    'anthropic-version': ANTHROPIC_API_VERSION,
                    'x-api-key': this.params.accessToken,
                },
                body: requestBody,
                signal: requestController.signal,
                ...(this.params.proxyDispatcher
                    ? {dispatcher: this.params.proxyDispatcher}
                    : {}),
            };
            let response: Response;
            try {
                response = await this.fetcher(this.params.apiURL, init);
            } catch (error) {
                if (requestController.signal.reason === timeoutError) {
                    throw timeoutError;
                }
                throw error;
            }
            const bodyText = await readResponseTextCapped(
                response,
                MAX_ANTHROPIC_RESPONSE_BYTES,
            );
            const body = parseJsonBody(bodyText, response);
            if (!response.ok) {
                throw anthropicHttpError(response, body);
            }
            const parsed = AnthropicMessagesResponseSchema.safeParse(body);
            if (!parsed.success) {
                throw new LlmApiProviderError(
                    `Anthropic API returned an invalid Messages response: ${parsed.error.message}`,
                    {
                        url: response.url || this.params.apiURL,
                        status: response.status,
                        statusText: response.statusText || null,
                        responseBody: null,
                        providerErrorId: response.headers.get('request-id'),
                        originalError: parsed.error,
                    },
                );
            }
            return {
                id: parsed.data.id,
                model: parsed.data.model,
                content: parsed.data.content,
                stopReason: parsed.data.stop_reason,
                tokenUsage: toAnthropicTokenUsage(parsed.data.usage),
            };
        } finally {
            clearTimeout(timeout);
            options.signal.removeEventListener('abort', onAbort);
        }
    }
}

export type AnthropicApiClientFactory = (
    params: AnthropicApiClientParams,
) => AnthropicApiClient;
const defaultClientFactory: AnthropicApiClientFactory = (params) =>
    new AnthropicMessagesClient(params);

@Injectable()
export class AnthropicApiExecutorService extends BaseApiExecutorService {
    private readonly clientFactory: AnthropicApiClientFactory;

    constructor(
        @Inject(forwardRef(() => McpToolCatalogService))
        private readonly catalog: McpToolCatalogService,
        private readonly sessions: LlmContinuationStore,
        private readonly config: AppConfig,
        @Optional() clientFactory?: AnthropicApiClientFactory,
    ) {
        super('AnthropicApi');
        this.clientFactory = clientFactory ?? defaultClientFactory;
    }

    protected async invoke(
        prompt: string,
        context: LlmRunContext,
    ): Promise<LlmRunResult> {
        throwIfAborted(context.signal);
        const accessToken = context.accessToken?.trim();
        expectAnthropicApiKey(accessToken);
        const model = context.model?.trim();
        if (!model) {
            throw new Error('AnthropicApiExecutor requires model after routing');
        }
        assertWorkflowLlmParametersSupport({
            provider: 'anthropic',
            reasoningEffort: context.reasoningEffort ?? null,
            parameters: context.llmParameters ?? null,
            mode: 'direct',
        });
        const workflowParameters = AnthropicWorkflowLlmParametersSchema.parse(
            context.llmParameters ?? {},
        );
        const client = this.clientFactory({
            accessToken,
            apiURL: ANTHROPIC_MESSAGES_URL,
            timeoutMs: this.config.llmApiTimeoutMs,
            proxyDispatcher: createProxyDispatcher(this.config.proxyUrl),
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
                provider: 'claude',
                model,
                mode: 'direct',
                continuationBinding,
                principalUserId: context.userId,
                credentialOwnerUserId: context.llmCredentialOwnerUserId,
                teamId: context.teamId,
                credentialSource: context.llmCredentialSource,
            });
        let restoredMessages: AnthropicMessage[] = [];
        let restoredLastInputTokens: number | null = null;
        let restoredLastOutputTokens: number | null = null;
        if (sourceContinuationId !== null) {
            if (continuationAccess === null || continuationBinding === null) {
                throw new Error('Branch continuation access was not initialized.');
            }
            const restored = await this.sessions.load({
                id: sourceContinuationId,
                usage: continuationBinding.usage,
                access: continuationAccess,
                stateKind: 'anthropic_messages',
                ...(continuationBinding.usage === 'interactive'
                    ? {
                        agentName: context.agent,
                        scopeId: context.scopeId ?? null,
                    }
                    : {}),
            });
            if (restored === null) {
                throw new ContinuationSourceUnavailableError(
                    'Anthropic continuation state is unavailable.',
                    sourceContinuationId,
                );
            }
            restoredMessages = parseStoredAnthropicMessages(
                restored.state.messages,
            );
            restoredLastInputTokens = restored.state.lastInputTokens ?? null;
            restoredLastOutputTokens = restored.state.lastOutputTokens ?? null;
        }
        throwIfAborted(context.signal);
        const sessionId = continuationRequest.kind === 'disabled'
            ? null
            : this.sessions.allocateId();
        if (sessionId !== null) {
            recordEvent(events, context, {
                kind: 'session_started',
                ...buildBareEvent('claude', {model}),
                sessionId,
            } satisfies CliSessionStartedEvent);
        }

        const schemaType = resolveResponseSchemaType(context);
        const instructionBundle = resolveLlmInstructionBundle({
            systemPrompt: context.systemPrompt,
            responseContract: context.responseContract,
            responseSchema: context.responseSchema,
            responseSchemaType: schemaType,
        });
        const hasExplicitResponseContract =
            instructionBundle.responseContractSource === 'explicit';
        const schema = context.responseSchema ?? (!hasExplicitResponseContract
            ? JSON.parse(getResponseSchemaJson(schemaType)) as Record<string, unknown>
            : undefined);
        const system = buildAnthropicSystemInstructions(
            instructionBundle.compiledInstructions,
            instructionBundle.responseContractSource === 'generated-schema'
                ? undefined
                : schema,
        );
        const mcpContext = toMcpToolContext(context);
        const mcpOverride = toMcpCatalogOverride(context);
        const tools = await this.catalog.getToolSpecsForAnthropic(
            context.agent,
            mcpContext,
            mcpOverride,
        );
        throwIfAborted(context.signal);

        const firstUserMessage: AnthropicMessage = {
            role: 'user',
            content: [{type: 'text', text: prompt}],
        };
        let messages = [...restoredMessages, firstUserMessage];
        let persistenceMessages = [...messages];
        let aggregatedUsage: RunTokenUsage | null = null;
        let finalText: string | null = null;
        let schemaRetryCount = 0;
        let remainingOutputTokens = minDefined(
            context.maxOutputTokens,
            workflowParameters.maxTokens,
        ) ?? DEFAULT_ANTHROPIC_MAX_OUTPUT_TOKENS;
        if (!Number.isInteger(remainingOutputTokens) || remainingOutputTokens <= 0) {
            throw new Error('Anthropic provider output-token cap must be a positive integer.');
        }
        let abort: AbortController | null = null;
        let physicalAttempt = 0;
        let lastContextInputTokens = restoredLastInputTokens;
        let lastContextOutputTokens = restoredLastOutputTokens;
        let pendingInputTokens = estimatePendingInputTokens([firstUserMessage]);
        let hasDispatched = false;
        let awaitingToolFollowup = false;
        let turnDirective: ToolDispatchResult['turnDirective'];
        const contextWindowTokens = resolveModelContextWindow(
            this.config.llmContextCompactionModelContextWindows,
            'claude',
            model,
        );
        const toolOccurrences = new ToolActionOccurrenceTracker();
        const toolReplayFence = new ToolResultReplayFence<{result: ToolDispatchResult; originInvocationId: string}>();
        const effectiveMaxToolIterations = context.apiMaxToolIterations
            ?? this.config.llmApiMaxToolIterations;
        const maxLogicalTurns = effectiveMaxToolIterations
            + SCHEMA_RETRY_LIMIT
            + 1;
        let toolBearingRounds = 0;
        const compactContext = async (): Promise<void> => {
            const compactSourceMessages = [
                ...(hasDispatched ? messages : restoredMessages),
            ];
            const compactAbort = this.trackAbort(context.signal);
            const invokeCompactProvider = async (
                compactRequest: AnthropicMessagesRequest,
                compactRequestTokenUpperBound: number,
                compactOutputTokens: number,
            ): Promise<AnthropicMessagesResponse> => withRetry(
                async () => {
                    let providerBudgetAttemptId: string | null = null;
                    try {
                        if (context.providerBudget) {
                            const reservation = await context.providerBudget.reserve({
                                provider: context.provider ?? 'claude',
                                model,
                                reasoningEffort: null,
                                mode: context.mode,
                                maxInputTokens: compactRequestTokenUpperBound,
                                maxOutputTokens: compactOutputTokens,
                                retry: physicalAttempt,
                            });
                            providerBudgetAttemptId = reservation.attemptId;
                        }
                        if (compactAbort.signal.aborted && providerBudgetAttemptId) {
                            await context.providerBudget?.release(providerBudgetAttemptId);
                            providerBudgetAttemptId = null;
                            throwIfAborted(compactAbort.signal);
                        }
                        physicalAttempt += 1;
                        const attempt = physicalAttempt;
                        const exchangeId = randomUUID();
                        const traceSessionId = sessionId ?? sourceContinuationId;
                        try {
                            await context.rawTraceRecorder?.({
                                exchangeId,
                                kind: 'provider_request',
                                sessionId: traceSessionId,
                                provider: context.provider ?? 'claude',
                                model,
                                runtime: 'api',
                                payload: toLlmRawTraceJsonValue({
                                    physicalAttempt: attempt,
                                    phase: 'context_compaction',
                                    request: compactRequest,
                                }),
                            });
                        } catch (error) {
                            throw new LlmRawTraceCaptureError('request', error);
                        }
                        let result: AnthropicMessagesResponse;
                        try {
                            result = await client.createMessage(
                                compactRequest,
                                {signal: compactAbort.signal},
                            );
                        } catch (error) {
                            try {
                                await context.rawTraceRecorder?.({
                                    exchangeId,
                                    kind: 'provider_error',
                                    sessionId: traceSessionId,
                                    provider: context.provider ?? 'claude',
                                    model,
                                    runtime: 'api',
                                    payload: toLlmRawTraceJsonValue({
                                        physicalAttempt: attempt,
                                        phase: 'context_compaction',
                                        error: serializeLlmRawTraceError(error),
                                    }),
                                });
                            } catch (captureError) {
                                this.logger.warn(
                                    'Failed to persist Anthropic compact provider error '
                                    + `trace: ${String(captureError)}`,
                                );
                            }
                            throw error;
                        }
                        try {
                            await context.rawTraceRecorder?.({
                                exchangeId,
                                kind: 'provider_response',
                                sessionId: traceSessionId,
                                provider: context.provider ?? 'claude',
                                model,
                                runtime: 'api',
                                payload: toLlmRawTraceJsonValue({
                                    physicalAttempt: attempt,
                                    phase: 'context_compaction',
                                    response: result,
                                }),
                            });
                        } catch (error) {
                            throw new LlmRawTraceCaptureError('response', error);
                        }
                        assertCompleteUsage(result.tokenUsage);
                        if (providerBudgetAttemptId && context.providerBudget) {
                            await context.providerBudget.settle(
                                providerBudgetAttemptId,
                                result.tokenUsage,
                            );
                            providerBudgetAttemptId = null;
                        }
                        return result;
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
                        throw error;
                    }
                },
                {
                    ...getRetryPolicy(this.config),
                    shouldRetry: (error) =>
                        !(error instanceof LlmRawTraceCaptureError)
                        && isRetryableAnthropicTransportError(error),
                    minimumDelayMs: readProviderRetryAfterMs,
                    sleep: async (delayMs) => {
                        const {aborted} = await abortableSleep(
                            delayMs,
                            compactAbort.signal,
                        );
                        if (aborted) throwIfAborted(compactAbort.signal);
                    },
                    onRetry: ({attempt, maxAttempts, delayMs, error}) => {
                        const status = error instanceof LlmApiProviderError
                            ? error.status
                            : null;
                        this.logger.warn(
                            `Anthropic compact request attempt ${attempt}/${maxAttempts} failed`
                            + `${status === null ? '' : ` with HTTP ${status}`}; `
                            + `retrying in ${delayMs}ms.`,
                        );
                    },
                },
            );
            try {
                for (let semanticAttempt = 0; semanticAttempt < 2; semanticAttempt += 1) {
                    const compactOutputTokens = Math.min(
                        remainingOutputTokens,
                        this.config.llmContextCompactionMaxOutputTokens,
                    );
                    if (compactOutputTokens <= 0) {
                        throw new Error('The shared output-token budget is exhausted.');
                    }
                    const compactRequest: AnthropicMessagesRequest = {
                        model,
                        max_tokens: compactOutputTokens,
                        system: CONTEXT_COMPACTION_INSTRUCTIONS,
                        messages: [
                            ...compactSourceMessages,
                            {
                                role: 'user',
                                content: [{
                                    type: 'text',
                                    text: CONTEXT_COMPACTION_REQUEST,
                                }],
                            },
                        ],
                    };
                    const compactRequestTokenUpperBound = Buffer.byteLength(
                        JSON.stringify(compactRequest),
                        'utf8',
                    );
                    if (compactRequestTokenUpperBound > MAX_ANTHROPIC_REQUEST_BYTES) {
                        throw new Error(
                            `Anthropic compact request exceeded `
                            + `${MAX_ANTHROPIC_REQUEST_BYTES} bytes.`,
                        );
                    }
                    recordEvent(events, context, {
                        kind: 'turn_started',
                        ...buildBareEvent('claude', {
                            model,
                            phase: 'context_compaction',
                        }),
                    } satisfies CliTurnStartedEvent);
                    const response = await invokeCompactProvider(
                        compactRequest,
                        compactRequestTokenUpperBound,
                        compactOutputTokens,
                    );
                    aggregatedUsage = mergeTokenUsage(
                        aggregatedUsage,
                        response.tokenUsage,
                    );
                    const outputTokens = response.tokenUsage.outputTokens;
                    if (
                        outputTokens === null
                        || outputTokens > remainingOutputTokens
                    ) {
                        throw new Error(
                            'Compact response returned invalid output-token telemetry.',
                        );
                    }
                    remainingOutputTokens -= outputTokens;
                    recordEvent(events, context, {
                        kind: 'turn_completed',
                        ...buildBareEvent('claude', {
                            model,
                            phase: 'context_compaction',
                        }),
                        tokenUsage: response.tokenUsage,
                    } satisfies CliTurnCompletedEvent);
                    const text = response.content
                        .filter((block): block is AnthropicTextBlock => block.type === 'text')
                        .map((block) => block.text)
                        .join('\n');
                    let compact;
                    try {
                        compact = parseContextCompact(text);
                    } catch (error) {
                        if (
                            !(error instanceof ContextCompactionError)
                            || semanticAttempt === 1
                        ) {
                            throw error;
                        }
                        continue;
                    }
                    const seed: AnthropicMessage = {
                        role: 'user',
                        content: [{
                            type: 'text',
                            text: buildCompactedContextBlock(
                                compact,
                                hasDispatched,
                            ),
                        }],
                    };
                    messages = awaitingToolFollowup
                        ? [seed]
                        : [seed, firstUserMessage];
                    persistenceMessages = [...messages];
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
            for (
                let iteration = 0;
                iteration < maxLogicalTurns;
                iteration += 1
            ) {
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
                    ...buildBareEvent('claude', {model}),
                } satisfies CliTurnStartedEvent);
                const toolCallsAllowed = toolBearingRounds
                    < effectiveMaxToolIterations;
                const request: AnthropicMessagesRequest = {
                    model,
                    max_tokens: remainingOutputTokens,
                    messages,
                    ...(system ? {system} : {}),
                    ...(toolCallsAllowed && tools.length > 0 ? {tools} : {}),
                    ...(workflowParameters.temperature !== undefined
                        ? {temperature: workflowParameters.temperature}
                        : {}),
                    ...(workflowParameters.topP !== undefined
                        ? {top_p: workflowParameters.topP}
                        : {}),
                    ...(workflowParameters.topK !== undefined
                        ? {top_k: workflowParameters.topK}
                        : {}),
                    ...(workflowParameters.stopSequences !== undefined
                        ? {stop_sequences: workflowParameters.stopSequences}
                        : {}),
                };
                const requestTokenUpperBound = Buffer.byteLength(
                    JSON.stringify(request),
                    'utf8',
                );
                if (requestTokenUpperBound > MAX_ANTHROPIC_REQUEST_BYTES) {
                    throw new Error(
                        `Anthropic API request exceeded `
                        + `${MAX_ANTHROPIC_REQUEST_BYTES} bytes.`,
                    );
                }
                const retryPolicy = getRetryPolicy(this.config);
                const response = await withRetry(
                    async () => {
                        let providerBudgetAttemptId: string | null = null;
                        try {
                            if (context.providerBudget) {
                                const reservation = await context.providerBudget.reserve({
                                    provider: context.provider ?? 'claude',
                                    model,
                                    reasoningEffort: null,
                                    mode: context.mode,
                                    maxInputTokens: requestTokenUpperBound,
                                    maxOutputTokens: remainingOutputTokens,
                                    retry: physicalAttempt,
                                });
                                providerBudgetAttemptId = reservation.attemptId;
                            }
                            if (signal.aborted && providerBudgetAttemptId) {
                                await context.providerBudget?.release(
                                    providerBudgetAttemptId,
                                );
                                providerBudgetAttemptId = null;
                                throwIfAborted(signal);
                            }
                            physicalAttempt += 1;
                            const attempt = physicalAttempt;
                            const exchangeId = randomUUID();
                            const traceSessionId = sessionId ?? sourceContinuationId;
                            try {
                                await context.rawTraceRecorder?.({
                                    exchangeId,
                                    kind: 'provider_request',
                                    sessionId: traceSessionId,
                                    provider: context.provider ?? 'claude',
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
                            let result: AnthropicMessagesResponse;
                            try {
                                await context.onMemoryContextDelivery?.();
                                result = await client.createMessage(request, {signal});
                            } catch (error) {
                                try {
                                    await context.rawTraceRecorder?.({
                                        exchangeId,
                                        kind: 'provider_error',
                                        sessionId: traceSessionId,
                                        provider: context.provider ?? 'claude',
                                        model,
                                        runtime: 'api',
                                        payload: toLlmRawTraceJsonValue({
                                            physicalAttempt: attempt,
                                            error: serializeLlmRawTraceError(error),
                                        }),
                                    });
                                } catch (captureError) {
                                    this.logger.warn(
                                        `Failed to persist Anthropic provider error trace: ${String(captureError)}`,
                                    );
                                }
                                throw error;
                            }
                            try {
                                await context.rawTraceRecorder?.({
                                    exchangeId,
                                    kind: 'provider_response',
                                    sessionId: traceSessionId,
                                    provider: context.provider ?? 'claude',
                                    model,
                                    runtime: 'api',
                                    payload: toLlmRawTraceJsonValue({
                                        physicalAttempt: attempt,
                                        response: result,
                                    }),
                                });
                            } catch (error) {
                                throw new LlmRawTraceCaptureError('response', error);
                            }
                            assertCompleteUsage(result.tokenUsage);
                            if (providerBudgetAttemptId && context.providerBudget) {
                                await context.providerBudget.settle(
                                    providerBudgetAttemptId,
                                    result.tokenUsage,
                                );
                                providerBudgetAttemptId = null;
                            }
                            return result;
                        } catch (error) {
                            if (providerBudgetAttemptId) {
                                if (
                                    error instanceof LlmRawTraceCaptureError
                                    && error.phase === 'request'
                                ) {
                                    await context.providerBudget?.release(providerBudgetAttemptId);
                                } else {
                                    await context.providerBudget?.chargeUnknown(
                                        providerBudgetAttemptId,
                                    );
                                }
                            }
                            throw error;
                        }
                    },
                    {
                        ...retryPolicy,
                        shouldRetry: (error) =>
                            !(error instanceof LlmRawTraceCaptureError)
                            && isRetryableAnthropicTransportError(error),
                        minimumDelayMs: readProviderRetryAfterMs,
                        sleep: async (delayMs) => {
                            const {aborted} = await abortableSleep(delayMs, signal);
                            if (aborted) throwIfAborted(signal);
                        },
                        onRetry: ({attempt, maxAttempts, delayMs, error}) => {
                            const status = error instanceof LlmApiProviderError
                                ? error.status
                                : null;
                            this.logger.warn(
                                `Anthropic request attempt ${attempt}/${maxAttempts} failed`
                                + `${status === null ? '' : ` with HTTP ${status}`}; `
                                + `retrying in ${delayMs}ms.`,
                            );
                        },
                    },
                );
                this.releaseAbort(abort);
                abort = null;
                throwIfAborted(context.signal);

                aggregatedUsage = mergeTokenUsage(
                    aggregatedUsage,
                    response.tokenUsage,
                );
                lastContextInputTokens = response.tokenUsage.inputTokens;
                lastContextOutputTokens = response.tokenUsage.outputTokens;
                pendingInputTokens = lastContextOutputTokens ?? 0;
                hasDispatched = true;
                const outputTokens = response.tokenUsage.outputTokens as number;
                if (outputTokens > remainingOutputTokens) {
                    throw new Error(
                        `Anthropic response exceeded the provider-side output token cap `
                        + `(${outputTokens} > ${remainingOutputTokens}).`,
                    );
                }
                remainingOutputTokens -= outputTokens;
                const assistantMessage: AnthropicMessage = {
                    role: 'assistant',
                    content: response.content,
                };
                messages = [...messages, assistantMessage];
                persistenceMessages = [...persistenceMessages, assistantMessage];
                const text = response.content
                    .filter((block): block is AnthropicTextBlock =>
                        block.type === 'text')
                    .map((block) => block.text)
                    .filter((part) => part.length > 0)
                    .join('\n');
                if (text) {
                    recordEvent(events, context, {
                        kind: 'agent_message',
                        ...buildBareEvent('claude', {
                            model,
                            providerModel: response.model,
                        }),
                        text,
                    } satisfies CliAgentMessageEvent);
                }
                recordEvent(events, context, {
                    kind: 'turn_completed',
                    ...buildBareEvent('claude', {
                        model,
                        providerModel: response.model,
                    }),
                    tokenUsage: response.tokenUsage,
                } satisfies CliTurnCompletedEvent);

                const toolUses = response.content.filter(
                    (block): block is AnthropicToolUseBlock =>
                        block.type === 'tool_use',
                );
                if (toolUses.length > 0 && !toolCallsAllowed) {
                    throw new Error(
                        'Anthropic returned tool calls after tools were disabled '
                        + 'for finalization.',
                    );
                }
                if (toolUses.length === 0) {
                    awaitingToolFollowup = false;
                    const normalized = context.responseSchema
                        ? normalizeCustomResponseText(text, schema)
                        : hasExplicitResponseContract
                            ? normalizeCustomResponseText(text, undefined)
                            : normalizeEnvelopeText(schemaType, text);
                    if (normalized.error === null) {
                        finalText = normalized.text ?? text;
                        break;
                    }
                    if (schemaRetryCount >= SCHEMA_RETRY_LIMIT) {
                        if (!context.responseSchema && !hasExplicitResponseContract) {
                            finalText = JSON.stringify({
                                result: 'The assistant could not produce a valid response. Please try again.',
                                suggestedPrompts: null,
                                threadTitle: null,
                            });
                            break;
                        }
                        throw new Error(
                            `Anthropic response did not match schema after `
                            + `${schemaRetryCount} retries: ${normalized.error}`,
                        );
                    }
                    schemaRetryCount += 1;
                    if (remainingOutputTokens === 0) {
                        throw new Error(
                            'Anthropic response exhausted the provider-side output token '
                            + 'cap before satisfying the response contract.',
                        );
                    }
                    const retryMessage: AnthropicMessage = {
                        role: 'user',
                        content: [{
                            type: 'text',
                            text: `Your previous reply did not match the required JSON `
                                + `schema (${normalized.error}). Reply again with strict JSON `
                                + 'matching the required schema and nothing else.',
                        }],
                    };
                    pendingInputTokens += estimatePendingInputTokens([retryMessage]);
                    messages = [...messages, retryMessage];
                    persistenceMessages = [
                        ...persistenceMessages,
                        retryMessage,
                    ];
                    continue;
                }
                if (remainingOutputTokens === 0) {
                    throw new Error(
                        'Anthropic response exhausted the provider-side output token '
                        + 'cap before completing tool execution.',
                    );
                }
                toolBearingRounds += 1;
                awaitingToolFollowup = true;
                toolReplayFence.beginRound();
                const resultBlocks: AnthropicToolResultBlock[] = [];
                const persistenceResultBlocks: AnthropicToolResultBlock[] = [];
                for (const call of toolUses) {
                    throwIfAborted(context.signal);
                    recordEvent(events, context, {
                        kind: 'tool_call_started',
                        ...buildBareEvent('claude', {model}),
                        toolKind: 'tool_use',
                        toolName: call.name,
                        toolId: call.id,
                        input: call.input,
                    } satisfies CliToolCallStartedEvent);
                    const replayed = toolReplayFence.replay(call.name, call.input);
                    const replayedResult = replayed?.result;
                    const actionInstanceId = replayed?.originInvocationId ?? toolOccurrences.next(call.name, call.input);
                    const result = replayedResult ?? await this.catalog.invokeTool(
                        context.agent,
                        call.name,
                        call.input,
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
                        toolReplayFence.remember(call.name, call.input, {result, originInvocationId: actionInstanceId});
                    }
                    throwIfAborted(context.signal);
                    recordEvent(events, context, {
                        kind: 'tool_result',
                        ...buildBareEvent('claude', {model}),
                        toolId: call.id,
                        output: result.content,
                        isError: result.isError,
                    } satisfies CliToolResultEvent);
                    resultBlocks.push({
                        type: 'tool_result',
                        tool_use_id: call.id,
                        content: toToolResultText(result.content),
                        ...(result.isError ? {is_error: true} : {}),
                    });
                    persistenceResultBlocks.push({
                        type: 'tool_result',
                        tool_use_id: call.id,
                        content: toToolResultText(
                            result.content,
                        ),
                        ...(result.isError ? {is_error: true} : {}),
                    });
                }
                messages = [...messages, {role: 'user', content: resultBlocks}];
                persistenceMessages = [
                    ...persistenceMessages,
                    {role: 'user', content: persistenceResultBlocks},
                ];
                pendingInputTokens += estimatePendingInputTokens([{
                    role: 'user',
                    content: resultBlocks,
                }]);
            }
            if (finalText === null) {
                throw new Error(
                    `Anthropic tool-use loop hit max iterations `
                    + `(${effectiveMaxToolIterations}).`,
                );
            }
            throwIfAborted(context.signal);
            let continuationSnapshot: LlmContinuationResultSnapshot | undefined;
            if (sessionId !== null) {
                if (continuationAccess === null || continuationBinding === null) {
                    throw new Error('Active continuation access was not initialized.');
                }
                let persisted: LlmContinuationResultSnapshot;
                try {
                    persisted = await this.sessions.create({
                        id: sessionId,
                        parentId: sourceContinuationId,
                        usage: continuationBinding.usage,
                        access: continuationAccess,
                        agentName: context.agent,
                        scopeId: context.scopeId ?? null,
                        expiryPolicy: context.continuationExpiryPolicy,
                        state: {
                            kind: 'anthropic_messages',
                            messages: serializeAnthropicMessages(persistenceMessages),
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
                sessionId,
            );
            recordEvent(events, context, {
                kind: 'result_envelope',
                ...buildBareEvent('claude', {model}),
                isError: false,
                finalText,
                sessionId,
                tokenUsage: aggregatedUsage,
            } satisfies CliResultEnvelopeEvent);
            return {
                output: finalText,
                sessionId,
                continuation,
                ...(continuationSnapshot ? {continuationSnapshot} : {}),
                events,
                ...(aggregatedUsage ? {tokenUsage: aggregatedUsage} : {}),
                ...(turnDirective ? {turnDirective} : {}),
            };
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

function toAnthropicTokenUsage(
    usage: z.infer<typeof AnthropicMessagesResponseSchema>['usage'],
): RunTokenUsage {
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheCreation = usage.cache_creation_input_tokens ?? 0;
    const inputTokens = usage.input_tokens + cacheRead + cacheCreation;
    return {
        inputTokens,
        cachedInputTokens: cacheRead,
        outputTokens: usage.output_tokens,
        totalTokens: inputTokens + usage.output_tokens,
        cachedInputStatus: cacheRead === 0 ? 'zero' : 'actual',
        cachedInputSource: 'cache_read_input_tokens',
        rawUsage: usage,
    };
}

function assertCompleteUsage(usage: RunTokenUsage): void {
    if (
        typeof usage.inputTokens !== 'number'
        || !Number.isFinite(usage.inputTokens)
        || usage.inputTokens < 0
        || typeof usage.cachedInputTokens !== 'number'
        || !Number.isFinite(usage.cachedInputTokens)
        || usage.cachedInputTokens < 0
        || typeof usage.outputTokens !== 'number'
        || !Number.isFinite(usage.outputTokens)
        || usage.outputTokens < 0
    ) {
        throw new Error(
            'Anthropic response omitted complete token telemetry required for '
            + 'provider budget accounting.',
        );
    }
}

function buildAnthropicSystemInstructions(
    compiledInstructions: string,
    responseSchema: Record<string, unknown> | undefined,
): AnthropicSystemTextBlock[] | undefined {
    const parts = [compiledInstructions.trim()].filter(Boolean);
    if (responseSchema) {
        parts.push(
            'The final answer must be only a strict JSON object matching this JSON '
            + `Schema:\n${JSON.stringify(responseSchema)}`,
        );
    }
    if (parts.length === 0) return undefined;
    return [{
        type: 'text',
        text: parts.join('\n\n'),
        cache_control: {type: 'ephemeral'},
    }];
}

function toMcpCatalogOverride(
    context: LlmRunContext,
): McpSocketHandlerOverride | undefined {
    if (
        !context.mcpAgentConfig
        && !context.mcpToolGrants
        && !context.mcpToolDefinitions
        && !context.mcpWorkflowRun
        && !context.mcpWorkflowName
        && !context.mcpIntegrationCredentials
        && !context.mcpBoundIntegrationCredentials
        && !context.mcpRuntimeToolBudget
    ) {
        return undefined;
    }
    return {
        ...(context.mcpAgentConfig ? {agentConfig: context.mcpAgentConfig} : {}),
        ...(context.mcpToolGrants ? {toolGrants: context.mcpToolGrants} : {}),
        ...(context.mcpToolDefinitions
            ? {toolDefinitions: context.mcpToolDefinitions}
            : {}),
        ...(context.mcpWorkflowRun ? {workflowRun: context.mcpWorkflowRun} : {}),
        ...(context.mcpWorkflowName
            ? {workflowName: context.mcpWorkflowName}
            : {}),
        ...(context.mcpIntegrationCredentials
            ? {integrationCredentials: context.mcpIntegrationCredentials}
            : {}),
        ...(context.mcpBoundIntegrationCredentials
            ? {boundIntegrationCredentials: context.mcpBoundIntegrationCredentials}
            : {}),
        ...(context.mcpRuntimeToolBudget
            ? {runtimeToolBudget: context.mcpRuntimeToolBudget}
            : {}),
    };
}

function recordEvent(
    events: LlmExecutionEvent[],
    context: LlmRunContext,
    event: LlmExecutionEvent,
): void {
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

function parseStoredAnthropicMessages(
    items: AnthropicMessageHistoryItem[] | null,
): AnthropicMessage[] {
    if (items === null) return [];
    const toolResultSchema = z.looseObject({
        type: z.literal('tool_result'),
        tool_use_id: z.string().min(1).max(512),
        content: z.string(),
        is_error: z.boolean().optional(),
    });
    const parsed = z.array(z.discriminatedUnion('role', [
        z.looseObject({
            role: z.literal('user'),
            content: z.array(z.discriminatedUnion('type', [
                AnthropicTextBlockSchema,
                toolResultSchema,
            ])),
        }),
        z.looseObject({
            role: z.literal('assistant'),
            content: z.array(z.discriminatedUnion('type', [
                AnthropicTextBlockSchema,
                AnthropicToolUseBlockSchema,
            ])),
        }),
    ])).safeParse(items);
    if (!parsed.success) {
        throw new Error(
            `Stored Anthropic session history is invalid: ${parsed.error.message}`,
        );
    }
    return parsed.data;
}

function serializeAnthropicMessages(
    messages: AnthropicMessage[],
): AnthropicMessageHistoryItem[] {
    return messages.map((message) => ({
        role: message.role,
        content: message.content,
    }));
}

function toToolResultText(value: unknown): string {
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

function minDefined(
    left: number | undefined,
    right: number | undefined,
): number | undefined {
    if (left === undefined) return right;
    if (right === undefined) return left;
    return Math.min(left, right);
}

async function readResponseTextCapped(
    response: Response,
    maxBytes: number,
): Promise<string> {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    let chunk = await reader.read();
    while (!chunk.done) {
        bytes += chunk.value.byteLength;
        if (bytes > maxBytes) {
            await reader.cancel();
            throw new Error(
                `Anthropic API response exceeded ${maxBytes} bytes.`,
            );
        }
        text += decoder.decode(chunk.value, {stream: true});
        chunk = await reader.read();
    }
    return text + decoder.decode();
}

function parseJsonBody(bodyText: string, response: Response): unknown {
    try {
        return JSON.parse(bodyText) as unknown;
    } catch (error) {
        throw new LlmApiProviderError(
            'Anthropic API returned an invalid JSON response.',
            {
                url: response.url || ANTHROPIC_MESSAGES_URL,
                status: response.status,
                statusText: response.statusText || null,
                responseBody: truncateErrorBody(bodyText),
                providerErrorId: response.headers.get('request-id'),
                originalError: error,
            },
        );
    }
}

function anthropicHttpError(
    response: Response,
    body: unknown,
): LlmApiProviderError {
    const message = isRecord(body)
        && isRecord(body.error)
        && typeof body.error.message === 'string'
        ? body.error.message
        : `HTTP ${response.status}`;
    return new LlmApiProviderError(
        `Anthropic API request failed with HTTP ${response.status}: ${message}`,
        {
            url: response.url || ANTHROPIC_MESSAGES_URL,
            status: response.status,
            statusText: response.statusText || null,
            responseBody: boundedErrorBody(body),
            providerErrorId: response.headers.get('request-id'),
            retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')),
            originalError: null,
        },
    );
}

export function isRetryableAnthropicTransportError(error: unknown): boolean {
    if (error instanceof Error
        && (error.name === 'AbortError' || error.name === 'RunAbortedError')) {
        return false;
    }
    const status = error instanceof LlmApiProviderError
        ? error.status
        : isRecord(error) && typeof error.status === 'number'
            ? error.status
            : null;
    if (status !== null) return status === 408 || status === 429 || status >= 500;
    return error instanceof TypeError || isLikelyTransientError(error);
}

function readProviderRetryAfterMs(error: unknown): number | null {
    return error instanceof LlmApiProviderError ? error.retryAfterMs : null;
}

function parseRetryAfterMs(value: string | null, nowMs = Date.now()): number | null {
    const normalized = value?.trim();
    if (!normalized) return null;
    const seconds = Number(normalized);
    if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.ceil(seconds * 1_000);
    }
    const retryAtMs = Date.parse(normalized);
    if (!Number.isFinite(retryAtMs)) return null;
    return Math.max(0, retryAtMs - nowMs);
}

function truncateErrorBody(text: string): string {
    if (text.length <= MAX_ANTHROPIC_ERROR_BODY_CHARS) return text;
    return `${text.slice(0, MAX_ANTHROPIC_ERROR_BODY_CHARS)}…`;
}

function boundedErrorBody(value: unknown): unknown {
    try {
        const serialized = JSON.stringify(value);
        if (typeof serialized !== 'string') return String(value);
        return serialized.length <= MAX_ANTHROPIC_ERROR_BODY_CHARS
            ? value
            : truncateErrorBody(serialized);
    } catch {
        return String(value);
    }
}
