import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHarness} from '../memory/memory-harness';
import type {RunTokenUsage} from '../../../src/shared/contracts/app.types';
import type {
    LlmRawTraceRecordInput,
    LlmRunContext,
} from '../../../src/features/agents/llm/contracts/executor.types';
import type {LlmExecutionEvent} from '../../../src/features/agents/llm/executors/cli/stream-events';
import type {WorkflowLlmProviderParameters} from '../../../src/features/agents/llm/contracts/workflow-llm-decision';
import {
    ANTHROPIC_MESSAGES_URL,
    AnthropicApiExecutorService,
    AnthropicMessagesClient,
    type AnthropicApiClient,
    type AnthropicApiClientFactory,
    type AnthropicApiClientParams,
    type AnthropicApiOptions,
    type AnthropicMessagesRequest,
    type AnthropicMessagesResponse,
    isRetryableAnthropicTransportError,
} from '../../../src/features/agents/llm/executors/api/anthropic.executor';
import {LlmApiProviderError} from '../../../src/features/agents/llm/executors/api/ax-shared';
import {LlmCredentialError} from '../../../src/features/agents/llm/executors/api/credentials';
import {ContinuationSourceUnavailableError} from '../../../src/features/agents/llm/continuations/continuation-coordinator';
import {ContinuationOutcomeUncertainError} from '../../../src/features/agents/llm/continuations/continuation.errors';
import type {
    LlmContinuationStore,
} from '../../../src/features/agents/llm/sessions/llm-continuation.store';
import type {
    AnthropicContinuationState,
    AnthropicMessageHistoryItem,
    LlmContinuationAccess,
} from '../../../src/features/agents/llm/sessions/llm-continuation.types';
import type {
    AnthropicToolSpec,
    McpToolCatalogService,
} from '../../../src/features/mcp/server/mcp-tool-catalog.service';
import type {McpSocketHandlerOverride} from '../../../src/features/mcp/server/mcp-server.service';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {ToolDispatchResult} from '../../../src/features/mcp/server/mcp-tool-dispatch';
import {createAppConfig} from '../../helpers/config.helper';
import {ContextCompactionError} from '../../../src/features/agents/llm/internal/direct-context-compaction';

const validFinalText = JSON.stringify({
    result: 'ok',
    suggestedPrompts: null,
    threadTitle: null,
});
const validContextCompact = JSON.stringify({
    version: 1,
    currentTask: 'Finish the active task.',
    completedWork: ['Inspected the repository.'],
    decisions: ['Keep the existing continuation id.'],
    facts: ['The source session is near its context limit.'],
    pendingWork: ['Return the final answer.'],
    recentToolState: [],
});

class FakeAnthropicApiClient implements AnthropicApiClient {
    readonly requests: AnthropicMessagesRequest[] = [];
    readonly options: AnthropicApiOptions[] = [];

    constructor(
        private readonly queued: Array<AnthropicMessagesResponse | Error>,
    ) {}

    createMessage(
        request: AnthropicMessagesRequest,
        options: AnthropicApiOptions,
    ): Promise<AnthropicMessagesResponse> {
        this.requests.push(request);
        this.options.push(options);
        const next = this.queued.shift();
        if (!next) {
            return Promise.reject(
                new Error('FakeAnthropicApiClient ran out of queued responses'),
            );
        }
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    }
}

function makeFactory(
    fake: AnthropicApiClient,
    params: AnthropicApiClientParams[] = [],
): AnthropicApiClientFactory {
    return (input) => {
        params.push(input);
        return fake;
    };
}

function usage(
    inputTokens: number,
    outputTokens: number,
    cachedInputTokens = 0,
): RunTokenUsage {
    return {
        inputTokens,
        cachedInputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        cachedInputStatus: cachedInputTokens === 0 ? 'zero' : 'actual',
        cachedInputSource: 'cache_read_input_tokens',
        rawUsage: {},
    };
}

function response(
    content: AnthropicMessagesResponse['content'],
    tokenUsage = usage(5, 2),
    model = 'claude-exact',
): AnthropicMessagesResponse {
    return {
        id: 'msg_test',
        model,
        content,
        stopReason: content.some((block) => block.type === 'tool_use')
            ? 'tool_use'
            : 'end_turn',
        tokenUsage,
    };
}

function providerError(status: number): LlmApiProviderError {
    return new LlmApiProviderError('Anthropic API request failed', {
        url: ANTHROPIC_MESSAGES_URL,
        status,
        statusText: null,
        responseBody: {},
        providerErrorId: null,
        originalError: null,
    });
}

function isUncertainPhase(
    error: unknown,
    phase: 'snapshot_persistence' | 'artifact_capture',
): boolean {
    assert.ok(error instanceof ContinuationOutcomeUncertainError);
    assert.equal(error.phase, phase);
    assert.equal(
        error.message,
        'The continuation outcome is uncertain after model dispatch.',
    );
    assert.equal('cause' in error, false);
    return true;
}

function assertContinuationEventsRedacted(
    events: readonly LlmExecutionEvent[],
    continuationId: string,
): void {
    const started = events.find((event) => event.kind === 'session_started');
    const completed = events.find((event) => event.kind === 'result_envelope');
    assert.equal(started?.kind === 'session_started' ? started.sessionId : null, '[redacted]');
    assert.equal(
        completed?.kind === 'result_envelope' ? completed.sessionId : null,
        '[redacted]',
    );
    assert.equal(JSON.stringify(events).includes(continuationId), false);
}

