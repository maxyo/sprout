import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {MemoryStoreNode} from '../../../../src/features/memory/memory-store.types';
import {
    compareMemoryRankingOrder,
    DEFAULT_MEMORY_PROJECTION_MAX_IMPORTANCE,
    DEFAULT_MEMORY_RANKING_WEIGHTS,
    memoryImportanceSignal,
    MEMORY_RANKING_SIGNALS,
    parseMemoryRankingWeights,
    scoreMemoryCandidate,
} from '../../../../src/features/memory/retrieval/memory-ranking';

const WEIGHTS = DEFAULT_MEMORY_RANKING_WEIGHTS;

void test('every declared signal has a default weight', () => {
    assert.deepEqual(Object.keys(WEIGHTS).sort(), [...MEMORY_RANKING_SIGNALS].sort());
});

void test('an absent signal is not scored as zero', () => {
    const withWeakVector = scoreMemoryCandidate({relevance: 1, similarity: 0}, WEIGHTS);
    const relevanceOnly = scoreMemoryCandidate({relevance: 1}, WEIGHTS);
    assert.equal(relevanceOnly, 1);
    assert.ok(relevanceOnly > withWeakVector);
});

void test('the score is the weighted mean over present signals', () => {
    const score = scoreMemoryCandidate({relevance: 1, importance: 0.5}, WEIGHTS);
    const expected = (WEIGHTS.relevance + WEIGHTS.importance * 0.5)
        / (WEIGHTS.relevance + WEIGHTS.importance);
    assert.ok(Math.abs(score - expected) < 1e-12);
});

void test('signals are clamped and an empty score is zero', () => {
    assert.equal(scoreMemoryCandidate({relevance: 9}, WEIGHTS), 1);
    assert.equal(scoreMemoryCandidate({relevance: -9}, WEIGHTS), 0);
    assert.equal(scoreMemoryCandidate({}, WEIGHTS), 0);
    assert.equal(scoreMemoryCandidate(
        {relevance: 1},
        {relevance: 0, similarity: 0, importance: 0},
    ), 0);
});

void test('the config parser fills declared signals and ignores removed recency', () => {
    const parsed = parseMemoryRankingWeights({relevance: 0.9, recency: 99, unknown: 5});
    assert.deepEqual(Object.keys(parsed).sort(), [...MEMORY_RANKING_SIGNALS].sort());
    assert.equal(parsed.relevance, 0.9);
    assert.equal('recency' in parsed, false);
    assert.deepEqual(parseMemoryRankingWeights(undefined), WEIGHTS);
});

void test('projection importance is capped without changing human memory', () => {
    const base = {
        id: 'n1',
        kind: 'Note',
        meta: {
            version: 1,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
        },
        sproutImportance: 0.95,
    } satisfies MemoryStoreNode;
    assert.equal(memoryImportanceSignal(base), 0.95);
    assert.equal(
        memoryImportanceSignal({...base, sproutSourceKind: 'projection'}),
        DEFAULT_MEMORY_PROJECTION_MAX_IMPORTANCE,
    );
    assert.equal(
        memoryImportanceSignal({...base, sproutSourceKind: 'projection'}, 0.1),
        0.1,
    );
});

void test('time breaks ties only inside the same attribute slot', () => {
    const older = {
        score: 1,
        entity: 'Fact',
        id: 'a-old',
        slotDigest: 'slot-a',
        observedAt: '2026-01-01T00:00:00Z',
    } as const;
    const newer = {
        score: 1,
        entity: 'Fact',
        id: 'z-new',
        slotDigest: 'slot-a',
        observedAt: '2026-02-01T00:00:00Z',
    } as const;
    assert.ok(compareMemoryRankingOrder(older, newer) > 0);
    assert.ok(
        compareMemoryRankingOrder({...older, slotDigest: 'slot-b'}, newer) < 0,
        'different slots must use stable identity rather than the newer timestamp',
    );
});

void test('a score difference wins before same-slot recency', () => {
    const olderExact = {
        score: 0.9,
        entity: 'Decision',
        id: 'old-exact',
        slotDigest: 'deployment-strategy',
        effectiveAt: '2025-01-01T00:00:00Z',
    } as const;
    const newerGeneral = {
        score: 0.8,
        entity: 'Decision',
        id: 'new-general',
        slotDigest: 'deployment-strategy',
        effectiveAt: '2026-01-01T00:00:00Z',
    } as const;
    assert.ok(compareMemoryRankingOrder(olderExact, newerGeneral) < 0);
});
