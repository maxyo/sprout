import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SlackChannelClientAdapter} from '../../../src/features/channels/slack/slack-channel-client.adapter';
import {SlackInteractionGatewayAdapter} from '../../../src/features/channels/slack/slack-interaction.adapter';
import type {ChatContext} from '../../../src/features/channels/core/contracts/chat.types';

void test('SlackChannelClientAdapter does not fall back to DM when channel ephemeral fails', async () => {
    const calls: string[] = [];
    const adapter = new SlackChannelClientAdapter({
        async postEphemeral() {
            calls.push('ephemeral');
            throw new Error('ephemeral failed');
        },
        async postReplyAndGetTs() {
            calls.push('dm');
            return 'dm-ts';
        },
    } as never);

    await assert.rejects(
        () => adapter.postPrivate(ctx({isDirectMessage: false}), {text: 'private'}),
        /ephemeral failed/,
    );
    assert.deepEqual(calls, ['ephemeral']);
});

void test('SlackChannelClientAdapter posts directly for direct-message private contexts', async () => {
    const calls: Array<{channelId: string; text: string}> = [];
    const adapter = new SlackChannelClientAdapter({
        async postReplyAndGetTs(channelId: string, text: string) {
            calls.push({channelId, text});
            return 'dm-ts';
        },
    } as never);

    const result = await adapter.postPrivate(ctx({isDirectMessage: true}), {text: 'private'});

    assert.deepEqual(result, {messageId: 'dm-ts'});
    assert.deepEqual(calls, [{channelId: 'U123', text: 'private'}]);
});

void test('SlackChannelClientAdapter sends trace files only through private delivery', async () => {
    const calls: unknown[] = [];
    const adapter = new SlackChannelClientAdapter({
        async postPrivateFile(userId: string, file: unknown) {
            calls.push({userId, file});
        },
    } as never);

    await adapter.postPrivateFile(ctx({isDirectMessage: false}), {
        path: '/tmp/trace.zip',
        filename: 'trace.zip',
        contentType: 'application/zip',
        title: 'Trace',
    });

    assert.deepEqual(calls, [{
        userId: 'U123',
        file: {
            path: '/tmp/trace.zip',
            filename: 'trace.zip',
            contentType: 'application/zip',
            title: 'Trace',
        },
    }]);
});

void test('SlackInteractionGatewayAdapter routes select form fields to Slack askForm', async () => {
    const calls: unknown[] = [];
    const adapter = new SlackInteractionGatewayAdapter({
        async askForm(params: unknown) {
            calls.push(params);
            return {priority: 'high'};
        },
    } as never);

    const result = await adapter.askForm({
        ctx: ctx({}),
        title: 'Clarification',
        description: 'Task: https://jira.example.com/browse/PAY-42',
        fields: [
            {id: 'priority', type: 'select', label: 'Priority', options: [{label: 'High', value: 'high'}]},
        ],
    });

    assert.deepEqual(result, {priority: 'high'});
    assert.deepEqual(calls, [{
        channelId: 'C123',
        threadTs: '171.000',
        requesterId: 'U123',
        title: 'Clarification',
        description: 'Task: https://jira.example.com/browse/PAY-42',
        fields: [
            {id: 'priority', label: 'Priority', type: 'select', required: undefined, options: [{label: 'High', value: 'high'}]},
        ],
    }]);
});

void test('SlackInteractionGatewayAdapter expands custom select fields for Slack modals', async () => {
    const calls: unknown[] = [];
    const adapter = new SlackInteractionGatewayAdapter({
        async askForm(params: unknown) {
            calls.push(params);
            return {provider: 'stripe'};
        },
    } as never);

    await adapter.askForm({
        ctx: ctx({}),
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

    assert.deepEqual((calls[0] as {fields: unknown[]}).fields, [
        {id: 'provider', label: 'Provider', type: 'select', required: false, options: [{label: 'Stripe', value: 'stripe'}]},
        {id: 'provider_custom', label: 'Custom answer for: Provider', type: 'text', required: false},
    ]);
});

void test('SlackInteractionGatewayAdapter collapses adjacent custom select answers to the canonical field id', async () => {
    const adapter = new SlackInteractionGatewayAdapter({
        async askForm() {
            return {provider: null, provider_custom: 'Use Braintree'};
        },
    } as never);

    const result = await adapter.askForm({
        ctx: ctx({}),
        title: 'Clarification',
        fields: [
            {
                id: 'provider',
                type: 'select',
                label: 'Provider',
                allowCustom: true,
                options: [{label: 'Stripe', value: 'stripe'}],
            },
        ],
    });

    assert.deepEqual(result, {provider: 'Use Braintree'});
});

function ctx(overrides: Partial<ChatContext>): ChatContext {
    return {
        channel: 'slack',
        channelId: 'C123',
        threadId: '171.000',
        externalUserId: 'U123',
        userId: 'U123',
        tenantId: 'T1',
        isDirectMessage: false,
        ...overrides,
    };
}
