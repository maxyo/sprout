import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    TELEGRAM_ASK_CALLBACK_PREFIX,
    TELEGRAM_FORM_CALLBACK_PREFIX,
    TelegramInteractionGateway,
} from '../../../../src/features/channels/telegram/interaction/telegram-interaction.gateway';
import type {TelegramClientService} from '../../../../src/features/channels/telegram/client/telegram-client.service';
import type {ChatContext, OutgoingMessage} from '../../../../src/features/channels/core/contracts/chat.types';
import {createAppConfig} from '../../../helpers/config.helper';
import {createChatContext} from '../../../helpers/chat-context.helper';

type RecordedPost = {ctx: ChatContext; msg: OutgoingMessage};
type RecordedUpdate = {channelId: string; messageId: string; msg: OutgoingMessage};
const deadline = Symbol('deadline');

void test('TelegramInteractionGateway askChoice resolves via callback for correct actor', async () => {
    const {gateway, posts, updates} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});
    const longValue = `value:with:colon:${'x'.repeat(120)}`;

    const promise = gateway.askChoice({
        ctx,
        question: 'Pick',
        choices: [{label: 'Yes', value: longValue}, {label: 'No', value: 'n'}],
    });
    await flushMicrotasks();

    assert.equal(posts.length, 1);
    const data = extractCallbackData(posts[0].msg, `${TELEGRAM_ASK_CALLBACK_PREFIX}:`);
    assert.ok(data, 'expected callback data');
    assert.ok(data.length <= 64);
    assert.equal(data.includes(longValue), false);

    assert.equal(gateway.resolveChoiceCallback(data, createChatContext({externalUserId: '99', channelId: '100'})), 'wrong_user');
    assert.equal(gateway.resolveChoiceCallback(data, createChatContext({externalUserId: '42', channelId: '101'})), 'wrong_chat');
    assert.equal(gateway.resolveChoiceCallback(data, ctx), 'ok');
    const answer = await promise;
    assert.deepEqual(answer, {value: longValue, label: 'Yes'});
    await flushMicrotasks();
    assert.equal(updates[0]?.messageId, '1');
    assert.match(updates[0]?.msg.text ?? '', /Итог: Yes/);
    assert.deepEqual(updates[0]?.msg.inlineKeyboard, []);
});

void test('TelegramInteractionGateway askChoice renders readable multi-row buttons', async () => {
    const {gateway, posts} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    void gateway.askChoice({
        ctx,
        question: 'Pick one',
        choices: [
            {label: 'One', value: '1'},
            {label: 'Two', value: '2'},
            {label: 'Three', value: '3'},
            {label: 'Four', value: '4'},
            {label: 'Five', value: '5'},
        ],
    });
    await flushMicrotasks();

    assert.match(posts[0].msg.text, /Pick one/);
    assert.match(posts[0].msg.text, /Выберите один из вариантов/);
    assert.match(posts[0].msg.text, /\/cancel/);
    assert.deepEqual(posts[0].msg.inlineKeyboard?.map((row) => row.map((button) => button.label)), [
        ['One', 'Two'],
        ['Three', 'Four'],
        ['Five'],
    ]);
});

void test('TelegramInteractionGateway askText captures the next message from the same user', async () => {
    const {gateway, posts, updates} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    const promise = gateway.askText({ctx, question: 'What name?'});
    await flushMicrotasks();
    assert.equal(posts.length, 1);

    const pendingId = gateway.findActiveTextListener(ctx);
    assert.ok(pendingId, 'expected an active text listener');
    assert.equal(gateway.captureText(pendingId, 'Maxim', ctx), true);
    assert.deepEqual(await promise, {value: 'Maxim'});
    assert.equal(gateway.findActiveTextListener(ctx), null);
    await flushMicrotasks();
    assert.match(updates[0]?.msg.text ?? '', /Итог: Maxim/);
});

