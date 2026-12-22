import {Injectable, Logger, Optional} from '@nestjs/common';
import {EventEmitter2} from '@nestjs/event-emitter';
import {buildSchedulesListMessage} from '../ui/block-kit/schedules';
import {buildScheduleCreateModal} from '../ui/block-kit/schedules-modals';
import {ScheduledWorkflowService} from '../../schedules/scheduled-workflow.service';
import type {AllMiddlewareArgs, SlackEventMiddlewareArgs} from '@slack/bolt';
import type {ConversationAgentInput, ConversationMessage} from '../../agents/contracts/agent.types';
import {
    AgentService,
    LLM_ACCESS_REQUIRED_BLOCK_REASON,
    agentPromptNotFoundMessage,
    type AgentRunResult,
} from '../../agents/runtime/agent.service';
import type {AgentChatContext} from '../../agents/runtime/base-agent';
import {formatLlmUserFacingError} from '../../agents/llm/user-facing-errors';
import type {ChatContext} from '../../channels/core/contracts/chat.types';
import {WorkflowInteractionService} from '../../channels/core/workflow-interaction.service';
import {WorkflowThreadReplyRouterService} from '../../channels/core/workflow-thread-reply-router.service';
import type {
    WorkflowRunReportView,
    WorkflowRunStepDetails,
} from '../../channels/core/workflow-run-report';
import {PromptsBuilderService} from '../../agents/prompts/prompts-builder.service';
import {UserService} from '../../identity/users/user.service';
import type {UserEntity} from '../../identity/users/user.entity';
import type {SaveApiKeyResult} from '../../identity/auth/credential-manager.service';
import {LlmAccessProviderSchema, type LlmAccessProvider} from '../../identity/auth/llm-access-provider';
import type {IntegrationProviderId} from '@sprout/sdk';
import {ChannelSettingsMenuService} from '../../channels/core/settings/channel-settings-menu.service';
import {toErrorMessage} from '../../../shared/utils/error-format';
import {isRecord} from '../../../shared/utils/unknown.utils';
import {resolveSlackConversationScopeId} from '../../channels/core/conversation/channel-scope.util';
import {ConversationTraceExportService} from '../../channels/core/trace/conversation-trace-export.service';
import {ProcessedEventDeduper} from '../../channels/core/conversation/processed-event-deduper';
import {
    CONVERSATION_TURN_FAILURE_TEXT,
    type ConversationTurnResult,
    type ConversationTurnSuccessfulExecution,
} from '../../channels/core/queue/conversation-turn-queue.contracts';
import {ConversationTurnQueueService} from '../../channels/core/queue/conversation-turn-queue.service';
import type {
    ConversationTurnBatchMessage,
    ConversationTurnFailureNotice,
    ConversationTurnRequest,
    ConversationTurnRunner,
} from '../../channels/core/queue/conversation-turn-runner';
import {
    createAgentRunCompletionObservation,
    type AgentRunCompletionObservation,
} from '../../agents/runtime/agent-run-completion';
import {buildConversationEvidenceRegistry} from '../../agents/runtime/agent-run-evidence';
import {
    CHANNEL_ACCESS_DENIED_TEXT,
    ChannelUserAccessService,
} from '../../channels/core/channel-user-access.service';
import {
    BLOCK_IDS,
    buildHelpMessage,
    buildLlmApiKeyModalView,
    buildOnboardingView,
    buildOnboardingWelcomeMessage,
    buildSettingsPromptMessage,
    buildSettingsView,
    LLM_ACCESS_REQUIRED_TEXT,
    type OnboardingStep,
} from '../ui/block-kit';
import {SlackClientService} from '../client/slack-client.service';
import {buildSlackSharedThreadContext, mergeSlackPublicHistory} from './slack-shared-thread-context';
import {getSlackPlatformErrorCode} from '../client/slack-error';
import {PanelAuthService} from '../../panel/auth/panel-auth.service';
import type {
    SlackConversationEvent,
    SlackMessage,
    SlackThreadContext,
} from '../contracts/slack.types';

const THREAD_TITLE_MAX_LENGTH = 60;
const THREAD_TITLE_MIN_LENGTH = 4;
const SLACK_AGENT_NAME = 'assistant';
const GENERIC_THREAD_TITLES = new Set([
    'hi',
    'hello',
    'hey',
    'help',
    'settings',
    'start',
    'ok',
    'thanks',
    'привет',
    'здравствуй',
    'здравствуйте',
    'помощь',
    'настройки',
    'старт',
    'начать',
    'ок',
    'да',
    'нет',
    'спасибо',
]);

@Injectable()
export class SlackConversationService implements ConversationTurnRunner {
    readonly channel = 'slack' as const;

    private readonly logger = new Logger(SlackConversationService.name);
    private readonly processedEvents = new ProcessedEventDeduper();
    private slackAssistantFeaturesAvailable = true;
    private slackAssistantUnavailableLogged = false;

    constructor(
        private readonly slackClient: SlackClientService,
        private readonly agent: AgentService,
        private readonly prompts: PromptsBuilderService,
        private readonly userService: UserService,
        private readonly settingsMenu: ChannelSettingsMenuService,
        private readonly events: EventEmitter2,
        private readonly workflows: WorkflowInteractionService,
        private readonly conversationTurns: ConversationTurnQueueService,
        @Optional() private readonly scheduledWorkflows: ScheduledWorkflowService | null = null,
        @Optional() private readonly userAccess?: ChannelUserAccessService,
        @Optional() private readonly traceExporter?: ConversationTraceExportService,
        @Optional() private readonly panelAuth?: PanelAuthService,
        @Optional() private readonly threadReplies?: WorkflowThreadReplyRouterService,
    ) {}

    async handleAgentMessagesOpened(args: SlackAgentMessagesOpenedArgs): Promise<void> {
        if (!this.slackClient.isEnabled()) return;
        if (this.shouldSkipDuplicate(args.eventId)) return;
        if (!(this.userAccess?.isAllowed('slack', args.userId) ?? true)) return;

        try {
            const user = await this.userService.findByIdentity('slack', args.userId);
            if (user === null || !user.onboardingCompletedAt) return;
            await this.runSlackAssistantOperation(() => (
                args.setSuggestedPrompts({prompts: DEFAULT_SUGGESTED_PROMPTS})
            ));
        } catch (error: unknown) {
            this.logger.warn(`Slack agent messages prompts failed: ${toErrorMessage(error)}`);
        }
    }

    async handleAppMention(
        args: SlackEventMiddlewareArgs<'app_mention'> & Pick<AllMiddlewareArgs, 'context'>,
    ): Promise<void> {
        const event = args.event;
        const botId = normalizeString(readRecordValue(event, 'bot_id'));
        if (botId) {
            return;
        }
        const userId = normalizeString(event.user);
        const rawText = normalizeString(event.text);
        const botUserId = normalizeString(args.context.botUserId);
        const text = rawText === null
            ? null
            : removeLeadingSlackAppMention(rawText, botUserId);
        const eventTs = normalizeString(event.ts);
        const threadTs = normalizeString(event.thread_ts) ?? eventTs;
        if (!userId || !text || !eventTs || !threadTs) {
            return;
        }
        await this.processConversation(
            {
                channelId: event.channel,
                userId,
                text,
                eventTs,
                threadTs,
                teamId: normalizeString(args.body.team_id),
            },
            {
                eventId: normalizeString(args.body.event_id),
                reply: async (text, blocks) => {
                    await this.slackClient.postReply(event.channel, text, threadTs, blocks);
                },
                privateReply: async (text, blocks) => {
                    await this.postPrivateSlackPrompt({
                        channelId: event.channel,
                        userId,
                        threadTs,
                        text,
                        blocks,
                    });
                },
                fallbackReply: async (text) => {
                    await this.slackClient.postReply(event.channel, text, threadTs);
                },
            },
        );
    }

    /**
     * Channel and group thread messages reach the bot only to answer a workflow
     * dialog bound to that thread; anything else in a channel stays unread
     * unless the bot is mentioned, which arrives separately as `app_mention`.
     */
    async handleChannelThreadMessage(
        args: SlackEventMiddlewareArgs<'message'> & Pick<AllMiddlewareArgs, 'context'>,
    ): Promise<void> {
        const event = args.event;
        if (!this.slackClient.isEnabled()) return;
        if (normalizeString(readRecordValue(event, 'channel_type')) === 'im') return;
        if (normalizeString(readRecordValue(event, 'subtype')) !== null) return;
        if (normalizeString(readRecordValue(event, 'bot_id')) !== null) return;
        const userId = normalizeString(readRecordValue(event, 'user'));
        const rawText = normalizeString(readRecordValue(event, 'text'));
        const eventTs = normalizeString(readRecordValue(event, 'ts'));
        const threadTs = normalizeString(readRecordValue(event, 'thread_ts'));
        const channelId = normalizeString(readRecordValue(event, 'channel'));
        if (!userId || !rawText || !eventTs || !threadTs || !channelId || threadTs === eventTs) return;
        if (!(this.userAccess?.isAllowed('slack', userId) ?? true)) return;
        const text = removeLeadingSlackAppMention(rawText, normalizeString(args.context.botUserId));
        try {
            await this.routeThreadReply({channelId, userId, text, eventTs, threadTs});
        } catch (error: unknown) {
            this.logger.warn(`Slack thread reply ${eventTs} was not routed: ${toErrorMessage(error)}`);
        }
    }

