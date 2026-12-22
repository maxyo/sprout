import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolveExpiresAt} from '../../../src/features/identity/auth/oauth-http.utils';

void test('resolveExpiresAt converts expires_in seconds into a future date', () => {
    const before = Date.now();
    const resolved = resolveExpiresAt({expires_in: 3600});
    const after = Date.now();

    assert.ok(resolved);
    assert.ok(resolved.getTime() >= before + 3_600_000);
    assert.ok(resolved.getTime() <= after + 3_600_000);
});

void test('resolveExpiresAt distinguishes epoch seconds from epoch milliseconds', () => {
    const epochSeconds = 1_750_000_000;
    const fromSeconds = resolveExpiresAt({expires: epochSeconds});
    assert.ok(fromSeconds);
    assert.equal(fromSeconds.getTime(), epochSeconds * 1000);

    const epochMillis = 1_750_000_000_000;
    const fromMillis = resolveExpiresAt({expires: epochMillis});
    assert.ok(fromMillis);
    assert.equal(fromMillis.getTime(), epochMillis);
});

void test('resolveExpiresAt returns null without expiry fields', () => {
    assert.equal(resolveExpiresAt({}), null);
    assert.equal(resolveExpiresAt({expires_in: 0}), null);
    assert.equal(resolveExpiresAt({expires_in: 'soon'}), null);
});
