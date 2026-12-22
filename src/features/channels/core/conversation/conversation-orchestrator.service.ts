import {Injectable, Logger} from '@nestjs/common';
import type {
    ChannelKind,
    ChatContext,
    ChatHistoryMessage,
    OutgoingMessage,
} from '../contracts/chat.types';
import {ChannelRegistryService} from '../channel-registry.service';
import {UserService} from '../../../identity/users/user.service';
import type {UserEntity} from '../../../identity/users/user.entity';
import {
    AgentService,
    LLM_ACCESS_REQUIRED_BLOCK_REASON,
} from '../../../agents/runtime/agent.service';
import type {AgentChatContext} from '../../../agents/runtime/base-agent';
import type {ConversationAgentInput, ConversationMessage} from '../../../agents/contracts/agent.types';
import {PromptsBuilderService} from '../../../agents/prompts/prompts-builder.service';
import {LlmSessionService} from '../../../agents/llm/llm-session.service';
import {formatLlmUserFacingError} from '../../../agents/llm/user-facing-errors';
import {toErrorMessage} from '../../../../shared/utils/error-format';
import {resolveTelegramChatScope} from './channel-scope.util';
import {createAgentRunCompletionObservation} from '../../../agents/runtime/agent-run-completion';
import {buildConversationEvidenceRegistry} from '../../../agents/runtime/agent-run-evidence';
import {
    CONVERSATION_TURN_FAILURE_TEXT,
    type ConversationTurnResult,
    type ConversationTurnSuccessfulExecution,
} from '../queue/conversation-turn-queue.contracts';
import type {
    ConversationTurnBatchMessage,
    ConversationTurnFailureNotice,
    ConversationTurnRequest,
    ConversationTurnRunner,
} from '../queue/conversation-turn-runner';

const ROOT_AGENT = 'assistant';
const TYPING_PULSE_MS = 4_500;

/**
 * Runs Telegram conversation turns handed over by the durable queue.
 *
 * The queue owns ordering and one-turn-per-thread serialization, so this service only turns a
 * batch of already persisted messages into a single agent run and one reply.
 */
@Injectable()
export class ConversationOrchestratorService implements ConversationTurnRunner {
    readonly channel: ChannelKind = 'telegram';

    private readonly logger = new Logger(ConversationOrchestratorService.name);

    constructor(
        private readonly channels: ChannelRegistryService,
        private readonly users: UserService,
        private readonly agent: AgentService,
        private readonly prompts: PromptsBuilderService,
        private readonly sessions: LlmSessionService,
    ) {}

    async resetConversationSession(ctx: ChatContext): Promise<void> {
        if (ctx.channel !== 'telegram') {
            this.logger.warn(`ConversationOrchestratorService supports only telegram, got "${ctx.channel}"`);
            return;
        }
        const user = await this.users.getOrCreateForChannel(ctx.channel, ctx.externalUserId);
        const scope = resolveTelegramChatScope(ctx);
        await this.sessions.clearSession({
            agent: ROOT_AGENT,
            scopeId: scope.scopeId,
            scopeSource: scope.scopeSource,
            principalUserId: user.userId,
            teamId: user.teamId,
        });
    }

