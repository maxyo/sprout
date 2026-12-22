import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';
import type {LlmContinuationState} from '../../../src/features/agents/llm/sessions/llm-continuation.types';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_EVAL_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const REPLAY_MODULE_PATH = path.join(OVERLAY_EVAL_ROOT, 'eval-conversation-replay.service.ts');
const CONTINUATION_REGISTRY_MODULE_PATH = path.join(
    OVERLAY_EVAL_ROOT,
    'eval-continuation-registry.ts',
);
const AUTHOR_REGISTRY_MODULE_PATH = path.join(
    OVERLAY_EVAL_ROOT,
    'eval-conversation-author.service.ts',
);

type ResolveFilename = (
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
    options?: {paths?: string[]},
) => string;

type ReplayModule = {
    EvalConversationReplayService: new (...args: unknown[]) => {
        replay(request: unknown): Promise<{
            runId: number;
            continuationId: string;
            result: string;
            tokenUsage: {inputTokens: number | null; outputTokens: number | null} | null;
            completion: {mode: string};
        }>;
    };
    EvalConversationReplayRequestSchema: {
        parse(value: unknown): {messages: unknown[]; channel?: unknown};
        safeParse(value: unknown): {success: boolean};
    };
    appendReplayTurn(
        source: LlmContinuationState | null,
        userPrompt: string | null,
        assistantContent: string | null,
    ): LlmContinuationState;
    buildReplayConversationMessage(
        message: typeof request.messages[number],
        context: {
            agentName: string;
            sourceType: string;
            sourceSessionId: string;
            principalUserId: string;
            channel: {
                kind: 'dm' | 'channel' | 'thread';
                provider: 'slack' | 'telegram' | 'jira' | 'webhook';
                channelId: string;
                threadId?: string;
            } | undefined;
        },
        author: {
            userId: string;
            teamId: string;
            displayName: string | null;
            timezone: string | null;
            admin: boolean;
            identities: Array<{provider: 'slack'; externalId: string}>;
        } | null,
        registry: {requireExternalId(userId: string, provider: string): string},
    ): {
        author?: string;
        authorIdentity?: {externalId: string; canonicalUserId?: string};
        source?: {channelId?: string; threadId?: string};
    };
};

type ContinuationRegistry = {
    register(input: {
        continuationId: string;
        principalUserId: string;
        teamId: string | null;
        agentName: string;
        sessionKey: string | null;
    }): void;
    require(continuationId: string, expected: {
        principalUserId?: string;
        teamId?: string | null;
        agentName: string;
        sessionKey: string | null;
    }): unknown;
};

let replayModule: ReplayModule;
let EvalContinuationRegistry: new () => ContinuationRegistry;
let authorModule: {
    EvalConversationAuthorsProvisionRequestSchema: {
        safeParse(value: unknown): {success: boolean};
    };
    EvalConversationAuthorRegistry: new () => {
        find(userId: string): {admin: boolean} | null;
        register(input: unknown): unknown;
        requireExternalId(userId: string, provider: string): string;
    };
    EvalConversationAuthorProvisioningService: new (...args: unknown[]) => {
        provision(request: unknown): Promise<{authors: readonly unknown[]}>;
        applyRegisteredProfile(userId: string): Promise<void>;
    };
};
let restoreResolveFilename: ResolveFilename | null = null;

before(() => {
    const originalResolveFilename = (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename;
    restoreResolveFilename = originalResolveFilename;
    (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(`${OVERLAY_EVAL_ROOT}${path.sep}`)) {
            const remappedRoots = [
                ['../features/', 'src/features'],
                ['../platform/', 'src/platform'],
                ['../shared/', 'src/shared'],
            ] as const;
            for (const [prefix, targetRoot] of remappedRoots) {
                if (!request.startsWith(prefix)) continue;
                return originalResolveFilename(
                    path.join(REPOSITORY_ROOT, targetRoot, request.slice(prefix.length)),
                    parent,
                    isMain,
                    options,
                );
            }
        }
        return originalResolveFilename(request, parent, isMain, options);
    };
    replayModule = require(REPLAY_MODULE_PATH) as ReplayModule;
    EvalContinuationRegistry = (require(CONTINUATION_REGISTRY_MODULE_PATH) as {
        EvalContinuationRegistry: new () => ContinuationRegistry;
    }).EvalContinuationRegistry;
    authorModule = require(AUTHOR_REGISTRY_MODULE_PATH) as typeof authorModule;
});

