import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    resolveConversationTraceId,
    resolveSlackConversationScopeId,
    resolveTelegramChatScope,
} from '../../../../src/features/channels/core/conversation/channel-scope.util';
import type {ChatContext} from '../../../../src/features/channels/core/contracts/chat.types';

void test('resolveSlackConversationScopeId isolates every Slack channel and thread', () => {
    assert.equal(resolveSlackConversationScopeId({
        channelId: 'C123',
        threadId: '171.000',
        externalUserId: 'U123',
        isDirectMessage: false,
        tenantId: 'T1',
    }), 'slack:T1:C123:171.000');
    assert.equal(resolveSlackConversationScopeId({
        channelId: 'D123',
        threadId: null,
        externalUserId: 'U123',
        isDirectMessage: true,
        tenantId: 'T1',
    }), 'slack:T1:D123');
    assert.equal(resolveSlackConversationScopeId({
        channelId: 'D123',
        threadId: '172.000',
        externalUserId: 'U123',
        isDirectMessage: true,
        tenantId: 'T1',
    }), 'slack:T1:D123:172.000');
    assert.equal(resolveSlackConversationScopeId({
        channelId: 'C123',
        threadId: '171.000',
        externalUserId: 'U123',
        isDirectMessage: false,
        tenantId: 'T2',
    }), 'slack:T2:C123:171.000');
});

void test('resolveTelegramChatScope keeps Telegram chat and DM scopes explicit', () => {
    assert.deepEqual(resolveTelegramChatScope(ctx({
        channel: 'telegram',
        channelId: '555',
        threadId: '7',
        externalUserId: '42',
        userId: 'telegram:42',
        isDirectMessage: false,
    })), {scopeId: 'telegram:chat:555:7', scopeSource: 'telegram'});
    assert.deepEqual(resolveTelegramChatScope(ctx({
        channel: 'telegram',
        channelId: '555',
        threadId: null,
        externalUserId: '42',
        userId: 'telegram:42',
        isDirectMessage: true,
    })), {scopeId: 'telegram:dm:42', scopeSource: 'telegram'});
});

void test('resolveConversationTraceId uses the canonical whole chat or thread scope', () => {
    assert.equal(resolveConversationTraceId(ctx({
        channel: 'telegram',
        channelId: '555',
        threadId: '7',
        isDirectMessage: false,
    })), 'telegram:chat:555:7');
    assert.equal(resolveConversationTraceId(ctx({
        channel: 'slack',
        channelId: 'C123',
        threadId: '171.000',
        externalUserId: 'U123',
        userId: 'U123',
        isDirectMessage: false,
        tenantId: 'T1',
    })), 'slack:T1:C123:171.000');
});

void test('resolveTelegramChatScope rejects non-telegram runtime channel values', () => {
    assert.throws(
        () => resolveTelegramChatScope(ctx({
            channel: 'slack',
            channelId: 'C123',
            threadId: null,
            externalUserId: 'U123',
            userId: 'U123',
            isDirectMessage: true,
        })),
        /supports only telegram chat scope/,
    );
});

function ctx(overrides: Partial<ChatContext>): ChatContext {
    return {
        channel: 'telegram',
        channelId: '555',
        threadId: null,
        externalUserId: '42',
        userId: 'telegram:42',
        tenantId: null,
        isDirectMessage: true,
        ...overrides,
    };
}
