import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {createHarness} from '../memory/memory-harness';
import {
    AxCodexApiClient,
    CodexApiExecutorService,
    isOpenAiStrictResponseSchemaSupported,
    type AxCodexClientParams,
    type CodexApiClientFactory,
} from '../../../src/features/agents/llm/executors/api/codex.executor';
import {LlmCredentialError} from '../../../src/features/agents/llm/executors/api/credentials';
import {StaleSessionError} from '../../../src/features/agents/llm/contracts/executor.errors';
import {
    ContinuationContractError,
} from '../../../src/features/agents/llm/continuations/continuation-coordinator';
import {ContinuationOutcomeUncertainError} from '../../../src/features/agents/llm/continuations/continuation.errors';
import type {
    ApiChatClient,
    ApiChatRequest,
    ApiChatResponse,
    ApiChatOptions,
    ApiFetch,
} from '../../../src/features/agents/llm/executors/api/ax-shared';
import type {
    LlmContinuationStore,
} from '../../../src/features/agents/llm/sessions/llm-continuation.store';
import type {
    LlmContinuationAccess,
    OpenAiContinuationState,
    OpenAiInputItem,
} from '../../../src/features/agents/llm/sessions/llm-continuation.types';
import type {McpToolCatalogService, OpenAiResponsesToolSpec} from '../../../src/features/mcp/server/mcp-tool-catalog.service';
import type {McpSocketHandlerOverride} from '../../../src/features/mcp/server/mcp-server.service';
import type {McpToolContext, McpToolGrant, McpWorkflowRunContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {ToolDispatchResult} from '../../../src/features/mcp/server/mcp-tool-dispatch';
import type {
    LlmRawTraceRecordInput,
    LlmRunContext,
} from '../../../src/features/agents/llm/contracts/executor.types';
import type {LlmExecutionEvent} from '../../../src/features/agents/llm/executors/cli/stream-events';
import {createAppConfig} from '../../helpers/config.helper';
import type {AgentConfig} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {WorkflowTypedFailureError} from '../../../src/features/workflows/runtime/workflow-node.error';
import {ContextCompactionError} from '../../../src/features/agents/llm/internal/direct-context-compaction';

class FakeApiClient implements ApiChatClient {
    public readonly calls: ApiChatRequest[] = [];
    public readonly options: ApiChatOptions[] = [];

    constructor(private readonly queued: ApiChatResponse[]) {}

    chat(request: ApiChatRequest, options: ApiChatOptions): Promise<ApiChatResponse> {
        this.calls.push(request);
        this.options.push(options);
        const next = this.queued.shift();
        if (!next) return Promise.reject(new Error('FakeApiClient ran out of queued responses'));
        return Promise.resolve(next);
    }
}

function makeFactory(fake: FakeApiClient): CodexApiClientFactory {
    return () => fake;
}

function makeSessions(
    sourceIds: readonly string[] = [],
    options: {
        readyError?: Error;
        saveError?: Error;
        sessionPrefix?: string;
        snapshotStateDigest?: string;
        sourceUsage?: 'interactive' | 'workflow';
        sourceAgentName?: string;
        sourceScopeId?: string | null;
        sourceRemoteId?: string | null;
        sourceLastInputTokens?: number;
        sourceLastOutputTokens?: number;
    } = {},
): LlmContinuationStore & {
    histories: Map<string, OpenAiInputItem[]>;
    remoteIds: Map<string, string>;
    parentIds: Map<string, string | null>;
    credentialSources: Map<string, string | null>;
    lastInputTokens: Map<string, number | null>;
} {
    let nextId = 100;
    const histories = new Map<string, OpenAiInputItem[]>(sourceIds.map((id) => [id, []]));
    const remoteIds = new Map<string, string>();
    const parentIds = new Map<string, string | null>();
    const credentialSources = new Map<string, string | null>();
    const usages = new Map<string, 'interactive' | 'workflow'>();
    const agentNames = new Map<string, string>();
    const scopeIds = new Map<string, string | null>();
    const lastInputTokens = new Map<string, number | null>();
    const lastOutputTokens = new Map<string, number | null>();
    for (const id of sourceIds) {
        if (options.sourceRemoteId !== null) remoteIds.set(id, options.sourceRemoteId ?? `resp_${id}`);
        usages.set(id, options.sourceUsage ?? 'interactive');
        agentNames.set(id, options.sourceAgentName ?? 'assistant');
        scopeIds.set(id, options.sourceScopeId ?? null);
        lastInputTokens.set(id, options.sourceLastInputTokens ?? null);
        lastOutputTokens.set(id, options.sourceLastOutputTokens ?? null);
    }
    const store = {
        histories,
        remoteIds,
        parentIds,
        credentialSources,
        lastInputTokens,
        assertReady: () => {
            if (options.readyError) throw options.readyError;
        },
        allocateId: () => `${options.sessionPrefix ?? 'local-session'}-${nextId++}`,
        load: async (params: {
            id: string;
            usage: 'interactive' | 'workflow';
            access: LlmContinuationAccess;
            agentName?: string;
            scopeId?: string | null;
        }) => {
            if (!histories.has(params.id) && !remoteIds.has(params.id)) return null;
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
            return {
                id: params.id,
                parentId: parentIds.get(params.id) ?? null,
                usage,
                access: params.access,
                agentName,
                scopeId,
                state: {
                    kind: 'openai_responses_input' as const,
                    input: histories.get(params.id) ?? [],
                    remoteId: remoteIds.get(params.id) ?? null,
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
            usage: 'interactive' | 'workflow';
            access: LlmContinuationAccess;
            agentName: string;
            scopeId: string | null;
            state: OpenAiContinuationState;
        }) => {
            if (options.saveError) throw options.saveError;
            const sessionId = params.id ?? `${options.sessionPrefix ?? 'local-session'}-${nextId++}`;
            histories.set(sessionId, params.state.input);
            parentIds.set(sessionId, params.parentId);
            credentialSources.set(sessionId, params.access.credentialSource);
            usages.set(sessionId, params.usage);
            agentNames.set(sessionId, params.agentName);
            scopeIds.set(sessionId, params.scopeId);
            lastInputTokens.set(sessionId, params.state.lastInputTokens ?? null);
            lastOutputTokens.set(sessionId, params.state.lastOutputTokens ?? null);
            if (params.state.remoteId) remoteIds.set(sessionId, params.state.remoteId);
            else remoteIds.delete(sessionId);
            return {
                id: sessionId,
                stateDigest: options.snapshotStateDigest
                    ?? `sha256:${'a'.repeat(64)}`,
                usage: params.usage,
                expiresAt: new Date('2026-08-11T00:00:00.000Z'),
                access: params.access,
            };
        },
    };
    return store as unknown as LlmContinuationStore & {
        histories: Map<string, OpenAiInputItem[]>;
        remoteIds: Map<string, string>;
        parentIds: Map<string, string | null>;
        credentialSources: Map<string, string | null>;
        lastInputTokens: Map<string, number | null>;
    };
}

function makeCatalog(overrides: Partial<{
    tools: OpenAiResponsesToolSpec[];
    invoke: (name: string, args: unknown) => Promise<ToolDispatchResult>;
}> = {}): {
    service: McpToolCatalogService;
    invocations: Array<{name: string; args: unknown}>;
    toolSpecCalls: Array<{agent: string; context: McpToolContext; override: McpSocketHandlerOverride | undefined}>;
    toolCalls: Array<{
        agent: string;
        name: string;
        args: unknown;
        context: McpToolContext;
        override: McpSocketHandlerOverride | undefined;
    }>;
} {
    const invocations: Array<{name: string; args: unknown}> = [];
    const toolSpecCalls: Array<{agent: string; context: McpToolContext; override: McpSocketHandlerOverride | undefined}> = [];
    const toolCalls: Array<{
        agent: string;
        name: string;
        args: unknown;
        context: McpToolContext;
        override: McpSocketHandlerOverride | undefined;
    }> = [];
    const tools = overrides.tools ?? [];
    const invoke = overrides.invoke ?? (async (name) => ({content: `result for ${name}`, isError: false, status: 'success'}));
    const service = {
        getToolSpecsForOpenAI: async (
            agent: string,
            context: McpToolContext,
            override: McpSocketHandlerOverride | undefined,
        ) => {
            toolSpecCalls.push({agent, context, override});
            return tools;
        },
        invokeTool: async (
            agent: string,
            name: string,
            args: unknown,
            context: McpToolContext,
            override: McpSocketHandlerOverride | undefined,
        ) => {
            invocations.push({name, args});
            toolCalls.push({agent, name, args, context, override});
            return invoke(name, args);
        },
        listTools: async () => [],
        getToolSpecsForAnthropic: async () => [],
    } as unknown as McpToolCatalogService;
    return {service, invocations, toolSpecCalls, toolCalls};
}

function ctx(overrides: Partial<LlmRunContext> = {}): LlmRunContext {
    return {
        agent: 'assistant',
        mode: 'direct',
        accessToken: 'sk-test-openai-key',
        model: 'gpt-test',
        scopeSource: 'slack',
        userId: 'caller-1',
        llmCredentialOwnerUserId: 'user-1',
        llmCredentialSource: 'personal',
        continuationBinding: {usage: 'interactive', bindingDigest: null},
        ...overrides,
    };
}

const validFinalText = JSON.stringify({result: 'ok', suggestedPrompts: null, threadTitle: null});
const validContextCompact = JSON.stringify({
    version: 1,
    currentTask: 'Finish the active task.',
    completedWork: ['Inspected the repository.'],
    decisions: ['Keep the existing continuation id.'],
    facts: ['The source session is near its context limit.'],
    pendingWork: ['Return the final answer.'],
    recentToolState: [],
});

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

void test('CodexApiExecutor: returns a local continuation id and stores the provider response id', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_abc',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: {inputTokens: 10, cachedInputTokens: null, outputTokens: 3},
    }]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions();
    const liveEvents: LlmExecutionEvent[] = [];
    const exec = new CodexApiExecutorService(catalog, sessions, createAppConfig(), makeFactory(fake));
    const result = await exec.run('hi', ctx({
        reasoningEffort: 'xhigh',
        maxOutputTokens: 64,
        onEvent: (event) => liveEvents.push(event),
    }));
    assert.equal(result.output, validFinalText);
    assert.equal(result.sessionId, 'local-session-100');
    assert.deepEqual(result.continuation, {
        kind: 'fresh',
        continuationId: 'local-session-100',
    });
    assert.deepEqual(result.continuationSnapshot, {
        id: 'local-session-100',
        stateDigest: `sha256:${'a'.repeat(64)}`,
        usage: 'interactive',
        expiresAt: new Date('2026-08-11T00:00:00.000Z'),
        access: {teamId: null},
    });
    assert.equal(fake.calls[0]?.reasoningEffort, 'xhigh');
    assert.equal(fake.calls[0]?.maxOutputTokens, 64);
    assert.deepEqual(result.tokenUsage, {inputTokens: 10, cachedInputTokens: null, outputTokens: 3});
    assert.deepEqual(sessions.histories.get('local-session-100'), []);
    assert.equal(sessions.remoteIds.get('local-session-100'), 'resp_abc');
    assert.equal(sessions.lastInputTokens.get('local-session-100'), 10);
    assertContinuationEventsRedacted(liveEvents, 'local-session-100');
    assertContinuationEventsRedacted(result.events ?? [], 'local-session-100');
});