    private async routeThreadReply(
        event: Pick<SlackConversationEvent, 'channelId' | 'userId' | 'text' | 'eventTs' | 'threadTs'>,
    ): Promise<boolean> {
        if (this.threadReplies === undefined || !event.threadTs) return false;
        const route = await this.threadReplies.tryRoute({
            channel: 'slack',
            channelId: event.channelId,
            threadId: event.threadTs,
            externalUserId: event.userId,
            externalMessageId: event.eventTs,
            text: event.text,
        });
        if (!route.routed) return false;
        if (route.status !== 'duplicate') {
            await this.slackClient.addReaction(event.channelId, event.eventTs, 'eyes').catch((error: unknown) => {
                this.logger.warn(`Slack thread reply reaction failed: ${toErrorMessage(error)}`);
            });
        }
        return true;
    }

    async handleWorkflowDialogFinish(
        slackUserId: string,
        workflowRunId: string,
    ): ReturnType<WorkflowInteractionService['finishDialog']> {
        return this.workflows.finishDialog(slackUserId, workflowRunId);
    }

    async handleDirectMessage(
        args: SlackEventMiddlewareArgs<'message'> & Pick<AllMiddlewareArgs, 'client'>,
    ): Promise<void> {
        const event = args.event;
        if (!isDirectMessageEvent(event)) {
            return;
        }
        const botId = normalizeString(readRecordValue(event, 'bot_id'));
        if (botId) {
            return;
        }
        const userId = normalizeString(readRecordValue(event, 'user'));
        const text = normalizeString(readRecordValue(event, 'text'));
        const eventTs = normalizeString(readRecordValue(event, 'ts'));
        const channelId = normalizeString(readRecordValue(event, 'channel'));
        if (!userId || !text || !eventTs || !channelId) {
            return;
        }

        const teamId = normalizeString(args.body.team_id);
        const threadTs = normalizeString(readRecordValue(event, 'thread_ts')) ?? eventTs;
        const enterpriseId = normalizeString(readRecordValue(args.body as object, 'enterprise_id'));
        const context: SlackThreadContext = {};
        if (channelId) context.channelId = channelId;
        if (teamId) context.teamId = teamId;
        if (enterpriseId) context.enterpriseId = enterpriseId;
        const hasContext = Object.keys(context).length > 0;

        await this.processConversation(
            {
                channelId,
                userId,
                text,
                eventTs,
                threadTs,
                teamId,
                isDirectMessage: true,
                context: hasContext ? context : undefined,
            },
            {
                eventId: normalizeString(args.body.event_id),
                setSuggestedPrompts: async (input) => this.runSlackAssistantOperation(() => (
                    args.client.assistant.threads.setSuggestedPrompts({
                        channel_id: channelId,
                        ...input,
                    })
                )),
                setStatus: async (status) => this.runSlackAssistantOperation(() => (
                    args.client.assistant.threads.setStatus({
                        channel_id: channelId,
                        thread_ts: threadTs,
                        ...(typeof status === 'string' ? {status} : status),
                    })
                )),
                setTitle: async (title) => this.runSlackAssistantOperation(() => (
                    args.client.assistant.threads.setTitle({
                        channel_id: channelId,
                        thread_ts: threadTs,
                        title,
                    })
                )),
                reply: async (text, blocks) => {
                    await this.slackClient.postReply(channelId, text, threadTs, blocks);
                },
                privateReply: async (text, blocks) => {
                    await this.slackClient.postReply(channelId, text, threadTs, blocks);
                },
                fallbackReply: async (text) => {
                    await this.slackClient.postReply(channelId, text, threadTs);
                },
            },
        );
    }

    private async runSlackAssistantOperation(operation: () => Promise<unknown>): Promise<unknown> {
        if (!this.slackAssistantFeaturesAvailable) return null;
        try {
            return await operation();
        } catch (error: unknown) {
            if (getSlackPlatformErrorCode(error) !== 'not_agent_app') throw error;
            this.slackAssistantFeaturesAvailable = false;
            if (!this.slackAssistantUnavailableLogged) {
                this.slackAssistantUnavailableLogged = true;
                this.logger.warn(
                    'Slack Assistant features disabled: the Slack application is not configured as an Agent app '
                    + '(not_agent_app). Regular Slack messaging remains available.',
                );
            }
            return null;
        }
    }

    private async processConversation(
        event: SlackConversationEvent,
        actions: {
            eventId: string | null;
            reply: (text: string, blocks?: unknown[]) => Promise<void>;
            fallbackReply: (text: string) => Promise<void>;
            privateReply?: (text: string, blocks?: unknown[]) => Promise<void>;
            setStatus?: (status: string | {status: string; loading_messages?: string[]}) => Promise<unknown>;
            setTitle?: (title: string) => Promise<unknown>;
            setSuggestedPrompts?: (args: {prompts: Array<{title: string; message: string}>; title?: string}) => Promise<unknown>;
        },
    ): Promise<void> {
        if (!this.slackClient.isEnabled()) return;
        if (!(this.userAccess?.isAllowed('slack', event.userId) ?? true)) {
            const reply = actions.privateReply ?? actions.reply;
            await reply(CHANNEL_ACCESS_DENIED_TEXT);
            return;
        }

        const user = await this.userService.findByIdentity('slack', event.userId);

        if (user === null) {
            if (this.shouldSkipDuplicate(actions.eventId)) return;
            const welcome = buildOnboardingWelcomeMessage();
            await (actions.privateReply ?? actions.reply)(welcome.text, welcome.blocks);
            return;
        }

        if (parseDollarCommand(event.text) !== null) {
            // Commands act immediately and are not durable, so a redelivery must not re-run them.
            if (this.shouldSkipDuplicate(actions.eventId)) return;
            await this.tryHandleDollarCommand(event, actions.reply, user);
            return;
        }

        if (!user.onboardingCompletedAt) {
            if (this.shouldSkipDuplicate(actions.eventId)) return;
            const welcome = buildOnboardingWelcomeMessage();
            await (actions.privateReply ?? actions.reply)(welcome.text, welcome.blocks);
            return;
        }

        try {
            if (await this.routeThreadReply(event)) {
                this.markProcessed(actions.eventId);
                return;
            }
            const preview = event.text.length > 80 ? `${event.text.slice(0, 80)}…` : event.text;
            this.logger.log(
                `[${event.channelId}${event.threadTs ? `:${event.threadTs}` : ''}] `
                + `user=${event.userId} `
                + `message="${preview}"`,
            );
            await this.conversationTurns.enqueueUserMessage({
                chat: toSlackChatContext(event, user.userId),
                message: {
                    messageId: event.eventTs,
                    eventId: actions.eventId,
                    text: event.text,
                    createdAt: event.eventTs,
                    attachments: [],
                    ...(toSlackChannelContext(event) ?? {}),
                },
            });
            // Marked only once the message is durable. Marking earlier would let a transient
            // database or cipher failure turn Slack's own redelivery into a silent drop.
            this.markProcessed(actions.eventId);
        } catch (error: unknown) {
            const message = toErrorMessage(error);
            this.logger.warn(`Slack event ${actions.eventId ?? 'unknown'} failed: ${message}`);
            await actions.fallbackReply(formatUserError(message, actions.eventId));
        }
    }

