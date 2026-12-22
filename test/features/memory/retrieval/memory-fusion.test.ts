import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    DEFAULT_MEMORY_FUSION_K,
    fuseMemoryCandidates,
    memoryFusionKey,
} from '../../../../src/features/memory/retrieval/memory-fusion';

const K = DEFAULT_MEMORY_FUSION_K;

void test('a candidate found by two sources outranks one found by a single source', () => {
    const fused = fuseMemoryCandidates([
        {name: 'Note:strict', weight: 1, ranked: [{entity: 'Note', id: 'a'}, {entity: 'Note', id: 'b'}]},
        {name: 'Note:loose', weight: 1, ranked: [{entity: 'Note', id: 'b'}]},
    ], {k: K, poolMax: 100});

    assert.deepEqual(fused.map((entry) => entry.id), ['b', 'a']);
    assert.deepEqual(fused[0].sources, ['Note:loose', 'Note:strict']);
    assert.ok(Math.abs(fused[0].score - (1 / (K + 2) + 1 / (K + 1))) < 1e-12);
});

void test('score is the weighted reciprocal-rank sum, so a lower-weight pass counts for less', () => {
    const fused = fuseMemoryCandidates([
        {name: 'strict', weight: 1, ranked: [{entity: 'Note', id: 'a'}]},
        {name: 'loose', weight: 0.4, ranked: [{entity: 'Note', id: 'b'}]},
    ], {k: K, poolMax: 100});

    assert.deepEqual(fused.map((entry) => entry.id), ['a', 'b']);
    assert.ok(Math.abs(fused[0].score - 1 / (K + 1)) < 1e-12);
    assert.ok(Math.abs(fused[1].score - 0.4 / (K + 1)) < 1e-12);
});

void test('a zero-weight source contributes nothing at all', () => {
    const fused = fuseMemoryCandidates([
        {name: 'off', weight: 0, ranked: [{entity: 'Note', id: 'a'}]},
    ], {k: K, poolMax: 100});
    assert.deepEqual(fused, []);
});

void test('ties break on entity then id, not on the order kinds happened to be queried', () => {
    const forwards = fuseMemoryCandidates([
        {name: 'Note', weight: 1, ranked: [{entity: 'Note', id: 'b'}]},
        {name: 'Ticket', weight: 1, ranked: [{entity: 'Ticket', id: 'a'}]},
    ], {k: K, poolMax: 100});
    const backwards = fuseMemoryCandidates([
        {name: 'Ticket', weight: 1, ranked: [{entity: 'Ticket', id: 'a'}]},
        {name: 'Note', weight: 1, ranked: [{entity: 'Note', id: 'b'}]},
    ], {k: K, poolMax: 100});

    assert.deepEqual(forwards.map(memoryFusionKey), backwards.map(memoryFusionKey));
    assert.deepEqual(forwards.map((entry) => entry.entity), ['Note', 'Ticket']);
});

void test('bm25 magnitudes never reach fusion, so a kind with a small index cannot dominate', () => {
    // Both sources rank their own single hit first. Only the ordering survives,
    // which is the point: the scores came from different FTS5 corpora.
    const fused = fuseMemoryCandidates([
        {name: 'Note', weight: 1, ranked: [{entity: 'Note', id: 'a'}]},
        {name: 'Ticket', weight: 1, ranked: [{entity: 'Ticket', id: 'z'}]},
    ], {k: K, poolMax: 100});
    assert.equal(fused[0].score, fused[1].score);
});

void test('the pool is capped after ranking, keeping the head', () => {
    const ranked = Array.from({length: 50}, (_, index) => ({
        entity: 'Note',
        id: `n${String(index).padStart(2, '0')}`,
    }));
    const fused = fuseMemoryCandidates([{name: 'Note', weight: 1, ranked}], {k: K, poolMax: 5});
    assert.equal(fused.length, 5);
    assert.deepEqual(fused.map((entry) => entry.id), ['n00', 'n01', 'n02', 'n03', 'n04']);
});
