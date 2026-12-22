import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ConversationOrchestratorService} from '../../../src/features/channels/core/conversation/conversation-orchestrator.service';
import {ChannelRegistryService} from '../../../src/features/channels/core/channel-registry.service';
import type {ChatContext, ChatHistoryMessage, OutgoingMessage} from '../../../src/features/channels/core/contracts/chat.types';
import type {UserService} from '../../../src/features/identity/users/user.service';
import {
    LLM_ACCESS_REQUIRED_BLOCK_REASON,
    type AgentService,
    type AgentRunParams,
    type AgentRunResult,
} from '../../../src/features/agents/runtime/agent.service';
import type {PromptsBuilderService} from '../../../src/features/agents/prompts/prompts-builder.service';
import type {ConversationAgentInput} from '../../../src/features/agents/contracts/agent.types';
import type {LlmSessionService, SessionScope} from '../../../src/features/agents/llm/llm-session.service';
import {LlmApiProviderError} from '../../../src/features/agents/llm/executors/api/ax-shared';
import {createChatContext} from '../../helpers/chat-context.helper';
import {createUserEntity} from '../../helpers/user.helper';
import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';
import type {ConversationTurnRequest} from '../../../src/features/channels/core/queue/conversation-turn-runner';

type Sent = {ctx: ChatContext; msg: OutgoingMessage};
type PromptCall = {
    input: ConversationAgentInput;
    agentName: string;
    options: {
        continuation?: boolean;
        scopeId?: string;
        scopeSource?: string;
        includeConversationInstructions?: boolean;
        principal?: {userId?: string; teamId?: string};
    };
};

function setup(opts: {
    runImpl?: (p: AgentRunParams) => Promise<AgentRunResult>;
    history?: ChatHistoryMessage[];
    directionPrompt?: string | null;
    directionLanguage?: string | null;
    customPrompt?: string | null;
    teamId?: string | null;
    canonicalUserId?: string;
    userName?: string | null;
    userEmail?: string | null;
    userTimezone?: string | null;
    clearSessionImpl?: (scope: SessionScope) => void;
}) {
    const sent: Sent[] = [];
    const promptCalls: PromptCall[] = [];
    const registry = new ChannelRegistryService({recordChannelDelivery() {}} as unknown as AgentMetricsService);
    registry.register({
        kind: 'telegram',
        client: {
            async postReply(ctx: ChatContext, msg: OutgoingMessage) { sent.push({ctx, msg}); return {messageId: '1'}; },
            async postPrivate() { return {messageId: null}; },
            async updateMessage() {},
            async fetchHistory() { return opts.history ?? []; },
            async resolveUserProfile() { return {}; },
        },
        interaction: {} as never,
        approval: {} as never,
    });
    const calls: AgentRunParams[] = [];
    const users = {
        async getOrCreateForChannel() {
            return createUserEntity({
                userId: opts.canonicalUserId ?? 'telegram:42',
                customPrompt: opts.customPrompt ?? null,
                teamId: opts.teamId ?? 'test-team',
                name: opts.userName ?? null,
                email: opts.userEmail ?? null,
                timezone: opts.userTimezone ?? null,
            });
        },
    } as unknown as UserService;
    const prompts = {
        getDirectionPrompt() {
            return opts.directionPrompt ?? null;
        },
        getDirectionLanguage() {
            return opts.directionLanguage ?? null;
        },
        buildConversationSystemPrompt() {
            return 'assistant system context';
        },
        async buildConversationPrompt(
            input: ConversationAgentInput,
            agentName: string,
            options: PromptCall['options'],
        ) {
            promptCalls.push({input, agentName, options});
            return input.messages.map((message) => `${message.role}:${message.content}`).join('\n');
        },
    } as unknown as PromptsBuilderService;
    const agent = {
        async run(p: AgentRunParams): Promise<AgentRunResult> {
            calls.push(p);
            const buildPrompt = 'buildPrompt' in p ? p.buildPrompt : undefined;
            if (typeof buildPrompt === 'function') {
                await buildPrompt({
                    continuation: false,
                    scopeId: p.scopeId,
                    scopeSource: p.scopeSource,
                });
            }
            if (opts.runImpl) return opts.runImpl(p);
            return {
                status: 'completed',
                result: 'the reply',
                sessionId: null,
                continuation: {kind: 'none'},
                runId: 1,
            };
        },
    } as unknown as AgentService;
    const sessions = {
        clearSession(scope: SessionScope) {
            opts.clearSessionImpl?.(scope);
        },
    } as unknown as LlmSessionService;
    const orchestrator = new ConversationOrchestratorService(registry, users, agent, prompts, sessions);
    const runTurn = async (
        chat: ChatContext,
        messages: Array<{
            text: string;
            messageId: string;
            eventId?: string | null;
            createdAt?: string | null;
        }>,
    ): Promise<void> => {
        const request = turnRequest(chat, messages);
        try {
            const execution = await orchestrator.executeTurn(request, new AbortController().signal);
            await orchestrator.deliverTurn(request, execution);
        } catch (error) {
            // Mirrors the processor: a failed turn publishes exactly one notice and settles.
            await orchestrator.publishFailure(
                request,
                orchestrator.describeFailure(request, error),
            );
        }
    };
    return {orchestrator, sent, calls, promptCalls, runTurn};
}

