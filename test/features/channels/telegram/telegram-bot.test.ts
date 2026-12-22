import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Bot, Context as GrammyContext} from 'grammy';
import {
    buildTelegramEventId,
    TELEGRAM_BOT_COMMANDS,
    TelegramBotService,
} from '../../../../src/features/channels/telegram/entrypoint/telegram-bot.service';
import {createAppConfig} from '../../../helpers/config.helper';
import type {AppConfig} from '../../../../src/platform/config/app.config';
import type {ChannelRegistryService} from '../../../../src/features/channels/core/channel-registry.service';
import {
    CHANNEL_ACCESS_DENIED_TEXT,
    ChannelUserAccessService,
} from '../../../../src/features/channels/core/channel-user-access.service';
import type {ChatContext, OutgoingMessage} from '../../../../src/features/channels/core/contracts/chat.types';
import type {TelegramClientService} from '../../../../src/features/channels/telegram/client/telegram-client.service';
import {
    TELEGRAM_ASK_CALLBACK_PREFIX,
    TelegramInteractionGateway,
} from '../../../../src/features/channels/telegram/interaction/telegram-interaction.gateway';
import type {TelegramApprovalGateway} from '../../../../src/features/channels/telegram/approvals/telegram-approval.gateway';
import type {UserService} from '../../../../src/features/identity/users/user.service';
import type {UserIdentityService} from '../../../../src/features/identity/users/user-identity.service';
import type {
    ConversationOrchestratorService,
} from '../../../../src/features/channels/core/conversation/conversation-orchestrator.service';
import type {
    ConversationTurnQueueService,
} from '../../../../src/features/channels/core/queue/conversation-turn-queue.service';
import {
    ConversationTurnRunnerRegistry,
} from '../../../../src/features/channels/core/queue/conversation-turn-runner';
import type {
    ConversationTurnUserMessage,
} from '../../../../src/features/channels/core/queue/conversation-turn-queue.contracts';
import {EventEmitter2} from '@nestjs/event-emitter';
import {TelegramTaskListener} from '../../../../src/features/channels/telegram/entrypoint/telegram-task.listener';
import {
    TELEGRAM_TASK_REQUESTED_EVENT,
    type TelegramTaskRequestedEvent,
} from '../../../../src/features/channels/telegram/entrypoint/telegram-task.events';
import type {TelegramWorkflowService} from '../../../../src/features/channels/telegram/workflows/telegram-workflow.service';
import type {
    WorkflowThreadReplyInput,
    WorkflowThreadReplyRouterService,
} from '../../../../src/features/channels/core/workflow-thread-reply-router.service';
import {renderTelegramDialogQuestion} from '../../../../src/features/channels/telegram/approvals/telegram-approval.renderer';

const deadline = Symbol('deadline');

type EnqueuedTurn = {chat: ChatContext; message: ConversationTurnUserMessage};

/**
 * The entrypoint only persists a message, so tests observe the queue rather than an agent run.
 * `enqueued` is shared per module the way the real singleton queue is.
 */
const enqueued: EnqueuedTurn[] = [];
const conversationTurns = {
    async enqueueUserMessage(input: EnqueuedTurn) {
        enqueued.push(input);
        return {entry: {id: `queue-${enqueued.length}`}, created: true};
    },
} as unknown as ConversationTurnQueueService;
const events = new EventEmitter2();
const turnRunners = new ConversationTurnRunnerRegistry();

/**
 * The entrypoint only announces background work now, so a test that asserts the work itself has to
 * run the listener that performs it.
 */
function attachTaskListener(parts: {
    config?: AppConfig;
    client?: TelegramClientService;
    interaction?: TelegramInteractionGateway;
    approval?: TelegramApprovalGateway;
    workflows?: TelegramWorkflowService;
}): void {
    events.removeAllListeners(TELEGRAM_TASK_REQUESTED_EVENT);
    const listener = new TelegramTaskListener(
        parts.config ?? createAppConfig({mcpApprovalTimeoutMs: 1_000}),
        parts.client ?? makeClient([]),
        parts.interaction ?? makeInteraction(),
        parts.approval ?? ({} as TelegramApprovalGateway),
        parts.workflows ?? ({} as TelegramWorkflowService),
    );
    events.on(TELEGRAM_TASK_REQUESTED_EVENT, (...args: unknown[]) => {
        listener.onTelegramTaskRequested(args[0] as TelegramTaskRequestedEvent);
    });
}