    /**
     * Runs the agent for one queued Slack turn. Status is driven from here because the queue starts
     * the turn long after the originating Bolt handler — and its `client` — returned.
     */
    async executeTurn(
        request: ConversationTurnRequest,
        signal: AbortSignal,
    ): Promise<ConversationTurnSuccessfulExecution> {
        if (request.kind !== 'user_messages') {
            throw new Error('SlackConversationService handles user message turns only.');
        }
        const chat = request.chat;
        const newest = requireNewestMessage(request.messages);
        const event = toSlackConversationEvent(chat, request.messages);
        const registeredUser = await this.userService.getOrCreate(chat.externalUserId);
        const user = await this.resolveSlackUserProfile(
            chat.externalUserId,
            registeredUser,
            registeredUser.teamId,
        ) ?? registeredUser;
        const assistantThread = resolveAssistantThread(chat);

        if (assistantThread) {
            await this.setAssistantStatus(assistantThread, {
                status: 'думаю...',
                loading_messages: INITIAL_LOADING_MESSAGES,
            });
        }
        const statusRotator = assistantThread
            ? this.startSubagentStatusTracker(event, (status) => (
                this.setAssistantStatus(assistantThread, status)
            ))
            : null;

        const input = await this.buildConversationInput(event, request.messages, user);
        input.slackChannelId = event.channelId;
        input.slackThreadTs = event.threadTs;
        input.slackUserId = event.userId;
        input.slackTeamId = event.teamId ?? undefined;
        if (!chat.isDirectMessage && chat.threadId) {
            mergeSlackPublicHistory(input, await this.conversationTurns.recentPublicHistory(
                request.messages[0].queueId, request.conversationKey,
            ));
        }
        input.customPrompt = user.customPrompt ?? null;
        const directionId = user.teamId;
        if (directionId) {
            input.directionId = directionId;
        }
        input.directionPrompt = this.prompts.getDirectionPrompt(directionId);
        const responseLanguage = this.prompts.getDirectionLanguage(directionId);
        if (responseLanguage) input.responseLanguage = responseLanguage;

        let result;
        try {
            result = await this.runSlackAgent(input, createAgentRunCompletionObservation({
                channel: 'slack',
                scopeId: resolveConversationScopeId(event),
                messageId: newest.messageId,
                eventId: newest.eventId,
                channelId: event.channelId,
                threadId: event.threadTs ?? null,
                externalUserId: event.userId,
                userId: user.userId,
                tenantId: event.teamId,
                isDirectMessage: event.isDirectMessage ?? !event.threadTs,
            }), newest.text, signal);
        } finally {
            statusRotator?.stop();
        }

        if (result.blockedReason === LLM_ACCESS_REQUIRED_BLOCK_REASON) {
            this.logger.warn(
                `[${event.channelId}] agent run blocked for user ${user.userId}: `
                + `${result.blockedReason} (${result.result ?? 'no detail'})`,
            );
            return slackExecution(LLM_ACCESS_REQUIRED_TEXT, result, null);
        }
        const reply = resolveReplyText(result);
        if (!reply) {
            this.logger.log(`[${event.channelId}] completed without reply`);
            return slackExecution(null, result, null);
        }
        return slackExecution(
            reply,
            result,
            resolveThreadTitle(result.threadTitle, input.messages, newest.text),
        );
    }

    async deliverTurn(
        request: ConversationTurnRequest,
        turn: ConversationTurnSuccessfulExecution,
    ): Promise<ConversationTurnResult> {
        const chat = request.chat;
        if (turn.replyText === null) {
            return {
                delivery: 'none',
                outputText: null,
                postedMessageId: null,
                agentRunId: turn.agentRunId,
                agentSessionId: turn.agentSessionId,
                handoffError: null,
            };
        }
        const assistantThread = resolveAssistantThread(chat);
        const threadTitle = turn.threadTitle;
        if (assistantThread && threadTitle !== null) {
            await this.runSlackAssistantOperation(() => (
                this.slackClient.setAssistantTitle(
                    assistantThread.channelId,
                    assistantThread.threadTs,
                    threadTitle,
                )
            )).catch((error: unknown) => {
                this.logger.warn(`Failed to set Slack agent thread title: ${toErrorMessage(error)}`);
            });
        }

        const postedMessageId = await this.slackClient.postReplyAndGetTs(
            chat.channelId,
            turn.replyText,
            chat.threadId ?? undefined,
        );

        if (assistantThread && turn.suggestedPrompts.length > 0) {
            await this.runSlackAssistantOperation(() => (
                this.slackClient.setAssistantSuggestedPrompts(
                    assistantThread.channelId,
                    assistantThread.threadTs,
                    [...turn.suggestedPrompts],
                    'Дальше можно:',
                )
            )).catch((error: unknown) => {
                this.logger.warn(`Failed to set suggested prompts: ${toErrorMessage(error)}`);
            });
        }

        return {
            delivery: 'assistant',
            outputText: turn.replyText,
            postedMessageId,
            agentRunId: turn.agentRunId,
            agentSessionId: turn.agentSessionId,
            handoffError: null,
        };
    }

    /**
     * Looks for this turn's own reply: posted by this bot, after the delivery window opened, with
     * the exact recorded text. Without both the identity and the time bound an older identical
     * answer — or another app's message — would masquerade as a delivery that never happened.
     */
    async hasDelivered(
        request: ConversationTurnRequest,
        turn: ConversationTurnSuccessfulExecution,
        since: Date | null,
    ): Promise<boolean | null> {
        if (turn.replyText === null) return true;
        if (since === null) return null;
        const chat = request.chat;
        try {
            const botUserId = await this.slackClient.getBotUserId();
            const messages = chat.threadId === null
                ? await this.slackClient.fetchDirectMessages(chat.channelId)
                : await this.slackClient.fetchThreadMessages(chat.channelId, chat.threadId);
            const openedAt = since.getTime() / 1_000;
            return messages.some((message) => {
                if (message.userId !== botUserId) return false;
                if (message.text !== turn.replyText) return false;
                const ts = Number.parseFloat(message.ts);
                return !Number.isNaN(ts) && ts >= openedAt;
            });
        } catch (error) {
            this.logger.warn(`Failed to verify Slack delivery: ${toErrorMessage(error)}`);
            return null;
        }
    }

    describeFailure(
        request: ConversationTurnRequest,
        error: unknown,
    ): ConversationTurnFailureNotice {
        const referenceId = request.kind === 'user_messages'
            ? requireNewestMessage(request.messages).eventId
            : null;
        const message = toErrorMessage(error);
        return {
            errorCode: error instanceof Error && error.name ? error.name : 'conversation_turn_error',
            errorMessage: message,
            userMessage: formatUserError(message, referenceId),
        };
    }

    async publishFailure(
        request: ConversationTurnRequest,
        failure: ConversationTurnFailureNotice,
    ): Promise<ConversationTurnResult | null> {
        const chat = request.chat;
        this.logger.warn(`Slack conversation turn failed: ${failure.errorCode}`);
        await this.slackClient.postReply(
            chat.channelId,
            failure.userMessage ?? CONVERSATION_TURN_FAILURE_TEXT,
            chat.threadId ?? undefined,
        );
        return null;
    }

    private async setAssistantStatus(
        thread: {channelId: string; threadTs: string},
        status: string | {status: string; loading_messages?: string[]},
    ): Promise<void> {
        try {
            await this.runSlackAssistantOperation(() => (
                this.slackClient.setAssistantStatus(thread.channelId, thread.threadTs, status)
            ));
        } catch (error) {
            this.logger.warn(`Failed to set Slack agent status: ${toErrorMessage(error)}`);
        }
    }

    private async runSlackAgent(
        input: ConversationAgentInput,
        completionObservation: AgentRunCompletionObservation,
        currentUserText: string,
        signal?: AbortSignal,
    ): Promise<AgentRunResult> {
        const slack = toAgentChatContext(input);
        slack.userId = completionObservation.userId;
        slack.isDirectMessage = completionObservation.isDirectMessage;
        const assistantSystemPrompt = this.prompts.buildConversationSystemPrompt(input);
        const result = await this.agent.run({
            agentName: SLACK_AGENT_NAME,
            assistantSystemPrompt,
            scopeId: input.scopeId,
            scopeSource: input.scopeSource,
            sessionId: input.sessionId,
            userId: completionObservation.userId,
            chat: slack,
            completionObservation,
            currentUserText,
            currentUserMessages: (input.currentMessages ?? []).map((message) => message.content),
            memoryEvidenceRegistry: buildConversationEvidenceRegistry(
                input.currentMessages ?? [],
            ),
            ...(signal === undefined ? {} : {signal}),
            buildPrompt: async (options) => {
                const prompt = await this.prompts.buildConversationPrompt(
                input,
                SLACK_AGENT_NAME,
                {
                    ...options,
                    includeConversationInstructions: false,
                    // Memory visibility is keyed on the caller. Without a principal the
                    // standing-memory block renders nothing at all, so a Slack turn would
                    // silently be the one surface that never sees what it remembers.
                    principal: {
                        userId: completionObservation.userId,
                        ...(typeof input.directionId === 'string'
                            ? {teamId: input.directionId}
                            : {}),
                    },
                },
                );
                const sharedContext = options.continuation === true
                    ? buildSlackSharedThreadContext(input, completionObservation.isDirectMessage)
                    : null;
                return sharedContext === null ? prompt : `${sharedContext}\n\n${prompt}`;
            },
        });
        if (result.result === agentPromptNotFoundMessage(SLACK_AGENT_NAME)) {
            return {...result, result: `Slack prompt "${SLACK_AGENT_NAME}" not found.`};
        }
        return result;
    }