function turnRequest(
    chat: ChatContext,
    messages: Array<{
        text: string;
        messageId: string;
        eventId?: string | null;
        createdAt?: string | null;
    }>,
): ConversationTurnRequest {
    return {
        kind: 'user_messages',
        batchId: 'batch-1',
        conversationKey: `${chat.channel}:${chat.channelId}`,
        chat,
        messages: messages.map((message) => ({
            queueId: `queue-${message.messageId}`,
            messageId: message.messageId,
            eventId: message.eventId ?? null,
            text: message.text,
            createdAt: message.createdAt ?? null,
            attachments: [],
        })),
    };
}

void test('orchestrator runs without an onboarding gate', async () => {
    const {sent, calls, runTurn} = setup({});
    await runTurn(createChatContext(), [{text: 'hi', messageId: 'm1', eventId: 'tg:m1'}]);
    assert.equal(calls.length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].msg.text, 'the reply');
});

void test('orchestrator uses the resolved canonical user in trusted Telegram completion metadata', async () => {
    const {calls, runTurn} = setup({
        canonicalUserId: 'user-linked-1',
        userTimezone: 'Europe/Nicosia',
    });
    await runTurn(createChatContext(), [{
        text: 'remember this',
        messageId: 'm-linked',
        eventId: 'tg:m-linked',
        createdAt: '2026-09-02T21:30:00.000Z',
    }]);

    assert.equal(calls[0]?.userId, 'user-linked-1');
    assert.equal(calls[0]?.chat?.userId, 'user-linked-1');
    assert.equal(calls[0]?.completionObservation?.userId, 'user-linked-1');
    assert.equal(calls[0]?.completionObservation?.externalUserId, '42');
    const evidence = calls[0]?.memoryEvidenceRegistry?.entries[0];
    assert.equal(evidence?.kind, 'message');
    if (evidence?.kind === 'message') {
        assert.equal(evidence.observedAt, '2026-09-02T21:30:00.000Z');
        assert.equal(evidence.author?.canonicalUserId, 'user-linked-1');
        assert.equal(evidence.author?.timezone, 'Europe/Nicosia');
    }
});

void test('orchestrator runs the agent and posts the reply with telegram chat context', async () => {
    const {sent, calls, runTurn} = setup({});
    await runTurn(createChatContext(), [{text: 'do X', messageId: 'm2', eventId: 'tg:m2'}]);
    assert.equal(calls.length, 1);
    assert.equal('buildPrompt' in calls[0], true);
    assert.equal('sessionId' in calls[0], false);
    assert.equal(calls[0].userId, 'telegram:42');
    assert.equal(calls[0].scopeSource, 'telegram');
    assert.equal(calls[0].scopeId, 'telegram:dm:42');
    assert.equal(calls[0].chat?.channel, 'telegram');
    assert.equal(calls[0].chat?.externalUserId, '42');
    assert.deepEqual(calls[0].completionObservation, {
        observationKey: 'telegram:event:tg%3Am2',
        channel: 'telegram',
        scopeId: 'telegram:dm:42',
        messageId: 'm2',
        eventId: 'tg:m2',
        channelId: '100',
        threadId: null,
        externalUserId: '42',
        userId: 'telegram:42',
        tenantId: null,
        isDirectMessage: true,
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].msg.text, 'the reply');
});