void test('TelegramInteractionGateway askText can be cancelled explicitly', async () => {
    const {gateway, posts, updates} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    const promise = gateway.askText({ctx, question: 'What name?'});
    await flushMicrotasks();

    assert.equal(await gateway.cancelActiveInteraction(ctx), true);
    assert.deepEqual(await promise, {cancelled: true});
    assert.equal(gateway.findActiveTextListener(ctx), null);
    assert.match(posts.at(-1)?.msg.text ?? '', /отмен/i);
    await flushMicrotasks();
    assert.match(updates[0]?.msg.text ?? '', /Запрос отменён/);
});

void test('TelegramInteractionGateway askText replaces an older pending prompt with a controlled null result', async () => {
    const {gateway, posts} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    const first = gateway.askText({ctx, question: 'First?'});
    await flushMicrotasks();
    const firstId = gateway.findActiveTextListener(ctx);
    assert.ok(firstId, 'expected the first text listener');

    const second = gateway.askText({ctx, question: 'Second?'});
    await flushMicrotasks();
    const secondId = gateway.findActiveTextListener(ctx);
    assert.ok(secondId, 'expected the second text listener');
    assert.notEqual(secondId, firstId);
    assert.equal(posts.length, 2);
    assert.equal(await awaitWithDeadline(first, 20), null);

    assert.equal(gateway.findActiveTextListener(ctx), secondId);
    assert.equal(gateway.captureText(secondId, 'new answer', ctx), true);
    assert.deepEqual(await second, {value: 'new answer'});
});

void test('TelegramInteractionGateway askText stale timeout does not delete the replacement listener', async () => {
    const {gateway} = makeGateway({timeoutMs: 100});
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    const first = gateway.askText({ctx, question: 'First?'});
    await flushMicrotasks();
    const firstId = gateway.findActiveTextListener(ctx);
    assert.ok(firstId, 'expected the first text listener');

    await delay(60);
    const second = gateway.askText({ctx, question: 'Second?'});
    await flushMicrotasks();
    const secondId = gateway.findActiveTextListener(ctx);
    assert.ok(secondId, 'expected the second text listener');
    assert.notEqual(secondId, firstId);
    assert.equal(await first, null);

    await delay(60);
    assert.equal(gateway.findActiveTextListener(ctx), secondId);
    assert.equal(gateway.captureText(secondId, 'still active', ctx), true);
    assert.deepEqual(await second, {value: 'still active'});
});

void test('TelegramInteractionGateway askForm posts title + first field prompt', async () => {
    const {gateway, posts} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    void gateway.askForm({
        ctx,
        title: 'Profile',
        fields: [
            {id: 'name', type: 'text', label: 'Name', required: true},
            {id: 'role', type: 'select', label: 'Role', options: [{label: 'Eng', value: 'eng'}]},
        ],
    });
    await flushMicrotasks();
    assert.equal(posts.length, 2);
    assert.match(posts[0].msg.text, /Profile/);
    assert.match(posts[1].msg.text, /Name/);
});

void test('TelegramInteractionGateway askForm renders full field prompt when label is compact', async () => {
    const {gateway, posts} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});
    const prompt = 'What consent, retention, and deletion requirements apply to agent memory for the enterprise workspace?';

    void gateway.askForm({
        ctx,
        title: 'Discovery clarification',
        fields: [
            {id: 'memory', type: 'text', label: 'What consent, retention, and deletion requirements apply to agent memory for th', prompt, required: true},
        ],
    });
    await flushMicrotasks();

    assert.match(posts[1].msg.text, new RegExp(escapeRegExp(prompt)));
    assert.doesNotMatch(posts[1].msg.text, /agent memory for th\nОбязательное поле/);
});

