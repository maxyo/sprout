import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TelegramApprovalGateway} from '../../../../src/features/channels/telegram/approvals/telegram-approval.gateway';
import {
    renderTelegramApprovalDetails,
    TELEGRAM_APPROVAL_DETAILS_MAX_MESSAGE_CHARS,
} from '../../../../src/features/channels/telegram/approvals/telegram-approval.renderer';
import type {TelegramClientService} from '../../../../src/features/channels/telegram/client/telegram-client.service';
import type {ChatContext, OutgoingMessage} from '../../../../src/features/channels/core/contracts/chat.types';
import {createAppConfig} from '../../../helpers/config.helper';
import {createChatContext} from '../../../helpers/chat-context.helper';

type RecordedPost = {ctx: ChatContext; msg: OutgoingMessage};
type RecordedUpdate = {channelId: string; messageId: string; msg: OutgoingMessage};

void test('TelegramApprovalGateway renders bounded escaped approval card with comment action', async () => {
    const {gateway, posts} = makeGateway();
    const body = '<tag>'.repeat(500);
    const decisionPromise = gateway.requestApproval({
        toolName: 'long_<tool>',
        args: {body},
        level: 'normal',
        context: createChatContext(),
    });
    await flushMicrotasks();

    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.msg.parseMode, 'HTML');
    assert.match(posts[0]?.msg.text ?? '', /<b>Действие:<\/b> <code>long_&lt;tool&gt;<\/code>/);
    assert.match(posts[0]?.msg.text ?? '', /<b>Уровень:<\/b> normal/);
    assert.match(posts[0]?.msg.text ?? '', /<b>Критично:<\/b> нет/);
    assert.match(posts[0]?.msg.text ?? '', /&lt;tag&gt;/);
    assert.equal((posts[0]?.msg.text ?? '').includes('<tag>'), false);
    assert.ok((posts[0]?.msg.text.length ?? 0) < 2200);
    assert.ok((posts[0]?.msg.text ?? '').includes('…'));
    assert.equal(posts[0]?.msg.inlineKeyboard?.flat().length, 4);
    assert.ok(posts[0]?.msg.inlineKeyboard?.flat().some((button) => button.kind === 'callback' && button.data.endsWith(':comment')));
    assert.ok(posts[0]?.msg.inlineKeyboard?.flat().some((button) => button.kind === 'callback' && button.data.endsWith(':details')));

    const approvalId = extractApprovalId(posts[0]?.msg);
    assert.equal(await gateway.resolveApproval(approvalId, 'denied', '42'), 'ok');
    assert.deepEqual(await decisionPromise, {action: 'denied'});
});

void test('TelegramApprovalGateway resolves approved approvals for matching actor', async () => {
    const {gateway, posts} = makeGateway();

    const decisionPromise = gateway.requestApproval({
        toolName: 'do_stuff',
        args: {mode: 'approve'},
        level: 'normal',
        context: createChatContext(),
    });
    await flushMicrotasks();

    const approvalId = extractApprovalId(posts[0]?.msg);
    assert.equal(await gateway.resolveApproval(approvalId, 'approved', '42'), 'ok');
    assert.deepEqual(await decisionPromise, {action: 'approved'});
});

void test('TelegramApprovalGateway accepts channel-prefixed requester ids and updates approved prompt', async () => {
    const {gateway, posts, updates} = makeGateway();

    const decisionPromise = gateway.requestApproval({
        toolName: 'delegate_run',
        args: {agent: 'developer'},
        level: 'critical',
        context: createChatContext({externalUserId: 'telegram:42', userId: 'telegram:42'}),
    });
    await flushMicrotasks();

    const approvalId = extractApprovalId(posts[0]?.msg);
    assert.equal(await gateway.resolveApproval(approvalId, 'approved', '42'), 'ok');
    assert.deepEqual(await decisionPromise, {action: 'approved'});
    await flushMicrotasks();

    assert.equal(updates.length, 1);
    assert.equal(updates[0]?.channelId, '100');
    assert.equal(updates[0]?.messageId, '1');
    assert.match(updates[0]?.msg.text ?? '', /✅ <b>Подтверждено<\/b>/);
    assert.match(updates[0]?.msg.text ?? '', /<code>delegate_run<\/code>/);
    assert.equal(updates[0]?.msg.parseMode, 'HTML');
    assert.equal(updates[0]?.msg.inlineKeyboard?.[0]?.[0]?.label, 'Подробнее');
});

void test('TelegramApprovalGateway resolves commented approvals with truncated rendered comment', async () => {
    const {gateway, posts, updates} = makeGateway();
    const comment = `<unsafe>${'Комментарий '.repeat(90)}`;

    const decisionPromise = gateway.requestApproval({
        toolName: 'do_stuff',
        args: {mode: 'comment'},
        level: 'normal',
        context: createChatContext(),
    });
    await flushMicrotasks();

    const approvalId = extractApprovalId(posts[0]?.msg);
    assert.equal(await gateway.resolveComment(approvalId, '42', comment), 'ok');
    const decision = await decisionPromise;
    assert.equal(decision.action, 'commented');
    assert.ok(decision.action === 'commented' && decision.comment.length <= 700);
    await flushMicrotasks();

    assert.match(updates[0]?.msg.text ?? '', /💬 <b>Комментарий отправлен<\/b>/);
    assert.match(updates[0]?.msg.text ?? '', /&lt;unsafe&gt;/);
    assert.equal((updates[0]?.msg.text ?? '').includes('<unsafe>'), false);
    assert.equal(updates[0]?.msg.inlineKeyboard?.[0]?.[0]?.label, 'Подробнее');
});

