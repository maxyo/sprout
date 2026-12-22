import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Bot} from 'grammy';
import {TelegramClientService} from '../../../../src/features/channels/telegram/client/telegram-client.service';
import {createChatContext} from '../../../helpers/chat-context.helper';

const ctx = createChatContext({
    channelId: 'chat-1',
    externalUserId: 'u1',
    userId: 'telegram:u1',
});

type SentTelegramMessage = {
    chatId: string;
    text: string;
    options: {
        message_thread_id?: number;
        parse_mode?: string;
        reply_markup?: unknown;
    };
};

function bindFakeBot(client: TelegramClientService, sent: SentTelegramMessage[]): void {
    client.setBot({
        api: {
            async sendMessage(chatId: string, text: string, options: SentTelegramMessage['options']) {
                sent.push({chatId, text, options});
                return {message_id: sent.length};
            },
        },
    } as unknown as Bot, 'sprout_bot');
}

void test('fetchHistory returns recorded messages for the chat', async () => {
    const client = new TelegramClientService();
    client.recordMessage('chat-1', {messageId: '1', text: 'hello', externalUserId: 'u1', isBot: false});
    client.recordMessage('chat-1', {messageId: '2', text: 'hi back', externalUserId: null, isBot: true});
    client.recordMessage('chat-2', {messageId: '9', text: 'other', externalUserId: 'u9', isBot: false});

    const history = await client.fetchHistory(ctx);
    assert.equal(history.length, 2);
    assert.deepEqual(history.map((m) => m.text), ['hello', 'hi back']);
    assert.equal(history[1].isBot, true);
});

void test('fetchHistory honours the limit and is bounded per chat', async () => {
    const client = new TelegramClientService();
    for (let i = 0; i < 50; i++) {
        client.recordMessage('chat-1', {messageId: String(i), text: `m${i}`, externalUserId: 'u1', isBot: false});
    }
    const all = await client.fetchHistory(ctx);
    assert.equal(all.length, 30, 'buffer is capped at 30');
    assert.equal(all[all.length - 1].text, 'm49', 'keeps the most recent');

    const limited = await client.fetchHistory(ctx, 5);
    assert.equal(limited.length, 5);
    assert.equal(limited[0].text, 'm45');
});

void test('fetchHistory returns empty for an unseen chat', async () => {
    const client = new TelegramClientService();
    const history = await client.fetchHistory(ctx);
    assert.deepEqual(history, []);
});

void test('fetchHistory filters messages by telegram thread', async () => {
    const client = new TelegramClientService();
    client.recordMessage('chat-1', {messageId: '1', text: 'main', externalUserId: 'u1', isBot: false});
    client.recordMessage('chat-1', {messageId: '2', text: 'topic 7', externalUserId: 'u1', isBot: false, threadId: '7'});
    client.recordMessage('chat-1', {messageId: '3', text: 'topic 8', externalUserId: 'u1', isBot: false, threadId: '8'});

    const history = await client.fetchHistory({...ctx, threadId: '7'});
    assert.deepEqual(history.map((message) => message.text), ['topic 7']);
});

void test('postReply splits long Telegram messages and keeps controls on the last chunk', async () => {
    const client = new TelegramClientService();
    const sent: SentTelegramMessage[] = [];
    bindFakeBot(client, sent);
    const text = `${'a'.repeat(2500)}\n${'b'.repeat(2500)}\n${'c'.repeat(1200)}`;

    const result = await client.postReply(
        {...ctx, threadId: '7'},
        {text, parseMode: 'HTML', inlineKeyboard: [[{kind: 'callback', label: 'OK', data: 'ok'}]]},
    );

    assert.equal(result.messageId, '2');
    assert.equal(sent.length, 2);
    assert.equal(sent.map((message) => message.text).join(''), text);
    assert.ok(sent.every((message) => message.text.length <= 4000));
    assert.deepEqual(sent.map((message) => message.options.message_thread_id), [7, 7]);
    assert.deepEqual(sent.map((message) => message.options.parse_mode), ['HTML', 'HTML']);
    assert.equal(sent[0].options.reply_markup, undefined);
    assert.deepEqual(sent[1].options.reply_markup, {inline_keyboard: [[{text: 'OK', callback_data: 'ok'}]]});

    const history = await client.fetchHistory({...ctx, threadId: '7'});
    assert.deepEqual(history.map((message) => message.text).join(''), text);
    assert.deepEqual(history.map((message) => message.messageId), ['1', '2']);
});

void test('postReply throws when Telegram sendMessage fails', async () => {
    const client = new TelegramClientService();
    client.setBot({
        api: {
            async sendMessage() {
                throw new Error('send failed');
            },
        },
    } as unknown as Bot, 'sprout_bot');

    await assert.rejects(
        () => client.postReply(ctx, {text: 'hello'}),
        /send failed/,
    );
});
