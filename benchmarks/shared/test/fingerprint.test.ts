import assert from 'node:assert/strict';
import test from 'node:test';
import {
    assertFingerprintMatch,
    canonicalJson,
    fingerprintOf,
    sha256Hex,
} from '../src/fingerprint';
import {addTokenUsage, emptyTokenTotals, mergeTokenTotals} from '../src/tokens';

test('canonicalJson sorts keys recursively', () => {
    assert.equal(
        canonicalJson({b: 1, a: {d: 2, c: [{f: 1, e: 2}]}}),
        '{"a":{"c":[{"e":2,"f":1}],"d":2},"b":1}',
    );
});

test('canonicalJson drops undefined properties', () => {
    assert.equal(canonicalJson({a: 1, b: undefined}), '{"a":1}');
    assert.equal(fingerprintOf({a: 1}), fingerprintOf({a: 1, b: undefined}));
});

test('fingerprintOf is order-independent and content-sensitive', () => {
    assert.equal(fingerprintOf({x: 1, y: 2}), fingerprintOf({y: 2, x: 1}));
    assert.notEqual(fingerprintOf({x: 1}), fingerprintOf({x: 2}));
    assert.match(fingerprintOf({x: 1}), /^[a-f0-9]{64}$/u);
});

test('sha256Hex matches a known digest', () => {
    assert.equal(
        sha256Hex(''),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
});

test('assertFingerprintMatch names the subject on mismatch', () => {
    assert.doesNotThrow(() => {
        assertFingerprintMatch('a', 'a', 'run manifest');
    });
    assert.throws(
        () => {
            assertFingerprintMatch('a', 'b', 'run manifest');
        },
        /run manifest fingerprint mismatch/u,
    );
});

test('token totals accumulate and flag incomplete reports', () => {
    const totals = emptyTokenTotals();
    addTokenUsage(totals, {inputTokens: 10, cachedInputTokens: 2, outputTokens: 3});
    addTokenUsage(totals, {inputTokens: 1, cachedInputTokens: null, outputTokens: 3});
    addTokenUsage(totals, null);
    assert.deepEqual(totals, {
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 3,
        incompleteReports: 2,
    });
    const target = emptyTokenTotals();
    mergeTokenTotals(target, totals);
    assert.deepEqual(target, totals);
});