function makeSessions(
    seed: Record<string, AnthropicMessageHistoryItem[]> = {},
    options: {
        loadError?: Error;
        readyError?: Error;
        saveError?: Error;
        snapshotStateDigest?: string;
        sourceUsage?: 'interactive' | 'workflow';
        sourceAgentName?: string;
        sourceScopeId?: string | null;
        sourceLastInputTokens?: number;
        sourceLastOutputTokens?: number;
    } = {},
): LlmContinuationStore & {
    histories: Map<string, AnthropicMessageHistoryItem[]>;
    parentIds: Map<string, string | null>;
    credentialSources: Map<string, string | null>;
    accesses: Map<string, LlmContinuationAccess>;
    lastInputTokens: Map<string, number | null>;
} {
    const histories = new Map(Object.entries(seed));
    const parentIds = new Map<string, string | null>();
    const credentialSources = new Map<string, string | null>();
    const accesses = new Map<string, LlmContinuationAccess>();
    const usages = new Map<string, 'interactive' | 'workflow'>();
    const agentNames = new Map<string, string>();
    const scopeIds = new Map<string, string | null>();
    const lastInputTokens = new Map<string, number | null>();
    const lastOutputTokens = new Map<string, number | null>();
    for (const id of Object.keys(seed)) {
        usages.set(id, options.sourceUsage ?? 'interactive');
        agentNames.set(id, options.sourceAgentName ?? 'assistant');
        scopeIds.set(id, options.sourceScopeId ?? null);
        lastInputTokens.set(id, options.sourceLastInputTokens ?? null);
        lastOutputTokens.set(id, options.sourceLastOutputTokens ?? null);
    }
    let nextId = 100;
    return {
        histories,
        parentIds,
        credentialSources,
        accesses,
        lastInputTokens,
        assertReady: () => {
            if (options.readyError) throw options.readyError;
        },
        allocateId: () => `anthropic-session-${nextId++}`,
        load: async (params: {
            id: string;
            usage: 'interactive' | 'workflow';
            access: LlmContinuationAccess;
            agentName?: string;
            scopeId?: string | null;
        }) => {
            if (options.loadError) throw options.loadError;
            const messages = histories.get(params.id);
            if (!messages) return null;
            const usage = usages.get(params.id) ?? 'interactive';
            const agentName = agentNames.get(params.id) ?? 'assistant';
            const scopeId = scopeIds.get(params.id) ?? null;
            if (params.usage !== usage) throw new Error('continuation usage mismatch');
            if (params.agentName !== undefined && params.agentName !== agentName) {
                throw new Error('continuation agent mismatch');
            }
            if (params.scopeId !== undefined && params.scopeId !== scopeId) {
                throw new Error('continuation scope mismatch');
            }
            const persistedAccess = accesses.get(params.id);
            if (
                persistedAccess
                && JSON.stringify(persistedAccess) !== JSON.stringify(params.access)
            ) {
                throw new Error('continuation access mismatch');
            }
            return {
                id: params.id,
                parentId: parentIds.get(params.id) ?? null,
                usage,
                access: params.access,
                agentName,
                scopeId,
                state: {
                    kind: 'anthropic_messages' as const,
                    messages,
                    lastInputTokens: lastInputTokens.get(params.id) ?? null,
                    lastOutputTokens: lastOutputTokens.get(params.id) ?? null,
                },
                stateDigest: `sha256:${'a'.repeat(64)}`,
                createdAt: new Date(0),
                expiresAt: new Date(4_102_444_800_000),
            };
        },
        create: async (params: {
            id?: string;
            parentId: string | null;
            access: LlmContinuationAccess;
            usage: 'interactive' | 'workflow';
            agentName: string;
            scopeId: string | null;
            state: AnthropicContinuationState;
        }) => {
            if (options.saveError) throw options.saveError;
            const sessionId = params.id ?? `anthropic-session-${nextId++}`;
            histories.set(sessionId, params.state.messages);
            parentIds.set(sessionId, params.parentId);
            credentialSources.set(sessionId, params.access.credentialSource);
            accesses.set(sessionId, params.access);
            usages.set(sessionId, params.usage);
            agentNames.set(sessionId, params.agentName);
            scopeIds.set(sessionId, params.scopeId);
            lastInputTokens.set(sessionId, params.state.lastInputTokens ?? null);
            lastOutputTokens.set(sessionId, params.state.lastOutputTokens ?? null);
            return {
                id: sessionId,
                stateDigest: options.snapshotStateDigest
                    ?? `sha256:${'a'.repeat(64)}`,
                usage: params.usage,
                expiresAt: new Date('2026-08-11T00:00:00.000Z'),
                access: params.access,
            };
        },
    } as unknown as LlmContinuationStore & {
        histories: Map<string, AnthropicMessageHistoryItem[]>;
        parentIds: Map<string, string | null>;
        credentialSources: Map<string, string | null>;
        accesses: Map<string, LlmContinuationAccess>;
        lastInputTokens: Map<string, number | null>;
    };
}

function makeCatalog(overrides: Partial<{
    tools: AnthropicToolSpec[];
    invoke: (
        name: string,
        args: unknown,
    ) => Promise<ToolDispatchResult>;
}> = {}): {
    service: McpToolCatalogService;
    invocations: Array<{name: string; args: unknown}>;
    toolSpecOverrides: Array<McpSocketHandlerOverride | undefined>;
    toolCallOverrides: Array<McpSocketHandlerOverride | undefined>;
} {
    const invocations: Array<{name: string; args: unknown}> = [];
    const toolSpecOverrides: Array<McpSocketHandlerOverride | undefined> = [];
    const toolCallOverrides: Array<McpSocketHandlerOverride | undefined> = [];
    const tools = overrides.tools ?? [];
    const invoke = overrides.invoke ?? (async (name: string) => ({
        content: `result for ${name}`,
        isError: false,
        status: 'success' as const,
    }));
    return {
        invocations,
        toolSpecOverrides,
        toolCallOverrides,
        service: {
            getToolSpecsForAnthropic: async (
                _agent: string,
                _context: McpToolContext,
                override: McpSocketHandlerOverride | undefined,
            ) => {
                toolSpecOverrides.push(override);
                return tools;
            },
            invokeTool: async (
                _agent: string,
                name: string,
                args: unknown,
                _context: McpToolContext,
                override: McpSocketHandlerOverride | undefined,
            ) => {
                void _agent;
                invocations.push({name, args});
                toolCallOverrides.push(override);
                return invoke(name, args);
            },
        } as unknown as McpToolCatalogService,
    };
}

function ctx(overrides: Partial<LlmRunContext> = {}): LlmRunContext {
    return {
        agent: 'assistant',
        mode: 'direct',
        provider: 'claude',
        accessToken: 'sk-ant-api-test',
        model: 'claude-exact',
        scopeSource: 'workflow',
        userId: 'caller-1',
        llmCredentialOwnerUserId: 'user-1',
        llmCredentialSource: 'personal',
        continuationBinding: {usage: 'interactive', bindingDigest: null},
        ...overrides,
    };
}

void test('AnthropicMessagesClient sends a bounded Messages request and validates token usage', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetcher: typeof fetch = async (input, init) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-exact-20260728',
            content: [{type: 'text', text: validFinalText}],
            stop_reason: 'end_turn',
            usage: {
                input_tokens: 10,
                cache_creation_input_tokens: 3,
                cache_read_input_tokens: 2,
                output_tokens: 4,
            },
        }), {
            status: 200,
            headers: {'content-type': 'application/json'},
        });
    };
    const client = new AnthropicMessagesClient({
        accessToken: 'sk-ant-api-test',
        apiURL: ANTHROPIC_MESSAGES_URL,
        timeoutMs: 5_000,
        proxyDispatcher: undefined,
        fetch: fetcher,
    });
    const request: AnthropicMessagesRequest = {
        model: 'claude-exact',
        max_tokens: 50,
        messages: [{
            role: 'user',
            content: [{type: 'text', text: 'hello'}],
        }],
    };

    const result = await client.createMessage(request, {
        signal: new AbortController().signal,
    });

    assert.equal(capturedUrl, ANTHROPIC_MESSAGES_URL);
    const headers = new Headers(capturedInit?.headers);
    assert.equal(headers.get('x-api-key'), 'sk-ant-api-test');
    assert.equal(headers.get('anthropic-version'), '2023-06-01');
    assert.equal(capturedInit?.body, JSON.stringify(request));
    assert.equal(result.model, 'claude-exact-20260728');
    assert.deepEqual(
        {
            inputTokens: result.tokenUsage.inputTokens,
            cachedInputTokens: result.tokenUsage.cachedInputTokens,
            outputTokens: result.tokenUsage.outputTokens,
            totalTokens: result.tokenUsage.totalTokens,
        },
        {
            inputTokens: 15,
            cachedInputTokens: 2,
            outputTokens: 4,
            totalTokens: 19,
        },
    );
});

