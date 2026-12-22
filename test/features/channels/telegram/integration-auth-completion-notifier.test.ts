import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ChannelRegistryService} from '../../../../src/features/channels/core/channel-registry.service';
import type {
    ChannelAdapter,
    ChannelKind,
    ChatContext,
    OutgoingMessage,
} from '../../../../src/features/channels/core/contracts/chat.types';
import {IntegrationAuthCompletionNotifierService} from '../../../../src/features/channels/core/integration-auth-completion-notifier.service';
import type {UserIdentityService} from '../../../../src/features/identity/users/user-identity.service';
import type {AgentMetricsService} from '../../../../src/platform/metrics/agent-metrics.service';

type SentMessage = {
    ctx: ChatContext;
    msg: OutgoingMessage;
};

void test('integration OAuth completion notification prefers Telegram for Telegram users', async () => {
    const sent: SentMessage[] = [];
    const registry = new ChannelRegistryService(metrics());
    registry.register(adapter('slack', sent));
    registry.register(adapter('telegram', sent));
    const identities = {
        async listChannelsForUser() {
            return [
                {channel: 'slack', externalId: 'telegram:42', userId: 'telegram:42', createdAt: new Date()},
                {channel: 'telegram', externalId: '42', userId: 'telegram:42', createdAt: new Date()},
            ];
        },
    } as unknown as UserIdentityService;
    const notifier = new IntegrationAuthCompletionNotifierService(registry, identities);

    await notifier.onIntegrationAuthCompleted({userId: 'telegram:42', provider: 'gitlab'});

    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.ctx.channel, 'telegram');
    assert.equal(sent[0]?.ctx.channelId, '42');
    assert.equal(sent[0]?.ctx.externalUserId, '42');
    assert.match(sent[0]?.msg.text ?? '', /gitlab подключена/);
});

void test('integration OAuth completion notification falls back to Slack direct message for legacy Slack users', async () => {
    const sent: SentMessage[] = [];
    const registry = new ChannelRegistryService(metrics());
    registry.register(adapter('slack', sent));
    const identities = {
        async listChannelsForUser() {
            return [];
        },
    } as unknown as UserIdentityService;
    const notifier = new IntegrationAuthCompletionNotifierService(registry, identities);

    await notifier.onIntegrationAuthCompleted({userId: 'U123', provider: 'jira'});

    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.ctx.channel, 'slack');
    assert.equal(sent[0]?.ctx.channelId, 'U123');
    assert.equal(sent[0]?.ctx.externalUserId, 'U123');
    assert.match(sent[0]?.msg.text ?? '', /jira подключена/);
});

function adapter(kind: ChannelKind, sent: SentMessage[]): ChannelAdapter {
    return {
        kind,
        client: {
            async postReply(ctx: ChatContext, msg: OutgoingMessage) {
                sent.push({ctx, msg});
                return {messageId: `${kind}-1`};
            },
            async postPrivate(ctx: ChatContext, msg: OutgoingMessage) {
                sent.push({ctx, msg});
                return {messageId: `${kind}-private-1`};
            },
            async updateMessage() {},
            async resolveUserProfile() {
                return {};
            },
        },
        interaction: {
            async askChoice() {
                return null;
            },
            async askText() {
                return null;
            },
            async askForm() {
                return null;
            },
        },
        approval: {
            async requestApproval() {
                return {action: 'denied'};
            },
        },
    };
}

function metrics(): AgentMetricsService {
    return {recordChannelDelivery() {}} as unknown as AgentMetricsService;
}