void test('orchestrator clears every assistant continuation only for the resolved principal and telegram scope', async () => {
    const cleared: SessionScope[] = [];
    const {orchestrator} = setup({
        canonicalUserId: 'user-linked-1',
        clearSessionImpl(scope) {
            cleared.push(scope);
        },
    });

    await orchestrator.resetConversationSession(createChatContext({
        userId: 'untrusted-context-user',
        tenantId: 'shared-team',
        isDirectMessage: false,
    }));

    assert.deepEqual(cleared, [{
        agent: 'assistant',
        scopeId: 'telegram:chat:100',
        scopeSource: 'telegram',
        principalUserId: 'user-linked-1',
        teamId: 'test-team',
    }]);
});

void test('orchestrator keeps reset principals distinct for users sharing one telegram chat', async () => {
    const cleared: SessionScope[] = [];
    const alice = setup({
        canonicalUserId: 'principal-alice',
        clearSessionImpl(scope) {
            cleared.push(scope);
        },
    }).orchestrator;
    const bob = setup({
        canonicalUserId: 'principal-bob',
        clearSessionImpl(scope) {
            cleared.push(scope);
        },
    }).orchestrator;
    const sharedChat = {
        channelId: 'shared-chat',
        tenantId: 'shared-team',
        isDirectMessage: false,
    } as const;

    await alice.resetConversationSession(createChatContext({
        ...sharedChat,
        externalUserId: 'alice',
        userId: 'telegram:alice',
    }));
    await bob.resetConversationSession(createChatContext({
        ...sharedChat,
        externalUserId: 'bob',
        userId: 'telegram:bob',
    }));

    assert.deepEqual(cleared.map(({scopeId, principalUserId}) => ({scopeId, principalUserId})), [
        {scopeId: 'telegram:chat:shared-chat', principalUserId: 'principal-alice'},
        {scopeId: 'telegram:chat:shared-chat', principalUserId: 'principal-bob'},
    ]);
});

void test('orchestrator normalizes markdown-like assistant text for telegram plain replies', async () => {
    const {sent, runTurn} = setup({
        runImpl: async () => ({
            status: 'completed',
            result: [
                '**Диалог с тобой**',
                '• задать вопрос и дождаться ответа',
                '• запустить `scoped-autonomous-delivery-loop`',
                '',
                'Ссылка: [Jira](https://jira.example.test/browse/AGENT-1)',
            ].join('\n'),
            sessionId: null,
            continuation: {kind: 'none'},
            runId: 1,
        }),
    });

    await runTurn(createChatContext(), [{text: 'что ты умеешь?', messageId: 'm-md', eventId: 'tg:m-md'}]);

    assert.equal(sent.length, 1);
    assert.equal(sent[0].msg.parseMode, undefined);
    assert.equal(sent[0].msg.text, [
        'Диалог с тобой',
        '• задать вопрос и дождаться ответа',
        '• запустить scoped-autonomous-delivery-loop',
        '',
        'Ссылка: Jira (https://jira.example.test/browse/AGENT-1)',
    ].join('\n'));
});