after(() => {
    delete require.cache[REPLAY_MODULE_PATH];
    delete require.cache[CONTINUATION_REGISTRY_MODULE_PATH];
    delete require.cache[AUTHOR_REGISTRY_MODULE_PATH];
    if (restoreResolveFilename !== null) {
        (Module as typeof Module & {
            _resolveFilename: ResolveFilename;
        })._resolveFilename = restoreResolveFilename;
    }
});

const request = {
    agentName: 'assistant',
    provider: 'codex' as const,
    runtimeMode: 'configured' as const,
    credentialKind: 'openai_api_key' as const,
    principal: {userId: 'eval:replay:user'},
    sessionKey: 's0',
    sourceSessionId: 'source-1',
    turnId: 'question:source-1:t0',
    completion: {mode: 'importedAssistant' as const},
    sourceContinuationId: null,
    messages: [{
        messageId: 'source-1:m0',
        role: 'user' as const,
        authorUserId: 'eval:replay:user',
        content: 'I prefer tea.',
        observedAt: '2024-01-01T09:30:00Z',
        sessionNumber: 1,
        messageNumber: 1,
    }, {
        messageId: 'source-1:m1',
        role: 'assistant' as const,
        content: 'Understood.',
        observedAt: '2024-01-01T09:30:00Z',
        sessionNumber: 1,
        messageNumber: 2,
    }],
};

void test('conversation replay accepts one role-preserving completed turn', () => {
    assert.deepEqual(replayModule.EvalConversationReplayRequestSchema.parse(request).messages, request.messages);
    assert.equal(replayModule.EvalConversationReplayRequestSchema.safeParse({
        ...request,
        messages: [request.messages[0]],
    }).success, false);
    assert.equal(replayModule.EvalConversationReplayRequestSchema.safeParse({
        ...request,
        completion: {mode: 'generateAssistant'},
        messages: [request.messages[0]],
    }).success, true);
    assert.equal(replayModule.EvalConversationReplayRequestSchema.safeParse({
        ...request,
        completion: {mode: 'generateAssistant'},
    }).success, false);
    assert.equal(replayModule.EvalConversationReplayRequestSchema.safeParse({
        ...request,
        messages: [...request.messages, request.messages[1]],
    }).success, false);
    assert.equal(replayModule.EvalConversationReplayRequestSchema.safeParse({
        ...request,
        messages: [
            request.messages[0],
            {...request.messages[1], authorUserId: 'eval:replay:user'},
        ],
    }).success, false);
});

void test('conversation replay validates explicit channel provenance', () => {
    const channel = {
        kind: 'thread',
        provider: 'slack',
        channelId: 'C123',
        threadId: '1710000000.000100',
    };
    const parsed = replayModule.EvalConversationReplayRequestSchema.parse({...request, channel});
    assert.deepEqual(parsed.channel, channel);
    assert.equal(replayModule.EvalConversationReplayRequestSchema.safeParse({
        ...request,
        channel: {...channel, provider: 'email'},
    }).success, false);
    assert.equal(replayModule.EvalConversationReplayRequestSchema.safeParse({
        ...request,
        channel: {kind: 'channel', provider: 'slack', channelId: 'C123', threadId: 'invented'},
    }).success, false);
});

void test('conversation replay accepts bounded prior channel history only on a fresh head', () => {
    const channel = {
        kind: 'channel' as const,
        provider: 'slack' as const,
        channelId: 'C123',
    };
    const priorMessages = [{
        ...request.messages[0],
        messageId: 'source-1:prior-1',
        authorUserId: 'eval:replay:first-user',
        messageNumber: 1,
    }, {
        ...request.messages[1],
        messageId: 'source-1:prior-2',
        messageNumber: 2,
    }];
    const currentMessages = request.messages.map((message, index) => ({
        ...message,
        messageNumber: index + 3,
    }));
    assert.equal(replayModule.EvalConversationReplayRequestSchema.safeParse({
        ...request,
        channel,
        priorMessages,
        messages: currentMessages,
    }).success, true);
    assert.equal(replayModule.EvalConversationReplayRequestSchema.safeParse({
        ...request,
        channel,
        sourceContinuationId: 'continuation-1',
        priorMessages,
        messages: currentMessages,
    }).success, false);
    assert.equal(replayModule.EvalConversationReplayRequestSchema.safeParse({
        ...request,
        priorMessages,
        messages: currentMessages,
    }).success, false);
});

