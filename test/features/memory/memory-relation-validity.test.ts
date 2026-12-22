import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isLiveMemoryRelationAssertion} from '../../../src/features/memory/memory-relation-validity';
import type {MemoryStoreEdge} from '../../../src/features/memory/memory-store.types';

const NOW = Date.parse('2026-08-29T12:00:00.000Z');

function edge(payload: Readonly<Record<string, unknown>> = {}): MemoryStoreEdge {
    return {
        id: 'edge-1',
        kind: 'relatesTo',
        fromKind: 'Note',
        fromId: 'from',
        toKind: 'Note',
        toId: 'to',
        meta: {},
        ...payload,
    };
}

void test('relation assertion validity treats only active world-time windows as live', () => {
    assert.equal(isLiveMemoryRelationAssertion(edge(), NOW), true);
    assert.equal(isLiveMemoryRelationAssertion(edge({status: 'asserted'}), NOW), true);
    assert.equal(isLiveMemoryRelationAssertion(edge({status: 'disputed'}), NOW), true);
    assert.equal(isLiveMemoryRelationAssertion(edge({status: 'retracted'}), NOW), false);
    assert.equal(isLiveMemoryRelationAssertion(edge({status: 'superseded'}), NOW), false);
    assert.equal(isLiveMemoryRelationAssertion(edge({
        validFrom: '2026-08-29T12:00:00.001Z',
    }), NOW), false);
    assert.equal(isLiveMemoryRelationAssertion(edge({
        validUntil: '2026-08-29T12:00:00.000Z',
    }), NOW), false);
    assert.equal(isLiveMemoryRelationAssertion(edge({validFrom: 'not-an-instant'}), NOW), false);
    assert.equal(isLiveMemoryRelationAssertion(edge({validUntil: 42}), NOW), false);
    assert.equal(isLiveMemoryRelationAssertion(edge({
        validFrom: '2026-08-29T11:59:59.000Z',
        validUntil: '2026-08-29T12:00:00.001Z',
    }), NOW), true);
});
