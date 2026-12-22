import {Injectable, Logger} from '@nestjs/common';
import {InputFile, type Bot} from 'grammy';
import type {InlineKeyboardButton, InlineKeyboardMarkup} from 'grammy/types';
import type {
    ChannelUserProfile,
    ChatChannelClient,
    ChatContext,
    ChatHistoryMessage,
    InlineButton,
    InlineKeyboardSpec,
    OutgoingMessage,
    PrivateFile,
} from '../../core/contracts/chat.types';
import {toErrorMessage} from '../../../../shared/utils/error-format';

const HISTORY_LIMIT_PER_CHAT = 30;
const TELEGRAM_MESSAGE_TEXT_LIMIT = 4000;

@Injectable()
export class TelegramClientService implements ChatChannelClient {
    private readonly logger = new Logger(TelegramClientService.name);
    private bot: Bot | null = null;
    private botUsername: string | null = null;
    // Telegram's Bot API exposes no chat-history endpoint, so we keep a bounded
    // in-memory buffer of messages the bot has seen/sent in the current process.
    // Limitation: not persisted across restarts and blind to messages before boot.
    private readonly history = new Map<string, ChatHistoryMessage[]>();

    setBot(bot: Bot, username: string | null): void {
        this.bot = bot;
        this.botUsername = username;
    }

    getBotUsername(): string | null {
        return this.botUsername;
    }

    recordMessage(channelId: string, message: ChatHistoryMessage): void {
        const existing = this.history.get(channelId) ?? [];
        existing.push(message);
        if (existing.length > HISTORY_LIMIT_PER_CHAT) {
            existing.splice(0, existing.length - HISTORY_LIMIT_PER_CHAT);
        }
        this.history.set(channelId, existing);
    }

    // Best-effort "bot is typing…" indicator. Telegram auto-clears it after ~5s.
    async sendTyping(channelId: string): Promise<void> {
        if (!this.bot) return;
        try {
            await this.bot.api.sendChatAction(channelId, 'typing');
        } catch (error) {
            this.logger.debug(`Telegram sendChatAction failed for chat=${channelId}: ${toErrorMessage(error)}`);
        }
    }

    async postReply(ctx: ChatContext, msg: OutgoingMessage): Promise<{messageId: string | null}> {
        const bot = this.requireBot();
        const chunks = splitTelegramMessageText(msg.text);
        let lastMessageId: string | null = null;
        for (let index = 0; index < chunks.length; index += 1) {
            const text = chunks[index];
            const sent = await bot.api.sendMessage(ctx.channelId, text, {
                message_thread_id: ctx.threadId ? Number(ctx.threadId) : undefined,
                parse_mode: msg.parseMode,
                reply_markup: index === chunks.length - 1 ? toInlineKeyboard(msg.inlineKeyboard) : undefined,
            });
            lastMessageId = String(sent.message_id);
            this.recordMessage(ctx.channelId, {
                messageId: lastMessageId,
                text,
                externalUserId: null,
                isBot: true,
                threadId: ctx.threadId,
            });
        }
        return {messageId: lastMessageId};
    }

    async postPrivate(ctx: ChatContext, msg: OutgoingMessage): Promise<{messageId: string | null}> {
        const bot = this.requireBot();
        const chunks = splitTelegramMessageText(msg.text);
        let lastMessageId: string | null = null;
        for (let index = 0; index < chunks.length; index += 1) {
            const sent = await bot.api.sendMessage(ctx.externalUserId, chunks[index], {
                parse_mode: msg.parseMode,
                reply_markup: index === chunks.length - 1 ? toInlineKeyboard(msg.inlineKeyboard) : undefined,
            });
            lastMessageId = String(sent.message_id);
        }
        return {messageId: lastMessageId};
    }

    async postPrivateFile(ctx: ChatContext, file: PrivateFile): Promise<void> {
        const bot = this.requireBot();
        await bot.api.sendDocument(ctx.externalUserId, new InputFile(file.path, file.filename), {
            caption: file.title,
        });
    }

    async updateMessage(channelId: string, messageId: string, msg: OutgoingMessage): Promise<void> {
        const bot = this.requireBot();
        await bot.api.editMessageText(channelId, Number(messageId), msg.text, {
            parse_mode: msg.parseMode,
            reply_markup: toInlineKeyboard(msg.inlineKeyboard),
        });
    }

    fetchHistory(ctx: ChatContext, limit?: number): Promise<ChatHistoryMessage[]> {
        const all = this.history.get(ctx.channelId) ?? [];
        const scoped = ctx.threadId
            ? all.filter((message) => message.threadId === ctx.threadId)
            : all.filter((message) => !message.threadId);
        const slice = typeof limit === 'number' && limit > 0 ? scoped.slice(-limit) : scoped;
        return Promise.resolve([...slice]);
    }

    async resolveUserProfile(externalUserId: string): Promise<ChannelUserProfile> {
        const bot = this.requireBot();
        try {
            const chat = await bot.api.getChat(externalUserId);
            const name = 'first_name' in chat
                ? [chat.first_name, 'last_name' in chat ? chat.last_name : null].filter(Boolean).join(' ').trim() || null
                : null;
            return {name, email: null};
        } catch (error) {
            this.logger.warn(`Telegram getChat failed for user=${externalUserId}: ${toErrorMessage(error)}`);
            return {};
        }
    }

    private requireBot(): Bot {
        if (!this.bot) throw new Error('TelegramClientService is not bound to a Bot yet — bootstrap must call setBot().');
        return this.bot;
    }
}

function splitTelegramMessageText(text: string): string[] {
    if (text.length <= TELEGRAM_MESSAGE_TEXT_LIMIT) return [text];
    const chunks: string[] = [];
    let cursor = 0;
    while (cursor < text.length) {
        if (text.length - cursor <= TELEGRAM_MESSAGE_TEXT_LIMIT) {
            chunks.push(text.slice(cursor));
            break;
        }
        const next = chooseTelegramSplitIndex(text, cursor);
        chunks.push(text.slice(cursor, next));
        cursor = next;
    }
    return chunks.length > 0 ? chunks : [''];
}

function chooseTelegramSplitIndex(text: string, cursor: number): number {
    const segment = text.slice(cursor, cursor + TELEGRAM_MESSAGE_TEXT_LIMIT);
    const minimum = Math.floor(TELEGRAM_MESSAGE_TEXT_LIMIT * 0.5);
    for (const delimiter of ['\n\n', '\n', ' ']) {
        const index = segment.lastIndexOf(delimiter);
        if (index >= minimum) return cursor + index + delimiter.length;
    }
    const lastCode = text.charCodeAt(cursor + TELEGRAM_MESSAGE_TEXT_LIMIT - 1);
    const offset = lastCode >= 0xd800 && lastCode <= 0xdbff ? TELEGRAM_MESSAGE_TEXT_LIMIT - 1 : TELEGRAM_MESSAGE_TEXT_LIMIT;
    return cursor + Math.max(offset, 1);
}

function toInlineKeyboard(spec: InlineKeyboardSpec | undefined): InlineKeyboardMarkup | undefined {
    if (!spec) return undefined;
    if (spec.length === 0) return {inline_keyboard: []};
    return {
        inline_keyboard: spec.map((row) => row.map(toInlineButton)),
    };
}

function toInlineButton(button: InlineButton): InlineKeyboardButton.CallbackButton | InlineKeyboardButton.UrlButton {
    if (button.kind === 'url') {
        return {text: button.label, url: button.url};
    }
    return {text: button.label, callback_data: button.data};
}
