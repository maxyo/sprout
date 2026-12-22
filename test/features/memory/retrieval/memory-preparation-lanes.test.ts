import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    isActiveForModelFacingMemory,
    isMemoryReviewProposed,
} from '../../../../src/features/memory/retrieval/memory-preparation-lanes';
import {
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
} from '../../../../src/features/memory/memory-graph-schema';
import type {MemoryStoreNode} from '../../../../src/features/memory/memory-store.types';

const REVIEWED = {review: {automaticFormation: 'confirmation_required' as const}};
const UNREVIEWED = {review: null};

function node(
    kind: string,
    sourceKind: string | null,
    reviewState: string | null,
): MemoryStoreNode {
    return {
        id: `${kind}-1`,
        kind,
        meta: {
            version: 1,
            createdAt: '2026-09-03T00:00:00.000Z',
            updatedAt: '2026-09-03T00:00:00.000Z',
        },
        [MEMORY_SOURCE_KIND_PROPERTY]: sourceKind,
        [MEMORY_REVIEW_STATE_PROPERTY]: reviewState,
    };
}

void test('legacy automatic normative rows fail closed as proposed', () => {
    const legacy = node('ReviewedClaim', 'formation_auto', null);
    assert.equal(isActiveForModelFacingMemory(REVIEWED, legacy), false);
    assert.equal(isMemoryReviewProposed(REVIEWED, 'formation_auto', null), true);
});

void test('legacy compatibility does not hide explicit or non-normative memory', () => {
    assert.equal(
        isActiveForModelFacingMemory(REVIEWED, node('ReviewedClaim', 'agent_explicit', null)),
        true,
    );
    assert.equal(
        isActiveForModelFacingMemory(UNREVIEWED, node('Fact', 'formation_auto', null)),
        true,
    );
    assert.equal(
        isActiveForModelFacingMemory(
            REVIEWED,
            node('ReviewedClaim', 'formation_auto', 'active'),
        ),
        true,
    );
    assert.equal(
        isActiveForModelFacingMemory(
            REVIEWED,
            node('ReviewedClaim', 'formation_auto', 'proposed'),
        ),
        false,
    );
});