void test('CodexApiExecutor: disabled continuation does not persist a session', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_disabled',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions();
    const exec = new CodexApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    const result = await exec.run('hi', ctx({
        continuation: {kind: 'disabled'},
    }));

    assert.equal(result.sessionId, null);
    assert.deepEqual(result.continuation, {kind: 'none'});
    assert.equal(result.continuationSnapshot, undefined);
    assert.equal(sessions.histories.size, 0);
});

void test('CodexApiExecutor compacts the current stateful session before the next turn', async () => {
    const memoryDeliveries: number[] = [];
    const fake = new FakeApiClient([{
        remoteId: 'resp_compact',
        text: validContextCompact,
        functionCalls: [],
        tokenUsage: {inputTokens: 165, cachedInputTokens: null, outputTokens: 7},
    }, {
        remoteId: 'resp_final',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: {inputTokens: 35, cachedInputTokens: null, outputTokens: 3},
    }]);
    const sessions = makeSessions(['near-limit'], {sourceLastInputTokens: 130, sourceLastOutputTokens: 10});
    const {service: catalog} = makeCatalog();
    const executor = new CodexApiExecutorService(
        catalog,
        sessions,
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionMaxOutputTokens: 20,
            llmContextCompactionModelContextWindows: {codex: {'gpt-test': 200}},
        }),
        makeFactory(fake),
    );

    const result = await executor.run('new request', ctx({
        onMemoryContextDelivery: () => { memoryDeliveries.push(fake.calls.length); return Promise.resolve(); },
        systemPrompt: 'Original identity.',
        continuation: {
            kind: 'branch',
            sourceContinuationId: 'near-limit',
            policy: 'required',
        },
    }));

    assert.equal(result.output, validFinalText);
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(memoryDeliveries,[1]);
    assert.equal(fake.calls[0]?.maxOutputTokens, 20);
    assert.deepEqual(fake.calls[0]?.functions, []);
    assert.equal(fake.calls[0]?.previousResponseId, 'resp_near-limit');
    assert.equal(fake.calls[0]?.responseFormat, 'json_schema');
    assert.ok(fake.calls[0]?.responseSchema);
    assert.match(fake.calls[0]?.instructions ?? '', /Compact the current conversation/u);
    assert.match(JSON.stringify(fake.calls[0]?.messages.at(-1)), /\bJSON\b/u);
    assert.equal(JSON.stringify(fake.calls[0]?.messages).includes('new request'), false);
    assert.match(fake.calls[1]?.instructions ?? '', /^Original identity\./u);
    assert.equal(fake.calls[1]?.previousResponseId, null);
    assert.equal(JSON.stringify(fake.calls[1]?.messages).includes('Finish the active task.'), true);
    assert.equal(JSON.stringify(fake.calls[1]?.messages).includes('new request'), true);
    assert.equal(result.tokenUsage?.inputTokens, 200);
    assert.equal(result.tokenUsage?.outputTokens, 10);
});

void test('CodexApiExecutor fails closed when the compact response is invalid', async () => {
    let memoryDeliveries = 0;
    const fake = new FakeApiClient([{
        remoteId: 'resp_compact_invalid_1',
        text: '{"version":1}',
        functionCalls: [],
        tokenUsage: {inputTokens: 160, cachedInputTokens: null, outputTokens: 3},
    }, {
        remoteId: 'resp_compact_invalid_2',
        text: 'still not json',
        functionCalls: [],
        tokenUsage: {inputTokens: 161, cachedInputTokens: null, outputTokens: 4},
    }]);
    const sessions = makeSessions(['near-limit'], {sourceLastInputTokens: 150});
    const {service: catalog} = makeCatalog();
    const executor = new CodexApiExecutorService(
        catalog,
        sessions,
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionModelContextWindows: {codex: {'gpt-test': 200}},
        }),
        makeFactory(fake),
    );

    await assert.rejects(
        executor.run('new request', ctx({
            onMemoryContextDelivery: () => { memoryDeliveries += 1; return Promise.resolve(); },
            continuation: {
                kind: 'branch',
                sourceContinuationId: 'near-limit',
                policy: 'required',
            },
        })),
        (error: unknown) => error instanceof ContextCompactionError
            && error.code === 'context_compaction_failed',
    );
    assert.equal(fake.calls.length, 2);
    assert.equal(memoryDeliveries,0);
    assert.deepEqual(fake.calls[1]?.messages, fake.calls[0]?.messages);
    assert.deepEqual(fake.calls[0]?.functions, []);
    assert.deepEqual(fake.calls[1]?.functions, []);
});

void test('CodexApiExecutor does not semantic-retry compact telemetry failures', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_compact_without_usage',
        text: validContextCompact,
        functionCalls: [],
        tokenUsage: null,
    }, {
        remoteId: 'must_not_dispatch',
        text: validContextCompact,
        functionCalls: [],
        tokenUsage: {inputTokens: 1, cachedInputTokens: null, outputTokens: 1},
    }]);
    const executor = new CodexApiExecutorService(
        makeCatalog().service,
        makeSessions(['near-limit'], {sourceLastInputTokens: 150}),
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionModelContextWindows: {codex: {'gpt-test': 200}},
        }),
        makeFactory(fake),
    );

    await assert.rejects(
        executor.run('new request', ctx({
            maxOutputTokens: 30,
            continuation: {
                kind: 'branch',
                sourceContinuationId: 'near-limit',
                policy: 'required',
            },
        })),
        /Compact response omitted output-token telemetry/u,
    );
    assert.equal(fake.calls.length, 1);
});