    private async tryHandleDollarCommand(
        event: SlackConversationEvent,
        reply: (text: string, blocks?: unknown[]) => Promise<void>,
        user: UserEntity,
    ): Promise<boolean> {
        const parsed = parseDollarCommand(event.text);
        if (!parsed) return false;
        const {command, rest} = parsed;
        if (command === 'panel') {
            if (this.panelAuth === undefined || !user.active) {
                await reply('Панель доступна активным участникам команды Sprout.');
                return true;
            }
            if (event.isDirectMessage !== true) {
                await reply('Напишите `$panel` в личном сообщении боту.');
                return true;
            }
            try {
                const link = await this.panelAuth.issueLoginLink({channel: 'slack', channelId: event.channelId, threadId: null, externalUserId: event.userId, userId: user.userId, tenantId: event.teamId, isDirectMessage: true});
                await reply(`Войти в панель Sprout: ${link}\nСсылка одноразовая и действует 5 минут.`);
            } catch {
                await reply('Вход в панель пока не настроен.');
            }
            return true;
        }
        if (command === 'help') {
            const message = buildHelpMessage(this.userService.isAdmin(user));
            await reply(message.text, message.blocks);
            return true;
        }
        if (command === 'settings') {
            const message = buildSettingsPromptMessage();
            await reply(message.text, message.blocks);
            return true;
        }
        if (command === 'workflows') {
            await this.handleWorkflowsList(reply, user);
            return true;
        }
        if (command === 'schedules') {
            await this.handleSchedulesList(reply, user);
            return true;
        }
        if (command === 'workflow') {
            return this.handleWorkflowInvocation(event, rest, reply, user);
        }
        if (command === 'trace') {
            if (this.traceExporter === undefined) throw new Error('Trace export is unavailable.');
            const result = await this.traceExporter.exportToPrivate({
                channel: 'slack',
                channelId: event.channelId,
                threadId: event.threadTs ?? null,
                externalUserId: event.userId,
                userId: user.userId,
                tenantId: event.teamId,
                isDirectMessage: event.isDirectMessage ?? !event.threadTs,
            });
            await reply(
                `Trace archive отправлен вам приватно: ${result.sessionRunCount} agent runs, ${result.workflowCount} workflow runs.`,
            );
            return true;
        }
        await reply(
            `Неизвестная команда \`$${command}\`. Попробуй \`$help\`.`,
        );
        return true;
    }

    private async handleWorkflowsList(
        reply: (text: string, blocks?: unknown[]) => Promise<void>,
        user: {userId: string; teamId: string},
    ): Promise<void> {
        const message = await this.workflows.list(user.userId);
        await reply(message.text, message.blocks);
    }

    private async handleSchedulesList(
        reply: (text: string, blocks?: unknown[]) => Promise<void>,
        user: {userId: string; teamId: string},
    ): Promise<void> {
        const schedules = this.scheduledWorkflows;
        if (!schedules) {
            await reply('Расписания не подключены в этой сборке.');
            return;
        }
        const rows = await schedules.listForUser(user.userId);
        const message = buildSchedulesListMessage(rows);
        await reply(message.text, message.blocks);
    }

    async handleScheduleOpenCreateModal(args: {
        slackUserId: string;
        chat: ChatContext;
        openModal: (view: unknown) => Promise<void>;
    }): Promise<void> {
        await this.userService.getOrCreate(args.slackUserId);
        await args.openModal(buildScheduleCreateModal(JSON.stringify({chat: args.chat})));
    }

    async handleScheduleCreateSubmit(
        slackUserId: string,
        input: {
            name: string;
            workflowName: string;
            scope: 'personal' | 'team';
            cronExpression: string;
            timezone: string;
            inputsJson: string;
            outputMode: 'none' | 'channel';
            realtimeReport: boolean;
            chat: ChatContext | null;
        },
    ): Promise<{ok: true; message: string} | {ok: false; errors: Record<string, string>}> {
        const schedules = this.scheduledWorkflows;
        if (!schedules) {
            return {ok: false, errors: {[BLOCK_IDS.schedWorkflow]: 'Расписания не подключены в этой сборке.'}};
        }
        if (!input.workflowName.trim()) {
            return {ok: false, errors: {[BLOCK_IDS.schedWorkflow]: 'Укажите workflow name.'}};
        }
        if (!input.cronExpression.trim()) {
            return {ok: false, errors: {[BLOCK_IDS.schedCron]: 'Укажите cron expression.'}};
        }
        if (input.outputMode === 'channel' && !input.chat) {
            return {ok: false, errors: {[BLOCK_IDS.schedOutput]: 'Не удалось определить текущий канал.'}};
        }
        let inputs: Record<string, unknown>;
        try {
            inputs = parseWorkflowInputsJson(input.inputsJson);
        } catch (error) {
            return {ok: false, errors: {[BLOCK_IDS.schedInputs]: toErrorMessage(error)}};
        }
        try {
            const schedule = await schedules.create(slackUserId, {
                name: input.name,
                scope: input.scope,
                workflowName: input.workflowName,
                inputs,
                cronExpression: input.cronExpression,
                timezone: input.timezone,
                output: input.outputMode === 'channel' && input.chat
                    ? {mode: 'channel', chat: input.chat, realtimeReport: input.realtimeReport}
                    : {mode: 'none'},
            }, input.chat ?? undefined);
            return {ok: true, message: `Расписание \`${schedule.name}\` создано. Следующий запуск: ${schedule.nextRunAt?.toISOString() ?? 'нет'}.`};
        } catch (error) {
            return {ok: false, errors: {[BLOCK_IDS.schedCron]: toErrorMessage(error)}};
        }
    }

    async handleScheduleDelete(
        slackUserId: string,
        scheduleId: string,
        reply: (text: string) => Promise<void>,
    ): Promise<void> {
        const schedules = this.scheduledWorkflows;
        if (!schedules) {
            await reply('Расписания не подключены в этой сборке.');
            return;
        }
        const result = await schedules.delete(slackUserId, scheduleId);
        if (result.ok) {
            await reply('Расписание удалено.');
            return;
        }
        await reply(result.error === 'forbidden' ? 'Недостаточно прав для удаления.' : 'Расписание не найдено.');
    }

    async handleScheduleSetStatus(
        slackUserId: string,
        scheduleId: string,
        status: 'active' | 'paused',
        reply: (text: string) => Promise<void>,
    ): Promise<void> {
        const schedules = this.scheduledWorkflows;
        if (!schedules) {
            await reply('Расписания не подключены в этой сборке.');
            return;
        }
        const result = await schedules.setStatus(slackUserId, scheduleId, status);
        if (result.ok) {
            await reply(status === 'active' ? 'Расписание возобновлено.' : 'Расписание поставлено на паузу.');
            return;
        }
        if (result.error === 'disabled') {
            await reply('Расписание отключено из-за ошибки и не может быть возобновлено автоматически.');
            return;
        }
        await reply(result.error === 'forbidden' ? 'Недостаточно прав.' : 'Расписание не найдено.');
    }

    private async handleWorkflowInvocation(
        event: SlackConversationEvent,
        rest: string,
        reply: (text: string, blocks?: unknown[]) => Promise<void>,
        user: {userId: string; teamId: string},
    ): Promise<boolean> {
        const trimmed = rest.trim();
        if (!trimmed) {
            await reply('Использование: `$workflow <имя> [доп. инструкции]`, `$workflow status <runId>` или `$workflow cancel <runId>`. Список — `$workflows`.');
            return true;
        }
        const [name, ...argumentParts] = trimmed.split(/\s+/);
        const rawInputs = trimmed.slice(name.length).trim();
        if (name === 'status') {
            await this.handleWorkflowStatus(user.userId, argumentParts.at(0) ?? '', reply);
            return true;
        }
        if (name === 'cancel') {
            await this.handleWorkflowCancel(user.userId, argumentParts.at(0) ?? '', reply);
            return true;
        }
        if (name === 'answer') {
            const workflowRunId = argumentParts.at(0) ?? '';
            const questionSetId = argumentParts.at(1) ?? '';
            const questionSetRevision = argumentParts.at(2) ?? '';
            const questionId = argumentParts.at(3) ?? '';
            const tuplePrefix = [
                workflowRunId,
                questionSetId,
                questionSetRevision,
                questionId,
            ].join(' ');
            const rawResponse = rawInputs.slice(tuplePrefix.length).trim();
            await this.handleWorkflowAnswer(
                user.userId,
                workflowRunId,
                questionSetId,
                questionSetRevision,
                questionId,
                rawResponse,
                reply,
            );
            return true;
        }
        const message = await this.workflows.launch({
            userId: user.userId,
            workflowName: name,
            rawInputs,
            chat: {
                channel: 'slack',
                channelId: event.channelId,
                threadId: event.threadTs ?? event.eventTs,
                externalUserId: event.userId,
                userId: user.userId,
                tenantId: event.teamId,
                isDirectMessage: event.isDirectMessage ?? false,
            },
            idempotency: {
                scope: `slack:user:${user.userId}`,
                key: `${event.channelId}:${event.eventTs}:${name}`,
            },
        });
        await reply(message.text, message.blocks);
        return true;
    }