    async executeTurn(
        request: ConversationTurnRequest,
        signal: AbortSignal,
    ): Promise<ConversationTurnSuccessfulExecution> {
        if (request.kind !== 'user_messages') {
            throw new Error('ConversationOrchestratorService handles user message turns only.');
        }
        const ctx = request.chat;
        if (ctx.channel !== 'telegram') {
            throw new Error(`ConversationOrchestratorService supports only telegram, got "${ctx.channel}"`);
        }
        const user = await this.users.getOrCreateForChannel(ctx.channel, ctx.externalUserId);
        const scope = resolveTelegramChatScope(ctx);
        const chat: AgentChatContext = {
            channel: ctx.channel,
            channelId: ctx.channelId,
            threadTs: ctx.threadId,
            userId: user.userId,
            teamId: ctx.tenantId,
            externalUserId: ctx.externalUserId,
            isDirectMessage: ctx.isDirectMessage,
        };
        const newest = requireNewestMessage(request.messages);

        const typing = this.startTyping(ctx.channelId);
        try {
            const input = await this.buildTelegramConversationInput(ctx, request.messages, user);
            input.customPrompt = user.customPrompt ?? null;
            const directionId = user.teamId;
            input.directionId = directionId;
            input.directionPrompt = this.prompts.getDirectionPrompt(directionId);
            const responseLanguage = this.prompts.getDirectionLanguage(directionId);
            if (responseLanguage) input.responseLanguage = responseLanguage;
            const assistantSystemPrompt = this.prompts.buildConversationSystemPrompt(input);
            const result = await this.agent.run({
                agentName: ROOT_AGENT,
                assistantSystemPrompt,
                userId: user.userId,
                scopeId: scope.scopeId,
                scopeSource: scope.scopeSource,
                chat,
                signal,
                completionObservation: createAgentRunCompletionObservation({
                    channel: ctx.channel,
                    scopeId: scope.scopeId,
                    messageId: newest.messageId,
                    eventId: newest.eventId,
                    channelId: ctx.channelId,
                    threadId: ctx.threadId,
                    externalUserId: ctx.externalUserId,
                    userId: user.userId,
                    tenantId: ctx.tenantId,
                    isDirectMessage: ctx.isDirectMessage,
                }),
                currentUserText: newest.text,
                currentUserMessages: request.messages.map((message) => message.text),
                memoryEvidenceRegistry: buildConversationEvidenceRegistry(
                    input.currentMessages ?? [],
                ),
                buildPrompt: (options) => this.prompts.buildConversationPrompt(
                    input,
                    ROOT_AGENT,
                    {
                        ...options,
                        includeConversationInstructions: false,
                        // The canonical team selects the physical memory graph. User identity
                        // remains available for Person/PrincipalIdentity subject resolution.
                        principal: {
                            userId: user.userId,
                            teamId: directionId,
                        },
                    },
                ),
            });

            if (result.blockedReason === LLM_ACCESS_REQUIRED_BLOCK_REASON) {
                return execution('LLM credential is required to process this request.', result);
            }
            const text = normalizeTelegramConversationReply(result.result?.trim() ?? '');
            if (!text) {
                this.logger.log(`[${ctx.channel}:${ctx.channelId}] completed without reply`);
                return execution(null, result);
            }
            return execution(text, result);
        } finally {
            typing.stop();
        }
    }

    async deliverTurn(
        request: ConversationTurnRequest,
        turn: ConversationTurnSuccessfulExecution,
    ): Promise<ConversationTurnResult> {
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
        const adapter = this.channels.get(request.chat.channel);
        const posted = await adapter.client.postReply(request.chat, {text: turn.replyText});
        return {
            delivery: 'assistant',
            outputText: turn.replyText,
            postedMessageId: posted.messageId,
            agentRunId: turn.agentRunId,
            agentSessionId: turn.agentSessionId,
            handoffError: null,
        };
    }

    /**
     * Looks for this turn's own reply: a bot message that arrived after the batch it answers.
     * Telegram history carries no timestamps, but message ids are monotonic per chat, so the newest
     * message of the batch is the bound that keeps an older identical answer from matching.
     */
    async hasDelivered(
        request: ConversationTurnRequest,
        turn: ConversationTurnSuccessfulExecution,
    ): Promise<boolean | null> {
        if (turn.replyText === null) return true;
        if (request.kind !== 'user_messages') return null;
        const adapter = this.channels.tryGet(request.chat.channel);
        const history = await adapter?.client.fetchHistory?.(request.chat);
        if (history === undefined) return null;
        const horizon = Number.parseInt(requireNewestMessage(request.messages).messageId, 10);
        if (Number.isNaN(horizon)) return null;
        return history.some((message) => {
            if (!message.isBot || message.text !== turn.replyText) return false;
            const id = Number.parseInt(message.messageId, 10);
            return !Number.isNaN(id) && id > horizon;
        });
    }

    describeFailure(
        _request: ConversationTurnRequest,
        error: unknown,
    ): ConversationTurnFailureNotice {
        return {
            errorCode: error instanceof Error && error.name ? error.name : 'conversation_turn_error',
            errorMessage: toErrorMessage(error),
            userMessage: formatLlmUserFacingError(error),
        };
    }

    async publishFailure(
        request: ConversationTurnRequest,
        failure: ConversationTurnFailureNotice,
    ): Promise<ConversationTurnResult | null> {
        const ctx = request.chat;
        const adapter = this.channels.tryGet(ctx.channel);
        if (adapter === null) return null;
        this.logger.warn(
            `[${ctx.channel}:${ctx.channelId}] conversation failed: ${failure.errorCode}`,
        );
        const reply: OutgoingMessage = {
            text: failure.userMessage ?? CONVERSATION_TURN_FAILURE_TEXT,
        };
        await adapter.client.postReply(ctx, reply);
        return null;
    }