void test('TelegramInteractionGateway askForm captures sequential text answers', async () => {
    const {gateway, posts, updates} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    const promise = gateway.askForm({
        ctx,
        title: 'Profile',
        fields: [
            {id: 'name', type: 'text', label: 'Name', required: true},
            {id: 'role', type: 'select', label: 'Role', options: [{label: 'Eng', value: 'eng'}]},
        ],
    });
    await flushMicrotasks();

    const pendingId = gateway.findActiveFormListener(ctx);
    assert.ok(pendingId, 'expected an active form listener');
    assert.equal(await gateway.captureFormAnswer(pendingId, 'Maxim', ctx), true);
    assert.equal(posts.length, 3);
    assert.match(posts[2].msg.text, /Role/);
    assert.equal(await gateway.captureFormAnswer(pendingId, 'eng', ctx), true);
    assert.deepEqual(await promise, {name: 'Maxim', role: 'eng'});
    assert.equal(gateway.findActiveFormListener(ctx), null);
    await flushMicrotasks();
    assert.equal(updates.filter((update) => update.msg.text.includes('Итог:')).length, 1);
    assert.match(updates.at(-1)?.msg.text ?? '', /Итог: name: Maxim; role: eng/);
    assert.deepEqual(updates.at(-1)?.msg.inlineKeyboard, []);
});

void test('TelegramInteractionGateway askForm replaces an older pending form with a controlled null result', async () => {
    const {gateway} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    const first = gateway.askForm({
        ctx,
        title: 'First',
        fields: [{id: 'name', type: 'text', label: 'Name'}],
    });
    await flushMicrotasks();
    const firstId = gateway.findActiveFormListener(ctx);
    assert.ok(firstId, 'expected the first form listener');

    const second = gateway.askForm({
        ctx,
        title: 'Second',
        fields: [{id: 'role', type: 'text', label: 'Role'}],
    });
    await flushMicrotasks();
    const secondId = gateway.findActiveFormListener(ctx);
    assert.ok(secondId, 'expected the second form listener');
    assert.notEqual(secondId, firstId);
    assert.equal(await awaitWithDeadline(first, 20), null);

    assert.equal(await gateway.captureFormAnswer(secondId, 'eng', ctx), true);
    assert.deepEqual(await second, {role: 'eng'});
});

void test('TelegramInteractionGateway askForm select resolves via compact callback', async () => {
    const {gateway, posts} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});
    const longValue = `role:with:colon:${'x'.repeat(120)}`;

    const promise = gateway.askForm({
        ctx,
        title: 'Profile',
        fields: [
            {id: 'role', type: 'select', label: 'Role', options: [{label: 'Eng', value: longValue}]},
        ],
    });
    await flushMicrotasks();

    assert.equal(posts.length, 2);
    const data = extractCallbackData(posts[1].msg, `${TELEGRAM_FORM_CALLBACK_PREFIX}:`);
    assert.ok(data, 'expected form callback data');
    assert.ok(data.length <= 64);
    assert.equal(data.includes(longValue), false);
    assert.equal(await gateway.captureFormCallback(data, createChatContext({externalUserId: '99', channelId: '100'})), 'wrong_user');
    assert.equal(await gateway.captureFormCallback(data, ctx), 'ok');
    assert.deepEqual(await promise, {role: longValue});
});

void test('TelegramInteractionGateway askForm select with custom enabled accepts buttons without extra custom step', async () => {
    const {gateway, posts} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    const promise = gateway.askForm({
        ctx,
        title: 'Clarification',
        fields: [
            {
                id: 'provider',
                type: 'select',
                label: 'Provider',
                required: true,
                allowCustom: true,
                options: [{label: 'Stripe', value: 'stripe'}],
            },
        ],
    });
    await flushMicrotasks();

    const data = extractCallbackData(posts[1].msg, `${TELEGRAM_FORM_CALLBACK_PREFIX}:`);
    assert.ok(data, 'expected form callback data');
    assert.equal(await gateway.captureFormCallback(data, ctx), 'ok');
    assert.deepEqual(await promise, {provider: 'stripe'});
    assert.equal(posts.length, 2);
});