void test('buildTelegramEventId includes chat and thread context', () => {
    const base = makeContext({channelId: '100', threadId: null});
    const otherChat = makeContext({channelId: '101', threadId: null});
    const thread = makeContext({channelId: '100', threadId: '7'});

    assert.equal(buildTelegramEventId(5, base), 'tg:100:main:5');
    assert.notEqual(buildTelegramEventId(5, base), buildTelegramEventId(5, otherChat));
    assert.notEqual(buildTelegramEventId(5, base), buildTelegramEventId(5, thread));
});

void test('TelegramBotService publishes supported commands to Telegram native menu on bootstrap', async () => {
    let nativeCommands: readonly (typeof TELEGRAM_BOT_COMMANDS)[number][] | null = null;
    const registeredCommands: Array<string | readonly string[]> = [];
    let startCalled = false;
    let registeredChannel = false;
    let clientUsername: string | undefined;

    const fakeBot = {
        api: {
            async getMe() {
                return {id: 99, username: 'agent_dev_bot'};
            },
            async setMyCommands(commands: readonly (typeof TELEGRAM_BOT_COMMANDS)[number][]) {
                nativeCommands = commands;
                return true;
            },
        },
        command(command: string | readonly string[]) {
            registeredCommands.push(command);
        },
        on() {},
        catch() {},
        start() {
            startCalled = true;
            return Promise.resolve();
        },
        stop() {
            return Promise.resolve();
        },
    };

    class TestTelegramBotService extends TelegramBotService {
        protected override createBot(): Bot {
            return fakeBot as unknown as Bot;
        }
    }

    const service = new TestTelegramBotService(
        {
            telegramEnabled: true,
            telegramBotToken: {reveal: () => 'telegram-token'},
        } as AppConfig,
        {
            register() {
                registeredChannel = true;
            },
        } as unknown as ChannelRegistryService,
        {
            setBot(_bot: Bot, username: string | undefined) {
                clientUsername = username;
            },
        } as unknown as TelegramClientService,
        makeInteraction(),
        {} as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {
            async processConversation() {},
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    await service.onApplicationBootstrap();

    assert.deepEqual(nativeCommands, TELEGRAM_BOT_COMMANDS);
    assert.deepEqual(TELEGRAM_BOT_COMMANDS.map((entry) => entry.command), [
        'workflows',
        'workflow',
        'schedules',
        'schedule_create',
        'new',
        'cancel',
        'connect',
    ]);
    assert.equal(TELEGRAM_BOT_COMMANDS.some((entry) => entry.command === 'help'), false);
    assert.equal(TELEGRAM_BOT_COMMANDS.some((entry) => entry.command === 'trace'), false);
    assert.equal(TELEGRAM_BOT_COMMANDS.some((entry) => entry.command === 'panel'), false);
    assert.deepEqual(registeredCommands, [
        'workflows',
        'workflow',
        'schedules',
        'schedule_create',
        'new',
        'cancel',
        'connect',
        'trace',
        'panel',
    ]);
    assert.equal(clientUsername, 'agent_dev_bot');
    assert.equal(startCalled, true);
    assert.equal(registeredChannel, true);
});

void test('TelegramBotService denies non-whitelisted text before identity or user creation', async () => {
    const replies: string[] = [];
    let userCalls = 0;
    let identityCalls = 0;
    let orchestratorCalls = 0;
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        {
            recordMessage() { throw new Error('denied message must not be recorded'); },
            async postReply(_ctx: ChatContext, msg: {text: string}) { replies.push(msg.text); return {messageId: null}; },
        } as unknown as TelegramClientService,
        makeInteraction(),
        {} as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { userCalls += 1; return {} as never; },
        } as unknown as UserService,
        {
            async ensureIdentity() { identityCalls += 1; return 'telegram:42'; },
        } as unknown as UserIdentityService,
        {
            async processConversation() { orchestratorCalls += 1; },
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
        new ChannelUserAccessService(createAppConfig({accessAllowedUsers: ['telegram:7']})),
    );

    const handler = service as unknown as {handleTextMessage(ctx: GrammyContext): Promise<void>};
    await handler.handleTextMessage(makeMessageContext('привет'));

    assert.deepEqual(replies, [CHANNEL_ACCESS_DENIED_TEXT]);
    assert.equal(identityCalls, 0);
    assert.equal(userCalls, 0);
    assert.equal(orchestratorCalls, 0);
});

void test('TelegramBotService denies non-whitelisted callbacks before downstream handlers', async () => {
    const answers: Array<string | undefined> = [];
    let identityCalls = 0;
    let approvalCalls = 0;
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        {
            resolveChoiceCallback() { throw new Error('denied callback must not reach interaction gateway'); },
        } as unknown as TelegramInteractionGateway,
        {
            resolveApproval() { approvalCalls += 1; return 'ok'; },
        } as unknown as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { throw new Error('denied callback must not create user'); },
        } as unknown as UserService,
        {
            async ensureIdentity() { identityCalls += 1; return 'telegram:42'; },
        } as unknown as UserIdentityService,
        {
            async processConversation() {},
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
        new ChannelUserAccessService(createAppConfig({accessAllowedUsers: ['telegram:7']})),
    );

    const {ctx} = makeCallbackContext({
        data: 'approve:approval-1:approved',
        answerCollector: answers,
    });
    const handler = service as unknown as {handleCallback(ctx: GrammyContext): Promise<void>};
    await handler.handleCallback(ctx);

    assert.deepEqual(answers, [CHANNEL_ACCESS_DENIED_TEXT]);
    assert.equal(identityCalls, 0);
    assert.equal(approvalCalls, 0);
});

