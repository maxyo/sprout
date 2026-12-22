import {Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown, Optional} from '@nestjs/common';
import {EventEmitter2} from '@nestjs/event-emitter';
import {Bot, type Context as GrammyContext} from 'grammy';
import type {BotCommand} from 'grammy/types';
import {AppConfig} from '../../../../platform/config/app.config';
import {ChannelRegistryService} from '../../core/channel-registry.service';
import {
    CHANNEL_ACCESS_DENIED_TEXT,
    ChannelUserAccessService,
} from '../../core/channel-user-access.service';
import type {ChatContext} from '../../core/contracts/chat.types';
import {UserService} from '../../../identity/users/user.service';
import {UserIdentityService} from '../../../identity/users/user-identity.service';
import {ConversationOrchestratorService} from '../../core/conversation/conversation-orchestrator.service';
import type {ConversationTurnUserMessage} from '../../core/queue/conversation-turn-queue.contracts';
import {ConversationTurnQueueService} from '../../core/queue/conversation-turn-queue.service';
import {ConversationTurnRunnerRegistry} from '../../core/queue/conversation-turn-runner';
import {
    TELEGRAM_TASK_REQUESTED_EVENT,
    type TelegramTask,
    type TelegramTaskRequestedEvent,
} from './telegram-task.events';
import {TelegramClientService} from '../client/telegram-client.service';
import {
    TELEGRAM_ASK_CALLBACK_PREFIX,
    TELEGRAM_FORM_CALLBACK_PREFIX,
    TelegramInteractionGateway,
} from '../interaction/telegram-interaction.gateway';
import {TelegramApprovalGateway} from '../approvals/telegram-approval.gateway';
import {TelegramWorkflowService} from '../workflows/telegram-workflow.service';
import {SCHEDULE_CALLBACK_PREFIX, TelegramScheduleService} from '../schedules/telegram-schedule.service';
import {TELEGRAM_DIALOG_FINISH_CALLBACK_PREFIX} from '../approvals/telegram-approval.renderer';
import {WorkflowThreadReplyRouterService} from '../../core/workflow-thread-reply-router.service';
import {toErrorMessage} from '../../../../shared/utils/error-format';
import {formatLlmUserFacingError} from '../../../agents/llm/user-facing-errors';
import {IntegrationSetupDialogService, type IntegrationSetupStep} from '../../../integrations/core/integration-setup-dialog.service';
import {IntegrationCredentialService} from '../../../identity/auth/integration-credential.service';
import {ConversationTraceExportService} from '../../core/trace/conversation-trace-export.service';
import {PanelAuthService} from '../../../panel/auth/panel-auth.service';

export const TELEGRAM_BOT_COMMANDS = [
    {command: 'workflows', description: 'Показать workflow'},
    {command: 'workflow', description: 'Запустить workflow'},
    {command: 'schedules', description: 'Показать расписания workflow'},
    {command: 'schedule_create', description: 'Создать расписание workflow'},
    {command: 'new', description: 'Очистить текущую сессию диалога'},
    {command: 'cancel', description: 'Отменить текущий вопрос или форму'},
    {command: 'connect', description: 'Подключить интеграцию'},
] satisfies readonly BotCommand[];

type ApprovalCallbackAction = 'approved' | 'denied' | 'comment' | 'details';
type ApprovalCallbackResult = 'ok' | 'not_found' | 'wrong_user';

const INTEGRATION_SETUP_CALLBACK_PREFIX = 'integration_setup';

function describeSetupStep(step: IntegrationSetupStep): string {
    if (step.kind !== 'prompt') return 'Готово.';
    const position = `Шаг ${step.index + 1} из ${step.total}`;
    const optional = step.field.required ? '' : ' (можно пропустить: -)';
    const options = step.field.options.length > 0
        ? `\nВарианты: ${step.field.options.join(', ')}`
        : '';
    const hint = step.field.description ? `\n${step.field.description}` : '';
    return `${position}. ${step.field.label}${optional}${options}${hint}`;
}

