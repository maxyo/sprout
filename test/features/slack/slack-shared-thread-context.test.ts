import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ConversationAgentInput, ConversationMessage} from '../../../src/features/agents/contracts/agent.types';
import {buildSlackSharedThreadContext, mergeSlackPublicHistory, SHARED_THREAD_CONTEXT_MAX_BYTES} from '../../../src/features/slack/conversation/slack-shared-thread-context';

function message(author: string, timestamp: number, content: string, role: 'user' | 'assistant' = 'user'): ConversationMessage {
    return {
        role, author, content, createdAt: String(timestamp),
        source: {sourceType: 'slack', sessionId: 'thread-source', messageId: String(timestamp),
            sessionNumber: 1, messageNumber: timestamp, channelId: 'C1', threadId: '1'},
    };
}

function input(messages: ConversationMessage[], current = message('alice', 10, 'Why is it unavailable?')): ConversationAgentInput {
    return {messages: [...messages, current], currentMessage: current, currentMessages: [current],
        slackChannelId: 'C1', slackThreadTs: '1', slackUserId: 'alice'};
}

void test('returning author receives intervening public request and response without attributing them to that author', () => {
    const request = input([
        message('alice', 1, 'Earlier own request'),
        message('sprout', 2, 'Earlier own response', 'assistant'),
        message('bob', 3, 'Research processing-service'),
        message('sprout', 4, 'GitLab is not connected for Bob.', 'assistant'),
    ]);
    const before = structuredClone(request);
    const context = buildSlackSharedThreadContext(request, false);
    assert.ok(context);
    assert.match(context, /Research processing-service/);
    assert.match(context, /GitLab is not connected for Bob/);
    assert.match(context, /"author":"bob"/);
    assert.doesNotMatch(context, /Earlier own request|Why is it unavailable/);
    assert.deepEqual(request, before);
    assert.match(context, /check the current user's available integrations/);
});

void test('private conversations and consecutive turns from one author do not receive shared context', () => {
    assert.equal(buildSlackSharedThreadContext(input([message('bob', 3, 'Private text')]), true), null);
    assert.equal(buildSlackSharedThreadContext(input([
        message('bob', 1, 'Already seen'), message('alice', 2, 'Own turn'),
        message('sprout', 3, 'Own reply', 'assistant'),
    ]), false), null);
});

void test('durable public text fills a long thread history gap and deduplicates published batch replies', () => {
    const request = input([message('alice', 1, 'Old initial page')]);
    const current = request.currentMessages;
    mergeSlackPublicHistory(request, [
        {externalUserId: 'bob', messageId: '7', text: 'Research processing-service', postedMessageId: '9', outputText: 'GitLab is unavailable for Bob'},
        {externalUserId: 'bob', messageId: '8', text: 'Use the repository workflow', postedMessageId: '9', outputText: 'GitLab is unavailable for Bob'},
        {externalUserId: 'bob', messageId: '8.5', text: 'Known request', postedMessageId: '11', outputText: 'Reply posted after current user message'},
    ]);
    const context = buildSlackSharedThreadContext(request, false);
    assert.ok(context);
    assert.match(context, /Research processing-service/);
    assert.equal(context.match(/GitLab is unavailable for Bob/g)?.length, 1);
    assert.match(context, /"role":"assistant","author":"sprout"/);
    assert.equal(request.currentMessages, current);
    assert.equal(request.currentMessages?.[0].author, 'alice');
    assert.equal(request.messages.some((item) => item.content.includes('Reply posted after')), false);
});

void test('shared context excludes future messages, other threads and synthetic system content', () => {
    const foreign = message('bob', 4, 'Different thread');
    assert.ok(foreign.source);
    foreign.source = {...foreign.source, threadId: 'other'};
    const system: ConversationMessage = {...message('bob', 5, 'System content'), role: 'system'};
    const context = buildSlackSharedThreadContext(input([
        message('bob', 3, 'Visible request'), foreign, system,
        message('bob', 11, 'Queued future request'), message('sprout', 12, 'Future reply', 'assistant'),
    ]), false);
    assert.ok(context);
    assert.match(context, /Visible request/);
    assert.doesNotMatch(context, /Different thread|System content|Queued future|Future reply/);
});

void test('shared context respects UTF-8 and message count bounds and redacts recognized secrets', () => {
    const history = Array.from({length: 30}, (_, index) => message('bob', index + 1, `record-${index} ${'я'.repeat(3_000)}`));
    history.push(message('bob', 31, 'Authorization: Bearer fixture-sensitive-token'));
    const context = buildSlackSharedThreadContext(input(history, message('alice', 40, 'What changed?')), false);
    assert.ok(context);
    assert.ok(Buffer.byteLength(context) <= SHARED_THREAD_CONTEXT_MAX_BYTES);
    assert.ok(context.split('\n').filter((line) => line.startsWith('{')).length <= 12);
    assert.doesNotMatch(context, /record-0 |fixture-sensitive-token/);
    assert.match(context, /truncated/);
});