void test('AnthropicMessagesClient preserves provider Retry-After on rate limits', async () => {
    const client = new AnthropicMessagesClient({
        accessToken: 'sk-ant-api-test',
        apiURL: ANTHROPIC_MESSAGES_URL,
        timeoutMs: 5_000,
        proxyDispatcher: undefined,
        fetch: async () => new Response(JSON.stringify({
            type: 'error',
            error: {type: 'rate_limit_error', message: 'rate limited'},
        }), {
            status: 429,
            headers: {
                'content-type': 'application/json',
                'retry-after': '1.5',
            },
        }),
    });

    await assert.rejects(
        client.createMessage({
            model: 'claude-exact',
            max_tokens: 10,
            messages: [{role: 'user', content: [{type: 'text', text: 'hello'}]}],
        }, {signal: new AbortController().signal}),
        (error: unknown) => error instanceof LlmApiProviderError
            && error.status === 429
            && error.message === 'Anthropic API request failed with HTTP 429: rate limited'
            && error.retryAfterMs === 1_500,
    );
});

void test('Anthropic transport retry accepts transient failures and rejects permanent ones', () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
        assert.equal(isRetryableAnthropicTransportError(providerError(status)), true);
    }
    for (const status of [400, 401, 403, 404]) {
        assert.equal(isRetryableAnthropicTransportError(providerError(status)), false);
    }
    assert.equal(isRetryableAnthropicTransportError(new TypeError('terminated')), true);
    const aborted = new Error('cancelled');
    aborted.name = 'RunAbortedError';
    assert.equal(isRetryableAnthropicTransportError(aborted), false);
});

void test('AnthropicMessagesClient rejects a malformed successful response contract', async () => {
    const client = new AnthropicMessagesClient({
        accessToken: 'sk-ant-api-test',
        apiURL: ANTHROPIC_MESSAGES_URL,
        timeoutMs: 5_000,
        proxyDispatcher: undefined,
        fetch: async () => new Response(JSON.stringify({
            id: 'msg_invalid',
            type: 'message',
            role: 'assistant',
            model: 'claude-exact',
            content: [{type: 'unexpected'}],
            stop_reason: 'end_turn',
            usage: {input_tokens: 1, output_tokens: 1},
        }), {status: 200}),
    });

    await assert.rejects(
        client.createMessage({
            model: 'claude-exact',
            max_tokens: 10,
            messages: [{
                role: 'user',
                content: [{type: 'text', text: 'hello'}],
            }],
        }, {signal: new AbortController().signal}),
        /invalid Messages response/u,
    );
});

void test('AnthropicApiExecutor rejects an OAuth token before creating a transport client', async () => {
    const fake = new FakeAnthropicApiClient([]);
    const factoryParams: AnthropicApiClientParams[] = [];
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake, factoryParams),
    );

    await assert.rejects(
        executor.run('hello', ctx({accessToken: 'sk-ant-oat01-rejected-secret'})),
        (error: unknown) => {
            assert.ok(error instanceof LlmCredentialError);
            assert.match(error.message, /requires an Anthropic Console API key/u);
            assert.equal(error.message.includes('rejected-secret'), false);
            return true;
        },
    );
    assert.equal(factoryParams.length, 0);
    assert.equal(fake.requests.length, 0);
});

void test('AnthropicApiExecutor maps strict parameters, keeps the smaller cap, and accounts one physical request', async () => {
    const fake = new FakeAnthropicApiClient([
        response(
            [{type: 'text', text: validFinalText}],
            usage(12, 3, 2),
            'claude-provider-revision',
        ),
    ]);
    const factoryParams: AnthropicApiClientParams[] = [];
    const reservations: Array<Parameters<
        NonNullable<LlmRunContext['providerBudget']>['reserve']
    >[0]> = [];
    const budgetEvents: string[] = [];
    const liveEvents: LlmExecutionEvent[] = [];
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions();
    const executor = new AnthropicApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake, factoryParams),
    );

    const result = await executor.run('hi', ctx({
        maxOutputTokens: 40,
        llmParameters: {
            temperature: 0.2,
            topP: 0.8,
            topK: 16,
            maxTokens: 64,
            stopSequences: ['DONE'],
        },
        providerBudget: {
            async reserve(input) {
                reservations.push(input);
                return {attemptId: 'physical-1'};
            },
            async settle(id, settledUsage) {
                budgetEvents.push(
                    `settle:${id}:${settledUsage.inputTokens}:`
                    + `${settledUsage.outputTokens}`,
                );
            },
            async release(id) {
                budgetEvents.push(`release:${id}`);
            },
            async chargeUnknown(id) {
                budgetEvents.push(`unknown:${id}`);
            },
        },
        onEvent: (event) => liveEvents.push(event),
    }));

    assert.equal(factoryParams[0]?.apiURL, ANTHROPIC_MESSAGES_URL);
    assert.equal(fake.requests.length, 1);
    assert.deepEqual(
        {
            model: fake.requests[0]?.model,
            maxTokens: fake.requests[0]?.max_tokens,
            temperature: fake.requests[0]?.temperature,
            topP: fake.requests[0]?.top_p,
            topK: fake.requests[0]?.top_k,
            stopSequences: fake.requests[0]?.stop_sequences,
        },
        {
            model: 'claude-exact',
            maxTokens: 40,
            temperature: 0.2,
            topP: 0.8,
            topK: 16,
            stopSequences: ['DONE'],
        },
    );
    const system = fake.requests[0]?.system;
    assert.ok(Array.isArray(system));
    assert.match(system[0]?.text ?? '', /JSON Schema/u);
    assert.deepEqual(system[0]?.cache_control, {type: 'ephemeral'});
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0]?.provider, 'claude');
    assert.equal(reservations[0]?.model, 'claude-exact');
    assert.equal(reservations[0]?.maxOutputTokens, 40);
    assert.equal(reservations[0]?.retry, 0);
    assert.ok((reservations[0]?.maxInputTokens ?? 0) > 0);
    assert.deepEqual(budgetEvents, ['settle:physical-1:12:3']);
    assert.equal(result.output, validFinalText);
    assert.equal(result.sessionId, 'anthropic-session-100');
    assert.deepEqual(result.continuation, {
        kind: 'fresh',
        continuationId: 'anthropic-session-100',
    });
    assert.deepEqual(result.continuationSnapshot, {
        id: 'anthropic-session-100',
        stateDigest: `sha256:${'a'.repeat(64)}`,
        usage: 'interactive',
        expiresAt: new Date('2026-08-11T00:00:00.000Z'),
        access: {teamId: null},
    });
    const completed = result.events?.find((event) =>
        event.kind === 'turn_completed');
    assert.equal(completed?.raw.model, 'claude-exact');
    assert.equal(completed?.raw.providerModel, 'claude-provider-revision');
    assert.equal(sessions.lastInputTokens.get('anthropic-session-100'), 12);
    assertContinuationEventsRedacted(liveEvents, 'anthropic-session-100');
    assertContinuationEventsRedacted(result.events ?? [], 'anthropic-session-100');
});

