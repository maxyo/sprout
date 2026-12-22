import type {MemoryEntityDefinition} from './memory-graph-schema';
import {
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
} from './memory-graph-schema';
import type {MemoryStoreNode} from './memory-store.types';

export function requiresAutomaticFormationConfirmation(
    entity: Pick<MemoryEntityDefinition, 'review'>,
): boolean {
    return entity.review?.automaticFormation === 'confirmation_required';
}

/**
 * Explicit mutation is allowed only after the engine recognizes `active`.
 * Missing, proposed, corrupt, and future states all fail closed as pending.
 */
export function isAutomaticFormationReviewPending(
    entity: Pick<MemoryEntityDefinition, 'review'>,
    node: MemoryStoreNode,
): boolean {
    if (
        !requiresAutomaticFormationConfirmation(entity)
        || node[MEMORY_SOURCE_KIND_PROPERTY] !== 'formation_auto'
    ) return false;
    const state = node[MEMORY_REVIEW_STATE_PROPERTY];
    return state !== 'active';
}

/**
 * An automatic reviewed claim remains formation-protected both before and
 * after confirmation. Missing state is the legacy representation of proposed.
 */
export function isAutomaticFormationReviewProtected(
    entity: Pick<MemoryEntityDefinition, 'review'>,
    node: MemoryStoreNode,
): boolean {
    return requiresAutomaticFormationConfirmation(entity)
        && node[MEMORY_SOURCE_KIND_PROPERTY] === 'formation_auto';
}