    async handleWorkflowAnswer(
        slackUserId: string,
        workflowRunId: string,
        questionSetId: string,
        questionSetRevision: string,
        questionId: string,
        rawResponse: string,
        reply: (text: string, blocks?: unknown[]) => Promise<void>,
    ): Promise<void> {
        const message = await this.workflows.answer({
            userId: slackUserId,
            workflowRunId,
            questionSetId,
            questionSetRevision,
            questionId,
            rawResponse,
        });
        await reply(message.text, message.blocks);
    }

    async handleWorkflowStatus(
        slackUserId: string,
        workflowRunId: string,
        reply: (text: string, blocks?: unknown[]) => Promise<void>,
    ): Promise<void> {
        const message = await this.workflows.status(slackUserId, workflowRunId);
        await reply(message.text, message.blocks);
    }

    async handleWorkflowCancel(
        slackUserId: string,
        workflowRunId: string,
        reply: (text: string, blocks?: unknown[]) => Promise<void>,
    ): Promise<void> {
        const message = await this.workflows.cancel(slackUserId, workflowRunId);
        await reply(message.text, message.blocks);
    }

    async handleWorkflowReport(
        slackUserId: string,
        workflowRunId: string,
    ): Promise<{view: WorkflowRunReportView; canExportTrace: boolean} | null> {
        const [user, view] = await Promise.all([
            this.userService.getOrCreateForChannel('slack', slackUserId),
            this.workflows.getRunReport(slackUserId, workflowRunId),
        ]);
        if (view === null) {
            return null;
        }
        return {
            view,
            canExportTrace: this.userService.isAdmin(user),
        };
    }

    async handleWorkflowStepReport(
        slackUserId: string,
        input: {workflowRunId: string; stateScope: string; stepId: string},
    ): Promise<WorkflowRunStepDetails | null> {
        return this.workflows.getRunStepDetails(slackUserId, input);
    }

    async handleWorkflowFeedback(
        slackUserId: string,
        input: {workflowRunId: string; rating: 'positive' | 'negative'},
    ): ReturnType<WorkflowInteractionService['submitRunFeedback']> {
        return this.workflows.submitRunFeedback(slackUserId, input);
    }

    async handleWorkflowPendingQuestions(
        slackUserId: string,
        workflowRunId: string,
    ): ReturnType<WorkflowInteractionService['getPendingQuestionSet']> {
        return this.workflows.getPendingQuestionSet(slackUserId, workflowRunId);
    }

    async handleWorkflowQuestionsSubmit(
        slackUserId: string,
        input: {
            workflowRunId: string;
            questionSetId: string;
            questionSetRevision: number;
            answers: Record<string, string>;
        },
    ): Promise<{ok: true; message: string} | {ok: false; error: string}> {
        return this.workflows.submitQuestionSetAnswers({userId: slackUserId, ...input});
    }

    async handleWorkflowTraceExport(
        slackUserId: string,
        workflowRunId: string,
        teamId: string | null,
    ): Promise<{filename: string; workflowCount: number; sessionRunCount: number}> {
        if (this.traceExporter === undefined) {
            throw new Error('Trace export is unavailable.');
        }
        const user = await this.userService.getOrCreateForChannel('slack', slackUserId);
        return this.traceExporter.exportWorkflowToPrivate({
            channel: 'slack',
            channelId: slackUserId,
            threadId: null,
            externalUserId: slackUserId,
            userId: user.userId,
            tenantId: normalizeString(teamId),
            isDirectMessage: true,
        }, workflowRunId);
    }


    private async postPrivateSlackPrompt(params: {
        channelId: string | null;
        userId: string;
        threadTs?: string | null;
        text: string;
        blocks?: unknown[];
    }): Promise<void> {
        if (params.channelId) {
            try {
                await this.slackClient.postEphemeral(
                    params.channelId,
                    params.userId,
                    params.text,
                    params.threadTs ?? undefined,
                    params.blocks,
                );
                return;
            } catch (error) {
                this.logger.warn(
                    `Failed to post private Slack prompt in source thread, falling back to DM: ${toErrorMessage(error)}`,
                );
            }
        }
        await this.slackClient.postReply(params.userId, params.text, undefined, params.blocks);
    }

    private startSubagentStatusTracker(
        event: SlackConversationEvent,
        setStatus: (status: string | {status: string; loading_messages?: string[]}) => Promise<unknown>,
    ): {stop: () => void} {
        const expectedScopeId = resolveConversationScopeId(event);
        let parentRunId: number | null = null;
        const activeSubagents = new Set<string>();
        let lastStatus = '';

        const updateStatus = (text: string, loadingMessages?: string[]): void => {
            if (text === lastStatus) return;
            lastStatus = text;
            void setStatus(loadingMessages
                ? {status: text, loading_messages: loadingMessages}
                : text,
            ).catch((error: unknown) => {
                this.logger.warn(`Failed to update Slack assistant status: ${toErrorMessage(error)}`);
            });
        };

        const onAgentRunStart = (payload: {runId: number; agentName: string; scopeId?: string}): void => {
            if (parentRunId === null && payload.scopeId === expectedScopeId) {
                parentRunId = payload.runId;
            }
        };

        const onSubagentStart = (payload: {parentRunId: number; agentName: string}): void => {
            if (parentRunId === null || payload.parentRunId !== parentRunId) return;
            activeSubagents.add(payload.agentName);
            updateStatus(formatSubagentStatus(activeSubagents), getSubagentLoadingMessages(payload.agentName));
        };

        const onSubagentEnd = (payload: {parentRunId: number; agentName: string}): void => {
            if (parentRunId === null || payload.parentRunId !== parentRunId) return;
            activeSubagents.delete(payload.agentName);
            if (activeSubagents.size > 0) {
                const remaining = [...activeSubagents][0];
                updateStatus(formatSubagentStatus(activeSubagents), getSubagentLoadingMessages(remaining));
            } else {
                updateStatus('формирую ответ...', FINALIZING_LOADING_MESSAGES);
            }
        };

        this.events.on('agent.run.start', onAgentRunStart);
        this.events.on('subagent.start', onSubagentStart);
        this.events.on('subagent.end', onSubagentEnd);

        let heartbeatTick = 0;
        const heartbeat = setInterval(() => {
            heartbeatTick += 1;
            if (activeSubagents.size === 0) {
                const phrase = heartbeatTick % 2 === 0 ? 'думаю...' : 'анализирую запрос...';
                updateStatus(phrase, INITIAL_LOADING_MESSAGES);
            }
        }, 15000);
        if (typeof heartbeat.unref === 'function') heartbeat.unref();

        return {
            stop: () => {
                clearInterval(heartbeat);
                this.events.off('agent.run.start', onAgentRunStart);
                this.events.off('subagent.start', onSubagentStart);
                this.events.off('subagent.end', onSubagentEnd);
            },
        };
    }

    async getUserCustomPrompt(userId: string): Promise<string | null> {
        return this.userService.getCustomPrompt(userId);
    }

    async setUserCustomPrompt(userId: string, prompt: string): Promise<void> {
        await this.userService.setCustomPrompt(userId, prompt);
    }

    async setUserDirection(userId: string, direction: string | null): Promise<void> {
        if (direction !== null) await this.userService.setTeam(userId, direction);
    }

    async handleOpenSettingsAction(slackUserId: string): Promise<unknown> {
        return buildSettingsView(slackUserId, await this.settingsMenu.getState(slackUserId));
    }

    async handleOpenOnboardingAction(slackUserId: string): Promise<unknown> {
        return buildOnboardingView(slackUserId, 1, await this.settingsMenu.getState(slackUserId));
    }

    async handleSettingsDirection(slackUserId: string, direction: string | null): Promise<unknown> {
        await this.settingsMenu.setDirection(slackUserId, direction);
        return this.handleOpenSettingsAction(slackUserId);
    }

    async handleSettingsToggle(slackUserId: string, setting: 'share' | 'team', enabled: boolean): Promise<unknown> {
        if (setting === 'share') await this.settingsMenu.setLlmApiKeySharing(slackUserId, enabled);
        else await this.settingsMenu.setUseTeamLlmQuota(slackUserId, enabled);
        return this.handleOpenSettingsAction(slackUserId);
    }