@Injectable()
export class TelegramBotService implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(TelegramBotService.name);
    private bot: Bot | null = null;
    constructor(
        private readonly configService: AppConfig,
        private readonly registry: ChannelRegistryService,
        private readonly client: TelegramClientService,
        private readonly interaction: TelegramInteractionGateway,
        private readonly approval: TelegramApprovalGateway,
        private readonly userService: UserService,
        private readonly identities: UserIdentityService,
        private readonly orchestrator: ConversationOrchestratorService,
        private readonly conversationTurns: ConversationTurnQueueService,
        private readonly events: EventEmitter2,
        private readonly turnRunners: ConversationTurnRunnerRegistry,
        private readonly workflows: TelegramWorkflowService,
        @Optional() private readonly userAccess?: ChannelUserAccessService,
        @Optional() private readonly schedules?: TelegramScheduleService,
        @Optional() private readonly integrationSetup?: IntegrationSetupDialogService,
        @Optional() private readonly integrationCredentials?: IntegrationCredentialService,
        @Optional() private readonly traceExporter?: ConversationTraceExportService,
        @Optional() private readonly panelAuth?: PanelAuthService,
        @Optional() private readonly threadReplies?: WorkflowThreadReplyRouterService,
    ) {}

    async onApplicationBootstrap(): Promise<void> {
        if (!this.configService.telegramEnabled) {
            this.logger.log('Telegram channel disabled (telegram.enabled=false).');
            return;
        }
        const token = this.configService.telegramBotToken.reveal();
        if (!token) {
            this.logger.warn('Telegram enabled but telegram.botToken is empty — skipping bootstrap.');
            return;
        }
        const bot = this.createBot(token);
        try {
            const me = await bot.api.getMe();
            this.client.setBot(bot, me.username);
            await this.syncBotCommands(bot);
            this.logger.log(`Telegram bot connected: @${me.username}`);
        } catch (error) {
            this.logger.error(`Failed to authenticate Telegram bot: ${toErrorMessage(error)}`);
            return;
        }

        bot.command('workflows', async (ctx) => this.handleWorkflowsCommand(ctx));
        bot.command('workflow', async (ctx) => this.handleWorkflowCommand(ctx));
        bot.command('schedules', async (ctx) => this.handleSchedulesCommand(ctx));
        bot.command('schedule_create', async (ctx) => this.handleScheduleCreateCommand(ctx));
        bot.command('new', async (ctx) => this.handleNewCommand(ctx));
        bot.command('cancel', async (ctx) => this.handleCancelCommand(ctx));
        bot.command('connect', async (ctx) => this.handleConnectCommand(ctx));
        bot.command('trace', async (ctx) => this.handleTraceCommand(ctx));
        bot.command('panel', async (ctx) => this.handlePanelCommand(ctx));
        bot.on('message:text', async (ctx) => this.handleTextMessage(ctx));
        bot.on('callback_query:data', async (ctx) => this.handleCallback(ctx));

        bot.catch((botErr) => {
            this.logger.warn(`Telegram bot error: ${toErrorMessage(botErr.error)}`);
        });
        void bot.start({drop_pending_updates: true, onStart: (info) => {
            this.logger.log(`Telegram long-polling started for @${info.username}`);
        }}).catch((error: unknown) => {
            this.logger.error(`Telegram bot start failed: ${toErrorMessage(error)}`);
        });
        this.bot = bot;

        this.registry.register({
            kind: 'telegram',
            client: this.client,
            interaction: this.interaction,
            approval: this.approval,
        });
        this.turnRunners.register(this.orchestrator);
    }

    protected createBot(token: string): Bot {
        return new Bot(token);
    }

    private async syncBotCommands(bot: Bot): Promise<void> {
        try {
            await bot.api.setMyCommands(TELEGRAM_BOT_COMMANDS);
        } catch (error) {
            this.logger.warn(`Failed to sync Telegram bot commands: ${toErrorMessage(error)}`);
        }
    }

    async onApplicationShutdown(): Promise<void> {
        if (this.bot) {
            try {
                await this.bot.stop();
                this.logger.log('Telegram bot stopped.');
            } catch (error) {
                this.logger.warn(`Telegram bot stop failed: ${toErrorMessage(error)}`);
            }
        }
    }

    private async handleTextMessage(grammyCtx: GrammyContext): Promise<void> {
        const message = grammyCtx.message;
        const from = grammyCtx.from;
        if (!message || !from || !message.text) return;
        if (from.is_bot) return;
        if (await this.rejectIfAccessDenied(grammyCtx)) return;

        const chatContext = await this.buildChatContext(grammyCtx);
        if (!chatContext) return;

        this.client.recordMessage(chatContext.channelId, {
            messageId: String(message.message_id),
            text: message.text,
            externalUserId: chatContext.externalUserId,
            isBot: false,
            threadId: chatContext.threadId,
        });

        if (isCancelText(message.text)) {
            const cancelled = await this.interaction.cancelActiveInteraction(chatContext);
            if (!cancelled) await this.client.postReply(chatContext, {text: 'Нет активного запроса для отмены.'});
            return;
        }

        if (isNewText(message.text)) {
            await this.resetConversationSession(chatContext);
            return;
        }

        // A setup dialog owns the user's next message until it finishes or is
        // cancelled, so the text never reaches the conversation agent by accident.
        if (this.integrationSetup?.isActive(chatContext.externalUserId) === true) {
            await this.advanceIntegrationSetup(chatContext, message.text);
            return;
        }

        const pendingTextId = this.interaction.findActiveTextListener(chatContext);
        if (pendingTextId) {
            const consumed = this.interaction.captureText(pendingTextId, message.text, chatContext);
            if (consumed) return;
        }

        const pendingFormId = this.interaction.findActiveFormListener(chatContext);
        if (pendingFormId) {
            const consumed = await this.interaction.captureFormAnswer(pendingFormId, message.text, chatContext);
            if (consumed) return;
        }

        if (await this.routeThreadReply(chatContext, String(message.message_id), message.text)) return;

        await this.enqueueConversation(chatContext, {
            messageId: String(message.message_id),
            eventId: buildTelegramEventId(message.message_id, chatContext),
            text: message.text,
            createdAt: toIsoTimestamp(message.date),
            attachments: [],
        });
    }

    /** A message in a chat or topic bound to a workflow dialog answers its open question. */
    private async routeThreadReply(chat: ChatContext, messageId: string, text: string): Promise<boolean> {
        if (this.threadReplies === undefined) return false;
        try {
            const route = await this.threadReplies.tryRoute({
                channel: 'telegram',
                channelId: chat.channelId,
                threadId: chat.threadId,
                externalUserId: chat.externalUserId,
                externalMessageId: messageId,
                text,
            });
            return route.routed;
        } catch (error) {
            this.logger.warn(`Telegram thread reply ${messageId} was not routed: ${toErrorMessage(error)}`);
            return false;
        }
    }

    private async handleCallback(grammyCtx: GrammyContext): Promise<void> {
        const cb = grammyCtx.callbackQuery;
        const from = grammyCtx.from;
        if (!cb || !from || !cb.data) return;
        if (await this.rejectIfAccessDenied(grammyCtx)) return;
        const chatContext = await this.buildChatContext(grammyCtx);
        if (!chatContext) return;

        const data = cb.data;
        try {
            if (data.startsWith(`${TELEGRAM_ASK_CALLBACK_PREFIX}:`)) {
                const result = this.interaction.resolveChoiceCallback(data, chatContext);
                await grammyCtx.answerCallbackQuery({
                    text: formatInteractionCallbackResult(result),
                });
                return;
            }
            if (data.startsWith(`${TELEGRAM_FORM_CALLBACK_PREFIX}:`)) {
                const result = await this.interaction.captureFormCallback(data, chatContext);
                await grammyCtx.answerCallbackQuery({
                    text: formatInteractionCallbackResult(result),
                });
                return;
            }
            if (data.startsWith(`${INTEGRATION_SETUP_CALLBACK_PREFIX}:`)) {
                await grammyCtx.answerCallbackQuery();
                await this.beginIntegrationSetup(
                    chatContext,
                    data.slice(INTEGRATION_SETUP_CALLBACK_PREFIX.length + 1),
                );
                return;
            }
            if (data.startsWith('approve:')) {
                await this.handleApprovalCallback(data, chatContext, grammyCtx);
                return;
            }
            if (data.startsWith(`${TELEGRAM_DIALOG_FINISH_CALLBACK_PREFIX}:`)) {
                const text = await this.workflows.finishDialog(
                    chatContext.userId,
                    data.slice(TELEGRAM_DIALOG_FINISH_CALLBACK_PREFIX.length + 1),
                );
                await grammyCtx.answerCallbackQuery({text: text.slice(0, 190)});
                return;
            }
            if (data.startsWith(`${SCHEDULE_CALLBACK_PREFIX}:`)) {
                await grammyCtx.answerCallbackQuery();
                if (!this.schedules) {
                    await this.client.postReply(chatContext, {text: 'Расписания не подключены в этой сборке.'});
                    return;
                }
                const value = data.slice(SCHEDULE_CALLBACK_PREFIX.length + 1);
                if (value === 'create') {
                    this.requestTask(chatContext, {kind: 'schedule_create'});
                    return;
                }
                const msg = await this.schedules.handleCallback(chatContext.userId, value);
                if (msg) await this.client.postReply(chatContext, msg);
                return;
            }
            await grammyCtx.answerCallbackQuery({text: 'Неизвестный callback.'});
        } catch (error) {
            this.logger.warn(`Failed to handle Telegram callback: ${toErrorMessage(error)}`);
        }
    }

    private async handleApprovalCallback(
        data: string,
        chatContext: ChatContext,
        grammyCtx: GrammyContext,
    ): Promise<void> {
        const parsed = parseApprovalCallbackData(data);
        if (!parsed) {
            await grammyCtx.answerCallbackQuery({text: 'Некорректное действие.'});
            return;
        }
        if (parsed.action === 'comment') {
            const result = await this.approval.checkApprovalActor(parsed.approvalId, chatContext.externalUserId);
            await grammyCtx.answerCallbackQuery({text: formatApprovalCallbackResult(result, parsed.action)});
            if (result === 'ok') {
                this.requestTask(chatContext, {kind: 'approval_comment', approvalId: parsed.approvalId});
            }
            return;
        }
        if (parsed.action === 'details') {
            const result = await this.approval.getDetails(parsed.approvalId, chatContext.externalUserId);
            await grammyCtx.answerCallbackQuery({text: formatApprovalCallbackResult(result.status, parsed.action)});
            if (result.status === 'ok') await this.client.postReply(chatContext, result.message);
            return;
        }
        const result = await this.approval.resolveVerdict(parsed.approvalId, parsed.action, chatContext.externalUserId);
        await grammyCtx.answerCallbackQuery({
            text: formatApprovalCallbackResult(result, parsed.action),
        });
    }

    private async handleCancelCommand(grammyCtx: GrammyContext): Promise<void> {
        if (await this.rejectIfAccessDenied(grammyCtx)) return;
        const chatContext = await this.buildChatContext(grammyCtx);
        if (!chatContext) return;
        const cancelled = await this.interaction.cancelActiveInteraction(chatContext);
        if (!cancelled) await this.client.postReply(chatContext, {text: 'Нет активного запроса для отмены.'});
    }

    private async handleConnectCommand(grammyCtx: GrammyContext): Promise<void> {
        if (await this.rejectIfAccessDenied(grammyCtx)) return;
        const chatContext = await this.buildChatContext(grammyCtx);
        if (!chatContext) return;
        const targets = this.integrationSetup?.listTargets() ?? [];
        if (targets.length === 0) {
            await this.client.postReply(chatContext, {
                text: 'Нет интеграций, доступных для подключения.',
            });
            return;
        }
        await this.client.postReply(chatContext, {
            text: 'Выбери интеграцию для подключения:',
            inlineKeyboard: targets.map((target) => [{
                kind: 'callback' as const,
                label: target.label,
                data: `${INTEGRATION_SETUP_CALLBACK_PREFIX}:${target.provider}`,
            }]),
        });
    }

    private async beginIntegrationSetup(
        chatContext: ChatContext,
        provider: string,
    ): Promise<void> {
        if (this.integrationSetup === undefined) return;
        try {
            const step = this.integrationSetup.start(
                chatContext.externalUserId,
                provider as never,
            );
            await this.client.postReply(chatContext, {text: describeSetupStep(step)});
        } catch (error) {
            await this.client.postReply(chatContext, {
                text: `Не удалось начать настройку: ${toErrorMessage(error)}`,
            });
        }
    }

    private async advanceIntegrationSetup(
        chatContext: ChatContext,
        text: string,
    ): Promise<void> {
        const dialog = this.integrationSetup;
        if (dialog === undefined) return;
        if (isCancelText(text)) {
            dialog.cancel(chatContext.externalUserId);
            await this.client.postReply(chatContext, {text: 'Настройка отменена.'});
            return;
        }
        let step;
        try {
            step = await dialog.answer(chatContext.externalUserId, text);
        } catch (error) {
            // The dialog stays on the same field so the user can answer again.
            await this.client.postReply(chatContext, {text: toErrorMessage(error)});
            return;
        }
        if (step.kind === 'prompt') {
            await this.client.postReply(chatContext, {text: describeSetupStep(step)});
            return;
        }
        if (this.integrationCredentials === undefined) {
            await this.client.postReply(chatContext, {
                text: 'Подключение интеграций недоступно в этой сборке.',
            });
            return;
        }
        try {
            const result = await this.integrationCredentials.connect(
                chatContext.externalUserId,
                step.provider,
                step.submission.config,
                step.submission.credential,
                step.submission.connectionAlias,
            );
            await this.client.postReply(chatContext, {
                text: result.kind === 'connected'
                    ? `✅ Интеграция ${step.provider} подключена.`
                    : `🔑 Осталось авторизоваться: ${result.authUrl}`,
            });
        } catch (error) {
            await this.client.postReply(chatContext, {
                text: `❌ Не удалось подключить ${step.provider}: ${toErrorMessage(error)}`,
            });
        }
    }

    private async handleNewCommand(grammyCtx: GrammyContext): Promise<void> {
        if (await this.rejectIfAccessDenied(grammyCtx)) return;
        const chatContext = await this.buildChatContext(grammyCtx);
        if (!chatContext) return;
        await this.resetConversationSession(chatContext);
    }

    private async handleTraceCommand(grammyCtx: GrammyContext): Promise<void> {
        if (await this.rejectIfAccessDenied(grammyCtx)) return;
        const chatContext = await this.buildChatContext(grammyCtx);
        if (!chatContext) return;
        this.requestTask(chatContext, {kind: 'trace_export'});
    }

    private async resetConversationSession(chatContext: ChatContext): Promise<void> {
        await this.orchestrator.resetConversationSession(chatContext);
        const cancelled = await this.interaction.cancelActiveInteraction(chatContext);
        const text = cancelled
            ? 'Сессию очистил и отменил активный запрос. Следующее сообщение начнет новый диалог.'
            : 'Сессию очистил. Следующее сообщение начнет новый диалог.';
        await this.client.postReply(chatContext, {text});
    }

    private async handleWorkflowsCommand(grammyCtx: GrammyContext): Promise<void> {
        if (await this.rejectIfAccessDenied(grammyCtx)) return;
        const chatContext = await this.buildChatContext(grammyCtx);
        if (!chatContext) return;
        const msg = await this.workflows.list(chatContext.userId);
        await this.client.postReply(chatContext, msg);
    }

    private async handleWorkflowCommand(grammyCtx: GrammyContext): Promise<void> {
        if (await this.rejectIfAccessDenied(grammyCtx)) return;
        const chatContext = await this.buildChatContext(grammyCtx);
        if (!chatContext) return;
        const args = stripCommand(grammyCtx.message?.text ?? '');
        const parts = args.split(/\s+/).filter((t) => t.length > 0);
        const name = parts.at(0) ?? '';
        if (name === 'status') {
            this.requestTask(chatContext, {kind: 'workflow_status', workflowRunId: parts.at(1) ?? ''});
            return;
        }
        if (name === 'cancel') {
            this.requestTask(chatContext, {kind: 'workflow_cancel', workflowRunId: parts.at(1) ?? ''});
            return;
        }
        if (name === 'answer') {
            const match = /^answer\s+(\S+)\s+(\S+)\s+(\d+)\s+(\S+)(?:\s+([\s\S]+))?$/u.exec(args);
            this.requestTask(chatContext, {
                kind: 'workflow_answer',
                workflowRunId: match?.[1] ?? '',
                questionSetId: match?.[2] ?? '',
                questionSetRevision: match?.[3] ?? '',
                waitRequestId: match?.[4] ?? '',
                rawResponse: match?.[5] ?? '',
            });
            return;
        }
        this.requestTask(chatContext, {
            kind: 'workflow_run',
            name,
            extra: parts.slice(1).join(' '),
        });
    }

    private async handleSchedulesCommand(grammyCtx: GrammyContext): Promise<void> {
        if (await this.rejectIfAccessDenied(grammyCtx)) return;
        const chatContext = await this.buildChatContext(grammyCtx);
        if (!chatContext) return;
        if (!this.schedules) {
            await this.client.postReply(chatContext, {text: 'Расписания не подключены в этой сборке.'});
            return;
        }
        const msg = await this.schedules.list(chatContext.userId);
        await this.client.postReply(chatContext, msg);
    }

    private async handleScheduleCreateCommand(grammyCtx: GrammyContext): Promise<void> {
        if (await this.rejectIfAccessDenied(grammyCtx)) return;
        const chatContext = await this.buildChatContext(grammyCtx);
        if (!chatContext) return;
        if (!this.schedules) {
            await this.client.postReply(chatContext, {text: 'Расписания не подключены в этой сборке.'});
            return;
        }
        this.requestTask(chatContext, {kind: 'schedule_create'});
    }

    /**
     * Persists the message and returns. Ordering, serialization per chat and the agent run itself
     * belong to the durable queue, so a slow turn no longer holds the update handler open and a
     * restart no longer drops whatever was mid-flight.
     */
    /** Announces background work; the listener owns execution, typing and error reporting. */
    private requestTask(chat: ChatContext, task: TelegramTask): void {
        this.events.emit(TELEGRAM_TASK_REQUESTED_EVENT, {chat, task} satisfies TelegramTaskRequestedEvent);
    }

    private async enqueueConversation(
        chatContext: ChatContext,
        message: ConversationTurnUserMessage,
    ): Promise<void> {
        try {
            await this.conversationTurns.enqueueUserMessage({chat: chatContext, message});
        } catch (error) {
            await this.handleBackgroundTaskError(chatContext, 'conversation', error);
        }
    }

    private async handleBackgroundTaskError(chatContext: ChatContext, kind: 'conversation' | 'workflow' | 'schedule', error: unknown): Promise<void> {
        this.logger.warn(`Telegram ${kind} task failed: ${toErrorMessage(error)}`);
        try {
            await this.client.postReply(chatContext, {
                text: formatLlmUserFacingError(error) ?? 'Не удалось обработать запрос. Попробуйте ещё раз.',
            });
        } catch (replyError) {
            this.logger.warn(`Failed to report Telegram ${kind} task error: ${toErrorMessage(replyError)}`);
        }
    }

    private async handlePanelCommand(grammyCtx: GrammyContext): Promise<void> {
        if (await this.rejectIfAccessDenied(grammyCtx)) return;
        const chat = await this.buildChatContext(grammyCtx);
        if (chat === null) return;
        if (!chat.isDirectMessage) {
            await this.client.postReply(chat, {text: 'Напишите /panel в личном сообщении боту.'});
            return;
        }
        const user = await this.userService.findByUserId(chat.userId);
        if (this.panelAuth === undefined || user === null || !user.active) {
            await this.client.postReply(chat, {text: 'Панель доступна активным участникам команды Sprout.'});
            return;
        }
        try {
            const link = await this.panelAuth.issueLoginLink(chat);
            await this.client.postReply(chat, {text: `Войти в панель Sprout: ${link}\nСсылка одноразовая и действует 5 минут.`});
        } catch {
            await this.client.postReply(chat, {text: 'Вход в панель пока не настроен.'});
        }
    }

    private async buildChatContext(grammyCtx: GrammyContext): Promise<ChatContext | null> {
        const from = grammyCtx.from;
        const chat = grammyCtx.chat;
        if (!from || !chat) return null;
        const externalUserId = String(from.id);
        const userId = await this.identities.ensureIdentity('telegram', externalUserId);
        await this.userService.getOrCreateForChannel('telegram', externalUserId, {
            name: [from.first_name, from.last_name].filter(Boolean).join(' ').trim() || from.username || null,
            email: null,
        });

        const isDirectMessage = chat.type === 'private';
        const message = grammyCtx.message ?? grammyCtx.callbackQuery?.message;
        const threadId = message && 'message_thread_id' in message && typeof message.message_thread_id === 'number'
            ? String(message.message_thread_id)
            : null;

        return {
            channel: 'telegram',
            channelId: String(chat.id),
            threadId,
            externalUserId,
            userId,
            tenantId: null,
            isDirectMessage,
        };
    }

    private async rejectIfAccessDenied(grammyCtx: GrammyContext): Promise<boolean> {
        const from = grammyCtx.from;
        const chat = grammyCtx.chat;
        if (!from || !chat || (this.userAccess?.isAllowed('telegram', String(from.id)) ?? true)) return false;

        if (grammyCtx.callbackQuery) {
            await grammyCtx.answerCallbackQuery({text: CHANNEL_ACCESS_DENIED_TEXT});
            return true;
        }

        await this.client.postReply(buildDeniedChatContext(grammyCtx, String(from.id)), {
            text: CHANNEL_ACCESS_DENIED_TEXT,
        });
        return true;
    }
}

