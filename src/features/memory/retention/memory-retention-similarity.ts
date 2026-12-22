import {createHash} from 'node:crypto';
import type {MemoryEntityDefinition} from '../memory-graph-schema';
import {toPayload} from '../memory-node-mapping';
import type {MemoryStoreNode} from '../memory-store.types';

/**
 * The two deterministic ways retention decides that two entries say the same
 * thing. Both are pure text: a merge that needs judgement is enqueued for
 * formation, never decided here, because a background pass that could call a
 * model would make every tick a variable-cost, variable-outcome operation on
 * data nobody is watching.
 */

/**
 * Separator for composite keys. NUL cannot appear in an entity name, a
 * dimension value or a normalized token, so `a` + `bc` can never collide with
 * `ab` + `c`.
 */
const KEY_SEPARATOR = '\u0000';

/**
 * Folded aggressively on purpose. `ё` is folded into `е` because the FTS5
 * tokenizer folds neither way — `учет` does not find `учёт` — so two spellings
 * of the same note are exactly the pair that reaches this function, and
 * punctuation is dropped because a trailing full stop is not a second fact.
 */
export function normalizeMemoryText(value: string): string {
    return value
        .normalize('NFKC')
        .toLowerCase()
        .replace(/ё/gu, 'е')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

export function memoryTextTokens(value: string): readonly string[] {
    const normalized = normalizeMemoryText(value);
    return normalized.length === 0 ? [] : normalized.split(' ');
}

/**
 * A digest over the entry's whole payload, normalized field by field.
 *
 * The digest covers the payload and nothing else. Team ownership is already a
 * physical graph boundary, so retention never compares rows from two teams.
 */
export function memoryContentDigest(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
): string {
    return memoryPayloadContentDigest(entity, toPayload(entity, node));
}

export function memoryPayloadContentDigest(
    entity: MemoryEntityDefinition,
    payload: Readonly<Record<string, unknown>>,
): string {
    const canonical = canonicalize(payload);
    return createHash('sha256')
        .update(`${entity.name}${KEY_SEPARATOR}${JSON.stringify(canonical)}`)
        .digest('hex');
}

/** Joins any parts into one grouping key without risking a collision. */
export function groupKey(...parts: readonly string[]): string {
    return parts.join(KEY_SEPARATOR);
}

/**
 * The tokens two entries of the same kind are compared on: the fields the
 * entity itself declared `searchable`, which is the same prose the fulltext and
 * vector legs index. An entity that declares none falls back to every string in
 * its payload, so a kind without prose is compared on what it does have rather
 * than silently exempted from deduplication.
 */
export function memorySimilarityTokens(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
): ReadonlySet<string> {
    const payload = toPayload(entity, node);
    const fields = entity.searchable.length > 0
        ? entity.searchable.map((field) => payload[field])
        : Object.values(payload);
    const tokens = new Set<string>();
    for (const value of fields) {
        if (typeof value !== 'string') continue;
        for (const token of memoryTextTokens(value)) tokens.add(token);
    }
    return tokens;
}

/** Jaccard overlap. Two empty token sets are not similar, they are unknown. */
export function jaccardSimilarity(
    left: ReadonlySet<string>,
    right: ReadonlySet<string>,
): number {
    if (left.size === 0 || right.size === 0) return 0;
    let shared = 0;
    const [small, large] = left.size <= right.size ? [left, right] : [right, left];
    for (const token of small) {
        if (large.has(token)) shared += 1;
    }
    const union = left.size + right.size - shared;
    return union === 0 ? 0 : shared / union;
}

/**
 * Stable, normalized JSON of a payload: object keys sorted, strings folded,
 * everything else left alone. Array order is preserved — a reordered list is a
 * different list until an entity says otherwise.
 */
function canonicalize(value: unknown): unknown {
    if (typeof value === 'string') return normalizeMemoryText(value);
    if (Array.isArray(value)) return value.map((item) => canonicalize(item));
    if (typeof value === 'object' && value !== null) {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, item]) => item !== undefined)
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
        return Object.fromEntries(entries.map(([key, item]) => [key, canonicalize(item)]));
    }
    return value;
}