void test('AnthropicApiExecutor creates isolated children from one parent history', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: validFinalText}]),
        response([{type: 'text', text: validFinalText}]),
    ]);
    const parentHistory: AnthropicMessageHistoryItem[] = [{
        role: 'user',
        content: [{type: 'text', text: 'parent question'}],
    }, {
        role: 'assistant',
        content: [{type: 'text', text: 'parent answer'}],
    }];
    const sessions = makeSessions({'anthropic-parent': parentHistory});
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    const left = await executor.run('left prompt', ctx({
        sessionId: 'anthropic-parent',
        continuation: {
            kind: 'branch',
            sourceContinuationId: 'anthropic-parent',
            policy: 'required',
        },
    }));
    const right = await executor.run('right prompt', ctx({
        sessionId: 'anthropic-parent',
        continuation: {
            kind: 'branch',
            sourceContinuationId: 'anthropic-parent',
            policy: 'required',
        },
    }));

    assert.deepEqual(left.continuation, {
        kind: 'branched',
        sourceContinuationId: 'anthropic-parent',
        continuationId: 'anthropic-session-100',
    });
    assert.equal(left.continuationSnapshot?.id, 'anthropic-session-100');
    assert.deepEqual(right.continuation, {
        kind: 'branched',
        sourceContinuationId: 'anthropic-parent',
        continuationId: 'anthropic-session-101',
    });
    assert.deepEqual(sessions.histories.get('anthropic-parent'), parentHistory);
    assert.equal(
        sessions.parentIds.get('anthropic-session-100'),
        'anthropic-parent',
    );
    assert.equal(
        sessions.parentIds.get('anthropic-session-101'),
        'anthropic-parent',
    );
    assert.equal(
        JSON.stringify(sessions.histories.get('anthropic-session-100'))
            .includes('left prompt'),
        true,
    );
    assert.equal(
        JSON.stringify(sessions.histories.get('anthropic-session-100'))
            .includes('right prompt'),
        false,
    );
    assert.equal(
        JSON.stringify(sessions.histories.get('anthropic-session-101'))
            .includes('right prompt'),
        true,
    );
    assert.equal(fake.requests[0]?.messages[0]?.role, 'user');
    assert.equal(fake.requests[1]?.messages[0]?.role, 'user');
});

void test('AnthropicApiExecutor rejects interactive branches across agent or scope before dispatch', async () => {
    const mismatches = [{
        name: 'agent',
        agent: 'other-assistant',
        scopeId: 'scope-a',
    }, {
        name: 'scope',
        agent: 'assistant',
        scopeId: 'scope-b',
    }] as const;

    for (const mismatch of mismatches) {
        const fake = new FakeAnthropicApiClient([]);
        const {service: catalog} = makeCatalog();
        const sessions = makeSessions({
            'interactive-parent': [{
                role: 'user',
                content: [{type: 'text', text: 'parent question'}],
            }],
        }, {
            sourceAgentName: 'assistant',
            sourceScopeId: 'scope-a',
        });
        const executor = new AnthropicApiExecutorService(
            catalog,
            sessions,
            createAppConfig(),
            makeFactory(fake),
        );

        await assert.rejects(
            () => executor.run('continue', ctx({
                agent: mismatch.agent,
                scopeId: mismatch.scopeId,
                continuation: {
                    kind: 'branch',
                    sourceContinuationId: 'interactive-parent',
                    policy: 'required',
                },
            })),
            new RegExp(`continuation ${mismatch.name} mismatch`, 'u'),
        );
        assert.equal(fake.requests.length, 0);
    }
});

void test('AnthropicApiExecutor permits workflow branches across agent and scope', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: validFinalText}]),
    ]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions({
        'workflow-checkpoint': [{
            role: 'user',
            content: [{type: 'text', text: 'scout context'}],
        }],
    }, {
        sourceUsage: 'workflow',
        sourceAgentName: 'scout',
        sourceScopeId: 'scout-step',
    });
    const executor = new AnthropicApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    const result = await executor.run('probe prompt', ctx({
        agent: 'implementation-probe',
        scopeId: 'probe-step',
        continuationBinding: {
            usage: 'workflow',
            bindingDigest: `sha256:${'b'.repeat(64)}`,
        },
        continuation: {
            kind: 'branch',
            sourceContinuationId: 'workflow-checkpoint',
            policy: 'required',
        },
    }));

    assert.equal(fake.requests.length, 1);
    assert.deepEqual(result.continuation, {
        kind: 'branched',
        sourceContinuationId: 'workflow-checkpoint',
        continuationId: 'anthropic-session-100',
    });
});

void test('AnthropicApiExecutor compacts the current stateful session before the next turn', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: validContextCompact}], usage(165, 7)),
        response([{type: 'text', text: validFinalText}], usage(35, 3)),
    ]);
    const sessions = makeSessions({
        'near-limit': [{
            role: 'user',
            content: [{type: 'text', text: 'old request'}],
        }, {
            role: 'assistant',
            content: [{type: 'text', text: 'old answer'}],
        }],
    }, {sourceLastInputTokens: 130, sourceLastOutputTokens: 10});
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        sessions,
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionMaxOutputTokens: 20,
            llmContextCompactionModelContextWindows: {claude: {'claude-exact': 200}},
        }),
        makeFactory(fake),
    );

    const result = await executor.run('new request', ctx({
        systemPrompt: 'Original identity.',
        continuation: {
            kind: 'branch',
            sourceContinuationId: 'near-limit',
            policy: 'required',
        },
    }));

    assert.equal(result.output, validFinalText);
    assert.equal(fake.requests.length, 2);
    assert.equal(fake.requests[0]?.max_tokens, 20);
    assert.equal(fake.requests[0]?.tools, undefined);
    assert.equal(typeof fake.requests[0]?.system, 'string');
    assert.match(String(fake.requests[0]?.system), /Compact the current conversation/u);
    assert.equal(JSON.stringify(fake.requests[0]?.messages).includes('new request'), false);
    assert.ok(Array.isArray(fake.requests[1]?.system));
    assert.match(JSON.stringify(fake.requests[1]?.system), /Original identity\./u);
    assert.equal(JSON.stringify(fake.requests[1]?.messages).includes('old request'), false);
    assert.equal(JSON.stringify(fake.requests[1]?.messages).includes('Finish the active task.'), true);
    assert.equal(JSON.stringify(fake.requests[1]?.messages).includes('new request'), true);
    assert.equal(result.tokenUsage?.inputTokens, 200);
    assert.equal(result.tokenUsage?.outputTokens, 10);
});

