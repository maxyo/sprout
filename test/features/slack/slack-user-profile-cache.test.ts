import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SlackUserProfileCache} from '../../../src/features/slack/client/slack-user-profile-cache';

void test('Slack user profile cache is single-flight and refreshes after bounded freshness', async () => {
    let now = 1_000;
    let calls = 0;
    const pending: Array<(value: string) => void> = [];
    const cache = new SlackUserProfileCache<string>(() => {
        calls += 1;
        return new Promise((resolve) => pending.push(resolve));
    }, {freshnessMs: 100, now: () => now});

    const first = cache.resolve('U1');
    const concurrent = cache.resolve('U1');
    assert.equal(calls, 1);
    pending.shift()?.('first');
    assert.equal(await first, 'first');
    assert.equal(await concurrent, 'first');

    now = 1_099;
    assert.equal(await cache.resolve('U1'), 'first');
    assert.equal(calls, 1);

    now = 1_100;
    const refreshed = cache.resolve('U1');
    assert.equal(calls, 2);
    pending.shift()?.('second');
    assert.equal(await refreshed, 'second');
});

void test('Slack user profile cache bounds transient failure freshness and storage', async () => {
    let now = 1_000;
    const calls: string[] = [];
    const cache = new SlackUserProfileCache<string>(async (userId) => {
        calls.push(userId);
        if (userId === 'bad') throw new Error('temporary');
        return userId;
    }, {
        freshnessMs: 1_000,
        failureFreshnessMs: 25,
        maxSize: 2,
        now: () => now,
    });

    await assert.rejects(cache.resolve('bad'), /temporary/u);
    await assert.rejects(cache.resolve('bad'), /temporary/u);
    assert.deepEqual(calls, ['bad']);
    now += 25;
    await assert.rejects(cache.resolve('bad'), /temporary/u);
    assert.deepEqual(calls, ['bad', 'bad']);

    assert.equal(await cache.resolve('U1'), 'U1');
    assert.equal(await cache.resolve('U2'), 'U2');
    assert.equal(await cache.resolve('bad').catch(() => 'failed'), 'failed');
    assert.deepEqual(calls, ['bad', 'bad', 'U1', 'U2', 'bad']);
});
