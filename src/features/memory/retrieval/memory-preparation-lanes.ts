import {
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    type MemoryEntityDefinition,
} from '../memory-graph-schema';
import {requiresAutomaticFormationConfirmation} from '../memory-review';
import type {
    MemoryNodeAccessor,
    MemoryPredicate,
    MemoryStoreNode,
} from '../memory-store.types';

export const MEMORY_PREPARATION_SEARCH_LANES = ['topical', 'projection'] as const;

export type MemoryPreparationSearchLane = typeof MEMORY_PREPARATION_SEARCH_LANES[number];

/**
 * Preparation keeps machine-produced observations in their own bounded lane.
 * `workflow` is a write origin, not a projection classification; only the
 * engine-owned projection stamp may enter that lane.
 */
export function isMemoryPreparationLaneCandidate(
    lane: MemoryPreparationSearchLane,
    entity: Pick<MemoryEntityDefinition, 'review'>,
    node: MemoryStoreNode,
): boolean {
    if (!isActiveForModelFacingMemory(entity, node)) return false;
    const projection = node[MEMORY_SOURCE_KIND_PROPERTY] === 'projection';
    return lane === 'projection' ? projection : !projection;
}

/** Keeps the other lane out of bounded FTS/vector top-k before ranking. */
export function memoryPreparationLanePredicate(
    lane: MemoryPreparationSearchLane,
): (accessor: MemoryNodeAccessor) => MemoryPredicate {
    return (accessor) => {
        const sourceKind = accessor[MEMORY_SOURCE_KIND_PROPERTY];
        return lane === 'projection'
            ? sourceKind.eq('projection')
            : sourceKind.isNull().or(sourceKind.neq('projection'));
    };
}

/**
 * Old graphs predate `sproutReviewState`. Automatic normative rows in those
 * graphs must fail closed after an upgrade: absence means proposed, not active.
 */
export function isMemoryReviewActiveForModel(
    entity: Pick<MemoryEntityDefinition, 'review'>,
    sourceKind: unknown,
    reviewState: unknown,
): boolean {
    if (reviewState === 'active') return true;
    if (reviewState !== undefined && reviewState !== null) return false;
    return sourceKind !== 'formation_auto' || !requiresAutomaticFormationConfirmation(entity);
}

/** SQL-equivalent review gate for bounded model-facing reads. */
export function modelFacingMemoryReviewPredicate(
    entity: Pick<MemoryEntityDefinition, 'review'>,
    accessor: MemoryNodeAccessor,
): MemoryPredicate {
    const reviewState = accessor[MEMORY_REVIEW_STATE_PROPERTY];
    const activeOrUnstamped = reviewState.eq('active').or(reviewState.isNull());
    if (!requiresAutomaticFormationConfirmation(entity)) return activeOrUnstamped;
    const sourceKind = accessor[MEMORY_SOURCE_KIND_PROPERTY];
    const nonAutomatic = sourceKind.isNull().or(sourceKind.neq('formation_auto'));
    return reviewState.eq('active').or(reviewState.isNull().and(nonAutomatic));
}

export function isMemoryReviewProposed(
    entity: Pick<MemoryEntityDefinition, 'review'>,
    sourceKind: unknown,
    reviewState: unknown,
): boolean {
    return reviewState === 'proposed'
        || (
            (reviewState === undefined || reviewState === null)
            && sourceKind === 'formation_auto'
            && requiresAutomaticFormationConfirmation(entity)
        );
}

/** Unconfirmed normative memory is excluded from every model-facing read path. */
export function isActiveForModelFacingMemory(
    entity: Pick<MemoryEntityDefinition, 'review'>,
    node: MemoryStoreNode,
): boolean {
    return isMemoryReviewActiveForModel(
        entity,
        node[MEMORY_SOURCE_KIND_PROPERTY],
        node[MEMORY_REVIEW_STATE_PROPERTY],
    );
}