void test('replay source provenance omits invented channel and thread coordinates', () => {
    const message = request.messages[0];
    if (message === undefined || message.role !== 'user') {
        throw new Error('expected the replay fixture to start with a user message');
    }
    const baseContext = {
        agentName: 'assistant',
        sourceType: 'longmemeval',
        sourceSessionId: 'source-1',
        principalUserId: request.principal.userId,
    };
    const nonChannel = replayModule.buildReplayConversationMessage(
        message,
        {...baseContext, channel: undefined},
        null,
        {requireExternalId: () => assert.fail('non-channel replay must not resolve channel ids')},
    );
    assert.equal(Object.prototype.hasOwnProperty.call(nonChannel.source ?? {}, 'channelId'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(nonChannel.source ?? {}, 'threadId'), false);

    const author = {
        userId: request.principal.userId,
        teamId: 'eval:team:replay',
        displayName: 'Alice',
        timezone: 'Europe/Nicosia',
        admin: false,
        identities: [{provider: 'slack' as const, externalId: 'U123'}],
    };
    const channel = replayModule.buildReplayConversationMessage(
        {...message, authorUserId: author.userId},
        {
            ...baseContext,
            channel: {kind: 'channel', provider: 'slack', channelId: 'C123'},
        },
        author,
        {requireExternalId: () => 'U123'},
    );
    assert.equal(channel.source?.channelId, 'C123');
    assert.equal(Object.prototype.hasOwnProperty.call(channel.source ?? {}, 'threadId'), false);
    assert.equal(channel.author, 'U123');
    assert.deepEqual(channel.authorIdentity, {
        platform: 'slack',
        externalId: 'U123',
        canonicalUserId: author.userId,
        displayName: 'Alice',
        timezone: 'Europe/Nicosia',
    });
});

void test('eval continuation ownership includes principal, agent, and logical session', () => {
    const registry = new EvalContinuationRegistry();
    registry.register({
        continuationId: 'continuation-1',
        principalUserId: 'eval:user:alice',
        teamId: 'eval:team:one',
        agentName: 'assistant',
        sessionKey: 's0',
    });
    assert.doesNotThrow(() => registry.require('continuation-1', {
        principalUserId: 'eval:user:alice',
        teamId: 'eval:team:one',
        agentName: 'assistant',
        sessionKey: 's0',
    }));
    assert.throws(() => registry.require('continuation-1', {
        principalUserId: 'eval:user:bob',
        teamId: 'eval:team:one',
        agentName: 'assistant',
        sessionKey: 's0',
    }), /different principal, agent, or logical session/u);
    assert.throws(() => registry.require('continuation-1', {
        principalUserId: 'eval:user:alice',
        teamId: 'eval:team:one',
        agentName: 'other-agent',
        sessionKey: 's0',
    }), /different principal, agent, or logical session/u);
    assert.throws(() => registry.require('continuation-1', {
        principalUserId: 'eval:user:alice',
        teamId: 'eval:team:one',
        agentName: 'assistant',
        sessionKey: 's1',
    }), /different principal, agent, or logical session/u);
});

void test('eval author provisioning rejects ambiguous identities and invalid metadata', () => {
    const alice = {
        userId: 'eval:user:alice',
        teamId: 'eval:team:one',
        displayName: 'Alice',
        timezone: 'Europe/Nicosia',
        admin: true,
        identities: [{provider: 'slack', externalId: 'U123'}],
    };
    assert.equal(authorModule.EvalConversationAuthorsProvisionRequestSchema.safeParse({
        authors: [alice],
    }).success, true);
    assert.equal(authorModule.EvalConversationAuthorsProvisionRequestSchema.safeParse({
        authors: [{
            ...alice,
            identities: [
                {provider: 'slack', externalId: 'U123'},
                {provider: 'slack', externalId: 'U456'},
            ],
        }],
    }).success, false);
    assert.equal(authorModule.EvalConversationAuthorsProvisionRequestSchema.safeParse({
        authors: [{...alice, timezone: 'Mars/Olympus'}],
    }).success, false);
    assert.equal(authorModule.EvalConversationAuthorsProvisionRequestSchema.safeParse({
        authors: [alice, {...alice, userId: 'eval:user:bob'}],
    }).success, false);
    assert.equal(authorModule.EvalConversationAuthorsProvisionRequestSchema.safeParse({
        authors: [{...alice, unexpected: true}],
    }).success, false);
});

void test('eval author provisioning persists canonical profile and real channel identity', async () => {
    type StoredUser = {
        userId: string;
        teamId: string;
        name: string | null;
        timezone: string | null;
        role: 'user' | 'admin';
    };
    type StoredIdentity = {channel: string; externalId: string; userId: string};
    const users = new Map<string, StoredUser>();
    const identities = new Map<string, StoredIdentity>();
    const registry = new authorModule.EvalConversationAuthorRegistry();
    const provisioning = new authorModule.EvalConversationAuthorProvisioningService(
        registry,
        {ensureSystemTeam: async () => ({})},
        {
            getOrCreateCanonical: async (
                userId: string,
                profile: {name: string | null; timezone: string | null},
                teamId: string,
            ) => {
                const existing = users.get(userId);
                if (existing !== undefined) return existing;
                const created: StoredUser = {
                    userId,
                    teamId,
                    name: profile.name,
                    timezone: profile.timezone,
                    role: 'user',
                };
                users.set(userId, created);
                return created;
            },
        },
        {
            save: async (user: StoredUser) => {
                users.set(user.userId, user);
                return user;
            },
        },
        {
            findOne: async ({where}: {where: {channel: string; externalId: string}}) => (
                identities.get(`${where.channel}:${where.externalId}`) ?? null
            ),
            create: (identity: StoredIdentity) => identity,
            save: async (identity: StoredIdentity) => {
                identities.set(`${identity.channel}:${identity.externalId}`, identity);
                return identity;
            },
        },
    );
    const author = {
        userId: 'eval:user:alice',
        teamId: 'eval:team:one',
        displayName: 'Alice',
        timezone: 'Europe/Nicosia',
        admin: true,
        identities: [{provider: 'slack', externalId: 'U123'}],
    };
    const response = await provisioning.provision({authors: [author]});
    assert.equal(response.authors.length, 1);
    assert.deepEqual(users.get(author.userId), {
        userId: author.userId,
        teamId: author.teamId,
        name: author.displayName,
        timezone: author.timezone,
        role: 'admin',
    });
    assert.deepEqual(identities.get('slack:U123'), {
        channel: 'slack',
        externalId: 'U123',
        userId: author.userId,
    });
    assert.equal(registry.requireExternalId(author.userId, 'slack'), 'U123');

    const stored = users.get(author.userId);
    if (stored === undefined) throw new Error('provisioning did not create the eval user');
    stored.role = 'user';
    await provisioning.applyRegisteredProfile(author.userId);
    assert.equal(users.get(author.userId)?.role, 'admin');
});

void test('conversation replay persists source roles in local Codex continuation state', () => {
    const first = replayModule.appendReplayTurn(
        null,
        'Current user message: I prefer tea.',
        'Understood.',
    );
    assert.equal(first.kind, 'openai_responses_input');
    if (first.kind !== 'openai_responses_input') return;
    assert.deepEqual(first.input.map((message) => message.role), ['user', 'assistant']);
    const second = replayModule.appendReplayTurn(
        first,
        'Current user message: I also like coffee.',
        'Noted.',
    );
    assert.equal(second.kind, 'openai_responses_input');
    if (second.kind !== 'openai_responses_input') return;
    assert.deepEqual(second.input.map((message) => message.role), [
        'user',
        'assistant',
        'user',
        'assistant',
    ]);
});

void test('generated replay branches AgentService once with exact channel evidence and no synthetic completion', async () => {
    const generatedCalls: Array<Record<string, unknown>> = [];
    let manualLifecycleCalls = 0;
    let manualCompletionEvents = 0;
    const registeredContinuations: unknown[] = [];
    const service = new replayModule.EvalConversationReplayService(
        {byName: () => ({llm: {profile: 'smart'}})},
        {
            run: async (input: Record<string, unknown>) => {
                generatedCalls.push(input);
                return {
                    status: 'completed',
                    result: 'Generated response',
                    continuation: {
                        kind: 'branched',
                        sourceContinuationId: 'source-continuation',
                        continuationId: 'generated-continuation',
                    },
                    runId: 73,
                    tokenUsage: {inputTokens: 12, cachedInputTokens: 2, outputTokens: 3},
                };
            },
        },
        {
            load: async () => assert.fail('generated replay must let AgentService load continuation'),
            create: async () => assert.fail('generated replay must let AgentService create continuation'),
        },
        {
            getCredentialForUser: async () => ({
                ownerUserId: 'eval:credential-owner',
                source: 'personal',
                accessToken: 'token',
            }),
        },
        {
            preparePrincipal: async () => ({
                ownerUserId: 'eval:credential-owner',
                source: 'personal',
            }),
        },
        {emitAsync: async () => { manualCompletionEvents += 1; }},
        {
            prepareMemoryContext: async () => ({
                text: null,
                trace: {status: 'completed', fields: [], hits: [], standingHits: []},
            }),
            buildConversationPrompt: async () => 'Current user message: Remember this.',
            buildConversationSystemPrompt: () => 'Conversation assistant system prompt',
        },
        {
            startRun: async () => { manualLifecycleCalls += 1; return 1; },
            finishRun: async () => { manualLifecycleCalls += 1; return true; },
        },
        {
            find: () => ({
                userId: 'eval:replay:user',
                teamId: 'eval:team:replay',
                displayName: 'Alice',
                timezone: 'Europe/Nicosia',
                admin: false,
                identities: [{provider: 'slack', externalId: 'U123'}],
            }),
            requireExternalId: () => 'U123',
        },
        {applyRegisteredProfile: async () => {}},
        {
            require: () => ({
                continuationId: 'source-continuation',
                principalUserId: 'eval:replay:user',
                teamId: 'eval:team:replay',
                agentName: 'assistant',
                sessionKey: 's0',
            }),
            register: (binding: unknown) => { registeredContinuations.push(binding); },
        },
    );
    const generatedRequest = replayModule.EvalConversationReplayRequestSchema.parse({
        ...request,
        principal: {userId: 'eval:replay:user', teamId: 'eval:team:replay'},
        sourceContinuationId: 'source-continuation',
        channel: {kind: 'thread', provider: 'slack', channelId: 'C123', threadId: 'T456'},
        completion: {mode: 'generateAssistant'},
        messages: [request.messages[0]],
    });

    const response = await service.replay(generatedRequest);

    assert.equal(generatedCalls.length, 1);
    assert.equal(manualLifecycleCalls, 0);
    assert.equal(manualCompletionEvents, 0);
    assert.equal(response.runId, 73);
    assert.equal(response.continuationId, 'generated-continuation');
    assert.equal(response.result, 'Generated response');
    assert.deepEqual(response.tokenUsage, {inputTokens: 12, cachedInputTokens: 2, outputTokens: 3});
    assert.equal(response.completion.mode, 'generateAssistant');
    assert.equal(registeredContinuations.length, 1);
    assert.deepEqual(generatedCalls[0]?.currentUserMessages, ['I prefer tea.']);
    const evidence = generatedCalls[0]?.memoryEvidenceRegistry as {
        entries?: Array<{kind: string; messageId?: string}>;
    };
    assert.deepEqual(evidence.entries?.map((entry) => [entry.kind, entry.messageId]), [
        ['message', 'source-1:m0'],
    ]);
    assert.deepEqual(generatedCalls[0]?.continuation, {
        kind: 'branch',
        sourceContinuationId: 'source-continuation',
        policy: 'required',
    });
    assert.deepEqual(generatedCalls[0]?.chat, {
        channel: 'slack',
        channelId: 'C123',
        threadTs: 'T456',
        userId: 'eval:replay:user',
        teamId: 'eval:team:replay',
        externalUserId: 'U123',
        isDirectMessage: false,
    });
    assert.deepEqual(generatedCalls[0]?.completionObservation, {
        observationKey: 'slack:message:eval%3Ateam%3Areplay:C123:T456:source-1%3Am0',
        channel: 'slack',
        scopeId: 'eval:assistant:eval:replay:user:s0',
        messageId: 'source-1:m0',
        eventId: null,
        channelId: 'C123',
        threadId: 'T456',
        externalUserId: 'U123',
        userId: 'eval:replay:user',
        tenantId: 'eval:team:replay',
        isDirectMessage: false,
    });
});
