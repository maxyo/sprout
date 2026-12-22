import type {MemorySearchHit} from '../memory.contracts';
import type {MemoryEntityDefinition} from '../memory-graph-schema';
import {toMemoryNode} from '../memory-node-mapping';
import type {MemoryStoreNode} from '../memory-store.types';
import {memoryTokenStem, normalizeMemoryQuery, selectMemoryQueryTokens} from './memory-query-expansion';
import {
    compareMemoryRankingOrder,
    memoryImportanceSignal,
    memoryRankingOrderForStoreNode,
    scoreMemoryCandidate,
    type MemoryRankingSignals,
    type MemoryRankingWeights,
} from './memory-ranking';

/**
 * Ranking for an as-of read.
 *
 * An as-of recall cannot use the search legs at all. The store refuses
 * `search.fulltext`, `vector` and `hybrid` on any non-`current` pin with a
 * `ConfigurationError` — "the fulltext / vector index reflects current state
 * only; historical relevance is out of scope" — because those indexes describe
 * the rows that are live now, not the rows that were true then. What a pinned
 * view does expose is `find` with a predicate, so an as-of recall is an
 * enumeration under the current-knowledge predicate, narrowed in memory.
 *
 * The narrowing deliberately imitates the lexical leg rather than reinventing
 * it: the same normalization and tokenization the FTS5 expander uses, the same
 * Cyrillic prefix trim, and `ё` folded to `е` on both sides. It is coarser than
 * BM25 — substring containment, not stemming — and that is the honest trade:
 * looking into the past is a diagnostic act on a bounded result set, not the
 * hot path.
 */


export type MemoryAsOfCandidate = Readonly<{
    entity: MemoryEntityDefinition;
    node: MemoryStoreNode;
}>;

export type MemoryAsOfRankRequest = Readonly<{
    candidates: readonly MemoryAsOfCandidate[];
    /** Absent for a pure enumeration: every candidate then ranks on importance. */
    query?: string;
    limit: number;
    weights: MemoryRankingWeights;
    /** Retained on the internal call shape during the v2 cutover; no longer affects ranking. */
    halfLifeDays: number;
    /** Retained on the internal call shape during the v2 cutover; no longer affects ranking. */
    now: number;
}>;

export function rankMemoryAsOfCandidates(
    request: MemoryAsOfRankRequest,
): readonly MemorySearchHit[] {
    const tokens = request.query === undefined ? [] : selectMemoryQueryTokens(request.query);
    const scored = request.candidates.flatMap((candidate) => {
        const relevance = tokens.length === 0
            ? undefined
            : lexicalOverlap(candidate, tokens);
        // A stated query that matches nothing in the entry excludes it: an
        // as-of read is still a search, not a dump of the graph at a date.
        if (relevance === 0) return [];
        const importance = memoryImportanceSignal(candidate.node);
        const signals: MemoryRankingSignals = {
            ...(relevance === undefined ? {} : {relevance}),
            ...(importance === undefined ? {} : {importance}),
        };
        const hit = {
            ...toMemoryNode(candidate.entity, candidate.node),
            score: scoreMemoryCandidate(signals, request.weights),
        } satisfies MemorySearchHit;
        return [{
            hit,
            order: memoryRankingOrderForStoreNode(candidate.entity, candidate.node, hit.score),
        }];
    });
    return Object.freeze(
        scored
            .sort((left, right) => compareMemoryRankingOrder(left.order, right.order))
            .slice(0, request.limit)
            .map(({hit}) => hit),
    );
}

/** The fraction of query tokens the entry's searchable prose carries. */
function lexicalOverlap(
    candidate: MemoryAsOfCandidate,
    tokens: readonly string[],
): number {
    const text = fold(searchableText(candidate));
    if (text.length === 0) return 0;
    const matched = tokens.filter((token) => text.includes(memoryTokenStem(fold(token)))).length;
    return matched / tokens.length;
}

function searchableText(candidate: MemoryAsOfCandidate): string {
    const parts: string[] = [];
    for (const field of candidate.entity.searchable) {
        const stored = candidate.entity.propertyAliases.get(field) ?? field;
        const value = candidate.node[stored];
        if (typeof value === 'string') parts.push(value);
    }
    return normalizeMemoryQuery(parts.join(' '));
}

function fold(value: string): string {
    return value.replace(/ё/gu, 'е');
}