    handleSettingsConnectLlm(provider: LlmAccessProvider, onboarding: boolean): unknown {
        return buildLlmApiKeyModalView({provider, onboarding});
    }

    async handleSettingsDisconnectLlm(slackUserId: string, provider: LlmAccessProvider): Promise<unknown> {
        await this.settingsMenu.disconnectLlm(slackUserId, provider);
        return this.handleOpenSettingsAction(slackUserId);
    }

    async handleLlmApiKeySubmit(slackUserId: string, providerInput: unknown, apiKey: string): Promise<SaveApiKeyResult> {
        const provider = LlmAccessProviderSchema.safeParse(providerInput);
        if (!provider.success) return {ok: false, error: 'Неизвестный LLM provider.'};
        return this.settingsMenu.saveLlmApiKey(slackUserId, provider.data, apiKey);
    }

    async handleSettingsDisconnectIntegration(slackUserId: string, provider: IntegrationProviderId): Promise<unknown> {
        await this.settingsMenu.disconnectIntegration(slackUserId, provider);
        return this.handleOpenSettingsAction(slackUserId);
    }

    async handleOnboardingDirection(slackUserId: string, direction: string | null): Promise<unknown> {
        await this.settingsMenu.setDirection(slackUserId, direction);
        return buildOnboardingView(slackUserId, 1, await this.settingsMenu.getState(slackUserId));
    }

    async handleOnboardingUseTeamQuota(slackUserId: string): Promise<unknown> {
        await this.settingsMenu.setUseTeamLlmQuota(slackUserId, true);
        return buildOnboardingView(slackUserId, 2, await this.settingsMenu.getState(slackUserId));
    }

    async handleOnboardingShare(slackUserId: string, enabled: boolean): Promise<unknown> {
        await this.settingsMenu.setLlmApiKeySharing(slackUserId, enabled);
        return buildOnboardingView(slackUserId, 3, await this.settingsMenu.getState(slackUserId));
    }

    async handleOnboardingNavigate(slackUserId: string, step: OnboardingStep): Promise<unknown> {
        const state = await this.settingsMenu.getState(slackUserId);
        if (step === 2 && state.directions.length > 0 && !state.user.teamId) {
            return buildOnboardingView(slackUserId, 1, state);
        }
        if (step === 3) {
            const hasPersonalCredential = Object.values(state.llmCredentials)
                .some((credential) => credential.hasCredential);
            const hasSharedCredential = state.user.useTeamLlmQuota
                && Object.values(state.sharedTeamCredentialCounts).some((count) => count > 0);
            if (!hasPersonalCredential && !hasSharedCredential) {
                return buildOnboardingView(slackUserId, 2, state);
            }
        }
        return buildOnboardingView(slackUserId, step, state);
    }

    async handleOnboardingSubmit(slackUserId: string): Promise<void> {
        await this.userService.markOnboardingCompleted(slackUserId);
    }

    private async buildConversationInput(
        event: SlackConversationEvent,
        batch: readonly ConversationTurnBatchMessage[],
        user: Pick<UserEntity, 'userId' | 'name' | 'email' | 'timezone' | 'teamId'>,
    ): Promise<ConversationAgentInput> {
        const comments = event.threadTs
            ? await this.slackClient.fetchThreadMessages(event.channelId, event.threadTs)
            : await this.slackClient.fetchDirectMessages(event.channelId);
        const horizon = requireNewestMessage(batch).messageId;
        // Slack history is live, so it already contains messages that are queued for a later turn.
        // Answering them here would both jump the FIFO and have them answered again from the queue.
        const sourceSessionId = slackSourceSessionId(event);
        const visibleComments = comments.filter((message) => !isAfterHorizon(message, horizon));
        const authors = await this.resolveSlackMessageAuthors(
            visibleComments,
            event.userId,
            user,
        );
        const messages = visibleComments.map((message, index) => {
            const author = message.userId === null ? undefined : authors.get(message.userId);
            return toConversationMessage(message, {
                sourceSessionId,
                sessionNumber: 1,
                messageNumber: index + 1,
                channelId: event.channelId,
                threadId: event.threadTs,
                canonicalUserId: author?.userId,
                displayName: author?.name ?? undefined,
                email: author?.email ?? undefined,
                timezone: author?.timezone ?? undefined,
            });
        });
        const currentMessages: ConversationMessage[] = batch.map((message) => ({
            createdAt: message.createdAt ?? message.messageId,
            content: message.text,
            author: event.userId,
            role: 'user',
            authorIdentity: {
                platform: 'slack',
                externalId: event.userId,
                canonicalUserId: user.userId,
                ...(user.name === null ? {} : {displayName: user.name}),
                ...(user.email === null ? {} : {email: user.email}),
                ...(user.timezone === null ? {} : {timezone: user.timezone}),
            },
        }));
        for (const [index, current] of currentMessages.entries()) {
            const existingIndex = messages.findIndex(
                (message) => message.role === 'user' && message.createdAt === current.createdAt,
            );
            const messageNumber = existingIndex >= 0 ? existingIndex + 1 : messages.length + 1;
            const queued = batch[index];
            const observedAt = slackTimestampToIso(queued.createdAt ?? queued.messageId);
            current.source = {
                sourceType: 'slack',
                sessionId: sourceSessionId,
                messageId: queued.messageId,
                sessionNumber: 1,
                messageNumber,
                ...(observedAt === null ? {} : {observedAt}),
                channelId: event.channelId,
                ...(event.threadTs === undefined ? {} : {threadId: event.threadTs}),
            };
            if (existingIndex < 0) messages.push(current);
        }
        const contextMessage = toContextMessage(event.context, event.eventTs);
        const allMessages = contextMessage ? [contextMessage, ...messages] : messages;
        const scopeId = resolveConversationScopeId(event);
        const newest = currentMessages[currentMessages.length - 1];
        return {
            summary: summarizeConversation(allMessages, newest.content),
            scopeId,
            scopeSource: 'slack',
            currentMessage: newest,
            currentMessages,
            messages: allMessages,
            attachments: batch.flatMap((message) => message.attachments),
            metadata: toConversationMetadata(event),
        };
    }

    private async resolveSlackUserProfile(
        externalUserId: string,
        fallback: UserEntity | null,
        teamId: string,
    ): Promise<UserEntity | null> {
        try {
            const profile = await this.slackClient.getUserInfo(externalUserId);
            return await this.userService.getOrCreate(externalUserId, {
                name: profile.realName ?? profile.name,
                ...(profile.email === null ? {} : {email: profile.email}),
                ...(profile.timezone === null ? {} : {timezone: profile.timezone}),
            }, teamId);
        } catch (error) {
            this.logger.warn(
                `Slack profile resolution failed for ${externalUserId}: ${toErrorMessage(error)}`,
            );
            return fallback;
        }
    }

    private async resolveSlackMessageAuthors(
        messages: readonly SlackMessage[],
        currentExternalUserId: string,
        currentUser: Pick<UserEntity, 'userId' | 'name' | 'email' | 'timezone' | 'teamId'>,
    ): Promise<ReadonlyMap<string, Pick<UserEntity, 'userId' | 'name' | 'email' | 'timezone'>>> {
        const authors = new Map<
            string,
            Pick<UserEntity, 'userId' | 'name' | 'email' | 'timezone'>
        >([[currentExternalUserId, currentUser]]);
        const unresolved = [...new Set(messages.flatMap((message) => (
            message.userId === null || message.botId !== null || authors.has(message.userId) ? [] : [message.userId]
        )))];
        const resolved = await Promise.all(unresolved.map(async (externalUserId) => {
            const existing = await this.userService.findByIdentity('slack', externalUserId);
            return {
                externalUserId,
                user: await this.resolveSlackUserProfile(
                    externalUserId,
                    existing,
                    currentUser.teamId,
                ),
            };
        }));
        for (const participant of resolved) {
            if (participant.user !== null) authors.set(participant.externalUserId, participant.user);
        }
        return authors;
    }

    private shouldSkipDuplicate(eventId: string | null): boolean {
        if (this.processedEvents.isDuplicate(eventId)) {
            this.logger.log(`Skipped duplicate Slack event ${eventId ?? 'unknown'}.`);
            return true;
        }
        return false;
    }

    /**
     * Records an event as handled. Conversation messages call this only after the durable enqueue
     * commits; the queue's unique idempotency key is the real deduplication boundary, and this
     * cache only spares the redelivery a pointless round trip.
     */
    private markProcessed(eventId: string | null): void {
        this.processedEvents.isDuplicate(eventId);
    }
}

function parseWorkflowInputsJson(raw: string): Record<string, unknown> {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isRecord(parsed)) {
        throw new Error('Workflow inputs должны быть JSON-объектом.');
    }
    return parsed;
}