void test('CodexApiExecutor retries one invalid compact without replaying a fulfilled tool turn', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_tool',
        text: null,
        functionCalls: [{id: 'call_lookup', name: 'lookup', args: {id: 7}}],
        tokenUsage: {inputTokens: 130, cachedInputTokens: null, outputTokens: 2},
    }, {
        remoteId: 'resp_compact_invalid',
        text: '{"version":1}',
        functionCalls: [],
        tokenUsage: {inputTokens: 171, cachedInputTokens: null, outputTokens: 4},
    }, {
        remoteId: 'resp_compact_valid',
        text: validContextCompact,
        functionCalls: [],
        tokenUsage: {inputTokens: 170, cachedInputTokens: null, outputTokens: 5},
    }, {
        remoteId: 'resp_final',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: {inputTokens: 30, cachedInputTokens: null, outputTokens: 3},
    }]);
    const reservedOutputTokens: Array<number | null> = [];
    const reservedRetries: number[] = [];
    const settledOutputTokens: Array<number | null> = [];
    let reservation = 0;
    const {service: catalog, invocations} = makeCatalog({
        invoke: async () => ({content: 'lookup result', isError: false, status: 'success'}),
    });
    const executor = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionMaxOutputTokens: 10,
            llmContextCompactionModelContextWindows: {codex: {'gpt-test': 200}},
        }),
        makeFactory(fake),
    );

    const result = await executor.run('use the lookup', ctx({
        maxOutputTokens: 30,
        providerBudget: {
            async reserve(input) {
                reservedOutputTokens.push(input.maxOutputTokens);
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
    assert.equal(fake.calls.length, 4);
    assert.equal(fake.calls[1]?.previousResponseId, 'resp_tool');
    assert.equal(fake.calls[2]?.previousResponseId, 'resp_tool');
    assert.deepEqual(fake.calls[1]?.functions, []);
    assert.deepEqual(fake.calls[2]?.functions, []);
    assert.equal(fake.calls[1]?.responseFormat, 'json_schema');
    assert.ok(fake.calls[1]?.responseSchema);
    assert.equal(JSON.stringify(fake.calls[1]?.messages).includes('call_lookup'), true);
    assert.equal(JSON.stringify(fake.calls[1]?.messages).includes('lookup result'), true);
    assert.deepEqual(fake.calls[2]?.messages, fake.calls[1]?.messages);
    assert.equal(fake.calls[3]?.previousResponseId, null);
    assert.deepEqual(fake.calls[3]?.messages.slice(1), fake.calls[0]?.messages);
    assert.equal(JSON.stringify(fake.calls[3]?.messages).includes('call_lookup'), false);
    assert.equal(JSON.stringify(fake.calls[3]?.messages).includes('lookup result'), false);
    assert.equal(JSON.stringify(fake.calls[3]?.messages).includes('authoritative for this interrupted turn'), true);
    assert.equal(JSON.stringify(fake.calls[3]?.messages).includes('Finish the active task.'), true);
    assert.equal(fake.calls[3]?.maxOutputTokens, 19);
    assert.deepEqual(reservedOutputTokens, [30, 10, 10, 19]);
    assert.deepEqual(reservedRetries, [0, 1, 2, 3]);
    assert.deepEqual(settledOutputTokens, [2, 4, 5, 3]);
    assert.equal(result.tokenUsage?.inputTokens, 501);
    assert.equal(result.tokenUsage?.outputTokens, 14);
});

void test('CodexApiExecutor replay-fences successful tool calls after compaction', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const payload = (a: number): string => JSON.stringify({entity:'Note',id:`note-${a}`,data:{body:`raw:${a}`}});
    const replayOrigins: Array<string | undefined> = [];
    const originalArgs = {record: {z: 3, a: 1}};
    const reorderedArgs = {record: {a: 1, z: 3}};
    const differentArgs = {record: {a: 2, z: 3}};
    const fake = new FakeApiClient([{
        remoteId: 'resp_tool',
        text: null,
        functionCalls: [{id: 'call_original', name: 'memory_recall', args: originalArgs}],
        tokenUsage: {inputTokens: 130, cachedInputTokens: null, outputTokens: 2},
    }, {
        remoteId: 'resp_compact',
        text: validContextCompact,
        functionCalls: [],
        tokenUsage: {inputTokens: 10, cachedInputTokens: null, outputTokens: 1},
    }, {
        remoteId: 'resp_replay_1',
        text: null,
        functionCalls: [{id: 'call_replay_1', name: 'memory_recall', args: reorderedArgs}],
        tokenUsage: {inputTokens: 1, cachedInputTokens: null, outputTokens: 1},
    }, {
        remoteId: 'resp_replay_2',
        text: null,
        functionCalls: [{id: 'call_replay_2', name: 'memory_recall', args: originalArgs}],
        tokenUsage: {inputTokens: 1, cachedInputTokens: null, outputTokens: 1},
    }, {
        remoteId: 'resp_different',
        text: null,
        functionCalls: [{id: 'call_different', name: 'memory_recall', args: differentArgs}],
        tokenUsage: {inputTokens: 1, cachedInputTokens: null, outputTokens: 1},
    }, {
        remoteId: 'resp_final',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: {inputTokens: 1, cachedInputTokens: null, outputTokens: 1},
    }]);
    const {service: catalog, invocations} = makeCatalog({
        invoke: async (_name, args) => {
            const a = (args as {record: {a: number}}).record.a;
            return {
                content: payload(a),
                isError: false,
                status: 'success',
            };
        },
    });
    const executor = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionModelContextWindows: {codex: {'gpt-test': 200}},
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
    assert.equal(fake.calls.length, 6);
    assert.match(JSON.stringify(fake.calls[3]?.messages), /raw:1/u);
    assert.match(JSON.stringify(fake.calls[4]?.messages), /raw:1/u);
    assert.match(JSON.stringify(fake.calls[5]?.messages), /raw:2/u);
    assert.equal(JSON.stringify(fake.calls).includes('persisted:1'), false);
    assert.deepEqual(
        result.events
            ?.filter((event) => event.kind === 'tool_result')
            .map((event) => event.kind === 'tool_result' ? event.output : null),
        [payload(1), payload(1), payload(1), payload(2)],
    );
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

void test('CodexApiExecutor does not replay-fence a failed pre-compaction tool call', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_tool_failed',
        text: null,
        functionCalls: [{id: 'call_failed', name: 'lookup', args: {id: 7}}],
        tokenUsage: {inputTokens: 130, cachedInputTokens: null, outputTokens: 2},
    }, {
        remoteId: 'resp_compact',
        text: validContextCompact,
        functionCalls: [],
        tokenUsage: {inputTokens: 10, cachedInputTokens: null, outputTokens: 1},
    }, {
        remoteId: 'resp_retry',
        text: null,
        functionCalls: [{id: 'call_retry', name: 'lookup', args: {id: 7}}],
        tokenUsage: {inputTokens: 1, cachedInputTokens: null, outputTokens: 1},
    }, {
        remoteId: 'resp_final',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: {inputTokens: 1, cachedInputTokens: null, outputTokens: 1},
    }]);
    let invocation = 0;
    const {service: catalog, invocations} = makeCatalog({
        invoke: async () => {
            invocation += 1;
            return invocation === 1
                ? {content: 'failed', isError: true, status: 'failure'}
                : {content: 'recovered', isError: false, status: 'success'};
        },
    });
    const executor = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({
            llmContextCompactionRemainingTokens: 50,
            llmContextCompactionModelContextWindows: {codex: {'gpt-test': 200}},
        }),
        makeFactory(fake),
    );

    const result = await executor.run('retry failed lookup', ctx());

    assert.equal(result.output, validFinalText);
    assert.equal(invocations.length, 2);
});

void test('CodexApiExecutor: active continuation does not require encrypted storage before dispatch', async () => {
    const fake = new FakeApiClient([]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions([], {readyError: new Error('encryption key unavailable')}),
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        () => exec.run('hi', ctx()),
        /ran out of queued responses/u,
    );
    assert.equal(fake.calls.length, 1);
});

void test('CodexApiExecutor reserves a conservative per-request input plus output bound before dispatch', async () => {
    const prompt = 'large-input-'.repeat(500);
    const fake = new FakeApiClient([{
        remoteId: 'resp_budget', text: validFinalText, functionCalls: [],
        tokenUsage: {inputTokens: 2_000, cachedInputTokens: 0, outputTokens: 10},
    }]);
    const reservations: Array<{maxInputTokens: number | null; maxOutputTokens: number | null}> = [];
    const settlements: string[] = [];
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({llmRetryInitialDelayMs: 0, llmRetryMaxDelayMs: 0}),
        makeFactory(fake),
    );
    await exec.run(prompt, ctx({
        maxOutputTokens: 100,
        providerBudget: {
            async reserve(input) { reservations.push({maxInputTokens: input.maxInputTokens, maxOutputTokens: input.maxOutputTokens}); return {attemptId: 'request-1'}; },
            async settle(id, usage) { settlements.push(`${id}:${usage.inputTokens}:${usage.outputTokens}`); },
            async release() {},
            async chargeUnknown(id) { settlements.push(`unknown:${id}`); },
        },
    }));
    assert.equal(reservations.length, 1);
    assert.ok((reservations[0]?.maxInputTokens ?? 0) >= Buffer.byteLength(prompt, 'utf8'));
    assert.equal(reservations[0]?.maxOutputTokens, 100);
    assert.ok((reservations[0]?.maxInputTokens ?? 0) > (reservations[0]?.maxOutputTokens ?? 0));
    assert.deepEqual(settlements, ['request-1:2000:10']);
});

void test('CodexApiExecutor maps supported immutable workflow parameters and keeps the stricter output cap', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_parameters',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: {inputTokens: 8, cachedInputTokens: 0, outputTokens: 3},
    }]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    await exec.run('hi', ctx({
        maxOutputTokens: 40,
        llmParameters: {
            temperature: 0.2,
            topP: 0.8,
            maxOutputTokens: 64,
            seed: 17,
        },
    }));

    assert.equal(fake.calls[0]?.temperature, 0.2);
    assert.equal(fake.calls[0]?.topP, 0.8);
    assert.equal(fake.calls[0]?.seed, 17);
    assert.equal(fake.calls[0]?.maxOutputTokens, 40);
});

void test('CodexApiExecutor rejects declared parameters it cannot map before dispatch', async () => {
    const fake = new FakeApiClient([]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        exec.run('hi', ctx({llmParameters: {frequencyPenalty: 0.5}})),
        /does not support workflow parameter\(s\): frequencyPenalty/u,
    );
    assert.equal(fake.calls.length, 0);
});

void test('CodexApiExecutor: persistence failure after dispatch has an uncertain snapshot phase', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_abc',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions([], {
        saveError: new Error('sqlite busy for local-session-100'),
    });
    const exec = new CodexApiExecutorService(catalog, sessions, createAppConfig(), makeFactory(fake));

    await assert.rejects(
        () => exec.run('hi', ctx()),
        (error: unknown) => isUncertainPhase(error, 'snapshot_persistence'),
    );
    assert.equal(fake.calls.length, 1);
    assert.equal(sessions.histories.has('local-session-100'), false);
});

void test('CodexApiExecutor: malformed persisted snapshot after dispatch has an uncertain artifact phase', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_abc',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions([], {snapshotStateDigest: 'invalid'});
    const exec = new CodexApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        () => exec.run('hi', ctx()),
        (error: unknown) => isUncertainPhase(error, 'artifact_capture'),
    );
    assert.equal(fake.calls.length, 1);
    assert.equal(sessions.histories.has('local-session-100'), true);
});

void test('CodexApiExecutor: missing public remote lineage after dispatch has an uncertain artifact phase', async () => {
    const fake = new FakeApiClient([{
        remoteId: null,
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions();
    const exec = new CodexApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        () => exec.run('hi', ctx()),
        (error: unknown) => isUncertainPhase(error, 'artifact_capture'),
    );
    assert.equal(fake.calls.length, 1);
    assert.equal(sessions.histories.has('local-session-100'), false);
});

void test('CodexApiExecutor: missing public lineage stops before another tool or model dispatch', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_first',
        text: null,
        functionCalls: [{id: 'call_first', name: 'echo', args: {step: 1}}],
        tokenUsage: null,
    }, {
        remoteId: null,
        text: null,
        functionCalls: [{id: 'call_second', name: 'echo', args: {step: 2}}],
        tokenUsage: null,
    }, {
        remoteId: 'resp_unexpected',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog, invocations} = makeCatalog();
    const sessions = makeSessions();
    const exec = new CodexApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        () => exec.run('use a tool', ctx()),
        (error: unknown) => isUncertainPhase(error, 'artifact_capture'),
    );
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(invocations, [{name: 'echo', args: {step: 1}}]);
    assert.equal(sessions.histories.has('local-session-100'), false);
});

void test('CodexApiExecutor: passes the API key and the configured base URL to the client', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_abc',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const seenParams: AxCodexClientParams[] = [];
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({codexApiBaseUrl: 'https://gateway.example/v1', llmApiTimeoutMs: 1234}),
        (params) => {
            seenParams.push(params);
            return fake;
        },
    );

    await exec.run('hi', ctx({accessToken: ' sk-proj-openai-key '}));

    assert.deepEqual(seenParams, [{
        apiKey: 'sk-proj-openai-key',
        apiURL: 'https://gateway.example/v1',
        model: 'gpt-test',
        proxyDispatcher: undefined,
        timeoutMs: 1234,
        streamResponses: true,
    }]);
});