void test('AnthropicApiExecutor retries one invalid compact without replaying a fulfilled tool turn', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{
            type: 'tool_use',
            id: 'tool_1',
            name: 'lookup',
            input: {id: 7},
        }], usage(130, 2)),
        response([{type: 'text', text: '{"version":1}'}], usage(171, 4)),
        response([{type: 'text', text: validContextCompact}], usage(170, 5)),
        response([{type: 'text', text: validFinalText}], usage(30, 3)),
    ]);
    const reservedOutputTokens: number[] = [];
    const reservedRetries: number[] = [];
    const settledOutputTokens: Array<number | null> = [];
    let reservation = 0;
    const {service: catalog, invocations} = makeCatalog({
        tools: [{
            name: 'lookup',
            description: 'Look up one record.',
            input_schema: {
                type: 'object',
                properties: {id: {type: 'number'}},
                required: ['id'],
                additionalProperties: false,
            },
        }],
        invoke: async () => ({
            content: 'lookup result',
            isError: false,
            status: 'success',
        }),
    });
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionMaxOutputTokens: 10,
            llmContextCompactionModelContextWindows: {claude: {'claude-exact': 200}},
        }),
        makeFactory(fake),
    );

    const result = await executor.run('use the lookup', ctx({
        maxOutputTokens: 30,
        providerBudget: {
            async reserve(input) {
                reservedOutputTokens.push(input.maxOutputTokens ?? 0);
                reservedRetries.push(input.retry);
                reservation += 1;
                return {attemptId: `compact-retry-${reservation}`};
            },
            async settle(_attemptId, tokenUsage) {
                settledOutputTokens.push(tokenUsage.outputTokens);
            },
            async release() {},
            async chargeUnknown() {},
        },
    }));

    assert.equal(result.output, validFinalText);
    assert.deepEqual(invocations, [{name: 'lookup', args: {id: 7}}]);
    assert.equal(fake.requests.length, 4);
    assert.equal(JSON.stringify(fake.requests[1]?.messages).includes('tool_1'), true);
    assert.equal(JSON.stringify(fake.requests[1]?.messages).includes('lookup result'), true);
    assert.deepEqual(fake.requests[2]?.messages, fake.requests[1]?.messages);
    assert.equal(fake.requests[1]?.tools, undefined);
    assert.equal(fake.requests[2]?.tools, undefined);
    assert.equal(JSON.stringify(fake.requests[3]?.messages).includes('use the lookup'), false);
    assert.equal(JSON.stringify(fake.requests[3]?.messages).includes('tool_1'), false);
    assert.equal(JSON.stringify(fake.requests[3]?.messages).includes('lookup result'), false);
    assert.equal(JSON.stringify(fake.requests[3]?.messages).includes('authoritative for this interrupted turn'), true);
    assert.equal(JSON.stringify(fake.requests[3]?.messages).includes('Finish the active task.'), true);
    assert.equal(fake.requests[3]?.max_tokens, 19);
    assert.deepEqual(reservedOutputTokens, [30, 10, 10, 19]);
    assert.deepEqual(reservedRetries, [0, 1, 2, 3]);
    assert.deepEqual(settledOutputTokens, [2, 4, 5, 3]);
    assert.equal(result.tokenUsage?.inputTokens, 501);
    assert.equal(result.tokenUsage?.outputTokens, 14);
});

void test('AnthropicApiExecutor replay-fences successful tool calls after compaction', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const payload = (a: number): string => JSON.stringify({entity:'Note',id:`note-${a}`,data:{body:`raw:${a}`}});
    const replayOrigins: Array<string | undefined> = [];
    const originalArgs = {record: {z: 3, a: 1}};
    const reorderedArgs = {record: {a: 1, z: 3}};
    const differentArgs = {record: {a: 2, z: 3}};
    const fake = new FakeAnthropicApiClient([
        response([{
            type: 'tool_use',
            id: 'tool_original',
            name: 'memory_recall',
            input: originalArgs,
        }], usage(950, 2)),
        response([{type: 'text', text: validContextCompact}], usage(10, 1)),
        response([{
            type: 'tool_use',
            id: 'tool_replay_1',
            name: 'memory_recall',
            input: reorderedArgs,
        }], usage(1, 1)),
        response([{
            type: 'tool_use',
            id: 'tool_replay_2',
            name: 'memory_recall',
            input: originalArgs,
        }], usage(1, 1)),
        response([{
            type: 'tool_use',
            id: 'tool_different',
            name: 'memory_recall',
            input: differentArgs,
        }], usage(1, 1)),
        response([{type: 'text', text: validFinalText}], usage(1, 1)),
    ]);
    const {service: catalog, invocations} = makeCatalog({
        tools: [{
            name: 'memory_recall',
            description: 'Look up one record.',
            input_schema: {
                type: 'object',
                properties: {record: {type: 'object'}},
                required: ['record'],
                additionalProperties: false,
            },
        }],
        invoke: async (_name, args) => {
            const a = (args as {record: {a: number}}).record.a;
            return {
                content: payload(a),
                isError: false,
                status: 'success',
            };
        },
    });
    const sessions = makeSessions();
    const executor = new AnthropicApiExecutorService(
        catalog,
        sessions,
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionModelContextWindows: {claude: {'claude-exact': 1000}},
        }),
        makeFactory(fake),
    );

    const result = await executor.run('use the lookup', {...ctx(), onMemoryToolReplay: async (name, value, deliveryId, origin) => {
        replayOrigins.push(origin);
        await harness.history.recordToolDelivery({teamId:'T1',parentRunId:1},name,value,deliveryId,origin);
    }});

    assert.equal(result.output, validFinalText);
    assert.deepEqual(invocations, [
        {name: 'memory_recall', args: originalArgs},
        {name: 'memory_recall', args: differentArgs},
    ]);
    assert.equal(fake.requests.length, 6);
    assert.match(JSON.stringify(fake.requests[3]?.messages), /raw:1/u);
    assert.match(JSON.stringify(fake.requests[4]?.messages), /raw:1/u);
    assert.match(JSON.stringify(fake.requests[5]?.messages), /raw:2/u);
    assert.equal(JSON.stringify(fake.requests).includes('persisted:1'), false);
    assert.deepEqual(
        result.events
            ?.filter((event) => event.kind === 'tool_result')
            .map((event) => event.kind === 'tool_result' ? event.output : null),
        [payload(1), payload(1), payload(1), payload(2)],
    );
    const history = sessions.histories.values().next().value;
    assert.match(JSON.stringify(history), /raw:1/u);
    const deliveries = await harness.history.listEvents({teamId:'T1',operation:'used'});
    assert.equal(deliveries.total,2);
    assert.equal(new Set(deliveries.items.map((entry)=>entry.eventId)).size,2);
    assert.equal(new Set(replayOrigins).size,1);
    assert.equal(typeof replayOrigins[0],'string');
    assert.ok(deliveries.items.every((entry)=>entry.originInvocationId===replayOrigins[0]));
    const snapshot = await harness.history.getSnapshot('T1',deliveries.items[0].snapshotId ?? '');
    assert.equal(snapshot.status,'available');
    if (snapshot.status==='available') assert.equal(snapshot.payload,payload(1));
});

