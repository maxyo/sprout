import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ChannelRegistryService} from '../../../../src/features/channels/core/channel-registry.service';
import type {ChannelAdapter} from '../../../../src/features/channels/core/contracts/chat.types';
import type {AgentMetricsService} from '../../../../src/platform/metrics/agent-metrics.service';

void test('ChannelRegistryService registers and resolves adapters by kind', () => {
    const registry = new ChannelRegistryService(metrics());
    assert.equal(registry.has('slack'), false);
    assert.equal(registry.tryGet('slack'), null);

    const slackAdapter = makeAdapter('slack');
    registry.register(slackAdapter);
    assert.equal(registry.has('slack'), true);
    assert.equal(registry.get('slack').kind, slackAdapter.kind);
    assert.equal(registry.get('slack').interaction, slackAdapter.interaction);
    assert.equal(registry.get('slack').approval, slackAdapter.approval);
    assert.equal(registry.list().length, 1);

    const telegramAdapter = makeAdapter('telegram');
    registry.register(telegramAdapter);
    assert.equal(registry.has('telegram'), true);
    assert.equal(registry.list().length, 2);
});

void test('ChannelRegistryService.get throws when adapter is missing', () => {
    const registry = new ChannelRegistryService(metrics());
    assert.throws(() => registry.get('slack'), /No channel adapter/);
});

void test('ChannelRegistryService replaces an existing adapter when registered twice', () => {
    const registry = new ChannelRegistryService(metrics());
    const first = makeAdapter('slack');
    const second = makeAdapter('slack');
    registry.register(first);
    registry.register(second);
    assert.equal(registry.get('slack').interaction, second.interaction);
    assert.equal(registry.get('slack').approval, second.approval);
    assert.equal(registry.list().length, 1);
});

function makeAdapter(kind: 'slack' | 'telegram'): ChannelAdapter {
    const stub = {} as never;
    return {
        kind,
        client: stub,
        interaction: stub,
        approval: stub,
    };
}

function metrics(): AgentMetricsService {
    return {recordChannelDelivery() {}} as unknown as AgentMetricsService;
}