void test('TelegramInteractionGateway askForm select with custom enabled accepts typed custom answer', async () => {
    const {gateway} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    const promise = gateway.askForm({
        ctx,
        title: 'Clarification',
        fields: [
            {
                id: 'provider',
                type: 'select',
                label: 'Provider',
                required: true,
                allowCustom: true,
                options: [{label: 'Stripe', value: 'stripe'}],
            },
        ],
    });
    await flushMicrotasks();

    const pendingId = gateway.findActiveFormListener(ctx);
    assert.ok(pendingId, 'expected an active form listener');
    assert.equal(await gateway.captureFormAnswer(pendingId, 'Use Braintree', ctx), true);
    assert.deepEqual(await promise, {provider: 'Use Braintree'});
});

void test('TelegramInteractionGateway askForm writes one final summary and only clears earlier keyboards', async () => {
    const {gateway, posts, updates} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    const promise = gateway.askForm({
        ctx,
        title: 'Clarification',
        fields: [
            {id: 'provider', type: 'select', label: 'Provider', options: [{label: 'Stripe', value: 'stripe'}]},
            {id: 'rollout', type: 'text', label: 'Rollout', required: true},
        ],
    });
    await flushMicrotasks();

    const data = extractCallbackData(posts[1].msg, `${TELEGRAM_FORM_CALLBACK_PREFIX}:`);
    assert.ok(data, 'expected form callback data');
    assert.equal(await gateway.captureFormCallback(data, ctx), 'ok');
    await flushMicrotasks();
    assert.equal(posts.length, 3);

    const pendingId = gateway.findActiveFormListener(ctx);
    assert.ok(pendingId, 'expected an active form listener');
    assert.equal(await gateway.captureFormAnswer(pendingId, 'Canary', ctx), true);
    assert.deepEqual(await promise, {provider: 'stripe', rollout: 'Canary'});
    await flushMicrotasks();

    const summaryUpdates = updates.filter((update) => update.msg.text.includes('Итог:'));
    assert.equal(summaryUpdates.length, 1);
    assert.equal(summaryUpdates[0]?.messageId, '3');
    assert.equal(updates.some((update) => update.messageId === '2' && update.msg.inlineKeyboard?.length === 0), true);
});

void test('TelegramInteractionGateway keeps select field buttons attached to compact question messages', async () => {
    const {gateway, posts} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});
    const longDescription = 'Context '.repeat(900);
    const longLabel = `Choose deployment mode ${'x'.repeat(1500)}`;

    void gateway.askForm({
        ctx,
        title: 'Clarification',
        description: longDescription,
        fields: [
            {id: 'mode', type: 'select', label: longLabel, options: [{label: 'Canary', value: 'canary'}]},
        ],
    });
    await flushMicrotasks();

    assert.equal(posts.length, 2);
    assert.ok(posts[0].msg.text.length > 4000);
    assert.ok((posts[1].msg.text ?? '').length < 4000);
    assert.doesNotMatch(posts[1].msg.text, /Context Context Context/);
    assert.equal(posts[1].msg.inlineKeyboard?.[0]?.[0]?.label, 'Canary');
});

