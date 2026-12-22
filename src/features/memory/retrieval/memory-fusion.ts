/**
 * Reciprocal rank fusion over independent lexical passes.
 *
 * Each entity kind has its own FTS5 table, so their BM25 scores are computed
 * against different corpora and are not comparable — pooling and sorting them
 * numerically, which is what recall did before, silently favours whichever
 * kind happens to have the smaller index. RRF discards the magnitudes and
 * keeps only the ordering each pass produced, which is the only part of a
 * per-corpus score that means the same thing everywhere.
 */

/** Separates entity from id in a fusion key. Illegal in both, so unambiguous. */
const KEY_SEPARATOR = '\u0000';

export type MemoryFusionCandidate = Readonly<{
    entity: string;
    id: string;
}>;

export type MemoryFusionSource = Readonly<{
    /** Stable name, used for diagnostics and deterministic tie-breaking. */
    name: string;
    weight: number;
    /** Candidates in descending relevance; position in the array is the rank. */
    ranked: readonly MemoryFusionCandidate[];
}>;

export type MemoryFusedCandidate = MemoryFusionCandidate & Readonly<{
    /** Raw `Σ weight / (k + rank)`. Unnormalized on purpose: ranking owns that. */
    score: number;
    sources: readonly string[];
}>;

export const DEFAULT_MEMORY_FUSION_K = 60;

export function memoryFusionKey(candidate: MemoryFusionCandidate): string {
    return `${candidate.entity}${KEY_SEPARATOR}${candidate.id}`;
}

/**
 * Fuses ranked passes. `k` damps the head of each list so a single pass cannot
 * dominate on its top hit alone; 60 is the value the original RRF paper uses
 * and the one the config defaults to.
 */
export function fuseMemoryCandidates(
    sources: readonly MemoryFusionSource[],
    options: Readonly<{k: number; poolMax: number}>,
): readonly MemoryFusedCandidate[] {
    const k = Math.max(1, options.k);
    const accumulated = new Map<string, {
        entity: string;
        id: string;
        score: number;
        sources: string[];
    }>();

    for (const source of sources) {
        if (source.weight <= 0) continue;
        for (const [index, candidate] of source.ranked.entries()) {
            const key = memoryFusionKey(candidate);
            const contribution = source.weight / (k + index + 1);
            const existing = accumulated.get(key);
            if (existing === undefined) {
                accumulated.set(key, {
                    entity: candidate.entity,
                    id: candidate.id,
                    score: contribution,
                    sources: [source.name],
                });
                continue;
            }
            existing.score += contribution;
            if (!existing.sources.includes(source.name)) existing.sources.push(source.name);
        }
    }

    return Object.freeze(
        [...accumulated.values()]
            .sort(compareFused)
            .slice(0, Math.max(0, options.poolMax))
            .map((entry) => Object.freeze({
                entity: entry.entity,
                id: entry.id,
                score: entry.score,
                sources: Object.freeze([...entry.sources].sort()),
            })),
    );
}

/**
 * Ties are broken by entity then id rather than left to sort stability, so a
 * change in the order kinds are queried cannot change the returned order.
 */
function compareFused(
    left: Readonly<{entity: string; id: string; score: number}>,
    right: Readonly<{entity: string; id: string; score: number}>,
): number {
    return right.score - left.score
        || left.entity.localeCompare(right.entity)
        || left.id.localeCompare(right.id);
}