function stripCommand(text: string): string {
    const trimmed = text.trim();
    const spaceIdx = trimmed.indexOf(' ');
    return spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();
}

function isCancelText(text: string): boolean {
    const normalized = text.trim().toLowerCase();
    return normalized === '/cancel';
}

function isNewText(text: string): boolean {
    const normalized = text.trim().toLowerCase();
    return normalized === '/new' || normalized.startsWith('/new@');
}

/** Telegram always stamps `date`; anything else is recorded as unknown rather than crashing. */
function toIsoTimestamp(seconds: unknown): string | null {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return null;
    const stamped = new Date(seconds * 1_000);
    return Number.isNaN(stamped.getTime()) ? null : stamped.toISOString();
}

export function buildTelegramEventId(messageId: number, ctx: Pick<ChatContext, 'channelId' | 'threadId'>): string {
    return `tg:${ctx.channelId}:${ctx.threadId ?? 'main'}:${messageId}`;
}

function formatInteractionCallbackResult(result: 'ok' | 'not_found' | 'wrong_user' | 'wrong_chat'): string {
    if (result === 'ok') return '✓';
    if (result === 'wrong_user') return 'Это не ваш запрос.';
    if (result === 'wrong_chat') return 'Этот запрос из другого чата.';
    return 'Время истекло.';
}