void test('orchestrator builds the telegram prompt from bounded chat history', async () => {
    const {calls, promptCalls, runTurn} = setup({
        history: [
            {messageId: '1', text: 'first question', externalUserId: '42', isBot: false},
            {messageId: '2', text: 'first answer', externalUserId: null, isBot: true},
            {messageId: '3', text: 'follow up', externalUserId: '42', isBot: false},
        ],
        customPrompt: 'prefer concise answers',
        teamId: 'engineering',
        directionPrompt: 'team context',
        directionLanguage: 'Russian',
        userName: 'Ирина',
        userEmail: 'irina@example.com',
    });

    await runTurn(createChatContext(), [{text: 'follow up', messageId: '3', eventId: 'tg:m-history'}]);

    assert.equal(calls.length, 1);
    assert.equal(promptCalls.length, 1);
    assert.equal(promptCalls[0].agentName, 'assistant');
    assert.equal(promptCalls[0].options.includeConversationInstructions, false);
    assert.equal(calls[0]?.assistantSystemPrompt, 'assistant system context');
    assert.equal(promptCalls[0].options.scopeId, 'telegram:dm:42');
    assert.equal(promptCalls[0].input.scopeSource, 'telegram');
    assert.equal(promptCalls[0].input.customPrompt, 'prefer concise answers');
    assert.equal(promptCalls[0].input.directionId, 'engineering');
    assert.equal(promptCalls[0].input.directionPrompt, 'team context');
    assert.equal(promptCalls[0].input.responseLanguage, 'Russian');
    assert.deepEqual(promptCalls[0].options.principal, {
        userId: 'telegram:42',
        teamId: 'engineering',
    });
    assert.deepEqual(promptCalls[0].input.currentMessage, {
        role: 'user',
        author: '42',
        content: 'follow up',
        authorIdentity: {
            platform: 'telegram',
            externalId: '42',
            canonicalUserId: 'telegram:42',
            displayName: 'Ирина',
            email: 'irina@example.com',
        },
        source: {
            sourceType: 'telegram',
            sessionId: 'telegram:tenant-unknown:100:direct',
            messageId: '3',
            sessionNumber: 1,
            messageNumber: 3,
            channelId: '100',
        },
    });
    assert.deepEqual(
        promptCalls[0].input.messages.map((message) => [message.role, message.author, message.content]),
        [
            ['user', '42', 'first question'],
            ['assistant', 'telegram-bot', 'first answer'],
            ['user', '42', 'follow up'],
        ],
    );
});

void test('orchestrator keeps current telegram text when history is empty', async () => {
    const {promptCalls, runTurn} = setup({history: []});
    await runTurn(createChatContext(), [{text: 'standalone question', messageId: 'm-empty', eventId: 'tg:m-empty'}]);

    assert.equal(promptCalls.length, 1);
    assert.deepEqual(promptCalls[0].input.currentMessage, {
        role: 'user',
        author: '42',
        content: 'standalone question',
        authorIdentity: {platform: 'telegram', externalId: '42', canonicalUserId: 'telegram:42'},
        source: {
            sourceType: 'telegram',
            sessionId: 'telegram:tenant-unknown:100:direct',
            messageId: 'm-empty',
            sessionNumber: 1,
            messageNumber: 1,
            channelId: '100',
        },
    });
    assert.deepEqual(
        promptCalls[0].input.messages.map((message) => [message.role, message.author, message.content]),
        [['user', '42', 'standalone question']],
    );
});

void test('orchestrator refuses a slack turn because it only serves telegram', async () => {
    const {orchestrator, sent, calls} = setup({});
    await assert.rejects(
        orchestrator.executeTurn(
            turnRequest(
                createChatContext({channel: 'slack', userId: 'U42', externalUserId: 'U42'}),
                [{text: 'hi', messageId: 'm0', eventId: 'slack:m0'}],
            ),
            new AbortController().signal,
        ),
        /supports only telegram/,
    );
    assert.equal(calls.length, 0);
    assert.equal(sent.length, 0);
});

void test('orchestrator answers a queued batch of messages in one turn', async () => {
    const {sent, calls, promptCalls, runTurn} = setup({history: []});

    await runTurn(createChatContext(), [
        {text: 'first', messageId: 'm-a', eventId: 'tg:m-a'},
        {text: 'second', messageId: 'm-b', eventId: 'tg:m-b'},
    ]);

    assert.equal(calls.length, 1);
    assert.equal(sent.length, 1);
    assert.deepEqual(
        promptCalls[0].input.currentMessages?.map((message) => message.content),
        ['first', 'second'],
    );
    // The newest message identifies the turn; the batch as a whole is one observation.
    assert.equal(calls[0]?.completionObservation?.messageId, 'm-b');
    assert.deepEqual(calls[0]?.currentUserMessages, ['first', 'second']);
    assert.deepEqual(
        promptCalls[0].input.messages.map((message) => message.content),
        ['first', 'second'],
    );
});