void test('CodexApiExecutor: uses custom response schema and contract', async () => {
    const responseSchema = {
        type: 'object',
        properties: {
            summary: {type: 'string'},
            acceptanceCriteria: {type: 'array', items: {type: 'string'}},
            openQuestions: {type: 'array', items: {type: 'string'}},
        },
        required: ['summary', 'acceptanceCriteria', 'openQuestions'],
        additionalProperties: false,
    };
    const responseContract = 'Return exactly one task context JSON object.';
    const validStructuredText = JSON.stringify({
        summary: 'context',
        acceptanceCriteria: ['works'],
        openQuestions: [],
    });
    const fake = new FakeApiClient([
        {
            remoteId: 'resp_bad',
            text: JSON.stringify({summary: 'context', acceptanceCriteria: ['works']}),
            functionCalls: [],
            tokenUsage: null,
        },
        {
            remoteId: 'resp_good',
            text: validStructuredText,
            functionCalls: [],
            tokenUsage: null,
        },
    ]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), makeFactory(fake));

    const result = await exec.run('collect context', ctx({
        systemPrompt: 'You collect task context.',
        responseSchema,
        responseContract,
    }));

    assert.equal(result.output, validStructuredText);
    assert.equal(fake.calls.length, 2);
    assert.equal(
        fake.calls[0]?.instructions,
        `You collect task context.\n\nResponse contract:\n${responseContract}`,
    );
    assert.equal(fake.calls[1]?.instructions, fake.calls[0]?.instructions);
    assert.match(fake.calls[0]?.promptCacheKey ?? '', /^[0-9a-f]{64}$/u);
    assert.equal(fake.calls[1]?.promptCacheKey, fake.calls[0]?.promptCacheKey);
    assert.equal(fake.calls[0]?.responseFormat, 'json_schema');
    assert.deepEqual(fake.calls[0]?.responseSchema, responseSchema);
    assert.deepEqual(fake.calls[0]?.messages[0], {role: 'user', content: 'collect context'});
    assert.equal(fake.calls[0]?.messages.some((message) => message.role === 'system'), false);
    const retryMessage = fake.calls[1]?.messages.at(-1);
    assert.equal(retryMessage?.role, 'user');
    const retryContent = retryMessage?.content;
    if (typeof retryContent !== 'string') assert.fail('retry content must be a string');
    assert.match(retryContent, /required schema/);
});

void test('OpenAI strict response schema compatibility rejects unsupported constraints', () => {
    const supportedSchema = {
        type: 'object',
        properties: {
            summary: {type: 'string'},
            evidenceIndices: {
                type: 'array',
                items: {type: 'integer'},
            },
        },
        required: ['summary', 'evidenceIndices'],
        additionalProperties: false,
    };
    assert.equal(isOpenAiStrictResponseSchemaSupported(supportedSchema), true);
    assert.equal(isOpenAiStrictResponseSchemaSupported({
        type: 'object',
        properties: {
            summary: {$ref: '#/$defs/summary'},
        },
        required: ['summary'],
        additionalProperties: false,
        $defs: {
            summary: {type: 'string'},
        },
    }), true);

    const unsupportedSchemas: Record<string, unknown>[] = [
        {...supportedSchema, allOf: []},
        {...supportedSchema, if: {}},
        {...supportedSchema, then: {}},
        {
            ...supportedSchema,
            properties: {
                ...supportedSchema.properties,
                evidenceIndices: {
                    type: 'array',
                    items: {type: 'integer'},
                    uniqueItems: true,
                },
            },
        },
        {
            ...supportedSchema,
            properties: {
                ...supportedSchema.properties,
                summary: {type: 'string', minLength: 1},
            },
        },
        {
            ...supportedSchema,
            properties: {
                ...supportedSchema.properties,
                summary: {type: 'string', maxLength: 120},
            },
        },
        {
            ...supportedSchema,
            properties: {
                ...supportedSchema.properties,
                evidenceIndices: {type: 'array'},
            },
        },
        {
            ...supportedSchema,
            properties: {
                ...supportedSchema.properties,
                summary: {type: ['string', 'number']},
            },
        },
        {
            ...supportedSchema,
            properties: {
                ...supportedSchema.properties,
                summary: {$ref: 123},
            },
        },
        {
            ...supportedSchema,
            properties: {
                ...supportedSchema.properties,
                summary: {$ref: '#/$defs/missing'},
            },
        },
        {
            ...supportedSchema,
            properties: {
                ...supportedSchema.properties,
                summary: {type: 'string', unknownConstraint: true},
            },
        },
    ];
    for (const schema of unsupportedSchemas) {
        assert.equal(isOpenAiStrictResponseSchemaSupported(schema), false);
    }
});

void test('OpenAI strict schema compatibility enforces documented global boundaries', () => {
    assert.equal(isOpenAiStrictResponseSchemaSupported(nestedStrictObjectSchema(10)), true);
    assert.equal(isOpenAiStrictResponseSchemaSupported(nestedStrictObjectSchema(11)), false);

    assert.equal(isOpenAiStrictResponseSchemaSupported(strictObjectWithProperties(5_000)), true);
    assert.equal(isOpenAiStrictResponseSchemaSupported(strictObjectWithProperties(5_001)), false);

    assert.equal(isOpenAiStrictResponseSchemaSupported(strictObjectWithEnumProperties({
        a: ['x'.repeat(60_000)],
        b: ['y'.repeat(59_998)],
    })), true);
    assert.equal(isOpenAiStrictResponseSchemaSupported(strictObjectWithEnumProperties({
        a: ['x'.repeat(60_000)],
        b: ['y'.repeat(59_999)],
    })), false);

    assert.equal(isOpenAiStrictResponseSchemaSupported(strictEnumObject(
        enumValuesWithTotalStringLength(251, 15_000),
    )), true);
    assert.equal(isOpenAiStrictResponseSchemaSupported(strictEnumObject(
        enumValuesWithTotalStringLength(251, 15_001),
    )), false);

    assert.equal(isOpenAiStrictResponseSchemaSupported(strictObjectWithEnumProperties({
        a: Array.from({length: 500}, (_, index) => `a${index}`),
        b: Array.from({length: 500}, (_, index) => `b${index}`),
    })), true);
    assert.equal(isOpenAiStrictResponseSchemaSupported(strictObjectWithEnumProperties({
        a: Array.from({length: 500}, (_, index) => `a${index}`),
        b: Array.from({length: 501}, (_, index) => `b${index}`),
    })), false);
});

void test('CodexApiExecutor falls back to JSON mode while locally enforcing an unsupported response schema', async () => {
    const responseSchema = {
        type: 'object',
        properties: {
            confidence: {type: 'string', enum: ['low', 'high']},
            evidenceIndices: {
                type: 'array',
                items: {type: 'integer', minimum: 0},
                uniqueItems: true,
            },
            rationale: {type: 'string', minLength: 5, maxLength: 120},
        },
        required: ['confidence', 'evidenceIndices', 'rationale'],
        additionalProperties: false,
    };
    const validStructuredText = JSON.stringify({
        confidence: 'high',
        evidenceIndices: [0],
        rationale: 'Supported by direct evidence.',
    });
    const fake = new FakeApiClient([
        {
            remoteId: 'resp_invalid_draft',
            text: JSON.stringify({
                confidence: 'high',
                evidenceIndices: [0, 0],
                rationale: 'bad',
            }),
            functionCalls: [],
            tokenUsage: null,
        },
        {
            remoteId: 'resp_valid_draft',
            text: validStructuredText,
            functionCalls: [],
            tokenUsage: null,
        },
    ]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    const result = await exec.run('classify task', ctx({
        responseSchema,
        scopeSource: 'workflow',
    }));

    assert.equal(result.output, validStructuredText);
    assert.equal(fake.calls.length, 2);
    const effectiveInstructions = fake.calls[0]?.instructions;
    assert.ok(effectiveInstructions);
    assert.match(effectiveInstructions, /The object must match this JSON Schema:/u);
    assert.match(effectiveInstructions, /"uniqueItems":true/u);
    assert.equal(
        fake.calls[0]?.promptCacheKey,
        createHash('sha256').update(effectiveInstructions, 'utf8').digest('hex'),
    );
    for (const call of fake.calls) {
        assert.equal(call.responseFormat, 'json_object');
        assert.equal(call.responseSchema, undefined);
        assert.equal(call.instructions, effectiveInstructions);
        assert.equal(call.promptCacheKey, fake.calls[0]?.promptCacheKey);
    }
    const retryMessage = fake.calls[1]?.messages.at(-1);
    assert.equal(retryMessage?.role, 'user');
    assert.match(String(retryMessage?.content), /required JSON schema/u);
});

void test('CodexApiExecutor: fails after repeated invalid assistant replies instead of recording a successful fallback', async () => {
    const invalidResponse = {
        remoteId: 'resp_bad',
        text: 'Error: undefined',
        functionCalls: [],
        tokenUsage: null,
    };
    const fake = new FakeApiClient([invalidResponse, invalidResponse, invalidResponse]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), makeFactory(fake));

    await assert.rejects(exec.run('answer', ctx()), /Codex response did not match schema after 2 retries/u);
    assert.equal(fake.calls.length, 3);
});