void test('TelegramApprovalGateway rejects approval by wrong actor and keeps request unresolved', async () => {
    const {gateway, posts, updates} = makeGateway({mcpApprovalTimeoutMs: 50});

    const decisionPromise = gateway.requestApproval({
        toolName: 'do_stuff',
        args: {mode: 'approve'},
        level: 'normal',
        context: createChatContext({externalUserId: '42'}),
    });
    await flushMicrotasks();

    const approvalId = extractApprovalId(posts[0]?.msg);
    assert.equal(await gateway.resolveApproval(approvalId, 'approved', '99'), 'wrong_user');
    await wait(70);
    const decision = await decisionPromise;
    assert.deepEqual(decision, {action: 'denied'});
    await flushMicrotasks();
    assert.match(updates[0]?.msg.text ?? '', /⏰ <b>Время ожидания истекло<\/b>/);
    assert.match(updates[0]?.msg.text ?? '', /Действие отклонено\./);
});

void test('TelegramApprovalGateway returns not_found for unknown approval id', async () => {
    const {gateway} = makeGateway();
    assert.equal(await gateway.resolveApproval('does-not-exist', 'denied', '42'), 'not_found');
});

void test('TelegramApprovalGateway keeps requester-only redacted details after completion', async () => {
    const {gateway, posts} = makeGateway();

    const decisionPromise = gateway.requestApproval({
        toolName: 'secret_tool',
        args: {token: 'plain-token', nested: {password: 'plain-password'}, note: 'client_secret=plain-secret'},
        level: 'critical',
        context: createChatContext({externalUserId: '42'}),
    });
    await flushMicrotasks();

    const approvalId = extractApprovalId(posts[0]?.msg);
    assert.equal(await gateway.resolveApproval(approvalId, 'approved', '42'), 'ok');
    assert.deepEqual(await decisionPromise, {action: 'approved'});

    assert.deepEqual(await gateway.getDetails(approvalId, '99'), {status: 'wrong_user'});
    const details = await gateway.getDetails(approvalId, '42');
    assert.equal(details.status, 'ok');
    assert.ok(details.status === 'ok' && details.message.text.includes('[redacted]'));
    assert.ok(details.status === 'ok' && !details.message.text.includes('plain-token'));
    assert.ok(details.status === 'ok' && !details.message.text.includes('plain-password'));
    assert.ok(details.status === 'ok' && !details.message.text.includes('plain-secret'));
});

void test('TelegramApprovalGateway lets the requester inspect redacted details before deciding', async () => {
    const {gateway, posts} = makeGateway();

    void gateway.requestApproval({
        toolName: 'secret_tool',
        args: {token: 'plain-token'},
        level: 'critical',
        context: createChatContext({externalUserId: '42'}),
    });
    await flushMicrotasks();

    const requestButtons = posts[0]?.msg.inlineKeyboard?.flat() ?? [];
    assert.ok(requestButtons.some((button) => button.kind === 'callback' && button.data.endsWith(':details')));

    const approvalId = extractApprovalId(posts[0]?.msg);
    const details = await gateway.getDetails(approvalId, '42');
    assert.equal(details.status, 'ok');
    assert.ok(details.status === 'ok' && details.message.text.includes('[redacted]'));
    assert.ok(details.status === 'ok' && !details.message.text.includes('plain-token'));
    assert.deepEqual(await gateway.getDetails(approvalId, '99'), {status: 'wrong_user'});
});

void test('renderTelegramApprovalDetails bounds message after HTML escaping', () => {
    const message = renderTelegramApprovalDetails('<>&'.repeat(2_000));

    assert.equal(message.parseMode, 'HTML');
    assert.ok(message.text.length <= TELEGRAM_APPROVAL_DETAILS_MAX_MESSAGE_CHARS);
    assert.ok(message.text.length <= 4_000);
    assert.match(message.text, /^<b>Детали approval<\/b>\n<pre>/);
    assert.match(message.text, /<\/pre>$/);
    assert.equal(message.text.includes('<>&'), false);
    assert.ok(message.text.includes('&lt;&gt;&amp;'));
    assert.ok(message.text.includes('…'));
});

function makeGateway(overrides: {mcpApprovalTimeoutMs?: number} = {}): {
    gateway: TelegramApprovalGateway;
    posts: RecordedPost[];
    updates: RecordedUpdate[];
} {
    const posts: RecordedPost[] = [];
    const updates: RecordedUpdate[] = [];
    const client = {
        async postReply(ctx: ChatContext, msg: OutgoingMessage) {
            posts.push({ctx, msg});
            return {messageId: String(posts.length)};
        },
        async updateMessage(channelId: string, messageId: string, msg: OutgoingMessage) {
            updates.push({channelId, messageId, msg});
        },
    } as unknown as TelegramClientService;
    return {
        gateway: new TelegramApprovalGateway(createAppConfig({mcpApprovalTimeoutMs: overrides.mcpApprovalTimeoutMs ?? 30_000}), client),
        posts,
        updates,
    };
}

function extractApprovalId(msg: OutgoingMessage | undefined): string {
    const keyboard = msg?.inlineKeyboard;
    assert.ok(keyboard);
    for (const row of keyboard) {
        for (const button of row) {
            if (button.kind === 'callback' && button.data.startsWith('approve:')) {
                const [, approvalId] = button.data.split(':');
                if (approvalId) return approvalId;
            }
        }
    }
    throw new Error('No approval callback found.');
}

async function flushMicrotasks(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
}

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
