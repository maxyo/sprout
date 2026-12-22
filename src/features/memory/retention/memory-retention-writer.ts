import {
    MEMORY_INVALIDATED_REASON_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
    MEMORY_VOLATILITY_PROPERTY,
} from '../memory-graph-schema';
import type {MemoryEntityDefinition} from '../memory-graph-schema';
import type {
    MemoryStore,
    MemoryStoreNode,
    MemoryStoreTransaction,
} from '../memory-store.types';
import {clampValidTo, isCurrentKnowledge} from '../memory-dimensions';
import {isAutomaticFormationReviewProtected} from '../memory-review';
import type {MemoryRetentionPass} from './memory-retention.contracts';

/**
 * The one place retention is allowed to write, and the shape of what it may
 * write.
 *
 * Every pass funnels through here rather than calling the collection itself.
 * That is deliberate: the rules retention must never break — no hard delete, no
 * touching an entry protected by its source or entity contract, and no payload changes — are all
 * properties of a single small function, so they can be tested once and cannot
 * be forgotten in the sixth pass somebody adds later.
 */

/**
 * The complete set of properties retention may set. Every payload property is
 * absent: retention retires entries and never edits or merges their content.
 */
export const MEMORY_RETENTION_WRITABLE_PROPERTIES: readonly string[] = Object.freeze([
    MEMORY_INVALIDATED_REASON_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
]);

/**
 * `agent_explicit` means a person asked for this to be remembered. Entity
 * descriptors can additionally opt out of quarantine. Automatic housekeeping
 * is not entitled to overrule either contract, so the guard lives at the write
 * itself rather than only in the query that selected the candidate.
 */
export const MEMORY_RETENTION_PROTECTED_SOURCE_KIND = 'agent_explicit';

/** The one volatility whose entries are dated observations rather than durable claims. */
export const MEMORY_LIVE_VOLATILITY = 'live';

export class MemoryRetentionProtectedEntryError extends Error {
    readonly code = 'memory_retention_protected' as const;

    constructor(entity: string, id: string, pass: MemoryRetentionPass) {
        super(
            `Memory retention refused to modify "${entity}/${id}" during "${pass}": `
            + 'its source or entity retention policy protects it from automatic retirement.',
        );
        this.name = 'MemoryRetentionProtectedEntryError';
    }
}

export class MemoryRetentionWriteError extends Error {
    readonly code = 'memory_retention_write_invalid' as const;

    constructor(message: string) {
        super(message);
        this.name = 'MemoryRetentionWriteError';
    }
}

/** True when retention is allowed to consider this entry at all. */
export function isRetentionEligible(
    entity: Pick<MemoryEntityDefinition, 'retention' | 'review'>,
    node: MemoryStoreNode,
    pass: MemoryRetentionPass,
): boolean {
    if (pass === 'quarantine' && entity.retention.quarantine === 'protected') return false;
    if (
        (pass === 'contradiction' || pass === 'dedup')
        && isAutomaticFormationReviewProtected(entity, node)
    ) return false;
    if (node[MEMORY_SOURCE_KIND_PROPERTY] !== MEMORY_RETENTION_PROTECTED_SOURCE_KIND
        && node[MEMORY_SOURCE_KIND_PROPERTY] !== 'human_explicit') return true;
    // One exception, and it is not a hole in the rule but the rule applied honestly.
    // `volatility: 'live'` is the writer's own statement that the entry is a dated
    // observation rather than durable knowledge — a task's status, a build result, who
    // is on call. Expiring it once it is stale honours what the writer said; keeping it
    // forever would turn their observation into a standing claim they never made.
    // Everything else an agent was explicitly asked to remember stays untouchable.
    return pass === 'live_observation_ttl'
        && node[MEMORY_VOLATILITY_PROPERTY] === MEMORY_LIVE_VOLATILITY;
}

/**
 * Closes an entry's validity window and records why.
 *
 * The row survives: an `asOf` read still shows what memory held before the pass
 * ran, and nothing that referenced the entry dangles. `hardDelete` is not
 * reachable from retention at all — there is no code path from a pass to it,
 * which is the only form of "never deletes" worth asserting.
 */
export async function invalidateForRetention(input: Readonly<{
    store: MemoryStore;
    entity: Pick<MemoryEntityDefinition, 'name' | 'retention' | 'review'>;
    node: MemoryStoreNode;
    pass: MemoryRetentionPass;
    reason: string;
    supersededBy?: string;
    now: Date;
    validateCurrent?: (
        current: MemoryStoreNode,
        transaction: MemoryStoreTransaction,
    ) => boolean | Promise<boolean>;
}>): Promise<boolean> {
    const {store, entity, node} = input;
    if (!isRetentionEligible(entity, node, input.pass)) {
        throw new MemoryRetentionProtectedEntryError(entity.name, node.id, input.pass);
    }
    if (input.supersededBy === node.id) {
        throw new MemoryRetentionWriteError(
            `Memory retention refused to supersede "${entity.name}/${node.id}" by itself.`,
        );
    }
    const props: Record<string, unknown> = {[MEMORY_INVALIDATED_REASON_PROPERTY]: input.reason};
    if (input.supersededBy !== undefined) {
        props[MEMORY_SUPERSEDED_BY_PROPERTY] = input.supersededBy;
    }
    assertWritableProperties(props);
    return store.transaction(async (transaction) => {
        const current = await transaction.nodes[entity.name].getById(node.id);
        if (current === null || current === undefined) return false;
        if (!isCurrentKnowledge(current)) return false;
        // Every state-changing TypeGraph write advances the row revision. If a recall,
        // correction, invalidation, or delete/recreate happened after the scan, the
        // decision belongs to that old revision and must be recomputed next sweep.
        if (!sameRetentionRevision(node, current)) return false;
        if (!isRetentionEligible(entity, current, input.pass)) return false;
        if (input.validateCurrent !== undefined
            && !await input.validateCurrent(current, transaction)) return false;
        await transaction.nodes[entity.name].update(
            current.id,
            props,
            {validTo: clampValidTo(input.now.toISOString(), current.meta.validFrom)},
        );
        return true;
    });
}

/** Optimistic token used inside the retention transaction. */
export function sameRetentionRevision(
    expected: MemoryStoreNode,
    current: MemoryStoreNode,
): boolean {
    return expected.kind === current.kind
        && expected.meta.version === current.meta.version
        && expected.meta.createdAt === current.meta.createdAt
        && expected.meta.updatedAt === current.meta.updatedAt
        && expected.meta.validFrom === current.meta.validFrom
        && expected[MEMORY_SOURCE_KIND_PROPERTY] === current[MEMORY_SOURCE_KIND_PROPERTY];
}

function assertWritableProperties(props: Readonly<Record<string, unknown>>): void {
    for (const key of Object.keys(props)) {
        if (MEMORY_RETENTION_WRITABLE_PROPERTIES.includes(key)) continue;
        throw new MemoryRetentionWriteError(
            `Memory retention may only write ${MEMORY_RETENTION_WRITABLE_PROPERTIES.join(', ')}; `
            + `"${key}" is not one of them.`,
        );
    }
}