void test('AnthropicApiExecutor does not replay-fence a failed pre-compaction tool call', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{
            type: 'tool_use',
            id: 'tool_failed',
            name: 'lookup',
            input: {id: 7},
        }], usage(130, 2)),
        response([{type: 'text', text: validContextCompact}], usage(10, 1)),
        response([{
            type: 'tool_use',
            id: 'tool_retry',
            name: 'lookup',
            input: {id: 7},
        }], usage(1, 1)),
        response([{type: 'text', text: validFinalText}], usage(1, 1)),
    ]);
    let invocation = 0;
    const {service: catalog, invocations} = makeCatalog({
        tools: [{
            name: 'lookup',
            description: 'Look up one record.',
            input_schema: {
                type: 'object',
                properties: {id: {type: 'number'}},
                required: ['id'],
                additionalProperties: false,
            },
        }],
        invoke: async () => {
            invocation += 1;
            return invocation === 1
                ? {content: 'failed', isError: true, status: 'failure'}
                : {content: 'recovered', isError: false, status: 'success'};
        },
    });
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionModelContextWindows: {claude: {'claude-exact': 200}},
        }),
        makeFactory(fake),
    );

    const result = await executor.run('retry failed lookup', ctx());

    assert.equal(result.output, validFinalText);
    assert.equal(invocations.length, 2);
});

void test('AnthropicApiExecutor fails closed when the compact response is invalid', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: '{"version":1}'}], usage(160, 3)),
        response([{type: 'text', text: 'still not json'}], usage(161, 4)),
    ]);
    const sessions = makeSessions({
        'near-limit': [{
            role: 'user',
            content: [{type: 'text', text: 'old request'}],
        }],
    }, {sourceLastInputTokens: 150});
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        sessions,
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionModelContextWindows: {claude: {'claude-exact': 200}},
        }),
        makeFactory(fake),
    );

    await assert.rejects(
        executor.run('new request', ctx({
            continuation: {
                kind: 'branch',
                sourceContinuationId: 'near-limit',
                policy: 'required',
            },
        })),
        (error: unknown) => error instanceof ContextCompactionError
            && error.code === 'context_compaction_failed',
    );
    assert.equal(fake.requests.length, 2);
    assert.deepEqual(fake.requests[1]?.messages, fake.requests[0]?.messages);
    assert.equal(fake.requests[0]?.tools, undefined);
    assert.equal(fake.requests[1]?.tools, undefined);
});

void test('AnthropicApiExecutor does not semantic-retry compact telemetry failures', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: validContextCompact}], usage(160, 4)),
        response([{type: 'text', text: validContextCompact}], usage(1, 1)),
    ]);
    const executor = new AnthropicApiExecutorService(
        makeCatalog().service,
        makeSessions({
            'near-limit': [{
                role: 'user',
                content: [{type: 'text', text: 'old request'}],
            }],
        }, {sourceLastInputTokens: 150}),
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionModelContextWindows: {
                claude: {'claude-exact': 200},
            },
        }),
        makeFactory(fake),
    );

    await assert.rejects(
        executor.run('new request', ctx({
            maxOutputTokens: 3,
            continuation: {
                kind: 'branch',
                sourceContinuationId: 'near-limit',
                policy: 'required',
            },
        })),
        /Compact response returned invalid output-token telemetry/u,
    );
    assert.equal(fake.requests.length, 1);
});

void test('AnthropicApiExecutor disabled continuation does not persist a session', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: validFinalText}]),
    ]);
    const sessions = makeSessions();
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    const result = await executor.run('hi', ctx({
        continuation: {kind: 'disabled'},
    }));

    assert.equal(result.sessionId, null);
    assert.deepEqual(result.continuation, {kind: 'none'});
    assert.equal(result.continuationSnapshot, undefined);
    assert.equal(sessions.histories.size, 0);
});

void test('AnthropicApiExecutor does not require encrypted storage before dispatch', async () => {
    const fake = new FakeAnthropicApiClient([]);
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions({}, {readyError: new Error('encryption key unavailable')}),
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        () => executor.run('hi', ctx()),
        /ran out of queued responses/u,
    );
    assert.equal(fake.requests.length, 1);
});

void test('AnthropicApiExecutor preserves team credential source across continuation children', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: validFinalText}]),
        response([{type: 'text', text: validFinalText}]),
    ]);
    const sessions = makeSessions();
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );
    const teamContext = {
        userId: 'caller-a',
        llmCredentialOwnerUserId: 'team-owner',
        llmCredentialSource: 'team' as const,
        teamId: 'team-1',
    };

    const fresh = await executor.run('first', ctx(teamContext));
    assert.equal(fresh.sessionId, 'anthropic-session-100');
    assert.equal(fresh.continuationSnapshot?.access.teamId, 'team-1');
    const branch = await executor.run('second', ctx({
        ...teamContext,
        sessionId: fresh.sessionId,
        continuation: {
            kind: 'branch',
            sourceContinuationId: fresh.sessionId as string,
            policy: 'required',
        },
    }));

    assert.equal(branch.sessionId, 'anthropic-session-101');
    assert.equal(branch.continuationSnapshot?.access.teamId, 'team-1');
    assert.equal(
        sessions.parentIds.get('anthropic-session-101'),
        'anthropic-session-100',
    );
    assert.equal(sessions.credentialSources.get('anthropic-session-100'), 'team');
    assert.equal(sessions.credentialSources.get('anthropic-session-101'), 'team');

    await assert.rejects(
        () => executor.run('third', ctx({
            ...teamContext,
            userId: 'caller-b',
            sessionId: fresh.sessionId,
            continuation: {
                kind: 'branch',
                sourceContinuationId: fresh.sessionId as string,
                policy: 'required',
            },
        })),
        /continuation access mismatch/u,
    );
    assert.equal(fake.requests.length, 2);
});

void test('AnthropicApiExecutor rejects an unavailable branch before dispatch', async () => {
    const fake = new FakeAnthropicApiClient([]);
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        () => executor.run('continue', ctx({
            sessionId: 'missing-parent',
            continuation: {
                kind: 'branch',
                sourceContinuationId: 'missing-parent',
                policy: 'required',
            },
        })),
        (error: unknown) => error instanceof ContinuationSourceUnavailableError,
    );
    assert.equal(fake.requests.length, 0);
});

void test('AnthropicApiExecutor propagates revoked or corrupt source errors', async () => {
    const fake = new FakeAnthropicApiClient([]);
    const sourceError = new Error('continuation revoked');
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions({}, {loadError: sourceError}),
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        () => executor.run('continue', ctx({
            sessionId: 'revoked-parent',
            continuation: {
                kind: 'branch',
                sourceContinuationId: 'revoked-parent',
                policy: 'prefer',
            },
        })),
        (error: unknown) => error === sourceError,
    );
    assert.equal(fake.requests.length, 0);
});

void test('AnthropicApiExecutor persistence failure after dispatch has an uncertain snapshot phase', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: validFinalText}]),
    ]);
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions({}, {
            saveError: new Error('sqlite busy for anthropic-session-100'),
        }),
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        () => executor.run('hi', ctx()),
        (error: unknown) => isUncertainPhase(error, 'snapshot_persistence'),
    );
    assert.equal(fake.requests.length, 1);
});

void test('AnthropicApiExecutor malformed persisted snapshot after dispatch has an uncertain artifact phase', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: validFinalText}]),
    ]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions({}, {snapshotStateDigest: 'invalid'});
    const executor = new AnthropicApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        () => executor.run('hi', ctx()),
        (error: unknown) => isUncertainPhase(error, 'artifact_capture'),
    );
    assert.equal(fake.requests.length, 1);
    assert.equal(sessions.histories.has('anthropic-session-100'), true);
});