void test('orchestrator stays silent when the agent returns no text', async () => {
    const {sent, runTurn} = setup({
        runImpl: async () => ({
            status: 'completed',
            result: '',
            sessionId: null,
            continuation: {kind: 'none'},
            runId: 1,
        }),
    });
    await runTurn(createChatContext(), [{text: 'x', messageId: 'm4', eventId: 'tg:m4'}]);
    assert.equal(sent.length, 0);
});

void test('orchestrator returns a neutral message when an LLM credential is missing', async () => {
    const {sent, runTurn} = setup({
        runImpl: async () => ({
            status: 'blocked',
            result: 'internal user telegram:42 candidate-model',
            blockedReason: LLM_ACCESS_REQUIRED_BLOCK_REASON,
            sessionId: null,
            continuation: {kind: 'none'},
            runId: null,
        }),
    });
    await runTurn(createChatContext(), [{text: 'x', messageId: 'm-no-llm-access', eventId: 'tg:m-no-llm-access'}]);

    assert.deepEqual(sent.map(({msg}) => msg.text), ['LLM credential is required to process this request.']);
    assert.doesNotMatch(sent[0].msg.text, /telegram:42|candidate-model/);
});

void test('orchestrator posts a fallback reply when the agent run throws', async () => {
    const {sent, runTurn} = setup({
        runImpl: async () => {
            throw new Error('executor blew up');
        },
    });
    await runTurn(createChatContext(), [{text: 'x', messageId: 'm-err', eventId: 'tg:m-err'}]);
    assert.equal(sent.length, 1);
    assert.match(sent[0].msg.text, /Не удалось обработать запрос/);
});

void test('orchestrator posts a quota-aware reply when the LLM provider usage limit is exhausted', async () => {
    const {sent, runTurn} = setup({
        runImpl: async () => {
            throw new LlmApiProviderError('HTTP 429 - Too Many Requests: The usage limit has been reached', {
                url: 'https://api.openai.com/v1/responses',
                status: 429,
                statusText: 'Too Many Requests',
                responseBody: {
                    error: {
                        type: 'usage_limit_reached',
                        message: 'The usage limit has been reached',
                        resets_in_seconds: 10160,
                    },
                },
                providerErrorId: 'provider-error-id',
                originalError: null,
            });
        },
    });

    await runTurn(createChatContext(), [{text: 'x', messageId: 'm-limit', eventId: 'tg:m-limit'}]);

    assert.equal(sent.length, 1);
    assert.match(sent[0].msg.text, /Лимит используемого API-ключа LLM исчерпан/);
    assert.match(sent[0].msg.text, /2 ч 49 мин/);
    assert.doesNotMatch(sent[0].msg.text, /usage_limit_reached/);
    assert.doesNotMatch(sent[0].msg.text, /api\.openai\.com/);
    assert.doesNotMatch(sent[0].msg.text, /provider-error-id/);
});

void test('orchestrator uses chat-scope for non-DM with thread', async () => {
    const {calls, runTurn} = setup({});
    await runTurn(createChatContext({channelId: '555', isDirectMessage: false, threadId: '7'}), [{text: 'x', messageId: 'm5', eventId: 'tg:m5'}]);
    assert.equal(calls[0].scopeId, 'telegram:chat:555:7');
});

void test('orchestrator uses chat-scope for non-DM without thread', async () => {
    const {calls, runTurn} = setup({});
    await runTurn(createChatContext({channelId: '555', isDirectMessage: false, threadId: null}), [{text: 'x', messageId: 'm6', eventId: 'tg:m6'}]);
    assert.equal(calls[0].scopeId, 'telegram:chat:555');
});