void test('TelegramInteractionGateway askForm validates fields and retries without advancing', async () => {
    const {gateway, posts} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    const promise = gateway.askForm({
        ctx,
        title: 'Profile',
        description: 'Fill profile',
        fields: [
            {id: 'name', type: 'text', label: 'Name', required: true},
            {id: 'email', type: 'email', label: 'Email', required: true},
            {id: 'start', type: 'date', label: 'Start date', required: true},
            {id: 'role', type: 'select', label: 'Role', required: true, options: [{label: 'Engineer', value: 'eng'}]},
            {
                id: 'skills',
                type: 'multiselect',
                label: 'Skills',
                required: true,
                options: [{label: 'TypeScript', value: 'ts'}, {label: 'Testing', value: 'test'}],
            },
        ],
    });
    await flushMicrotasks();

    const pendingId = gateway.findActiveFormListener(ctx);
    assert.ok(pendingId, 'expected an active form listener');
    assert.equal(await gateway.captureFormAnswer(pendingId, '', ctx), true);
    assert.match(posts.at(-2)?.msg.text ?? '', /Поле обязательно/);
    assert.match(posts.at(-1)?.msg.text ?? '', /Name/);
    assert.equal(await gateway.captureFormAnswer(pendingId, 'Maxim', ctx), true);
    assert.match(posts.at(-1)?.msg.text ?? '', /Email/);
    assert.equal(await gateway.captureFormAnswer(pendingId, 'not-email', ctx), true);
    assert.match(posts.at(-2)?.msg.text ?? '', /Некорректный email/);
    assert.match(posts.at(-1)?.msg.text ?? '', /Email/);
    assert.equal(await gateway.captureFormAnswer(pendingId, 'maxim@example.com', ctx), true);
    assert.equal(await gateway.captureFormAnswer(pendingId, '2026-02-31', ctx), true);
    assert.match(posts.at(-2)?.msg.text ?? '', /Некорректная дата/);
    assert.match(posts.at(-1)?.msg.text ?? '', /Start date/);
    assert.equal(await gateway.captureFormAnswer(pendingId, '2026-02-28', ctx), true);
    assert.equal(await gateway.captureFormAnswer(pendingId, 'Engineer', ctx), true);
    assert.equal(await gateway.captureFormAnswer(pendingId, 'TypeScript, bad', ctx), true);
    assert.match(posts.at(-2)?.msg.text ?? '', /Некорректные варианты: bad/);
    assert.match(posts.at(-1)?.msg.text ?? '', /Skills/);
    assert.equal(await gateway.captureFormAnswer(pendingId, 'TypeScript, Testing', ctx), true);

    assert.deepEqual(await promise, {
        name: 'Maxim',
        email: 'maxim@example.com',
        start: '2026-02-28',
        role: 'eng',
        skills: ['ts', 'test'],
    });
});

void test('TelegramInteractionGateway askForm allows optional skip and preserves timeout compatibility', async () => {
    const {gateway} = makeGateway();
    const ctx = createChatContext({externalUserId: '42', channelId: '100'});

    const skipped = gateway.askForm({
        ctx,
        title: 'Optional',
        fields: [{id: 'note', type: 'text', label: 'Note'}],
    });
    await flushMicrotasks();
    const skippedId = gateway.findActiveFormListener(ctx);
    assert.ok(skippedId, 'expected an active form listener');
    assert.equal(await gateway.captureFormAnswer(skippedId, '/skip', ctx), true);
    assert.deepEqual(await skipped, {note: null});

    const timeoutGateway = makeGateway({timeoutMs: 20});
    const timedOut = timeoutGateway.gateway.askForm({
        ctx,
        title: 'Timeout',
        fields: [{id: 'name', type: 'text', label: 'Name'}],
    });
    await flushMicrotasks();
    await delay(30);
    assert.equal(await timedOut, null);
    assert.equal(timeoutGateway.gateway.findActiveFormListener(ctx), null);
    await flushMicrotasks();
    assert.match(timeoutGateway.updates.at(-1)?.msg.text ?? '', /Время ожидания истекло/);
});

function makeGateway(options: {timeoutMs?: number} = {}): {
    gateway: TelegramInteractionGateway;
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
    const gateway = new TelegramInteractionGateway(createAppConfig({mcpInteractionTimeoutMs: options.timeoutMs ?? 30_000}), client);
    return {gateway, posts, updates};
}

function extractCallbackData(msg: OutgoingMessage, prefix: string): string | null {
    const keyboard = msg.inlineKeyboard;
    if (!keyboard) return null;
    for (const row of keyboard) {
        for (const btn of row) {
            if (btn.kind === 'callback' && btn.data.startsWith(prefix)) return btn.data;
        }
    }
    return null;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function flushMicrotasks(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
}

async function delay(ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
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