function parseApprovalCallbackData(data: string): {approvalId: string; action: ApprovalCallbackAction} | null {
    const parts = data.split(':');
    if (parts.length !== 3 || parts[0] !== 'approve') return null;
    const action = parts[2];
    if (!parts[1] || (action !== 'approved' && action !== 'denied' && action !== 'comment' && action !== 'details')) return null;
    return {approvalId: parts[1], action};
}

function formatApprovalCallbackResult(result: ApprovalCallbackResult, action: ApprovalCallbackAction): string {
    if (result === 'wrong_user') return 'Не ваш запрос.';
    if (result === 'not_found') return 'Approval уже завершён или время ожидания истекло.';
    if (action === 'details') return 'Показываю детали.';
    if (action === 'approved') return '✅ Одобрено';
    if (action === 'denied') return '❌ Отклонено';
    return 'Напишите комментарий следующим сообщением.';
}


function buildDeniedChatContext(grammyCtx: GrammyContext, externalUserId: string): ChatContext {
    const chat = grammyCtx.chat;
    const message = grammyCtx.message ?? grammyCtx.callbackQuery?.message;
    const threadId = message && 'message_thread_id' in message && typeof message.message_thread_id === 'number'
        ? String(message.message_thread_id)
        : null;
    return {
        channel: 'telegram',
        channelId: String(chat?.id ?? externalUserId),
        threadId,
        externalUserId,
        userId: `telegram:${externalUserId}`,
        tenantId: null,
        isDirectMessage: chat?.type === 'private',
    };
}
