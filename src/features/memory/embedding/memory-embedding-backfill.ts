import type {MemoryEntityDefinition} from '../memory-graph-schema';
import {embeddingDigestProperty} from '../memory-graph-schema';
import {toPayload} from '../memory-node-mapping';
import type {MemoryStoreNode} from '../memory-store.types';
import {isMemoryContentSafe} from '../memory-privacy';
import {memoryEmbeddingDigest, memoryEmbeddingText} from './memory-embedding-text';

export type MemoryEmbeddingBackfillTarget = Readonly<{
    id: string;
    text: string;
    /** The digest to store next to the vector once it is computed. */
    digest: string;
}>;

export type MemoryEmbeddingBackfillPlan = Readonly<{
    /** The slot to write, or `null` when this entity has none this runtime can fill. */
    field: string | null;
    digestField: string | null;
    targets: readonly MemoryEmbeddingBackfillTarget[];
    /** Already carries a vector for exactly this provider input and settings. */
    fresh: number;
    /** No `searchable` prose at all: nothing to embed, and never will be. */
    empty: number;
    /** Rejected by the deterministic privacy boundary and never sent to a provider. */
    unsafe: number;
}>;

export const EMPTY_MEMORY_EMBEDDING_BACKFILL_PLAN: MemoryEmbeddingBackfillPlan = Object.freeze({
    field: null,
    digestField: null,
    targets: Object.freeze([]),
    fresh: 0,
    empty: 0,
    unsafe: 0,
});

/**
 * Decides what one page of rows needs, with no store and no provider in sight.
 *
 * Keeping this pure is the point: the interesting behaviour of a backfill is
 * which rows it decides to touch, and that decision is worth testing without a
 * database or a network. The CLI around it only pages and writes.
 *
 * `staleOnly` compares the stored digest against the configured model, width,
 * input limit and exact bounded provider input. Switching any of them marks the
 * affected rows stale in the same pass. A row whose digest matches but whose
 * vector is missing is still stale: the digest alone is not the data.
 */
export function planMemoryEmbeddingBackfill(input: Readonly<{
    entity: MemoryEntityDefinition;
    nodes: readonly MemoryStoreNode[];
    model: string;
    dimensions: number;
    maxInputChars: number;
    staleOnly: boolean;
}>): MemoryEmbeddingBackfillPlan {
    const slot = input.entity.embeddings.find(
        (declared) => declared.dimensions === input.dimensions,
    );
    if (slot === undefined) return EMPTY_MEMORY_EMBEDDING_BACKFILL_PLAN;
    const digestField = embeddingDigestProperty(slot.field);

    const targets: MemoryEmbeddingBackfillTarget[] = [];
    let fresh = 0;
    let empty = 0;
    let unsafe = 0;
    for (const node of input.nodes) {
        const payload = toPayload(input.entity, node);
        if (!isMemoryContentSafe(payload)) {
            unsafe += 1;
            continue;
        }
        const text = memoryEmbeddingText(input.entity, payload);
        if (text === null) {
            empty += 1;
            continue;
        }
        const digest = memoryEmbeddingDigest(
            input.model,
            input.dimensions,
            input.maxInputChars,
            text,
        );
        if (input.staleOnly && node[digestField] === digest && hasVector(node[slot.field])) {
            fresh += 1;
            continue;
        }
        targets.push(Object.freeze({id: node.id, text, digest}));
    }
    return Object.freeze({
        field: slot.field,
        digestField,
        targets: Object.freeze(targets),
        fresh,
        empty,
        unsafe,
    });
}

function hasVector(value: unknown): boolean {
    return Array.isArray(value) && value.length > 0;
}
