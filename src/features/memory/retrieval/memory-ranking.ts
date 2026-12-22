import {
    MEMORY_CLAIM_SLOT_DIGEST_PROPERTY,
    MEMORY_CONTENT_UPDATED_AT_PROPERTY,
    MEMORY_IMPORTANCE_PROPERTY,
    MEMORY_OBSERVED_AT_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    type MemoryEntityDefinition,
} from '../memory-graph-schema';
import type {MemoryStoreNode} from '../memory-store.types';
import {DEFAULT_MEMORY_PROJECTION_MAX_IMPORTANCE} from '../memory-tuning-defaults';

export {DEFAULT_MEMORY_PROJECTION_MAX_IMPORTANCE} from '../memory-tuning-defaults';

/**
 * Final ordering of recalled entries.
 *
 * The signal list is the single source of truth: the scorer, the config
 * parser and the value builder all iterate it, and no function below names an
 * individual signal. Adding `importance` (trust) is one entry here, one
 * default weight, and one line in the value builder — not a rewrite of the
 * scorer; that is how `similarity` was added when the vector leg landed.
 */
export const MEMORY_RANKING_SIGNALS = [
    'relevance',
    'similarity',
    'importance',
] as const;

export type MemoryRankingSignal = typeof MEMORY_RANKING_SIGNALS[number];

export type MemoryRankingWeights = Readonly<Record<MemoryRankingSignal, number>>;

/**
 * A signal left `undefined` did not apply to this candidate at all — for
 * `similarity` that means either the kind declares no embedding slot, the
 * vector leg did not rank this node, or embedding was unavailable for the query.
 */
export type MemoryRankingSignals = Readonly<Partial<Record<MemoryRankingSignal, number>>>;

/**
 * `similarity` is weighted below `relevance` on purpose. The vector leg exists
 * to catch what FTS5 structurally cannot — Russian morphology past the prefix
 * trim, and `ё` against `е`, which the tokenizer folds neither way — not to
 * outrank an exact lexical match. A candidate that both legs found ends up
 * above either, which is the outcome the fusion is for.
 *
 * `importance` was added without changing the other signals. Because the scorer
 * divides by the weight actually present, an entry that states no importance
 * scores exactly as it did before the signal existed; only entries whose writer
 * made a claim about them move. That is why the three numbers here are the same
 * numbers they were, rather than rebalanced to keep a sum of one.
 */
export const DEFAULT_MEMORY_RANKING_WEIGHTS: MemoryRankingWeights = Object.freeze({
    relevance: 0.45,
    similarity: 0.25,
    importance: 0.15,
});

/** Deprecated configuration default; retained while the unused knob is removed upstream. */
export const DEFAULT_MEMORY_RECENCY_HALF_LIFE_DAYS = 30;

export function memoryImportanceSignal(
    node: MemoryStoreNode,
    projectionMaxImportance: number = DEFAULT_MEMORY_PROJECTION_MAX_IMPORTANCE,
): number | undefined {
    const value = node[MEMORY_IMPORTANCE_PROPERTY];
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    const projectionCap = Number.isFinite(projectionMaxImportance)
        ? clampUnit(projectionMaxImportance)
        : DEFAULT_MEMORY_PROJECTION_MAX_IMPORTANCE;
    return node[MEMORY_SOURCE_KIND_PROPERTY] === 'projection'
        ? Math.min(value, projectionCap)
        : value;
}

/**
 * The weighted mean over the signals that are actually present.
 *
 * Dividing by the present weight rather than the total is what keeps a
 * lexical-only hit from being penalised for having no vector: an absent
 * signal must not read as a zero-valued one.
 */
export function scoreMemoryCandidate(
    signals: MemoryRankingSignals,
    weights: MemoryRankingWeights,
): number {
    let weighted = 0;
    let total = 0;
    for (const signal of MEMORY_RANKING_SIGNALS) {
        const value = signals[signal];
        if (value === undefined) continue;
        const weight = weights[signal];
        if (!Number.isFinite(weight) || weight <= 0) continue;
        weighted += weight * clampUnit(value);
        total += weight;
    }
    return total === 0 ? 0 : weighted / total;
}

/**
 * Reads weights from runtime config. Iterates the signal list, so an unknown
 * key is ignored and a newly declared signal picks up its default without the
 * parser being touched.
 */
export function parseMemoryRankingWeights(raw: unknown): MemoryRankingWeights {
    const source = isRecord(raw) ? raw : {};
    const weights: Partial<Record<MemoryRankingSignal, number>> = {};
    for (const signal of MEMORY_RANKING_SIGNALS) {
        const declared = source[signal];
        const value = typeof declared === 'number'
            ? declared
            : typeof declared === 'string' ? Number(declared) : Number.NaN;
        weights[signal] = Number.isFinite(value) && value >= 0
            ? value
            : DEFAULT_MEMORY_RANKING_WEIGHTS[signal];
    }
    return Object.freeze(weights as Record<MemoryRankingSignal, number>);
}


export type MemoryRankingOrder = Readonly<{
    score: number;
    entity: string;
    id: string;
    slotDigest?: string;
    effectiveAt?: string;
    observedAt?: string;
    contentUpdatedAt?: string;
}>;

/**
 * Global recency is deliberately absent from ranking. A recent machine event
 * must not displace an older exact rule merely because it was written later.
 * Time only resolves two versions of the same declared claim slot; everything
 * else falls through to stable entity/id ordering.
 */
export function compareMemoryRankingOrder(
    left: MemoryRankingOrder,
    right: MemoryRankingOrder,
): number {
    const byScore = right.score - left.score;
    if (byScore !== 0) return byScore;
    if (
        left.slotDigest !== undefined
        && left.slotDigest === right.slotDigest
    ) {
        const bySlotTime = compareInstantDescending(
            left.effectiveAt ?? left.observedAt ?? left.contentUpdatedAt,
            right.effectiveAt ?? right.observedAt ?? right.contentUpdatedAt,
        );
        if (bySlotTime !== 0) return bySlotTime;
    }
    return left.entity.localeCompare(right.entity) || left.id.localeCompare(right.id);
}

export function memoryRankingOrderForStoreNode(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
    score: number,
): MemoryRankingOrder {
    const effectiveAtField = entity.claim?.effectiveAtField;
    const effectiveAt = effectiveAtField === undefined
        ? undefined
        : stringValue(node[entity.propertyAliases.get(effectiveAtField) ?? effectiveAtField]);
    const slotDigest = stringValue(node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]);
    const observedAt = stringValue(node[MEMORY_OBSERVED_AT_PROPERTY]);
    const contentUpdatedAt = stringValue(node[MEMORY_CONTENT_UPDATED_AT_PROPERTY]);
    return {
        score,
        entity: entity.name,
        id: node.id,
        ...(slotDigest === undefined ? {} : {slotDigest}),
        ...(effectiveAt === undefined ? {} : {effectiveAt}),
        ...(observedAt === undefined ? {} : {observedAt}),
        ...(contentUpdatedAt === undefined ? {} : {contentUpdatedAt}),
    };
}

function compareInstantDescending(left: string | undefined, right: string | undefined): number {
    const leftInstant = left === undefined ? Number.NaN : Date.parse(left);
    const rightInstant = right === undefined ? Number.NaN : Date.parse(right);
    if (!Number.isFinite(leftInstant) && !Number.isFinite(rightInstant)) return 0;
    if (!Number.isFinite(leftInstant)) return 1;
    if (!Number.isFinite(rightInstant)) return -1;
    return rightInstant - leftInstant;
}

function stringValue(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function clampUnit(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return value < 0 ? 0 : value > 1 ? 1 : value;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