void test('AnthropicApiExecutor retries transient requests and accounts every physical attempt', async () => {
    const traces: LlmRawTraceRecordInput[] = [];
    const successfulResponse = response(
        [{type: 'text', text: validFinalText}],
        usage(9, 2),
    );
    const fake = new FakeAnthropicApiClient([
        new TypeError('temporary network failure'),
        successfulResponse,
    ]);
    const retries: number[] = [];
    const budgetEvents: string[] = [];
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({
            llmRetryMaxAttempts: 2,
            llmRetryInitialDelayMs: 0,
            llmRetryMaxDelayMs: 0,
        }),
        makeFactory(fake),
    );

    const result = await executor.run('retry', ctx({
        providerBudget: {
            async reserve(input) {
                retries.push(input.retry);
                return {attemptId: `physical-${input.retry}`};
            },
            async settle(id) {
                budgetEvents.push(`settle:${id}`);
            },
            async release(id) {
                budgetEvents.push(`release:${id}`);
            },
            async chargeUnknown(id) {
                budgetEvents.push(`unknown:${id}`);
            },
        },
        rawTraceRecorder: async (input) => {
            traces.push(input);
            if (input.kind === 'provider_error') {
                throw new Error('raw trace storage unavailable');
            }
        },
    }));

    assert.equal(result.output, validFinalText);
    assert.equal(fake.requests.length, 2);
    assert.deepEqual(retries, [0, 1]);
    assert.deepEqual(budgetEvents, [
        'unknown:physical-0',
        'settle:physical-1',
    ]);
    assert.deepEqual(traces.map((event) => event.kind), [
        'provider_request',
        'provider_error',
        'provider_request',
        'provider_response',
    ]);
    assert.deepEqual(
        traces.map((event) => (event.payload as {physicalAttempt: number}).physicalAttempt),
        [1, 1, 2, 2],
    );
    assert.equal(traces[0]?.exchangeId, traces[1]?.exchangeId);
    assert.equal(traces[2]?.exchangeId, traces[3]?.exchangeId);
    assert.notEqual(traces[0]?.exchangeId, traces[2]?.exchangeId);
    assert.ok(traces.every((event) => event.sessionId === 'anthropic-session-100'));
    assert.deepEqual(
        (traces[0]?.payload as {request: unknown}).request,
        fake.requests[0],
    );
    assert.deepEqual(
        (traces[3]?.payload as {response: unknown}).response,
        successfulResponse,
    );
});

void test('AnthropicApiExecutor never replays a successful call after response trace failure', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: validFinalText}]),
    ]);
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({
            llmRetryMaxAttempts: 3,
            llmRetryInitialDelayMs: 0,
            llmRetryMaxDelayMs: 0,
        }),
        makeFactory(fake),
    );

    await assert.rejects(
        executor.run('hi', ctx({
            rawTraceRecorder: async (input) => {
                if (input.kind === 'provider_response') {
                    throw new Error('raw trace storage unavailable');
                }
            },
        })),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal(error.name, 'LlmRawTraceCaptureError');
            return true;
        },
    );
    assert.equal(fake.requests.length, 1);
});

void test('AnthropicApiExecutor records a physical response before validating its telemetry', async () => {
    const traces: LlmRawTraceRecordInput[] = [];
    const invalidResponse = {
        ...response([{type: 'text', text: validFinalText}]),
        tokenUsage: {inputTokens: 5} as RunTokenUsage,
    };
    const fake = new FakeAnthropicApiClient([invalidResponse]);
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        executor.run('hi', ctx({
            rawTraceRecorder: async (input) => {
                traces.push(input);
            },
        })),
        /complete token telemetry/u,
    );
    assert.deepEqual(traces.map((event) => event.kind), [
        'provider_request',
        'provider_response',
    ]);
    assert.deepEqual(
        (traces[1]?.payload as {response: unknown}).response,
        invalidResponse,
    );
});

void test('AnthropicApiExecutor includes a generated custom schema contract exactly once', async () => {
    const responseSchema = {
        type: 'object',
        properties: {summary: {type: 'string'}},
        required: ['summary'],
        additionalProperties: false,
    };
    const validStructuredText = JSON.stringify({summary: 'done'});
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: validStructuredText}]),
    ]);
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    const result = await executor.run('summarize', ctx({responseSchema}));

    assert.equal(result.output, validStructuredText);
    const system = fake.requests[0]?.system;
    assert.ok(Array.isArray(system));
    const systemText = system[0]?.text ?? '';
    const schemaFragment = '"properties":{"summary":{"type":"string"}}';
    assert.equal(systemText.split(schemaFragment).length - 1, 1);
    assert.deepEqual(system[0]?.cache_control, {type: 'ephemeral'});
});

void test('AnthropicApiExecutor executes tools once and decrements the aggregate output cap across physical calls', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{
            type: 'tool_use',
            id: 'tool_1',
            name: 'lookup',
            input: {id: 7},
        }], usage(4, 2)),
        response([{type: 'text', text: validFinalText}], usage(8, 3)),
    ]);
    const {
        service: catalog,
        invocations,
        toolSpecOverrides,
        toolCallOverrides,
    } = makeCatalog({
        tools: [{
            name: 'lookup',
            description: 'Look up one record.',
            input_schema: {
                type: 'object',
                properties: {id: {type: 'number'}},
                required: ['id'],
                additionalProperties: false,
            },
        }],
        invoke: async () => ({
            content: '{"secret":"visible-in-memory"}',
            isError: false,
            status: 'success',
            turnDirective: 'suppress_reply_on_success',
        }),
    });
    const sessions = makeSessions();
    const retries: number[] = [];
    const boundIntegrationCredentials = new Map();
    const executor = new AnthropicApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    const result = await executor.run('use tool', ctx({
        maxOutputTokens: 8,
        mcpBoundIntegrationCredentials: boundIntegrationCredentials,
        providerBudget: {
            async reserve(input) {
                retries.push(input.retry);
                return {attemptId: `physical-${input.retry}`};
            },
            async settle() {},
            async release() {},
            async chargeUnknown() {},
        },
    }));

    assert.equal(result.output, validFinalText);
    assert.equal(result.turnDirective, 'suppress_reply_on_success');
    assert.deepEqual(invocations, [{name: 'lookup', args: {id: 7}}]);
    assert.equal(
        toolSpecOverrides[0]?.boundIntegrationCredentials,
        boundIntegrationCredentials,
    );
    assert.equal(
        toolCallOverrides[0]?.boundIntegrationCredentials,
        boundIntegrationCredentials,
    );
    assert.equal(fake.requests.length, 2);
    assert.equal(fake.requests[0]?.model, 'claude-exact');
    assert.equal(fake.requests[1]?.model, 'claude-exact');
    assert.equal(fake.requests[0]?.max_tokens, 8);
    assert.equal(fake.requests[1]?.max_tokens, 6);
    assert.deepEqual(retries, [0, 1]);
    const secondTurnLastMessage = fake.requests[1]?.messages.at(-1);
    assert.equal(secondTurnLastMessage?.role, 'user');
    assert.equal(
        secondTurnLastMessage?.content[0]?.type === 'tool_result'
            ? secondTurnLastMessage.content[0].content
            : null,
        '{"secret":"visible-in-memory"}',
    );
    const persisted = sessions.histories
        .get('anthropic-session-100')
        ?.flatMap((message) =>
            Array.isArray(message.content) ? message.content : []);
    assert.equal(
        persisted?.some((block) =>
            isToolResultBlock(block)
            && block.content === '{"secret":"visible-in-memory"}'),
        true,
    );
    assert.deepEqual(
        {
            inputTokens: result.tokenUsage?.inputTokens,
            outputTokens: result.tokenUsage?.outputTokens,
        },
        {inputTokens: 12, outputTokens: 5},
    );
});