void test('TelegramBotService routes approval callback to approved decision', async () => {
    const approvedAnswersCollector: Array<string | undefined> = [];
    const deniedAnswersCollector: Array<string | undefined> = [];
    const approvalCalls: string[] = [];
    const posts: RecordedPost[] = [];
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient(posts),
        makeInteraction(),
        {
            resolveVerdict(
                approvalId: string,
                verdict: 'approved' | 'denied',
                actorExternalId: string,
            ) {
                approvalCalls.push(`${approvalId}:${verdict}:${actorExternalId}`);
                return 'ok';
            },
        } as unknown as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {
            async processConversation() {},
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );
    const {ctx:approvedCtx, answers: approvedAnswers} = makeCallbackContext({
        data: 'approve:approval-1:approved',
        answerCollector: approvedAnswersCollector,
    });
    const {ctx:deniedCtx, answers: deniedAnswers} = makeCallbackContext({
        data: 'approve:approval-2:denied',
        answerCollector: deniedAnswersCollector,
    });
    const handler = service as unknown as {handleCallback(ctx: GrammyContext): Promise<void>};
    await handler.handleCallback(approvedCtx);
    await handler.handleCallback(deniedCtx);

    assert.equal(approvedAnswers.pop(), '✅ Одобрено');
    assert.equal(deniedAnswers.pop(), '❌ Отклонено');
    assert.deepEqual(approvalCalls, ['approval-1:approved:42', 'approval-2:denied:42']);
    assert.equal(posts.length, 0);
});

