import {createHash} from 'node:crypto';
import type {MemoryEntityDefinition} from '../memory-graph-schema';

/**
 * The text a record's vector is computed from is its already declared
 * `searchable` fields, joined in declaration order.
 *
 * That is not a shortcut. `searchable` is precisely the set of fields a package
 * author marked as "the prose that identifies this record", which is the same
 * question an embedding answers. Deriving it means an entity gains a usable
 * vector by declaring a slot and nothing else, and it makes the lexical and the
 * vector leg of hybrid search agree on what the record is about.
 *
 * A dedicated `embeddingText` declaration is the growth point when the two
 * diverge — for instance a record whose identifying prose lives in a field too
 * long to index lexically. Adding it means one optional key on `SproutEntity`
 * and one branch here; nothing else in the write path changes.
 */
export function memoryEmbeddingText(
    entity: MemoryEntityDefinition,
    payload: Readonly<Record<string, unknown>>,
): string | null {
    const parts: string[] = [];
    for (const field of entity.searchable) {
        const value = payload[field];
        if (typeof value !== 'string') continue;
        const trimmed = value.trim();
        if (trimmed.length === 0) continue;
        parts.push(trimmed);
    }
    if (parts.length === 0) return null;
    return parts.join('\n');
}

/** The exact string sent to a provider for one logical input. */
export function memoryEmbeddingInput(text: string, maxInputChars: number): string {
    const limit = normalizeInputLimit(maxInputChars);
    const trimmed = text.trim();
    const bounded = trimmed.length > limit ? trimmed.slice(0, limit) : trimmed;
    return bounded.length === 0 ? ' ' : bounded;
}

/**
 * The digest covers the exact bounded provider input and every setting that can
 * change what its vector means. The limit stays in the envelope even when the
 * current text is shorter, so changing it makes every row visibly stale.
 */
export function memoryEmbeddingDigest(
    model: string,
    dimensions: number,
    maxInputChars: number,
    text: string,
): string {
    const limit = normalizeInputLimit(maxInputChars);
    const providerInput = memoryEmbeddingInput(text, limit);
    return createHash('sha256')
        .update(JSON.stringify([
            'memory-embedding-v2',
            model,
            dimensions,
            limit,
            providerInput,
        ]), 'utf8')
        .digest('hex');
}

function normalizeInputLimit(maxInputChars: number): number {
    return Math.max(1, Math.trunc(maxInputChars));
}