    private startTyping(channelId: string): {stop: () => void} {
        const adapter = this.channels.tryGet('telegram');
        if (adapter === null) return {stop: () => undefined};
        const pulse = (): void => {
            void adapter.client.sendTyping?.(channelId).catch((error: unknown) => {
                this.logger.debug(`Failed to send typing indicator: ${toErrorMessage(error)}`);
            });
        };
        pulse();
        const timer = setInterval(pulse, TYPING_PULSE_MS);
        if (typeof timer.unref === 'function') timer.unref();
        return {stop: () => {
            clearInterval(timer);
        }};
    }

    private async buildTelegramConversationInput(
        ctx: ChatContext,
        batch: readonly ConversationTurnBatchMessage[],
        user: Pick<UserEntity, 'userId' | 'name' | 'email' | 'timezone'>,
    ): Promise<ConversationAgentInput> {
        const adapter = this.channels.get(ctx.channel);
        const history = await adapter.client.fetchHistory?.(ctx);
        const horizon = requireNewestMessage(batch).messageId;
        // History is live and already holds messages queued for a later turn; answering them here
        // would jump the FIFO and have them answered a second time from the queue.
        const visible = (history ?? []).filter((message) => !isAfterHorizon(message, horizon));
        const sourceSessionId = telegramSourceSessionId(ctx);
        const authors = await this.resolveTelegramMessageAuthors(
            visible,
            ctx.externalUserId,
            user,
        );
        const messages = visible.map((message, index) => toTelegramConversationMessage(
            ctx,
            message,
            sourceSessionId,
            index + 1,
            message.isBot
                ? undefined
                : authors.get(message.externalUserId ?? ctx.externalUserId),
        ));
        const currentMessages: ConversationMessage[] = batch.map((message) => ({
            role: 'user',
            author: ctx.externalUserId,
            content: message.text,
            ...(message.createdAt === null ? {} : {createdAt: message.createdAt}),
            authorIdentity: {
                platform: 'telegram',
                externalId: ctx.externalUserId,
                canonicalUserId: user.userId,
                ...(user.name === null ? {} : {displayName: user.name}),
                ...(user.email === null ? {} : {email: user.email}),
                ...(user.timezone === null ? {} : {timezone: user.timezone}),
            },
        }));
        for (const [index, message] of batch.entries()) {
            const existingIndex = visible.findIndex(
                (entry) => entry.messageId === message.messageId && !entry.isBot,
            );
            const current = currentMessages[index];
            current.source = {
                sourceType: 'telegram',
                sessionId: sourceSessionId,
                messageId: message.messageId,
                sessionNumber: 1,
                messageNumber: existingIndex >= 0 ? existingIndex + 1 : messages.length + 1,
                ...(message.createdAt === null ? {} : {observedAt: message.createdAt}),
                channelId: ctx.channelId,
                ...(ctx.threadId === null ? {} : {threadId: ctx.threadId}),
            };
            if (existingIndex < 0) messages.push(current);
        }
        const scope = resolveTelegramChatScope(ctx);
        const newest = currentMessages[currentMessages.length - 1];
        return {
            summary: summarizeTelegramConversation(messages, newest.content),
            scopeId: scope.scopeId,
            scopeSource: scope.scopeSource,
            currentMessage: newest,
            currentMessages,
            messages,
            attachments: batch.flatMap((message) => message.attachments),
            metadata: {
                channel: ctx.channel,
                channelId: ctx.channelId,
                threadId: ctx.threadId,
                externalUserId: ctx.externalUserId,
                isDirectMessage: ctx.isDirectMessage,
            },
        };
    }

    private async resolveTelegramMessageAuthors(
        messages: readonly ChatHistoryMessage[],
        currentExternalUserId: string,
        currentUser: Pick<UserEntity, 'userId' | 'name' | 'email' | 'timezone'>,
    ): Promise<ReadonlyMap<string, Pick<UserEntity, 'userId' | 'name' | 'email' | 'timezone'>>> {
        const authors = new Map<
            string,
            Pick<UserEntity, 'userId' | 'name' | 'email' | 'timezone'>
        >([[currentExternalUserId, currentUser]]);
        const unresolved = [...new Set(messages.flatMap((message) => (
            message.isBot
            || message.externalUserId === null
            || authors.has(message.externalUserId)
                ? []
                : [message.externalUserId]
        )))];
        const resolved = await Promise.all(unresolved.map(async (externalUserId) => ({
            externalUserId,
            user: await this.users.findByIdentity('telegram', externalUserId),
        })));
        for (const participant of resolved) {
            if (participant.user !== null) authors.set(participant.externalUserId, participant.user);
        }
        return authors;
    }
}