void test('TelegramBotService routes approval comment callback through queued text flow', async () => {
    const answers: Array<string | undefined> = [];
    const approvalCalls: string[] = [];
    const questions: string[] = [];
    const interaction = {
        ...makeInteraction(),
        async askText(params: {question: string}) {
            questions.push(params.question);
            return {value: 'нужен другой вариант'};
        },
    } as unknown as TelegramInteractionGateway;
    const approval = {
        checkApprovalActor(approvalId: string, actorExternalId: string) {
            approvalCalls.push(`check:${approvalId}:${actorExternalId}`);
            return 'ok';
        },
        getApprovalToolName(approvalId: string) {
            approvalCalls.push(`tool:${approvalId}`);
            return 'deploy';
        },
        resolveComment(approvalId: string, actorExternalId: string, comment: string) {
            approvalCalls.push(`comment:${approvalId}:${actorExternalId}:${comment}`);
            return 'ok';
        },
    } as unknown as TelegramApprovalGateway;
    attachTaskListener({interaction, approval});
    const service = new TelegramBotService(
        createAppConfig({mcpApprovalTimeoutMs: 1_000}),
        {} as ChannelRegistryService,
        makeClient([]),
        interaction,
        approval,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {
            async processConversation() {},
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const {ctx} = makeCallbackContext({
        data: 'approve:approval-5:comment',
        answerCollector: answers,
    });
    const handler = service as unknown as {handleCallback(ctx: GrammyContext): Promise<void>};
    await handler.handleCallback(ctx);
    await waitFor(() => approvalCalls.some((call) => call.startsWith('comment:')));

    assert.deepEqual(answers, ['Напишите комментарий следующим сообщением.']);
    assert.deepEqual(questions, ['💬 Комментарий к approval для "deploy"']);
    assert.deepEqual(approvalCalls, [
        'check:approval-5:42',
        'check:approval-5:42',
        'tool:approval-5',
        'comment:approval-5:42:нужен другой вариант',
    ]);
});

void test('TelegramBotService queues approval comment flow behind active text interaction', async () => {
    const answers: Array<string | undefined> = [];
    const questions: string[] = [];
    let activeText = true;
    const interaction = {
        ...makeInteraction(),
        findActiveTextListener() { return activeText ? 'pending-text' : null; },
        async askText(params: {question: string}) {
            questions.push(params.question);
            return {value: 'после очереди'};
        },
    } as unknown as TelegramInteractionGateway;
    const approval = {
        checkApprovalActor() { return 'ok'; },
        getApprovalToolName() { return 'deploy'; },
        resolveComment() { return 'ok'; },
    } as unknown as TelegramApprovalGateway;
    attachTaskListener({interaction, approval});
    const service = new TelegramBotService(
        createAppConfig({mcpApprovalTimeoutMs: 1_000}),
        {} as ChannelRegistryService,
        makeClient([]),
        interaction,
        approval,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {
            async processConversation() {},
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const {ctx} = makeCallbackContext({
        data: 'approve:approval-6:comment',
        answerCollector: answers,
    });
    const handler = service as unknown as {handleCallback(ctx: GrammyContext): Promise<void>};
    await handler.handleCallback(ctx);
    await waitFor(() => answers.length === 1);
    assert.deepEqual(questions, []);

    activeText = false;
    await waitFor(() => questions.length === 1, 1_000);
    assert.deepEqual(answers, ['Напишите комментарий следующим сообщением.']);
});

void test('TelegramBotService handles malformed approval callbacks as invalid action', async () => {
    const answers: Array<string | undefined> = [];
    let approvalCalls = 0;
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        makeInteraction(),
        {
            resolveVerdict() {
                approvalCalls += 1;
                return 'not_found';
            },
        } as unknown as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {
            async processConversation() {},
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const {ctx} = makeCallbackContext({
        data: 'approve:approval-3',
        answerCollector: answers,
    });
    const handler = service as unknown as {handleCallback(ctx: GrammyContext): Promise<void>};
    await handler.handleCallback(ctx);

    assert.deepEqual(answers, ['Некорректное действие.']);
    assert.equal(approvalCalls, 0);
    assert.equal(answers.length, 1);
});

void test('TelegramBotService reports wrong user for approval callbacks', async () => {
    const answers: Array<string | undefined> = [];
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        makeInteraction(),
        {
            resolveVerdict() {
                return 'wrong_user';
            },
        } as unknown as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {
            async processConversation() {},
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const {ctx} = makeCallbackContext({
        data: 'approve:approval-4:approved',
        answerCollector: answers,
    });
    const handler = service as unknown as {handleCallback(ctx: GrammyContext): Promise<void>};
    await handler.handleCallback(ctx);

    assert.deepEqual(answers, ['Не ваш запрос.']);
});

void test('TelegramBotService routes ask callbacks through interaction gateway', async () => {
    const answers: Array<string | undefined> = [];
    const interactionCalls: string[] = [];
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        {
            resolveChoiceCallback(data: string) {
                interactionCalls.push(data);
                return 'wrong_user';
            },
            captureFormCallback: async () => 'not_found',
            findActiveTextListener() { return null; },
            findActiveFormListener() { return null; },
            captureText() { return false; },
            captureFormAnswer: async () => false,
        } as unknown as TelegramInteractionGateway,
        {
            resolveApproval: () => 'not_found',
        } as unknown as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {
            async processConversation() {},
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const {ctx} = makeCallbackContext({
        data: `${TELEGRAM_ASK_CALLBACK_PREFIX}:interaction-1`,
        answerCollector: answers,
    });
    const handler = service as unknown as {handleCallback(ctx: GrammyContext): Promise<void>};
    await handler.handleCallback(ctx);

    assert.deepEqual(interactionCalls, [`${TELEGRAM_ASK_CALLBACK_PREFIX}:interaction-1`]);
    assert.deepEqual(answers, ['Это не ваш запрос.']);
});

void test('TelegramBotService routes workflow launch and exact question tuple commands', async () => {
    const runCalls: string[] = [];
    const answerCalls: string[] = [];
    const workflows = {
        async run(userId: string, name: string, params: string) {
            runCalls.push(`${userId}|${name}|${params}`);
            return {text: 'workflow started'};
        },
        async answer(
            userId: string,
            runId: string,
            questionSetId: string,
            revision: string,
            waitRequestId: string,
            response: string,
        ) {
            answerCalls.push(
                [userId, runId, questionSetId, revision, waitRequestId, response].join('|'),
            );
            return {text: 'answer accepted'};
        },
        async list() {
            return {text: 'list'};
        },
    } as unknown as TelegramWorkflowService;
    attachTaskListener({workflows});
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        makeInteraction(),
        {
            resolveApproval: () => 'not_found',
        } as unknown as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {} as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        workflows,
    );

    const ctx = makeMessageContext('/workflow deploy --fast');
    const handler = service as unknown as {handleWorkflowCommand(ctx: GrammyContext): Promise<void>};
    await handler.handleWorkflowCommand(ctx);
    await waitFor(() => runCalls.length === 1);

    assert.deepEqual(runCalls, ['telegram:42|deploy|--fast']);

    await handler.handleWorkflowCommand(makeMessageContext(
        '/workflow answer run-1 questions-1 2 wait-1 {"scope": "repository"}',
    ));
    await waitFor(() => answerCalls.length === 1);

    assert.deepEqual(answerCalls, [
        'telegram:42|run-1|questions-1|2|wait-1|{"scope": "repository"}',
    ]);
});

void test('TelegramBotService persists DM text messages on the durable conversation queue', async () => {
    enqueued.length = 0;
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        makeInteraction(),
        {} as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {} as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const handler = service as unknown as {handleTextMessage(ctx: GrammyContext): Promise<void>};
    await handler.handleTextMessage(makeMessageContext('привет, бот'));
    await waitFor(() => enqueued.length === 1);

    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].message.text, 'привет, бот');
    assert.equal(enqueued[0].message.messageId, '8');
    assert.equal(enqueued[0].message.eventId, 'tg:100:main:8');
    assert.equal(enqueued[0].chat.channel, 'telegram');
    assert.equal(enqueued[0].chat.channelId, '100');
    assert.equal(enqueued[0].chat.externalUserId, '42');
    assert.equal(enqueued[0].chat.userId, 'telegram:42');
    assert.equal(enqueued[0].chat.isDirectMessage, true);
});

void test('TelegramBotService queues both group authors in arrival order', async () => {
    // Serialization itself belongs to the durable queue now; the entrypoint only records order.
    enqueued.length = 0;
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        makeInteraction(),
        {} as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {} as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const handler = service as unknown as {handleTextMessage(ctx: GrammyContext): Promise<void>};
    const group = {chatId: -100, chatType: 'supergroup' as const, threadId: 7};
    await handler.handleTextMessage(makeMessageContext('first', {...group, messageId: 8, userId: 42}));
    await handler.handleTextMessage(makeMessageContext('second', {...group, messageId: 9, userId: 99}));

    assert.deepEqual(enqueued.map((turn) => turn.chat.externalUserId), ['42', '99']);
    assert.deepEqual(enqueued.map((turn) => turn.message.text), ['first', 'second']);
    // One conversation for the whole thread, so the queue runs the two authors one after another.
    assert.deepEqual(
        [...new Set(enqueued.map((turn) => `${turn.chat.channelId}:${turn.chat.threadId}`))],
        ['-100:7'],
    );
});

void test('TelegramBotService lets a pending text listener consume the message before the orchestrator', async () => {
    let orchestratorCalls = 0;
    const captured: string[] = [];
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        {
            ...makeInteraction(),
            findActiveTextListener() { return 'pending-1'; },
            captureText(pendingId: string, text: string) {
                captured.push(`${pendingId}:${text}`);
                return true;
            },
        } as unknown as TelegramInteractionGateway,
        {} as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {
            async processConversation() { orchestratorCalls += 1; },
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const handler = service as unknown as {handleTextMessage(ctx: GrammyContext): Promise<void>};
    await handler.handleTextMessage(makeMessageContext('cancel'));

    assert.deepEqual(captured, ['pending-1:cancel']);
    assert.equal(orchestratorCalls, 0);
});

void test('TelegramBotService cancels pending interaction before normal chat flow', async () => {
    let orchestratorCalls = 0;
    const cancelled: string[] = [];
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        {
            ...makeInteraction(),
            async cancelActiveInteraction(ctx: ChatContext) {
                cancelled.push(`${ctx.channelId}:${ctx.externalUserId}`);
                return true;
            },
        } as unknown as TelegramInteractionGateway,
        {} as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {
            async processConversation() { orchestratorCalls += 1; },
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const handler = service as unknown as {handleTextMessage(ctx: GrammyContext): Promise<void>};
    await handler.handleTextMessage(makeMessageContext('/cancel'));

    assert.deepEqual(cancelled, ['100:42']);
    assert.equal(orchestratorCalls, 0);
});

void test('TelegramBotService clears conversation session on /new before normal chat flow', async () => {
    const posts: RecordedPost[] = [];
    const resetScopes: ChatContext[] = [];
    const cancelled: string[] = [];
    let orchestratorCalls = 0;
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient(posts),
        {
            ...makeInteraction(),
            async cancelActiveInteraction(ctx: ChatContext) {
                cancelled.push(`${ctx.channelId}:${ctx.externalUserId}`);
                return true;
            },
        } as unknown as TelegramInteractionGateway,
        {} as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {
            resetConversationSession(ctx: ChatContext) {
                resetScopes.push(ctx);
            },
            async processConversation() { orchestratorCalls += 1; },
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const handler = service as unknown as {handleTextMessage(ctx: GrammyContext): Promise<void>};
    await handler.handleTextMessage(makeMessageContext('/new'));

    assert.equal(orchestratorCalls, 0);
    assert.deepEqual(cancelled, ['100:42']);
    assert.equal(resetScopes.length, 1);
    assert.equal(resetScopes[0].channelId, '100');
    assert.equal(resetScopes[0].externalUserId, '42');
    assert.deepEqual(posts.map((post) => post.msg.text), [
        'Сессию очистил и отменил активный запрос. Следующее сообщение начнет новый диалог.',
    ]);
});

void test('TelegramBotService releases the update handler while a conversation form waits for a reply', async () => {
    enqueued.length = 0;
    const posts: RecordedPost[] = [];
    const client = makeClient(posts);
    const interaction = new TelegramInteractionGateway(createAppConfig({mcpApprovalTimeoutMs: 1_000}), client);
    let formResult: unknown = null;
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        client,
        interaction,
        {} as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {} as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const handler = service as unknown as {handleTextMessage(ctx: GrammyContext): Promise<void>};
    const firstMessage = handler.handleTextMessage(makeMessageContext('создай таску в джире'));

    // The handler returns as soon as the message is durable, whatever the turn goes on to do.
    assert.equal(await awaitWithDeadline(firstMessage, 50), undefined);
    assert.equal(enqueued.length, 1);

    // The turn the queue would start: it opens a form and waits for the user.
    const turn = interaction.askForm({
        ctx: makeContext({userId: 'telegram:42'}),
        title: 'Новая задача в Jira',
        fields: [{id: 'project', type: 'text', label: 'Проект Jira или ключ проекта', required: true}],
    }).then((result) => {
        formResult = result;
    });
    await waitFor(() => interaction.findActiveFormListener(makeContext({userId: 'telegram:42'})) !== null);

    await handler.handleTextMessage(makeMessageContext('любой'));
    await turn;

    assert.deepEqual(formResult, {project: 'любой'});
    // The answer belonged to the form, so it never became a second conversation turn.
    assert.equal(enqueued.length, 1);
});

void test('TelegramBotService answers unknown callbacks explicitly', async () => {
    const answers: Array<string | undefined> = [];
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        makeInteraction(),
        {
            resolveApproval: () => 'not_found',
        } as unknown as TelegramApprovalGateway,
        {
            async getOrCreateForChannel() { return {} as never; },
        } as unknown as UserService,
        makeIdentity(),
        {
            async processConversation() {},
        } as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
    );

    const {ctx} = makeCallbackContext({data: 'mystery:payload', answerCollector: answers});
    const handler = service as unknown as {handleCallback(ctx: GrammyContext): Promise<void>};
    await handler.handleCallback(ctx);

    assert.deepEqual(answers, ['Неизвестный callback.']);
});

function makeContext(overrides: Partial<ChatContext>): ChatContext {
    return {
        channel: 'telegram',
        channelId: '100',
        threadId: null,
        externalUserId: '42',
        userId: 'tg:42',
        tenantId: null,
        isDirectMessage: true,
        ...overrides,
    };
}

type RecordedPost = {ctx: ChatContext; msg: OutgoingMessage};

void test('TelegramBotService hands a dialog reply in a bound topic to the router instead of the queue', async () => {
    enqueued.length = 0;
    const routed: WorkflowThreadReplyInput[] = [];
    let bound = true;
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        makeInteraction(),
        {} as TelegramApprovalGateway,
        {async getOrCreateForChannel() { return {} as never; }} as unknown as UserService,
        makeIdentity(),
        {} as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {} as TelegramWorkflowService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
            async tryRoute(input: WorkflowThreadReplyInput) {
                routed.push(input);
                return bound ? {routed: true, status: 'answered'} : {routed: false, reason: 'not_bound'};
            },
        } as unknown as WorkflowThreadReplyRouterService,
    );
    const handler = service as unknown as {handleTextMessage(ctx: GrammyContext): Promise<void>};
    const topic = {chatId: -100, chatType: 'supergroup' as const, threadId: 7, messageId: 11};
    await handler.handleTextMessage(makeMessageContext('billing service', topic));
    assert.deepEqual(routed, [{
        channel: 'telegram',
        channelId: '-100',
        threadId: '7',
        externalUserId: '42',
        externalMessageId: '11',
        text: 'billing service',
    }]);
    assert.equal(enqueued.length, 0);

    bound = false;
    await handler.handleTextMessage(makeMessageContext('just chatting', {...topic, messageId: 12}));
    await waitFor(() => enqueued.length === 1);
    assert.equal(enqueued[0].message.text, 'just chatting');
});

void test('TelegramBotService finishes a dialog from its button and renders the question plainly', async () => {
    const finished: string[] = [];
    const service = new TelegramBotService(
        {} as AppConfig,
        {} as ChannelRegistryService,
        makeClient([]),
        makeInteraction(),
        {} as TelegramApprovalGateway,
        {async getOrCreateForChannel() { return {} as never; }} as unknown as UserService,
        makeIdentity(),
        {} as unknown as ConversationOrchestratorService,
        conversationTurns,
        events,
        turnRunners,
        {
            async finishDialog(userId: string, workflowRunId: string) {
                finished.push(`${userId}|${workflowRunId}`);
                return 'Диалог завершён.';
            },
        } as unknown as TelegramWorkflowService,
    );
    const rendered = renderTelegramDialogQuestion('Which <service>?', 'run-1');
    assert.match(rendered.text, /Which &lt;service&gt;\?/u);
    const button = rendered.inlineKeyboard?.[0]?.[0];
    assert.ok(button?.kind === 'callback');
    const answers: Array<string | undefined> = [];
    const {ctx} = makeCallbackContext({data: button.data, answerCollector: answers});
    const handler = service as unknown as {handleCallback(ctx: GrammyContext): Promise<void>};
    await handler.handleCallback(ctx);
    assert.deepEqual(finished, ['telegram:42|run-1']);
    assert.deepEqual(answers, ['Диалог завершён.']);
});

function makeClient(posts: RecordedPost[]): TelegramClientService {
    return {
        async postReply(ctx: ChatContext, msg: OutgoingMessage) {
            posts.push({ctx, msg});
            return {messageId: String(posts.length)};
        },
        async updateMessage() {},
        recordMessage() {},
        async sendTyping() {},
    } as unknown as TelegramClientService;
}

function makeIdentity(): UserIdentityService {
    return {
        async ensureIdentity(channel: string, externalUserId: string) {
            return `${channel}:${externalUserId}`;
        },
    } as unknown as UserIdentityService;
}

function makeInteraction(): TelegramInteractionGateway {
    return {
        resolveChoiceCallback() { return 'not_found'; },
        captureFormCallback: async () => 'not_found',
        cancelActiveInteraction: async () => false,
        findActiveTextListener() { return null; },
        findActiveFormListener() { return null; },
        captureText() { return false; },
        captureFormAnswer: async () => false,
    } as unknown as TelegramInteractionGateway;
}


function makeCallbackContext(options: {
    data: string;
    answerCollector: Array<string | undefined>;
    userId?: string;
    chatId?: string;
}): {ctx: GrammyContext; answers: Array<string | undefined>} {
    const answers = options.answerCollector;
    const ctx = {
        from: {id: Number(options.userId ?? '42'), is_bot: false, first_name: 'Ada'},
        chat: {id: Number(options.chatId ?? '100'), type: 'private'},
        callbackQuery: {id: 'cb', data: options.data, message: {message_id: 7}},
        answerCallbackQuery: async (args?: {text?: string}) => {
            answers.push(args?.text);
        },
    } as unknown as GrammyContext;
    return {ctx, answers};
}

function makeMessageContext(messageText: string, options: {
    messageId?: number;
    userId?: number;
    chatId?: number;
    chatType?: 'private' | 'group' | 'supergroup';
    threadId?: number;
} = {}): GrammyContext {
    return {
        message: {
            message_id: options.messageId ?? 8,
            text: messageText,
            ...(typeof options.threadId === 'number' ? {message_thread_id: options.threadId} : {}),
        },
        from: {id: options.userId ?? 42, is_bot: false, first_name: 'Ada'},
        chat: {id: options.chatId ?? 100, type: options.chatType ?? 'private'},
    } as unknown as GrammyContext;
}

async function waitFor(condition: () => boolean, timeoutMs = 300): Promise<void> {
    const started = Date.now();
    while (!condition()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error('Timed out waiting for condition.');
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
}

async function awaitWithDeadline<T>(promise: Promise<T>, ms: number): Promise<T | typeof deadline> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
        return await Promise.race([
            promise,
            new Promise<typeof deadline>((resolve) => {
                timer = setTimeout(() => resolve(deadline), ms);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}