function resolveReplyText(result: {result?: string}): string | null {
    const reply = normalizeString(result.result);
    return reply ?? null;
}

function toAgentChatContext(input: ConversationAgentInput): AgentChatContext {
    const slack: AgentChatContext = {channel: 'slack'};
    if (typeof input.slackChannelId !== 'undefined') slack.channelId = input.slackChannelId;
    if (typeof input.slackThreadTs !== 'undefined') slack.threadTs = input.slackThreadTs;
    if (typeof input.slackUserId !== 'undefined') slack.userId = input.slackUserId;
    if (typeof input.slackTeamId !== 'undefined') slack.teamId = input.slackTeamId;
    slack.externalUserId = input.slackUserId;
    return slack;
}

function slackExecution(
    replyText: string | null,
    result: AgentRunResult,
    threadTitle: string | null,
): ConversationTurnSuccessfulExecution {
    const suggested = Array.isArray(result.suggestedPrompts) ? result.suggestedPrompts : [];
    return {
        ok: true,
        delivery: replyText === null ? 'none' : 'assistant',
        replyText,
        agentRunId: result.runId,
        agentSessionId: result.sessionId,
        threadTitle,
        suggestedPrompts: suggested
            .filter((prompt) => prompt.title && prompt.message)
            .slice(0, 4)
            .map((prompt) => ({title: prompt.title, message: prompt.message})),
    };
}

/** Assistant affordances exist only in the DM thread Slack opened for the assistant. */
function resolveAssistantThread(
    chat: ChatContext,
): {channelId: string; threadTs: string} | null {
    return chat.isDirectMessage && chat.threadId !== null
        ? {channelId: chat.channelId, threadTs: chat.threadId}
        : null;
}

function toSlackChatContext(event: SlackConversationEvent, userId: string): ChatContext {
    return {
        channel: 'slack',
        channelId: event.channelId,
        threadId: event.threadTs ?? null,
        externalUserId: event.userId,
        userId,
        tenantId: event.teamId ?? null,
        isDirectMessage: event.isDirectMessage ?? !event.threadTs,
    };
}

/**
 * Only the parts of the Slack thread context the destination cannot carry survive the queue; the
 * rest is rebuilt from the stored destination when the turn runs.
 */
function toSlackChannelContext(
    event: SlackConversationEvent,
): {channelContext: Record<string, string>} | null {
    const enterpriseId = event.context?.enterpriseId;
    if (typeof enterpriseId !== 'string' || enterpriseId.length === 0) return null;
    return {channelContext: {enterpriseId}};
}

function requireNewestMessage(
    messages: readonly ConversationTurnBatchMessage[],
): ConversationTurnBatchMessage {
    const newest = messages.at(-1);
    if (newest === undefined) throw new Error('Conversation turn batch is empty.');
    return newest;
}

function toSlackConversationEvent(
    chat: ChatContext,
    batch: readonly ConversationTurnBatchMessage[],
): SlackConversationEvent {
    const newest = requireNewestMessage(batch);
    const enterpriseId = newest.channelContext?.enterpriseId;
    const context: SlackThreadContext = {};
    if (chat.isDirectMessage) {
        context.channelId = chat.channelId;
        if (chat.tenantId !== null) context.teamId = chat.tenantId;
        if (typeof enterpriseId === 'string') context.enterpriseId = enterpriseId;
    }
    return {
        channelId: chat.channelId,
        userId: chat.externalUserId,
        text: newest.text,
        eventTs: newest.messageId,
        ...(chat.threadId === null ? {} : {threadTs: chat.threadId}),
        teamId: chat.tenantId,
        isDirectMessage: chat.isDirectMessage,
        ...(Object.keys(context).length > 0 ? {context} : {}),
    };
}

function resolveConversationScopeId(event: SlackConversationEvent): string {
    return resolveSlackConversationScopeId({
        channelId: event.channelId,
        threadId: event.threadTs ?? null,
        externalUserId: event.userId,
        isDirectMessage: event.isDirectMessage ?? !event.threadTs,
        tenantId: event.teamId ?? null,
    });
}

/**
 * True for a message newer than the newest message of this batch. Slack `ts` values are
 * decimal-encoded and monotonic per channel, so a numeric comparison orders them exactly.
 */
function isAfterHorizon(message: SlackMessage, horizon: string): boolean {
    const ts = Number.parseFloat(message.ts);
    const limit = Number.parseFloat(horizon);
    if (Number.isNaN(ts) || Number.isNaN(limit)) return false;
    return ts > limit;
}

function toConversationMessage(
    message: SlackMessage,
    source: Readonly<{
        sourceSessionId: string;
        sessionNumber: number;
        messageNumber: number;
        channelId: string;
        threadId?: string;
        canonicalUserId?: string;
        displayName?: string;
        email?: string;
        timezone?: string;
    }>,
): ConversationMessage {
    const externalId = message.userId ?? message.botId ?? 'slack';
    const observedAt = slackTimestampToIso(message.ts);
    return {
        createdAt: message.ts,
        content: message.text,
        author: externalId,
        role: message.botId !== null || message.userId === null ? 'assistant' : 'user',
        authorIdentity: {
            platform: 'slack',
            externalId,
            ...(source.canonicalUserId === undefined
                ? {}
                : {
                    canonicalUserId: source.canonicalUserId,
                    ...(source.displayName === undefined
                        ? {}
                        : {displayName: source.displayName}),
                    ...(source.email === undefined ? {} : {email: source.email}),
                    ...(source.timezone === undefined ? {} : {timezone: source.timezone}),
                }),
        },
        source: {
            sourceType: 'slack',
            sessionId: source.sourceSessionId,
            messageId: message.ts,
            sessionNumber: source.sessionNumber,
            messageNumber: source.messageNumber,
            ...(observedAt === null ? {} : {observedAt}),
            channelId: source.channelId,
            ...(source.threadId === undefined ? {} : {threadId: source.threadId}),
        },
    };
}

function slackSourceSessionId(event: SlackConversationEvent): string {
    return [
        'slack',
        event.teamId ?? 'workspace-unknown',
        event.channelId,
        event.threadTs ?? 'direct',
    ].map(encodeURIComponent).join(':');
}

function slackTimestampToIso(value: string): string | null {
    const seconds = Number.parseFloat(value);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return new Date(Math.trunc(seconds * 1_000)).toISOString();
}

function removeLeadingSlackAppMention(text: string, botUserId: string | null): string {
    if (botUserId === null) return text;
    const withoutLeadingWhitespace = text.trimStart();
    const mention = `<@${botUserId}>`;
    if (!withoutLeadingWhitespace.startsWith(mention)) return text;
    return withoutLeadingWhitespace.slice(mention.length).trimStart();
}

function summarizeConversation(messages: ConversationMessage[], fallback: string): string {
    const summary = messages.find((message) => message.author !== 'slack-context')?.content ?? fallback;
    return summary.trim().slice(0, 200) || 'Slack conversation';
}

function toContextMessage(context: SlackThreadContext | undefined, eventTs: string): ConversationMessage | null {
    if (!context?.channelId && !context?.teamId && !context?.enterpriseId) {
        return null;
    }

    const parts = [
        context.channelId ? `channel_id=${context.channelId}` : null,
        context.teamId ? `team_id=${context.teamId}` : null,
        typeof context.enterpriseId === 'string' ? `enterprise_id=${context.enterpriseId}` : null,
    ].filter((part): part is string => Boolean(part));
    if (parts.length === 0) {
        return null;
    }

    return {
        createdAt: eventTs,
        author: 'slack-context',
        content: `Slack thread context: ${parts.join(', ')}`,
        role: 'system',
    };
}

function resolveThreadTitle(agentTitle: unknown, messages: ConversationMessage[], fallback: string): string | null {
    return formatThreadTitle(agentTitle) ?? deriveThreadTitle(messages, fallback);
}

function deriveThreadTitle(messages: ConversationMessage[], fallback: string): string | null {
    const sources = [
        ...messages
            .filter((message) => message.role === 'user' && message.author !== 'slack-context')
            .map((message) => message.content),
        fallback,
    ];
    for (const source of sources) {
        const title = formatThreadTitle(source);
        if (title) return title;
    }
    return null;
}

function formatThreadTitle(value: unknown): string | null {
    const source = normalizeString(value);
    if (!source) return null;
    const cleaned = cleanupThreadTitleSource(source);
    if (!cleaned || isGenericThreadTitle(cleaned)) return null;
    return capitalizeThreadTitle(truncateThreadTitle(cleaned));
}

