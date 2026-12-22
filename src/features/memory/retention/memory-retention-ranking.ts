import {DEFAULT_MEMORY_IMPORTANCE_HALF_LIFE_DAYS} from '../memory-tuning-defaults';
import {
    MEMORY_ACCESS_COUNT_PROPERTY,
    MEMORY_CONFIDENCE_PROPERTY,
    MEMORY_CONTENT_UPDATED_AT_PROPERTY,
    MEMORY_IMPORTANCE_PROPERTY,
    MEMORY_LAST_ACCESSED_AT_PROPERTY,
    MEMORY_OBSERVED_AT_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_TRUST_TIER_PROPERTY,
} from '../memory-graph-schema';
import type {MemoryStoreNode} from '../memory-store.types';

/**
 * Importance decay, and the orderings retention uses to choose what survives.
 *
 * **Decay is read-time and nothing here writes.** Under
 * `memory.history.enabled` the store appends a full-property snapshot row on
 * every write, so a pass that walked the graph rewriting a decayed importance
 * would add one history row per node per tick — a database that grows with the
 * clock rather than with what is remembered, forever, with no purge API. The
 * decayed value is therefore never stored: it is recomputed wherever an
 * ordering needs it, from three fields the store already keeps.
 *
 * Everything in this file is pure. That is the point: the guard against decay
 * ever becoming a write pass is that the only function that could compute one
 * has no store to write to.
 */

export const NEUTRAL_MEMORY_IMPORTANCE = 0.5;

export {DEFAULT_MEMORY_IMPORTANCE_HALF_LIFE_DAYS} from '../memory-tuning-defaults';

/**
 * How far each trust tier outranks the next. An unrecognised or absent tier
 * ranks below every stated one — a claim beats no claim, and an unknown
 * vocabulary member is treated as unknown rather than guessed into an ordering.
 */
const TRUST_TIER_RANK: Readonly<Record<string, number>> = Object.freeze({
    verified: 3,
    asserted: 2,
    observed: 1,
});

/**
 * How much the origin of an entry counts when nothing else separates two.
 * `agent_explicit` ranks highest because a person asked for it; retention never
 * invalidates one regardless, so this only ever decides which side *wins*.
 */
const SOURCE_KIND_RANK: Readonly<Record<string, number>> = Object.freeze({
    human_explicit: 5,
    agent_explicit: 4,
    workflow: 3,
    system: 2,
    formation_auto: 1,
});

/**
 * The stated importance, faded by how long it has been since the entry was last
 * used, observed or written — whichever is most recent. A recall resets the
 * clock, which is what makes this "importance the system still has evidence
 * for" rather than "importance somebody once claimed".
 *
 * An entry whose writer claimed no importance is treated as neutral rather than
 * as zero: silence is not a statement that the entry is worthless, and scoring
 * it zero would make every unclaimed entry the first casualty of every tie.
 */
export function effectiveImportance(
    node: MemoryStoreNode,
    now: number,
    halfLifeDays: number = DEFAULT_MEMORY_IMPORTANCE_HALF_LIFE_DAYS,
): number {
    const stated = readNumber(node[MEMORY_IMPORTANCE_PROPERTY]);
    const base = stated === null ? NEUTRAL_MEMORY_IMPORTANCE : clampUnit(stated);
    const anchor = lastEvidenceAt(node);
    if (anchor === null) return base;
    const halfLifeMs = Math.max(1, halfLifeDays) * 24 * 60 * 60 * 1_000;
    const age = Math.max(0, now - anchor);
    return base * 2 ** (-age / halfLifeMs);
}

/** The most recent moment anything is known to have happened to the entry. */
export function lastEvidenceAt(node: MemoryStoreNode): number | null {
    const contentUpdatedAt = readInstant(node[MEMORY_CONTENT_UPDATED_AT_PROPERTY])
        ?? readInstant(node.meta.updatedAt);
    const candidates = [
        readInstant(node[MEMORY_LAST_ACCESSED_AT_PROPERTY]),
        readInstant(node[MEMORY_OBSERVED_AT_PROPERTY]),
        contentUpdatedAt,
    ].filter((value): value is number => value !== null);
    return candidates.length === 0 ? null : Math.max(...candidates);
}

