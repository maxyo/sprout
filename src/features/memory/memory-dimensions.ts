import {z} from 'zod';
import {
    MEMORY_OBSERVED_AT_PROPERTY,
    MEMORY_RETRACTED_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
    MEMORY_VOLATILITY_PROPERTY,
} from './memory-graph-schema';
import type {MemoryNodeAccessor, MemoryPredicate, MemoryStoreNode} from './memory-store.types';

export const MemoryFilterValueSchema = z.union([z.string().min(1).max(256), z.number(), z.boolean()]);

/**
 * Open by shape so entities can declare payload identity fields without
 * changing the tool schemas. Reads validate fields against every selected kind.
 * Team selection is handled by the graph namespace,
 * not by a caller-provided filter.
 */
export const MemoryFilterSchema = z.record(z.string().min(1).max(128), MemoryFilterValueSchema);

export type MemoryFilter = z.infer<typeof MemoryFilterSchema>;


/**
 * An entry whose knowledge is no longer current: something replaced it, or its
 * source was withdrawn. Neither is expressible as a validity window, so both
 * are excluded by predicate. The `validTo` half of the same idea needs no
 * clause at all — the store drops an expired row from `find`, `getById` and
 * `search.fulltext` by itself.
 *
 * The two markers part company at a pinned coordinate. Supersession is a
 * statement about *now*: the entry was true through its window and only stopped
 * being the answer afterwards, so an as-of read inside that window should still
 * see it — that is what an as-of read is for. Retraction is a statement about
 * the record itself: the source was withdrawn, so the entry should never have
 * been believed at any coordinate, and it stays hidden at all of them.
 */
export function currentKnowledgePredicate(
    accessor: MemoryNodeAccessor,
    includeSuperseded: boolean = false,
): MemoryPredicate {
    const retracted = accessor[MEMORY_RETRACTED_PROPERTY].isNull();
    return includeSuperseded
        ? retracted
        : accessor[MEMORY_SUPERSEDED_BY_PROPERTY].isNull().and(retracted);
}

/**
 * Current knowledge which is also safe to use as a present-time observation.
 *
 * A live entry with a known observation clock is filtered inside the store so
 * stale rows cannot occupy retrieval's bounded top-k. Entries without that
 * property pass this predicate and are checked against their validity/creation
 * clock by {@link isCurrentReadableKnowledge} after hydration.
 */
export function currentReadableKnowledgePredicate(
    accessor: MemoryNodeAccessor,
    liveObservationCutoff: string,
): MemoryPredicate {
    const notLive = accessor[MEMORY_VOLATILITY_PROPERTY].isNull()
        .or(accessor[MEMORY_VOLATILITY_PROPERTY].neq('live'));
    const liveWithoutObservationClock = accessor[MEMORY_OBSERVED_AT_PROPERTY].isNull();
    const freshLive = accessor[MEMORY_OBSERVED_AT_PROPERTY].gte(liveObservationCutoff);
    return currentKnowledgePredicate(accessor)
        .and(notLive.or(liveWithoutObservationClock).or(freshLive));
}

/**
 * Node-level counterpart of {@link currentKnowledgePredicate}, for the reads
 * that fetch by id instead of by predicate.
 *
 * Mirrors the SQL exactly: only an ABSENT marker counts as current, so
 * `sproutRetracted` is written as `true` or not at all — never as `false`,
 * which would read as retracted here and in the predicate alike.
 */
export function isCurrentKnowledge(props: Readonly<Record<string, unknown>>): boolean {
    return isUnset(props[MEMORY_SUPERSEDED_BY_PROPERTY]) && isUnset(props[MEMORY_RETRACTED_PROPERTY]);
}

/** Node-level freshness guard for direct reads and undated live observations. */
export function isCurrentReadableKnowledge(
    node: MemoryStoreNode,
    now: number,
    liveObservationTtlMs: number,
): boolean {
    if (!isCurrentKnowledge(node)) return false;
    if (node[MEMORY_VOLATILITY_PROPERTY] !== 'live') return true;
    const observedAt = readInstant(node[MEMORY_OBSERVED_AT_PROPERTY]);
    const believedAt = readInstant(node.meta.validFrom) ?? readInstant(node.meta.createdAt);
    const reference = observedAt ?? believedAt;
    return reference !== null && reference >= now - liveObservationTtlMs;
}

function isUnset(value: unknown): boolean {
    return value === undefined || value === null;
}

function readInstant(value: unknown): number | null {
    if (typeof value !== 'string') return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Where a validity window may be closed.
 *
 * The store records `validTo` as given rather than clamping it, and a row created moments ago
 * in a clock-skewed process can hold a `validFrom` in the future. Closing a window must not
 * fail on that, and it must not open one backwards. Lives here because it is a statement
 * about the store's validity contract, which is what this module owns — the interactive write
 * path and the background retention pass both close windows, and a copy in each is a copy
 * that will drift the first time the contract does.
 */
export function clampValidTo(instant: string, validFrom: string | undefined): string {
    if (validFrom === undefined) return instant;
    const lower = Date.parse(validFrom);
    const requested = Date.parse(instant);
    if (!Number.isFinite(lower) || !Number.isFinite(requested)) return instant;
    return requested < lower ? validFrom : instant;
}