function cleanupThreadTitleSource(source: string): string {
    return source
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/<@[^>]+>/g, ' ')
        .replace(/<![^>]+>/g, ' ')
        .replace(/<#[^|>]+(?:\|([^>]+))?>/g, (_match: string, channelName: string | undefined) => channelName ? ` ${channelName} ` : ' ')
        .replace(/<((?:https?:|mailto:)[^>|]+)(?:\|([^>]+))?>/g, (_match: string, _url: string, label: string | undefined) => label ? ` ${label} ` : ' ')
        .replace(/https?:\/\/\S+/g, ' ')
        .replace(/^>+/gm, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/[*_~]+/g, '')
        .replace(/^\s*[$/]\S+\s*/g, '')
        .replace(/^\s*(?:пожалуйста|please)[,\s]+/i, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[.,;:!?-]+$/g, '')
        .trim();
}

function isGenericThreadTitle(title: string): boolean {
    const normalized = title.toLowerCase().replace(/[.,;:!?-]+$/g, '').trim();
    if (normalized.length < THREAD_TITLE_MIN_LENGTH) return true;
    return GENERIC_THREAD_TITLES.has(normalized);
}

function truncateThreadTitle(title: string): string {
    if (title.length <= THREAD_TITLE_MAX_LENGTH) return title;
    const sliced = title.slice(0, THREAD_TITLE_MAX_LENGTH + 1).trimEnd();
    const lastSpaceIndex = sliced.lastIndexOf(' ');
    const truncated = lastSpaceIndex >= Math.floor(THREAD_TITLE_MAX_LENGTH / 2)
        ? sliced.slice(0, lastSpaceIndex)
        : title.slice(0, THREAD_TITLE_MAX_LENGTH).trimEnd();
    return `${truncated.replace(/[.,;:!?-]+$/g, '')}…`;
}

function capitalizeThreadTitle(title: string): string {
    const firstChar = title.charAt(0);
    return firstChar ? `${firstChar.toLocaleUpperCase('ru-RU')}${title.slice(1)}` : title;
}

function toConversationMetadata(event: SlackConversationEvent): Record<string, unknown> {
    const metadata: Record<string, unknown> = {
        channel: 'slack',
        channelId: event.channelId,
        threadTs: event.threadTs ?? null,
        teamId: event.teamId,
        externalUserId: event.userId,
        isDirectMessage: event.isDirectMessage ?? !event.threadTs,
    };
    if (event.context) {
        metadata.slackContext = {
            channelId: event.context.channelId ?? null,
            teamId: event.context.teamId ?? null,
            enterpriseId: event.context.enterpriseId ?? null,
        };
    }
    return metadata;
}

function normalizeString(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function isDirectMessageEvent(event: SlackEventMiddlewareArgs<'message'>['event']): boolean {
    return normalizeString(readRecordValue(event, 'channel_type')) === 'im'
        && normalizeString(readRecordValue(event, 'channel')) !== null
        && normalizeString(readRecordValue(event, 'user')) !== null
        && normalizeString(readRecordValue(event, 'text')) !== null
        && normalizeString(readRecordValue(event, 'ts')) !== null
        && normalizeString(readRecordValue(event, 'subtype')) === null
        && normalizeString(readRecordValue(event, 'bot_id')) === null;
}

function readRecordValue(record: object, key: string): unknown {
    return (record as Record<string, unknown>)[key];
}


function parseDollarCommand(text: string): {command: string; rest: string} | null {
    const stripped = text.replace(/<@[^>]+>/g, '').trim();
    const match = stripped.match(/^\$([a-z][a-z0-9_-]*)\b([\s\S]*)$/i);
    if (!match) return null;
    return {command: match[1].toLowerCase(), rest: match[2].trim()};
}


const SUBAGENT_LABELS: Record<string, string> = {
    '@sprout/jira/jira-master': 'смотрю Jira',
    '@sprout/scm/scm-master': 'смотрю репозитории',
    '@sprout/confluence/confluence-master': 'смотрю Confluence',
    '@sprout/scm/code-researcher': 'разбираюсь в коде',
    '@sprout/scm/developer': 'работаю с кодом',
    'worker': 'работаю с кодом',
};

const INITIAL_LOADING_MESSAGES = [
    'разбираю запрос по полочкам…',
    'советуюсь с офисной рыбкой…',
    'уговариваю AI не усложнять…',
    'вспоминаю, где лежат все доки…',
    'подбираю сабагента под задачу…',
];

const FINALIZING_LOADING_MESSAGES = [
    'собираю результат…',
    'форматирую для Slack…',
    'проверяю, всё ли собрали…',
    'добавляю пару остроумных замечаний…',
];

const SUBAGENT_LOADING_MESSAGES: Record<string, string[]> = {
    '@sprout/jira/jira-master': [
        'прогоняю JQL через Jira…',
        'листаю тикеты…',
        'ищу assignee, который не забил…',
        'собираю статусы по тикетам…',
    ],
    '@sprout/scm/scm-master': [
        'читаю метаданные репозиториев…',
        'ищу по merge requests…',
        'смотрю checks и конфликты…',
        'пока GitLab думает — я тоже…',
    ],
    '@sprout/confluence/confluence-master': [
        'шарюсь по wiki…',
        'читаю страницу, делаю вид что понял…',
        'ищу актуальную архитектуру…',
    ],
    '@sprout/scm/code-researcher': [
        'клонирую репозиторий…',
        'grep-аю по проекту…',
        'читаю код и комментарии…',
        'трассирую вызовы функций…',
    ],
};

function getSubagentLoadingMessages(agentName: string): string[] {
    return SUBAGENT_LOADING_MESSAGES[agentName] ?? INITIAL_LOADING_MESSAGES;
}

function formatSubagentStatus(active: Set<string>): string {
    if (active.size === 0) return 'формирую ответ...';
    const labels = [...active].map((name) => SUBAGENT_LABELS[name] ?? `вызываю ${name}`);
    if (labels.length === 1) return `${labels[0]}...`;
    return `${labels.join(' + ')}...`;
}

function formatUserError(rawMessage: string, eventId: string | null): string {
    const llmError = formatLlmUserFacingError(rawMessage, {referenceId: eventId});
    if (llmError) return llmError;

    const lower = rawMessage.toLowerCase();
    const traceHint = eventId ? `\n\n_(reference: ${eventId})_` : '';

    if (lower.includes('401') || lower.includes('unauthorized') || lower.includes('authentication')) {
        return `🔐 Авторизация устарела. Попроси админа переавторизоваться, или подожди — токен будет автоматически обновлён.${traceHint}`;
    }
    if (lower.includes('rate limit') || lower.includes('too many requests') || lower.includes('429')) {
        return `⏱ Слишком много запросов к LLM. Подожди минуту и попробуй снова.${traceHint}`;
    }
    if (lower.includes('timeout') || lower.includes('timed out')) {
        return `⏰ Запрос занял слишком много времени и был прерван. Попробуй задать вопрос проще или повтори запрос.${traceHint}`;
    }
    if (lower.includes('repository') && (lower.includes('not allowed') || lower.includes('not found'))) {
        return `📦 Репозиторий не найден или недоступен. Проверь URL и права доступа.${traceHint}`;
    }
    if (lower.includes('no llm credentials')) {
        return `🔒 Нет доступа к LLM. Попроси админа настроить авторизацию.${traceHint}`;
    }
    if (lower.includes('docker') || lower.includes('container') || lower.includes('exited with code')) {
        return `🐳 Сабагент не смог запуститься. Возможно проблема с infra — попробуй ещё раз через минуту.${traceHint}`;
    }
    if (lower.includes('mcp') || lower.includes('socket')) {
        return `🔌 Проблема со связью с MCP. Перезапусти запрос — обычно это лечится.${traceHint}`;
    }
    if (lower.includes('invalid json') || lower.includes('parse')) {
        return `🤖 Сабагент вернул некорректный ответ. Попробуй переформулировать запрос.${traceHint}`;
    }
    const truncated = rawMessage.length > 200 ? `${rawMessage.slice(0, 200)}…` : rawMessage;
    return `❌ Что-то пошло не так:\n\`\`\`\n${truncated}\n\`\`\`${traceHint}`;
}

const DEFAULT_SUGGESTED_PROMPTS = [
    {
        title: 'Что ты умеешь?',
        message: 'Расскажи что ты умеешь.',
    },
    {
        title: 'Мои задачи',
        message: 'Какие задачи у меня сейчас в работе в Jira?',
    },
    {
        title: 'Открытые MR-ы',
        message: 'Покажи мои открытые merge requests и их статус (checks, конфликты, ревью).',
    },
];

type SlackAgentMessagesOpenedArgs = {
    eventId: string | null;
    channelId: string;
    userId: string;
    setSuggestedPrompts: (args: {
        prompts: Array<{title: string; message: string}>;
        title?: string;
    }) => Promise<unknown>;
};