/**
 * The moment an entry started being believed, for the age-based passes.
 *
 * `validFrom` rather than `createdAt`: a resurrected row keeps its original
 * window start, and it is the window — not the physical row — that says how long
 * the claim has stood.
 */
export function believedSince(node: MemoryStoreNode): number | null {
    return readInstant(node.meta.validFrom) ?? readInstant(node.meta.createdAt);
}

/**
 * Which side of a contradiction wins: trust tier, then confidence, then source
 * kind, then recency. Positive means `left` wins, negative means `right`, and
 * **zero means neither** — there is deliberately no id or insertion-order
 * fallback. A contradiction the four signals cannot separate is a question for
 * a person, and guessing an answer would let the pass silently delete the true
 * half of a conflict it had no evidence about.
 */
export function compareContradictionRank(
    left: MemoryStoreNode,
    right: MemoryStoreNode,
): number {
    return (
        compareNumbers(trustTierRank(left), trustTierRank(right))
        || compareNumbers(statedConfidence(left), statedConfidence(right))
        || compareNumbers(sourceKindRank(left), sourceKindRank(right))
        || compareNumbers(assertedAt(left), assertedAt(right))
    );
}

/**
 * Which copy of a duplicate survives. Unlike a contradiction this must always
 * decide — the group is by construction the same content — so it falls through
 * to a total order: decayed importance first, then the contradiction signals,
 * then how much the entry has actually been used, then the oldest row, then the
 * id. The oldest wins before the id does so that deduplication converges on the
 * original rather than on whichever copy happens to sort first.
 */
export function compareDuplicateSurvivor(
    left: MemoryStoreNode,
    right: MemoryStoreNode,
    now: number,
    halfLifeDays: number,
): number {
    return (
        compareNumbers(
            effectiveImportance(left, now, halfLifeDays),
            effectiveImportance(right, now, halfLifeDays),
        )
        || compareContradictionRank(left, right)
        || compareNumbers(accessCount(left), accessCount(right))
        || compareNumbers(-(believedSince(left) ?? 0), -(believedSince(right) ?? 0))
        || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0)
    );
}

export function trustTierRank(node: MemoryStoreNode): number {
    const tier = node[MEMORY_TRUST_TIER_PROPERTY];
    return typeof tier === 'string' ? TRUST_TIER_RANK[tier] ?? 0 : 0;
}

export function sourceKindRank(node: MemoryStoreNode): number {
    const kind = node[MEMORY_SOURCE_KIND_PROPERTY];
    return typeof kind === 'string' ? SOURCE_KIND_RANK[kind] ?? 0 : 0;
}

/** An unstated confidence ranks below any stated one, including a stated zero. */
function statedConfidence(node: MemoryStoreNode): number {
    const value = readNumber(node[MEMORY_CONFIDENCE_PROPERTY]);
    return value === null ? -1 : clampUnit(value);
}

/** When the entry claims to describe the world, falling back to when it was written. */
function assertedAt(node: MemoryStoreNode): number {
    return readInstant(node[MEMORY_OBSERVED_AT_PROPERTY])
        // Access stamps and vector maintenance update `updatedAt`; neither makes an
        // old claim semantically newer. The validity window starts only on a semantic
        // create/resurrection and is therefore the correct fallback.
        ?? believedSince(node)
        ?? 0;
}

function accessCount(node: MemoryStoreNode): number {
    return readNumber(node[MEMORY_ACCESS_COUNT_PROPERTY]) ?? 0;
}

function compareNumbers(left: number, right: number): number {
    return left === right ? 0 : left > right ? 1 : -1;
}

function readNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readInstant(value: unknown): number | null {
    if (typeof value !== 'string' || value.length === 0) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function clampUnit(value: number): number {
    return value < 0 ? 0 : value > 1 ? 1 : value;
}