void test('AnthropicApiExecutor reserves tools-disabled finalization and schema retries after the per-agent tool-round limit', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{
            type: 'tool_use',
            id: 'tool_1',
            name: 'lookup',
            input: {id: 7},
        }]),
        response([{type: 'text', text: 'not json'}]),
        response([{type: 'text', text: validFinalText}]),
    ]);
    const {service: catalog, invocations} = makeCatalog({
        tools: [{
            name: 'lookup',
            description: 'Look up one record.',
            input_schema: {
                type: 'object',
                properties: {id: {type: 'number'}},
                required: ['id'],
                additionalProperties: false,
            },
        }],
    });
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({llmApiMaxToolIterations: 8}),
        makeFactory(fake),
    );

    const result = await executor.run('use tool', ctx({
        apiMaxToolIterations: 1,
    }));

    assert.equal(result.output, validFinalText);
    assert.deepEqual(invocations, [{name: 'lookup', args: {id: 7}}]);
    assert.equal(fake.requests.length, 3);
    assert.equal(fake.requests[0]?.tools?.[0]?.name, 'lookup');
    assert.equal(fake.requests[1]?.tools, undefined);
    assert.equal(fake.requests[2]?.tools, undefined);
});

void test('AnthropicApiExecutor rejects tool calls returned during tools-disabled finalization without dispatching them', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{
            type: 'tool_use',
            id: 'tool_1',
            name: 'lookup',
            input: {id: 1},
        }]),
        response([{
            type: 'tool_use',
            id: 'tool_2',
            name: 'lookup',
            input: {id: 2},
        }]),
    ]);
    const {service: catalog, invocations} = makeCatalog({
        tools: [{
            name: 'lookup',
            description: 'Look up one record.',
            input_schema: {
                type: 'object',
                properties: {id: {type: 'number'}},
                required: ['id'],
                additionalProperties: false,
            },
        }],
    });
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        executor.run('use tool', ctx({apiMaxToolIterations: 1})),
        /tool calls after tools were disabled for finalization/u,
    );
    assert.deepEqual(invocations, [{name: 'lookup', args: {id: 1}}]);
    assert.equal(fake.requests[1]?.tools, undefined);
});

void test('AnthropicApiExecutor retries only a malformed response contract and never changes the requested model', async () => {
    const fake = new FakeAnthropicApiClient([
        response([{type: 'text', text: 'not json'}], usage(2, 1)),
        response([{type: 'text', text: validFinalText}], usage(4, 2)),
    ]);
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    const result = await executor.run('reply', ctx({
        model: 'claude-immutable',
        maxOutputTokens: 10,
    }));

    assert.equal(result.output, validFinalText);
    assert.deepEqual(
        fake.requests.map((request) => request.model),
        ['claude-immutable', 'claude-immutable'],
    );
    assert.equal(fake.requests[1]?.max_tokens, 9);
    const retry = fake.requests[1]?.messages.at(-1);
    assert.equal(retry?.role, 'user');
    assert.match(
        retry?.content[0]?.type === 'text'
            ? retry.content[0].text
            : '',
        /required JSON schema/u,
    );
});

void test('AnthropicApiExecutor propagates AbortSignal and charges an interrupted physical request as unknown', async () => {
    let started: (() => void) | null = null;
    const didStart = new Promise<void>((resolve) => {
        started = resolve;
    });
    const client: AnthropicApiClient = {
        createMessage: async (
            _request: AnthropicMessagesRequest,
            options: AnthropicApiOptions,
        ) => {
            started?.();
            return new Promise<AnthropicMessagesResponse>((_resolve, reject) => {
                options.signal.addEventListener('abort', () => {
                    reject(
                        options.signal.reason instanceof Error
                            ? options.signal.reason
                            : new Error('aborted'),
                    );
                }, {once: true});
            });
        },
    };
    const controller = new AbortController();
    const budgetEvents: string[] = [];
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(client),
    );
    const run = executor.run('wait', ctx({
        signal: controller.signal,
        providerBudget: {
            async reserve() {
                budgetEvents.push('reserve');
                return {attemptId: 'physical-1'};
            },
            async settle() {},
            async release() {},
            async chargeUnknown(id) {
                budgetEvents.push(`unknown:${id}`);
            },
        },
    }));
    await didStart;
    controller.abort(new Error('workflow cancelled'));

    await assert.rejects(run, /workflow cancelled|aborted/u);
    assert.deepEqual(budgetEvents, ['reserve', 'unknown:physical-1']);
});

void test('AnthropicApiExecutor releases a reservation when cancellation wins before dispatch', async () => {
    const fake = new FakeAnthropicApiClient([]);
    const controller = new AbortController();
    const budgetEvents: string[] = [];
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        executor.run('cancel', ctx({
            signal: controller.signal,
            providerBudget: {
                async reserve() {
                    budgetEvents.push('reserve');
                    controller.abort(new Error('cancelled before dispatch'));
                    return {attemptId: 'physical-1'};
                },
                async settle() {},
                async release(id) {
                    budgetEvents.push(`release:${id}`);
                },
                async chargeUnknown(id) {
                    budgetEvents.push(`unknown:${id}`);
                },
            },
        })),
        /cancelled before dispatch|aborted/u,
    );

    assert.equal(fake.requests.length, 0);
    assert.deepEqual(budgetEvents, ['reserve', 'release:physical-1']);
});

void test('AnthropicApiExecutor rejects non-Anthropic credentials and unsupported parameters before dispatch', async () => {
    const fake = new FakeAnthropicApiClient([]);
    const {service: catalog} = makeCatalog();
    const executor = new AnthropicApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        executor.run('hi', ctx({accessToken: 'sk-openai-test'})),
        (error: unknown) => error instanceof LlmCredentialError
            && error.tokenKind === 'openai-key',
    );
    await assert.rejects(
        executor.run('hi', ctx({reasoningEffort: 'high'})),
        /does not support reasoningEffort/u,
    );
    await assert.rejects(
        executor.run('hi', ctx({
            llmParameters: {
                apiKey: 'must-not-appear-in-yaml',
            } as unknown as WorkflowLlmProviderParameters,
        })),
        /unrecognized key|Unrecognized key/u,
    );
    assert.equal(fake.requests.length, 0);
});

function isToolResultBlock(
    value: unknown,
): value is {type: 'tool_result'; content: string} {
    return typeof value === 'object'
        && value !== null
        && 'type' in value
        && value.type === 'tool_result'
        && 'content' in value
        && typeof value.content === 'string';
}