void test('CodexApiExecutor: json_object tool followups carry their own JSON instruction', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_lookup', text: null,
        functionCalls: [{id: 'call_lookup', name: 'lookup', args: {}}], tokenUsage: null,
    }, {
        remoteId: 'resp_answer', text: '{"items":["done"]}',
        functionCalls: [], tokenUsage: null,
    }]);
    const {service: catalog, invocations} = makeCatalog();
    const executor = new CodexApiExecutorService(catalog, makeSessions(),
        createAppConfig(), makeFactory(fake));
    await executor.run('Look up the answer.', ctx({
        scopeSource: 'workflow',
        responseSchema: {
            type: 'object', properties: {items: {type: 'array', items: {type: 'string'}, uniqueItems: true}},
            required: ['items'], additionalProperties: false,
        },
    }));
    assert.equal(invocations.length, 1);
    assert.equal(fake.calls.length, 2);
    const followup = fake.calls[1];
    assert.equal(followup.previousResponseId, 'resp_lookup');
    assert.equal(followup.responseFormat, 'json_object');
    assert.ok(followup.messages.some((message) => message.role === 'function'
        && message.functionId === 'call_lookup' && message.result === 'result for lookup'));
    assert.ok(followup.messages.some((message) => message.role === 'user'
        && typeof message.content === 'string' && /\bjson\b/i.test(message.content)));
});

void test('CodexApiExecutor: appends a JSON hint into user messages for json_object fallback', async () => {
    const responseSchema = {
        type: 'object',
        properties: {
            confidence: {
                type: 'array',
                items: {type: 'string'},
                uniqueItems: true,
            },
        },
        required: ['confidence'],
        additionalProperties: false,
    };
    const fake = new FakeApiClient([{
        remoteId: 'resp_json_hint',
        text: JSON.stringify({confidence: ['high']}),
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    await exec.run('Summarize the evidence.', ctx({
        responseSchema,
        scopeSource: 'workflow',
    }));

    assert.equal(fake.calls[0]?.responseFormat, 'json_object');
    const sentMessage = fake.calls[0]?.messages[0];
    assert.equal(sentMessage?.role, 'user');
    assert.ok(
        sentMessage
        && sentMessage.role === 'user'
        && typeof sentMessage.content === 'string',
    );
    assert.match(sentMessage.content, /\bjson\b/i);
    assert.match(sentMessage.content, /Summarize the evidence\./u);
});

void test('CodexApiExecutor: retries prose and trailing text in custom structured mode', async () => {
    const responseSchema = {
        type: 'object',
        properties: {
            summary: {type: 'string'},
            findings: {type: 'array', items: {type: 'string'}},
        },
        required: ['summary', 'findings'],
        additionalProperties: false,
    };
    const validStructuredText = JSON.stringify({
        summary: 'refined',
        findings: [],
    });
    const fake = new FakeApiClient([
        {
            remoteId: 'resp_trailing',
            text: `${validStructuredText}\n\nI also checked the report.`,
            functionCalls: [],
            tokenUsage: null,
        },
        {
            remoteId: 'resp_prose',
            text: `Here is the report: ${validStructuredText}`,
            functionCalls: [],
            tokenUsage: null,
        },
        {
            remoteId: 'resp_valid',
            text: validStructuredText,
            functionCalls: [],
            tokenUsage: null,
        },
    ]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), makeFactory(fake));

    const result = await exec.run('refine report', ctx({
        responseSchema,
        responseContract: 'Return exactly one JSON object.',
    }));

    assert.equal(result.output, validStructuredText);
    assert.equal(fake.calls.length, 3);
});

void test('CodexApiExecutor: accepts a direct structured response without provider schema', async () => {
    const responseContract = 'Return exactly one workflow analysis JSON object.';
    const validStructuredText = JSON.stringify({
        workflowRunId: 'wf-1',
        summary: 'checked',
        evidence: [],
        findings: [],
        researchNotes: [],
    });
    const fake = new FakeApiClient([{
        remoteId: 'resp_direct',
        text: validStructuredText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), makeFactory(fake));

    const result = await exec.run('analyze workflow', ctx({
        scopeSource: 'workflow',
        responseContract,
    }));

    assert.equal(result.output, validStructuredText);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.instructions, `Response contract:\n${responseContract}`);
    assert.equal(fake.calls[0]?.responseFormat, undefined);
    assert.equal(fake.calls[0]?.responseSchema, undefined);
});

void test('CodexApiExecutor: validates contract-only JSON without a fallback worker schema', async () => {
    const responseContract = 'Return exactly one workflow analysis JSON object.';
    const validStructuredText = JSON.stringify({
        workflowRunId: 'wf-1',
        summary: 'checked',
        evidence: [],
        findings: [],
        researchNotes: [],
    });
    const fake = new FakeApiClient([
        {
            remoteId: 'resp_prose',
            text: `Analysis result: ${validStructuredText}`,
            functionCalls: [],
            tokenUsage: null,
        },
        {
            remoteId: 'resp_direct',
            text: validStructuredText,
            functionCalls: [],
            tokenUsage: null,
        },
    ]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    const result = await exec.run('analyze workflow', ctx({
        scopeSource: 'workflow',
        responseContract,
    }));

    assert.equal(result.output, validStructuredText);
    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[0]?.responseFormat, undefined);
    assert.equal(fake.calls[0]?.responseSchema, undefined);
});

void test('CodexApiExecutor: retries transient terminated API streams', async () => {
    const fake = new FakeApiClient([]);
    const traces: LlmRawTraceRecordInput[] = [];
    let attempt = 0;
    const transientError = Object.assign(new TypeError('terminated'), {
        status: 503,
        responseBody: {code: 'temporarily_unavailable'},
        headers: {authorization: 'Bearer raw-admin-value'},
        accessToken: 'raw-admin-value',
    });
    const successfulResponse: ApiChatResponse = {
        remoteId: 'resp_after_retry',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    };
    fake.chat = (request: ApiChatRequest, options: ApiChatOptions): Promise<ApiChatResponse> => {
        fake.calls.push(request);
        fake.options.push(options);
        attempt += 1;
        if (attempt === 1) {
            return Promise.reject(transientError);
        }
        return Promise.resolve(successfulResponse);
    };
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), makeFactory(fake));

    const result = await exec.run('hi', ctx({
        rawTraceRecorder: async (input) => {
            traces.push(input);
            if (input.kind === 'provider_error') {
                throw new Error('raw trace storage unavailable');
            }
        },
    }));

    assert.equal(result.output, validFinalText);
    assert.equal(fake.calls.length, 2);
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
    assert.ok(traces.every((event) => event.sessionId === 'local-session-100'));
    assert.deepEqual(
        (traces[0]?.payload as {request: unknown}).request,
        fake.calls[0],
    );
    assert.deepEqual(
        (traces[3]?.payload as {response: unknown}).response,
        successfulResponse,
    );
    const capturedError = (traces[1]?.payload as {
        error: Record<string, unknown>;
    }).error;
    assert.match(String(capturedError.message), /terminated/u);
    assert.deepEqual(capturedError.responseBody, {code: 'temporarily_unavailable'});
    assert.deepEqual(capturedError.headers, {
        authorization: 'Bearer raw-admin-value',
    });
    assert.equal(capturedError.accessToken, 'raw-admin-value');
});

