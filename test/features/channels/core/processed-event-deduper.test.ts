import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ProcessedEventDeduper} from '../../../../src/features/channels/core/conversation/processed-event-deduper';

void test('ProcessedEventDeduper suppresses repeated event ids within ttl', () => {
    let now = 1000;
    const deduper = new ProcessedEventDeduper({ttlMs: 100, now: () => now});

    assert.equal(deduper.isDuplicate(null), false);
    assert.equal(deduper.isDuplicate('E1'), false);
    now = 1050;
    assert.equal(deduper.isDuplicate('E1'), true);
    now = 1149;
    assert.equal(deduper.isDuplicate('E1'), true);
    now = 1250;
    assert.equal(deduper.isDuplicate('E1'), false);
});

void test('ProcessedEventDeduper evicts old ids by max size', () => {
    let now = 1000;
    const deduper = new ProcessedEventDeduper({maxSize: 2, ttlMs: 1000, now: () => now});

    assert.equal(deduper.isDuplicate('E1'), false);
    now += 1;
    assert.equal(deduper.isDuplicate('E2'), false);
    now += 1;
    assert.equal(deduper.isDuplicate('E3'), false);
    now += 1;
    assert.equal(deduper.isDuplicate('E1'), false);
    assert.equal(deduper.isDuplicate('E2'), false);
    assert.equal(deduper.isDuplicate('E3'), false);
});