function requireNewestMessage(
    messages: readonly ConversationTurnBatchMessage[],
): ConversationTurnBatchMessage {
    const newest = messages.at(-1);
    if (newest === undefined) throw new Error('Conversation turn batch is empty.');
    return newest;
}

function execution(
    replyText: string | null,
    result: {runId: number | null; sessionId?: string | null},
): ConversationTurnSuccessfulExecution {
    return {
        ok: true,
        delivery: replyText === null ? 'none' : 'assistant',
        replyText,
        agentRunId: result.runId,
        agentSessionId: result.sessionId ?? null,
        threadTitle: null,
        suggestedPrompts: [],
    };
}

/**
 * True for a user message newer than the newest message of this batch. Telegram message ids are
 * monotonic per chat, so the numeric comparison orders them; anything unparsable stays visible.
 */
function isAfterHorizon(message: ChatHistoryMessage, horizon: string): boolean {
    if (message.isBot) return false;
    const id = Number.parseInt(message.messageId, 10);
    const limit = Number.parseInt(horizon, 10);
    if (Number.isNaN(id) || Number.isNaN(limit)) return false;
    return id > limit;
}

function toTelegramConversationMessage(
    ctx: ChatContext,
    message: ChatHistoryMessage,
    sourceSessionId: string,
    messageNumber: number,
    user: Pick<UserEntity, 'userId' | 'name' | 'email' | 'timezone'> | undefined,
): ConversationMessage {
    const externalId = message.isBot
        ? 'telegram-bot'
        : message.externalUserId ?? ctx.externalUserId;
    return {
        role: message.isBot ? 'assistant' : 'user',
        author: externalId,
        content: message.text,
        authorIdentity: {
            platform: 'telegram',
            externalId,
            ...(!message.isBot && user !== undefined
                ? {
                    canonicalUserId: user.userId,
                    ...(user.name === null ? {} : {displayName: user.name}),
                    ...(user.email === null ? {} : {email: user.email}),
                    ...(user.timezone === null ? {} : {timezone: user.timezone}),
                }
                : {}),
        },
        source: {
            sourceType: 'telegram',
            sessionId: sourceSessionId,
            messageId: message.messageId,
            sessionNumber: 1,
            messageNumber,
            channelId: ctx.channelId,
            ...(ctx.threadId === null ? {} : {threadId: ctx.threadId}),
        },
    };
}

function telegramSourceSessionId(ctx: ChatContext): string {
    return [
        'telegram',
        ctx.tenantId ?? 'tenant-unknown',
        ctx.channelId,
        ctx.threadId ?? 'direct',
    ].map(encodeURIComponent).join(':');
}

function summarizeTelegramConversation(messages: ConversationMessage[], fallback: string): string {
    const summary = messages.find((message) => message.role === 'user')?.content ?? fallback;
    return summary.trim().slice(0, 200) || 'Telegram conversation';
}

function normalizeTelegramConversationReply(text: string): string {
    return text
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(normalizeTelegramConversationLine)
        .filter((line, index, lines) => line !== '' || lines[index - 1] !== '')
        .join('\n')
        .trim();
}

function normalizeTelegramConversationLine(line: string): string {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) return '';
    if (/^---+$/.test(trimmed)) return '';
    return line
        .replace(/^\s{0,3}#{1,6}\s+/u, '')
        .replace(/^\s{0,3}>\s?/u, '')
        .replace(/^(\s*)[-*]\s+/u, '$1• ')
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gu, '$1 ($2)')
        .replace(/<((?:https?:\/\/|mailto:)[^>|]+)\|([^>]+)>/gu, '$2 ($1)')
        .replace(/`([^`\n]+)`/gu, '$1')
        .replace(/\*\*([^*\n]+)\*\*/gu, '$1')
        .replace(/__([^_\n]+)__/gu, '$1')
        .replace(/~~([^~\n]+)~~/gu, '$1')
        .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/gu, '$1$2')
        .replace(/(^|[^_])_([^_\n]+)_(?!_)/gu, '$1$2')
        .trimEnd();
}