void test('CodexApiExecutor never replays a successful call after response trace failure', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_captured_once',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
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
        exec.run('hi', ctx({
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
    assert.equal(fake.calls.length, 1);
});

void test('CodexApiExecutor retries transient budgeted requests and accounts every physical attempt', async () => {
    const fake = new FakeApiClient([]);
    let attempt = 0;
    fake.chat = (request: ApiChatRequest, options: ApiChatOptions): Promise<ApiChatResponse> => {
        fake.calls.push(request);
        fake.options.push(options);
        attempt += 1;
        if (attempt === 1) {
            return Promise.reject(new TypeError('Network Error: fetch failed'));
        }
        return Promise.resolve({
            remoteId: 'resp_after_budgeted_retry',
            text: validFinalText,
            functionCalls: [],
            tokenUsage: {inputTokens: 9, cachedInputTokens: 0, outputTokens: 2},
        });
    };
    const retries: number[] = [];
    const budgetEvents: string[] = [];
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({
            llmRetryMaxAttempts: 3,
            llmRetryInitialDelayMs: 0,
            llmRetryMaxDelayMs: 0,
        }),
        makeFactory(fake),
    );

    const result = await exec.run('hi', ctx({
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
    }));

    assert.equal(result.output, validFinalText);
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(retries, [0, 1]);
    assert.deepEqual(budgetEvents, [
        'unknown:physical-0',
        'settle:physical-1',
    ]);
});

void test('CodexApiExecutor owns retries around Ax and audits each HTTP dispatch exactly once', async () => {
    let fetchCount = 0;
    const fetch: ApiFetch = async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
            return new Response(
                JSON.stringify({error: {message: 'temporarily unavailable'}}),
                {
                    status: 503,
                    statusText: 'Service Unavailable',
                    headers: {'content-type': 'application/json'},
                },
            );
        }
        const response = {
            id: 'resp_after_outer_retry',
            object: 'response',
            created: 1,
            model: 'gpt-test',
            output: [],
            usage: {
                input_tokens: 9,
                output_tokens: 2,
                total_tokens: 11,
                input_tokens_details: {cached_tokens: 0},
            },
        };
        const events = [
            {
                type: 'response.created',
                sequence_number: 0,
                response: {...response, usage: null},
            },
            {
                type: 'response.output_text.delta',
                sequence_number: 1,
                item_id: 'msg_1',
                output_index: 0,
                content_index: 0,
                delta: validFinalText,
            },
            {
                type: 'response.output_item.done',
                sequence_number: 2,
                output_index: 0,
                item: {
                    id: 'msg_1',
                    type: 'message',
                    status: 'completed',
                    role: 'assistant',
                    content: [],
                },
            },
            {
                type: 'response.completed',
                sequence_number: 3,
                response,
            },
        ];
        return new Response(
            `${events.map((event) => (
                `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
            )).join('')}data: [DONE]\n\n`,
            {status: 200, headers: {'content-type': 'text/event-stream'}},
        );
    };
    const factory: CodexApiClientFactory = (params) => new AxCodexApiClient({
        ...params,
        fetch,
    });
    const reserved: string[] = [];
    const terminal: string[] = [];
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({
            codexApiBaseUrl: 'https://api.openai.example/v1',
            llmRetryMaxAttempts: 2,
            llmRetryInitialDelayMs: 0,
            llmRetryMaxDelayMs: 0,
        }),
        factory,
    );

    const result = await exec.run('hi', ctx({
        providerBudget: {
            async reserve(input) {
                const attemptId = `http-${input.retry}`;
                reserved.push(attemptId);
                return {attemptId};
            },
            async settle(attemptId) {
                terminal.push(`settle:${attemptId}`);
            },
            async release(attemptId) {
                terminal.push(`release:${attemptId}`);
            },
            async chargeUnknown(attemptId) {
                terminal.push(`unknown:${attemptId}`);
            },
        },
    }));

    assert.equal(result.output, validFinalText);
    assert.equal(fetchCount, 2);
    assert.deepEqual(reserved, ['http-0', 'http-1']);
    assert.deepEqual(terminal, ['unknown:http-0', 'settle:http-1']);
});

void test('CodexApiExecutor does not replay a successful request after budget settlement fails', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_before_settlement_failure',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: {inputTokens: 9, cachedInputTokens: 0, outputTokens: 2},
    }]);
    const retries: number[] = [];
    const budgetEvents: string[] = [];
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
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
        exec.run('hi', ctx({
            providerBudget: {
                async reserve(input) {
                    retries.push(input.retry);
                    return {attemptId: `physical-${input.retry}`};
                },
                async settle(id) {
                    budgetEvents.push(`settle:${id}`);
                    throw new TypeError('Network Error: provider budget settlement failed');
                },
                async release(id) {
                    budgetEvents.push(`release:${id}`);
                },
                async chargeUnknown(id) {
                    budgetEvents.push(`unknown:${id}`);
                },
            },
        })),
        /provider budget settlement failed/u,
    );

    assert.equal(fake.calls.length, 1);
    assert.deepEqual(retries, [0]);
    assert.deepEqual(budgetEvents, [
        'settle:physical-0',
        'unknown:physical-0',
    ]);
});

void test('CodexApiExecutor: transport retry after a tool result does not dispatch the tool again', async () => {
    const fake = new FakeApiClient([]);
    let call = 0;
    fake.chat = (request: ApiChatRequest, options: ApiChatOptions): Promise<ApiChatResponse> => {
        fake.calls.push(request);
        fake.options.push(options);
        call += 1;
        if (call === 1) {
            return Promise.resolve({
                remoteId: 'resp_tool',
                text: null,
                functionCalls: [{id: 'call_once', name: 'echo', args: {value: 1}}],
                tokenUsage: null,
            });
        }
        if (call === 2) return Promise.reject(new TypeError('terminated'));
        return Promise.resolve({
            remoteId: 'resp_final',
            text: validFinalText,
            functionCalls: [],
            tokenUsage: null,
        });
    };
    const {service: catalog, invocations} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({llmRetryInitialDelayMs: 0, llmRetryMaxDelayMs: 0}),
        makeFactory(fake),
    );

    const result = await exec.run('use a tool', ctx());

    assert.equal(result.output, validFinalText);
    assert.equal(fake.calls.length, 3);
    assert.deepEqual(invocations, [{name: 'echo', args: {value: 1}}]);
});

void test('CodexApiExecutor: rejects a run without a routed model', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_abc',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        () => exec.run('hi', ctx({model: undefined})),
        /CodexApiExecutor requires model after routing/,
    );
});

void test('CodexApiExecutor: uses the routed run context model', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_abc',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const seenParams: AxCodexClientParams[] = [];
    const factory: CodexApiClientFactory = (params) => {
        seenParams.push(params);
        return fake;
    };
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig(),
        factory,
    );

    await exec.run('hi', ctx({model: 'workflow-model'}));

    assert.equal(seenParams[0]?.model, 'workflow-model');
});

void test('CodexApiExecutor: a tool result continues the provider response it answers', async () => {
    const fake = new FakeApiClient([
        {
            remoteId: 'resp_1',
            text: null,
            functionCalls: [{id: 'call_xyz', name: 'echo', args: {what: 'hi'}}],
            tokenUsage: {inputTokens: 5, cachedInputTokens: null, outputTokens: 1},
        },
        {
            remoteId: 'resp_2',
            text: validFinalText,
            functionCalls: [],
            tokenUsage: {inputTokens: 8, cachedInputTokens: null, outputTokens: 2},
        },
    ]);
    const {service: catalog, invocations} = makeCatalog({
        invoke: async (name, args) => ({content: `dispatched(${name}, ${JSON.stringify(args)})`, isError: false, status: 'success'}),
    });
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), makeFactory(fake));
    const result = await exec.run('do thing', ctx({maxOutputTokens: 3}));
    assert.equal(result.output, validFinalText);
    assert.equal(result.sessionId, 'local-session-100');
    assert.deepEqual(invocations, [{name: 'echo', args: {what: 'hi'}}]);
    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[0]?.maxOutputTokens, 3);
    assert.equal(fake.calls[1]?.maxOutputTokens, 2);
    assert.match(fake.calls[0].instructions ?? '', /return exactly one JSON object/iu);
    assert.match(fake.calls[1].instructions ?? '', /return exactly one JSON object/iu);
    const second = fake.calls[1];
    assert.equal(second.previousResponseId, 'resp_1');
    assert.deepEqual(second.messages, [{
        role: 'function',
        functionId: 'call_xyz',
        result: 'dispatched(echo, {"what":"hi"})',
    }, {
        role: 'user',
        content: 'Respond in JSON.',
    }]);
});

void test('CodexApiExecutor reserves a tool-free final turn after the per-agent tool limit', async () => {
    const invalidFinal = {
        remoteId: 'resp_invalid',
        text: 'not json',
        functionCalls: [],
        tokenUsage: null,
    };
    const fake = new FakeApiClient([
        {
            remoteId: 'resp_tool',
            text: null,
            functionCalls: [{id: 'call_echo', name: 'echo', args: {what: 'hi'}}],
            tokenUsage: null,
        },
        invalidFinal,
        invalidFinal,
        {
            remoteId: 'resp_final',
            text: validFinalText,
            functionCalls: [],
            tokenUsage: null,
        },
    ]);
    const {service: catalog, invocations} = makeCatalog({
        tools: [{
            type: 'function',
            name: 'echo',
            description: 'Echo input',
            parameters: {type: 'object', properties: {}},
            strict: true,
        }],
    });
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({llmApiMaxToolIterations: 8}),
        makeFactory(fake),
    );

    const result = await exec.run('use one tool', ctx({
        apiMaxToolIterations: 1,
    }));

    assert.equal(result.output, validFinalText);
    assert.deepEqual(invocations, [{name: 'echo', args: {what: 'hi'}}]);
    assert.equal(fake.calls.length, 4);
    assert.equal(fake.calls[0]?.functionCall, 'auto');
    assert.equal(fake.calls[0]?.functions?.length, 1);
    for (const call of fake.calls.slice(1)) {
        assert.equal(call.functionCall, 'none');
        assert.deepEqual(call.functions, []);
    }
});

void test('CodexApiExecutor falls back to the global tool iteration limit', async () => {
    const fake = new FakeApiClient([
        {
            remoteId: 'resp_global_tool',
            text: null,
            functionCalls: [{id: 'call_global', name: 'echo', args: {what: 'hi'}}],
            tokenUsage: null,
        },
        {
            remoteId: 'resp_global_final',
            text: validFinalText,
            functionCalls: [],
            tokenUsage: null,
        },
    ]);
    const {service: catalog, invocations} = makeCatalog({
        tools: [{
            type: 'function',
            name: 'echo',
            description: 'Echo input',
            parameters: {type: 'object', properties: {}},
            strict: true,
        }],
    });
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({llmApiMaxToolIterations: 1}),
        makeFactory(fake),
    );

    const result = await exec.run('use one tool', ctx());

    assert.equal(result.output, validFinalText);
    assert.deepEqual(invocations, [{name: 'echo', args: {what: 'hi'}}]);
    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[0]?.functionCall, 'auto');
    assert.equal(fake.calls[1]?.functionCall, 'none');
    assert.deepEqual(fake.calls[1]?.functions, []);
});

void test('CodexApiExecutor does not dispatch provider tool calls from the reserved final turn', async () => {
    const fake = new FakeApiClient([
        {
            remoteId: 'resp_first_tool',
            text: null,
            functionCalls: [{id: 'call_first', name: 'echo', args: {round: 1}}],
            tokenUsage: null,
        },
        {
            remoteId: 'resp_forbidden_tool',
            text: null,
            functionCalls: [{id: 'call_forbidden', name: 'echo', args: {round: 2}}],
            tokenUsage: null,
        },
    ]);
    const {service: catalog, invocations} = makeCatalog({
        tools: [{
            type: 'function',
            name: 'echo',
            description: 'Echo input',
            parameters: {type: 'object', properties: {}},
            strict: true,
        }],
    });
    const exec = new CodexApiExecutorService(
        catalog,
        makeSessions(),
        createAppConfig({llmApiMaxToolIterations: 8}),
        makeFactory(fake),
    );

    await assert.rejects(
        () => exec.run('use tools', ctx({
            apiMaxToolIterations: 1,
        })),
        /returned tool calls after the tool-use loop hit max iterations \(1\); no tool was dispatched/u,
    );

    assert.deepEqual(invocations, [{name: 'echo', args: {round: 1}}]);
    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[1]?.functionCall, 'none');
    assert.deepEqual(fake.calls[1]?.functions, []);
});

void test('CodexApiExecutor assigns stable distinct durable identities to identical provider tool calls', async () => {
    const run = async (providerIdentity: string, insertUnrelatedCall = false) => {
        const fake = new FakeApiClient([
            {
                remoteId: `resp_${providerIdentity}_first`, text: null, tokenUsage: null,
                functionCalls: [
                    ...(insertUnrelatedCall
                        ? [{id: `call_${providerIdentity}_unrelated`, name: 'read_status', args: {key: 'OTHER'}}]
                        : []),
                    {id: `call_${providerIdentity}_one`, name: 'echo', args: {what: 'same'}},
                    {id: `call_${providerIdentity}_two`, name: 'echo', args: {what: 'same'}},
                ],
            },
            {
                remoteId: `resp_${providerIdentity}_second`, text: null, tokenUsage: null,
                functionCalls: [{id: `call_${providerIdentity}_three`, name: 'echo', args: {what: 'same'}}],
            },
            {remoteId: `resp_${providerIdentity}_final`, text: validFinalText, functionCalls: [], tokenUsage: null},
        ]);
        const {service: catalog, toolCalls} = makeCatalog({
            invoke: async () => ({content: '{"ok":true}', isError: false, status: 'success'}),
        });
        const exec = new CodexApiExecutorService(
            catalog,
            makeSessions([], {sessionPrefix: `session-${providerIdentity}`}),
            createAppConfig(),
            makeFactory(fake),
        );
        await exec.run('call three times', ctx());
        return toolCalls
            .filter((call) => call.name === 'echo')
            .map((call) => call.context.actionInstanceId);
    };

    const firstRun = await run('first');
    const replayedRun = await run('replayed', true);

    assert.equal(firstRun.length, 3);
    assert.ok(firstRun.every((id) => typeof id === 'string' && id.length > 0));
    assert.deepEqual(replayedRun, firstRun);
    assert.equal(new Set(firstRun).size, 3);
});

void test('CodexApiExecutor aborts before a second model turn after an ambiguous mutating tool dispatch', async () => {
    const fatal = new WorkflowTypedFailureError(
        'mutation result was lost',
        {kind: 'unsafe_side_effect', code: 'tool_dispatch_result_unobserved', retryable: false, sideEffectState: 'ambiguous'},
    );
    const fake = new FakeApiClient([
        {remoteId: 'resp_mutation', text: null, functionCalls: [{id: 'call_mutate', name: 'create_issue', args: {summary: 'same'}}], tokenUsage: null},
        {remoteId: 'resp_duplicate', text: null, functionCalls: [{id: 'call_duplicate', name: 'create_issue', args: {summary: 'same'}}], tokenUsage: null},
    ]);
    const {service: catalog, toolCalls} = makeCatalog({invoke: async () => { throw fatal; }});
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), makeFactory(fake));

    await assert.rejects(() => exec.run('mutate once', ctx()), (error: unknown) => error === fatal);

    assert.equal(fake.calls.length, 1);
    assert.equal(toolCalls.length, 1);
});

void test('CodexApiExecutor: tool output reaches the model and action events but not the stored continuation', async () => {
    const rawContent = '{"entries":[{"message":"private log line"}]}';
    const fake = new FakeApiClient([
        {
            remoteId: 'resp_1',
            text: null,
            functionCalls: [{id: 'call_logs', name: 'get_application_logs', args: {}}],
            tokenUsage: {inputTokens: 5, cachedInputTokens: null, outputTokens: 1},
        },
        {
            remoteId: 'resp_2',
            text: validFinalText,
            functionCalls: [],
            tokenUsage: {inputTokens: 8, cachedInputTokens: null, outputTokens: 2},
        },
    ]);
    const sessions = makeSessions();
    const {service: catalog} = makeCatalog({
        invoke: async () => ({
            content: rawContent,
            isError: false,
            status: 'success',
        }),
    });
    const exec = new CodexApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    const result = await exec.run('diagnose', ctx());

    const inMemoryFunctionResult = fake.calls[1]?.messages.find((message) => message.role === 'function');
    assert.equal(inMemoryFunctionResult?.role, 'function');
    assert.equal(inMemoryFunctionResult.result, rawContent);
    assert.deepEqual(sessions.histories.get('local-session-100'), []);
    const persistedToolEvent = result.events?.find((event) => event.kind === 'tool_result');
    assert.equal(persistedToolEvent?.kind, 'tool_result');
    assert.equal(persistedToolEvent.output, rawContent);
});

void test('CodexApiExecutor: a raw tool failure reaches the model and action events but not the stored continuation', async () => {
    const sentinel = 'PRIVATE-TOOL-FAILURE-SENTINEL-DO-NOT-PERSIST';
    const rawContent = JSON.stringify({error: sentinel});
    const fake = new FakeApiClient([
        {
            remoteId: 'resp_failure_1',
            text: null,
            functionCalls: [{id: 'call_failure', name: 'private_lookup', args: {}}],
            tokenUsage: {inputTokens: 5, cachedInputTokens: null, outputTokens: 1},
        },
        {
            remoteId: 'resp_failure_2',
            text: validFinalText,
            functionCalls: [],
            tokenUsage: {inputTokens: 8, cachedInputTokens: null, outputTokens: 2},
        },
    ]);
    const sessions = makeSessions();
    const {service: catalog} = makeCatalog({
        invoke: async () => ({
            content: rawContent,
            isError: true,
            status: 'failure',
        }),
    });
    const exec = new CodexApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    const result = await exec.run('diagnose private failure', ctx());

    const inMemoryFunctionResult = fake.calls[1]?.messages.find((message) => message.role === 'function');
    assert.equal(inMemoryFunctionResult?.role, 'function');
    assert.equal(inMemoryFunctionResult.result, rawContent);
    assert.deepEqual(sessions.histories.get('local-session-100'), []);
    const persistedToolEvent = result.events?.find((event) => event.kind === 'tool_result');
    assert.equal(persistedToolEvent?.kind, 'tool_result');
    assert.equal(persistedToolEvent.output, rawContent);
});

void test('CodexApiExecutor: passes workflow-local MCP override to tool catalog and dispatch', async () => {
    const fake = new FakeApiClient([
        {
            remoteId: 'resp_1',
            text: null,
            functionCalls: [{id: 'call_xyz', name: 'eval_post_batch_comments', args: {repository: 'org/repo', pullRequestNumber: 17}}],
            tokenUsage: {inputTokens: 5, cachedInputTokens: null, outputTokens: 1},
        },
        {
            remoteId: 'resp_2',
            text: validFinalText,
            functionCalls: [],
            tokenUsage: {inputTokens: 8, cachedInputTokens: null, outputTokens: 2},
        },
    ]);
    const localAgent = {
        name: 'eval-mr-publisher',
        runtime: {mode: 'direct'},
        tools: ['eval_post_batch_comments'],
    } as unknown as AgentConfig;
    const grants: readonly McpToolGrant[] = [{
        name: 'eval_post_batch_comments',
        approval: 'none',
        lockedArgs: {repository: 'org/repo', pullRequestNumber: 17},
    }];
    const workflowRun: McpWorkflowRunContext = {id: 'eval:wf-1', workflowName: 'review-work-item-change'};
    const boundIntegrationCredentials = new Map();
    const {service: catalog, toolSpecCalls, toolCalls} = makeCatalog({
        tools: [{
            type: 'function',
            name: 'eval_post_batch_comments',
            description: 'Post comments',
            parameters: {type: 'object', properties: {}},
            strict: true,
        }],
        invoke: async () => ({
            content: '{"ok":true}',
            isError: false,
            status: 'success',
            turnDirective: 'suppress_reply_on_success',
        }),
    });
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), makeFactory(fake));

    const result = await exec.run('publish review', ctx({
        agent: 'eval-mr-publisher',
        slackUserId: 'U1',
        teamId: 'platform',
        mcpAgentConfig: localAgent,
        mcpToolGrants: grants,
        mcpWorkflowRun: workflowRun,
        mcpBoundIntegrationCredentials: boundIntegrationCredentials,
    }));

    assert.equal(result.turnDirective, 'suppress_reply_on_success');

    assert.equal(toolSpecCalls.length, 1);
    assert.equal(toolSpecCalls[0]?.agent, 'eval-mr-publisher');
    assert.equal(toolSpecCalls[0]?.context.teamId, 'platform');
    assert.deepEqual(toolSpecCalls[0]?.context.workflowRun, workflowRun);
    assert.equal(toolSpecCalls[0]?.override?.agentConfig, localAgent);
    assert.deepEqual(toolSpecCalls[0]?.override?.toolGrants, grants);
    assert.deepEqual(toolSpecCalls[0]?.override?.workflowRun, workflowRun);
    assert.equal(
        toolSpecCalls[0]?.override?.boundIntegrationCredentials,
        boundIntegrationCredentials,
    );
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0]?.agent, 'eval-mr-publisher');
    assert.deepEqual(toolCalls[0]?.context.workflowRun, workflowRun);
    assert.equal(toolCalls[0]?.override?.agentConfig, localAgent);
    assert.deepEqual(toolCalls[0]?.override?.toolGrants, grants);
    assert.deepEqual(toolCalls[0]?.override?.workflowRun, workflowRun);
    assert.equal(
        toolCalls[0]?.override?.boundIntegrationCredentials,
        boundIntegrationCredentials,
    );
});

void test('CodexApiExecutor: branches immutable local state by remote id', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_first',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }, {
        remoteId: 'resp_second',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }, {
        remoteId: 'resp_third',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions();
    const exec = new CodexApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );
    const first = await exec.run('hi', ctx());
    assert.equal(first.sessionId, 'local-session-100');
    assert.equal(fake.calls[0].previousResponseId, null);
    assert.equal(sessions.remoteIds.get('local-session-100'), 'resp_first');

    const second = await exec.run('continue', ctx({
        sessionId: first.sessionId,
        continuation: {
            kind: 'branch',
            sourceContinuationId: first.sessionId as string,
            policy: 'required',
        },
    }));
    assert.equal(second.sessionId, 'local-session-101');
    assert.deepEqual(second.continuation, {
        kind: 'branched',
        sourceContinuationId: 'local-session-100',
        continuationId: 'local-session-101',
    });
    assert.equal(second.continuationSnapshot?.id, 'local-session-101');
    assert.equal(second.continuationSnapshot?.usage, 'interactive');
    assert.equal(fake.calls[1].previousResponseId, 'resp_first');
    assert.equal(sessions.remoteIds.get('local-session-100'), 'resp_first');
    assert.equal(sessions.remoteIds.get('local-session-101'), 'resp_second');
    assert.equal(sessions.parentIds.get('local-session-101'), 'local-session-100');
    assert.equal(sessions.credentialSources.get('local-session-101'), 'personal');

    const sibling = await exec.run('other branch', ctx({
        sessionId: first.sessionId,
        continuation: {
            kind: 'branch',
            sourceContinuationId: first.sessionId as string,
            policy: 'required',
        },
    }));
    assert.equal(sibling.sessionId, 'local-session-102');
    assert.deepEqual(sibling.continuation, {
        kind: 'branched',
        sourceContinuationId: 'local-session-100',
        continuationId: 'local-session-102',
    });
    assert.equal(fake.calls[2].previousResponseId, 'resp_first');
    assert.equal(sessions.remoteIds.get('local-session-100'), 'resp_first');
    assert.equal(sessions.remoteIds.get('local-session-101'), 'resp_second');
    assert.equal(sessions.remoteIds.get('local-session-102'), 'resp_third');
    assert.equal(sessions.parentIds.get('local-session-102'), 'local-session-100');
});

void test('CodexApiExecutor: rejects interactive branches across agent or scope before dispatch', async () => {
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
        const fake = new FakeApiClient([]);
        const {service: catalog} = makeCatalog();
        const sessions = makeSessions(['interactive-parent'], {
            sourceAgentName: 'assistant',
            sourceScopeId: 'scope-a',
        });
        const executor = new CodexApiExecutorService(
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
        assert.equal(fake.calls.length, 0);
    }
});

void test('CodexApiExecutor: permits workflow branches across agent and scope', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_probe',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions(['workflow-checkpoint'], {
        sourceUsage: 'workflow',
        sourceAgentName: 'scout',
        sourceScopeId: 'scout-step',
    });
    const executor = new CodexApiExecutorService(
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

    assert.equal(fake.calls.length, 1);
    assert.deepEqual(result.continuation, {
        kind: 'branched',
        sourceContinuationId: 'workflow-checkpoint',
        continuationId: 'local-session-100',
    });
});

void test('CodexApiExecutor: an implicit session id continues the stored provider response', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_left',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }, {
        remoteId: 'resp_right',
        text: validFinalText,
        functionCalls: [],
        tokenUsage: null,
    }]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions(['local-session-200']);
    const exec = new CodexApiExecutorService(catalog, sessions, createAppConfig(), makeFactory(fake));

    const result = await exec.run('next question', ctx({
        sessionId: 'local-session-200',
        systemPrompt: 'Current assistant identity.',
    }));

    assert.equal(result.sessionId, 'local-session-100');
    assert.deepEqual(result.continuation, {
        kind: 'branched',
        sourceContinuationId: 'local-session-200',
        continuationId: 'local-session-100',
    });
    assert.equal(fake.calls[0].previousResponseId, 'resp_local-session-200');
    assert.match(fake.calls[0].instructions ?? '', /^Current assistant identity\.\n\nResponse contract:/);
    assert.deepEqual(fake.calls[0].messages, [{
        role: 'user',
        content: 'next question\n\nRespond in JSON.',
    }]);

    const sibling = await exec.run('different question', ctx({
        sessionId: 'local-session-200',
        systemPrompt: 'Current assistant identity.',
    }));
    assert.equal(sibling.sessionId, 'local-session-101');
    assert.equal(fake.calls[1].previousResponseId, 'resp_local-session-200');
    assert.deepEqual(fake.calls[1].messages, [{
        role: 'user',
        content: 'different question\n\nRespond in JSON.',
    }]);
    assert.equal(sessions.remoteIds.get('local-session-100'), 'resp_left');
    assert.equal(sessions.remoteIds.get('local-session-101'), 'resp_right');
    assert.equal(sessions.remoteIds.get('local-session-200'), 'resp_local-session-200');
});

void test('CodexApiExecutor: rejects an unknown local session as stale', async () => {
    const fake = new FakeApiClient([]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions();
    const exec = new CodexApiExecutorService(catalog, sessions, createAppConfig(), makeFactory(fake));

    await assert.rejects(
        () => exec.run('next question', ctx({sessionId: 'resp_legacy'})),
        (error: unknown) => error instanceof StaleSessionError,
    );
    assert.equal(sessions.histories.has('resp_legacy'), false);
    assert.equal(fake.calls.length, 0);
});

void test('CodexApiExecutor: rejects incomplete source state without fallback', async () => {
    const fake = new FakeApiClient([]);
    const {service: catalog} = makeCatalog();
    const sessions = makeSessions(['local-session-incomplete'], {sourceRemoteId: null});
    const exec = new CodexApiExecutorService(
        catalog,
        sessions,
        createAppConfig(),
        makeFactory(fake),
    );

    await assert.rejects(
        () => exec.run('continue', ctx({
            sessionId: 'local-session-incomplete',
            continuation: {
                kind: 'branch',
                sourceContinuationId: 'local-session-incomplete',
                policy: 'prefer',
            },
        })),
        (error: unknown) => error instanceof ContinuationContractError,
    );
    assert.equal(fake.calls.length, 0);
});

void test('CodexApiExecutor: accepts only an OpenAI API key and does not expose a rejected value', async () => {
    const fake = new FakeApiClient([]);
    const seenParams: AxCodexClientParams[] = [];
    const {service: catalog} = makeCatalog();
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), (params) => {
        seenParams.push(params);
        return fake;
    });
    for (const accessToken of [
        'sk-ant-api03-other-vendor',
        'sk-ant-oat01-login-token',
        'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.c2ln',
        'opaque-token',
        '',
        undefined,
    ]) {
        await assert.rejects(
            () => exec.run('hi', ctx({accessToken})),
            (error: unknown) => error instanceof LlmCredentialError
                && /requires an OpenAI API key/u.test(error.message)
                && (!accessToken || !error.message.includes(accessToken)),
        );
    }
    assert.deepEqual(seenParams, []);
});

void test('CodexApiExecutor: aborts before invoking tool side effects after the model turn', async () => {
    const abort = new AbortController();
    const fake = new FakeApiClient([{
        remoteId: 'resp_1',
        text: null,
        functionCalls: [{id: 'call_xyz', name: 'echo', args: {what: 'hi'}}],
        tokenUsage: {inputTokens: 5, cachedInputTokens: null, outputTokens: 1},
    }]);
    const {service: catalog, invocations} = makeCatalog();
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), makeFactory(fake));
    fake.chat = async (request: ApiChatRequest, options: ApiChatOptions): Promise<ApiChatResponse> => {
        fake.calls.push(request);
        fake.options.push(options);
        abort.abort(new Error('workflow node timed out'));
        return {
            remoteId: 'resp_1',
            text: null,
            functionCalls: [{id: 'call_xyz', name: 'echo', args: {what: 'hi'}}],
            tokenUsage: {inputTokens: 5, cachedInputTokens: null, outputTokens: 1},
        };
    };

    await assert.rejects(
        () => exec.run('do thing', ctx({signal: abort.signal})),
        /timed out/,
    );
    assert.deepEqual(invocations, []);
});

void test('CodexApiExecutor: exhausted provider output cap stops before tool side effects', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_1',
        text: null,
        functionCalls: [{id: 'call_xyz', name: 'echo', args: {what: 'hi'}}],
        tokenUsage: {inputTokens: 5, cachedInputTokens: null, outputTokens: 1},
    }]);
    const {service: catalog, invocations} = makeCatalog();
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), makeFactory(fake));

    await assert.rejects(
        () => exec.run('do thing', ctx({maxOutputTokens: 1})),
        /exhausted the provider-side output token cap/,
    );

    assert.deepEqual(invocations, []);
});

void test('CodexApiExecutor: finite provider cap fails closed before tools when output telemetry is missing', async () => {
    const fake = new FakeApiClient([{
        remoteId: 'resp_1',
        text: null,
        functionCalls: [{id: 'call_xyz', name: 'echo', args: {what: 'hi'}}],
        tokenUsage: null,
    }]);
    const {service: catalog, invocations} = makeCatalog();
    const exec = new CodexApiExecutorService(catalog, makeSessions(), createAppConfig(), makeFactory(fake));

    await assert.rejects(
        () => exec.run('do thing', ctx({maxOutputTokens: 10})),
        /omitted output-token telemetry required to enforce the provider-side output cap/,
    );

    assert.equal(fake.calls.length, 1);
    assert.deepEqual(invocations, []);
});

function nestedStrictObjectSchema(objectDepth: number): Record<string, unknown> {
    let schema: Record<string, unknown> = {type: 'string'};
    for (let depth = objectDepth; depth > 0; depth -= 1) {
        const propertyName = `level${depth}`;
        schema = {
            type: 'object',
            properties: {[propertyName]: schema},
            required: [propertyName],
            additionalProperties: false,
        };
    }
    return schema;
}

function strictObjectWithProperties(propertyCount: number): Record<string, unknown> {
    const propertyNames = Array.from({length: propertyCount}, (_, index) => `p${index}`);
    return {
        type: 'object',
        properties: Object.fromEntries(
            propertyNames.map((propertyName) => [propertyName, {type: 'string'}]),
        ),
        required: propertyNames,
        additionalProperties: false,
    };
}

function strictEnumObject(values: readonly string[]): Record<string, unknown> {
    return {
        type: 'object',
        properties: {
            '': {type: 'string', enum: values},
        },
        required: [''],
        additionalProperties: false,
    };
}

function strictObjectWithEnumProperties(
    enumProperties: Readonly<Record<string, readonly string[]>>,
): Record<string, unknown> {
    const propertyNames = Object.keys(enumProperties);
    return {
        type: 'object',
        properties: Object.fromEntries(
            Object.entries(enumProperties).map(([name, values]) => [
                name,
                {type: 'string', enum: values},
            ]),
        ),
        required: propertyNames,
        additionalProperties: false,
    };
}

function enumValuesWithTotalStringLength(count: number, totalLength: number): string[] {
    const values = Array.from({length: count}, (_, index) => `v${index}`);
    const baseLength = values.reduce((total, value) => total + value.length, 0);
    if (baseLength > totalLength) {
        throw new Error(`Cannot fit ${count} distinct enum values into ${totalLength} characters.`);
    }
    values[0] = `${values[0]}${'x'.repeat(totalLength - baseLength)}`;
    return values;
}
