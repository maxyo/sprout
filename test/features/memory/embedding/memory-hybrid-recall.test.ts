import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineEntity} from '@sprout/sdk';
import {z} from 'zod';
import {MEMORY_EMBEDDING_FIELD} from '@sprout/sdk';
import type {EmbeddingProvider} from '../../../../src/features/memory/embedding/embedding-provider';
import {embeddingDigestProperty} from '../../../../src/features/memory/memory-graph-schema';
import {context, createHarness, type Harness} from '../memory-harness';

const DIMENSIONS = 16;
const DIGEST_FIELD = embeddingDigestProperty(MEMORY_EMBEDDING_FIELD);

/**
 * A `Note` that carries a vector, beside the harness's slot-less `Note`-shaped
 * kinds. Having both in one graph is what proves the per-kind branch: calling
 * `search.hybrid` on a kind with no embedding field throws `ConfigurationError`,
 * so recall has to decide per kind rather than per request.
 */
const VECTOR_NOTE_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-vector-note',
    name: 'VectorNote',
    description: 'A remembered fact that carries a vector.',
    schema: z.object({
        title: z.string().trim().min(1).max(200),
        body: z.string().trim().min(1).max(4_000),
    }).strict(),
    searchable: ['title', 'body'],
    preview: {title: {kind: 'field', field: 'title'}, summaryField: 'body'},
    embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: DIMENSIONS}],
});

/**
 * A deterministic stand-in for a real embedding model. It folds case and `ё` to
 * `е` before hashing tokens into buckets, which is exactly the property the
 * vector leg exists to supply: FTS5 is created with a fixed `porter unicode61`
 * tokenizer that folds neither, and the tokenizer cannot be changed after the
 * table exists.
 */
function fakeVector(text: string): number[] {
    const values = new Array<number>(DIMENSIONS).fill(0);
    const normalized = text.toLowerCase().replace(/ё/gu, 'е');
    for (const token of normalized.split(/[^\p{L}\p{N}]+/u).filter((part) => part.length > 0)) {
        let hash = 0;
        for (const character of token) {
            hash = (hash * 31 + (character.codePointAt(0) ?? 0)) % DIMENSIONS;
        }
        values[hash] += 1;
    }
    const length = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
    return length === 0 ? values : values.map((value) => value / length);
}

const PROVIDER: EmbeddingProvider = {
    model: 'fake-model',
    dimensions: DIMENSIONS,
    embed: (texts) => Promise.resolve(texts.map(fakeVector)),
};

async function vectorHarness(): Promise<Harness> {
    return createHarness(undefined, {
        embeddingProvider: PROVIDER,
        entities: [VECTOR_NOTE_DESCRIPTOR],
    });
}

void test('the vector leg finds a Russian entry the FTS tokenizer cannot reach', async () => {
    // `ё` never folds to `е` in FTS5 and the tokenizer is fixed at table
    // creation, so this query is unreachable lexically no matter how the query
    // expander trims prefixes. Closing that hole is what the vector leg is for.
    const harness = await vectorHarness();
    try {
        await harness.memory.remember({
            candidates: [{
                ref: 'a',
                entity: 'VectorNote',
                data: {title: 'Учёт', body: 'Правила учёта в компании.'},
                relations: [],
            }],
        }, context({userId: 'u1'}));

        const hits = await harness.memory.recall({query: 'учет'}, context({userId: 'u1'}));

        assert.deepEqual(hits.hits.map((hit) => hit.entity), ['VectorNote']);
    } finally {
        harness.close();
    }
});

void test('the same query finds nothing without the vector leg', async () => {
    // The negative half of the test above: without it, the assertion would pass
    // just as well if the lexical leg had quietly been the one that matched.
    const harness = await createHarness(undefined, {entities: [VECTOR_NOTE_DESCRIPTOR]});
    try {
        await harness.memory.remember({
            candidates: [{
                ref: 'a',
                entity: 'VectorNote',
                data: {title: 'Учёт', body: 'Правила учёта в компании.'},
                relations: [],
            }],
        }, context({userId: 'u1'}));

        const hits = await harness.memory.recall({query: 'учет'}, context({userId: 'u1'}));

        assert.deepEqual(hits.hits, []);
    } finally {
        harness.close();
    }
});

void test('a kind with no embedding slot keeps its lexical hits in the same recall', async () => {
    // `search.hybrid` on a slot-less kind throws `ConfigurationError`. If that
    // were not branched per kind, one such entity would cost the whole recall.
    const harness = await vectorHarness();
    try {
        const writer = context({userId: 'u1'});
        await harness.memory.remember({
            candidates: [
                {
                    ref: 'plain',
                    entity: 'Note',
                    data: {title: 'Deploy runbook', body: 'Restart the worker first.', tags: []},
                    relations: [],
                },
                {
                    ref: 'vector',
                    entity: 'VectorNote',
                    data: {title: 'Deploy checklist', body: 'Restart the worker first.'},
                    relations: [],
                },
            ],
        }, writer);

        const hits = await harness.memory.recall({query: 'restart the worker'}, writer);

        assert.deepEqual(
            [...new Set(hits.hits.map((hit) => hit.entity))].sort(),
            ['Note', 'VectorNote'],
        );
    } finally {
        harness.close();
    }
});

void test('model-facing searches keep unsafe queries on the lexical retrieval path', async () => {
    let providerCalls = 0;
    const provider: EmbeddingProvider = {
        model: 'fake-model',
        dimensions: DIMENSIONS,
        embed(texts) {
            providerCalls += 1;
            return Promise.resolve(texts.map(fakeVector));
        },
    };
    const harness = await createHarness(undefined, {
        embeddingProvider: provider,
        entities: [VECTOR_NOTE_DESCRIPTOR],
    });
    try {
        const caller = context({userId: 'u1'});
        await harness.memory.remember({
            candidates: [{
                ref: 'a',
                entity: 'VectorNote',
                data: {title: 'Deploy checklist', body: 'Restart the worker first.'},
                relations: [],
            }],
        }, caller);
        providerCalls = 0;

        const unsafeHits = await harness.memory.searchForPromptContext({
            query: 'deploy Authorization: Bearer sk-private-token-12345',
            entities: ['VectorNote'],
        }, caller);

        assert.equal(providerCalls, 0);
        assert.equal(unsafeHits[0]?.data.title, 'Deploy checklist');

        const unsafeRecall = await harness.memory.recall({
            query: 'deploy Authorization: Bearer sk-private-token-12345',
            entities: ['VectorNote'],
        }, caller);
        assert.equal(providerCalls, 0, 'explicit recall must keep unsafe queries local too');
        assert.equal(unsafeRecall.hits[0]?.data.title, 'Deploy checklist');

        await harness.memory.searchForPromptContext({
            query: 'deploy',
            entities: ['VectorNote'],
        }, caller);
        assert.equal(providerCalls, 1, 'safe preparation queries keep hybrid retrieval enabled');
    } finally {
        harness.close();
    }
});

void test('prompt preparation forwards cancellation to a pending query embedding', async () => {
    let providerCalls = 0;
    let observedSignal: AbortSignal | undefined;
    let notifyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
        notifyStarted = resolve;
    });
    const provider: EmbeddingProvider = {
        model: 'fake-model',
        dimensions: DIMENSIONS,
        embed(texts, options) {
            providerCalls += 1;
            if (providerCalls === 1) return Promise.resolve(texts.map(fakeVector));
            observedSignal = options?.signal;
            notifyStarted?.();
            return new Promise<readonly (readonly number[])[]>((_resolve, reject) => {
                const onAbort = (): void => reject(new Error('query embedding aborted'));
                if (options?.signal?.aborted === true) {
                    onAbort();
                } else {
                    options?.signal?.addEventListener('abort', onAbort, {once: true});
                }
            });
        },
    };
    const harness = await createHarness(undefined, {
        embeddingProvider: provider,
        entities: [VECTOR_NOTE_DESCRIPTOR],
    });
    try {
        const caller = context({userId: 'u1'});
        await harness.memory.remember({
            candidates: [{
                ref: 'a',
                entity: 'VectorNote',
                data: {title: 'Deploy checklist', body: 'Restart the worker first.'},
                relations: [],
            }],
        }, caller);
        const controller = new AbortController();
        const search = harness.memory.searchForPromptContext({
            query: 'deploy',
            entities: ['VectorNote'],
        }, caller, {signal: controller.signal});

        await started;
        controller.abort(new Error('run cancelled'));
        await assert.rejects(search, /run cancelled/u);

        assert.equal(observedSignal, controller.signal);
        assert.equal(observedSignal.aborted, true);
    } finally {
        harness.close();
    }
});

void test('the vector leg is shared inside a team and isolated across team graphs', async () => {
    const harness = await vectorHarness();
    try {
        await harness.memory.remember({
            candidates: [{
                ref: 'a',
                entity: 'VectorNote',
                data: {title: 'Учёт', body: 'Личные правила учёта первого пользователя.'},
                relations: [],
            }],
        }, context({userId: 'u1'}));

        const teammate = await harness.memory.recall(
            {query: 'учет'},
            context({userId: 'u2'}),
        );
        assert.equal(teammate.hits.length, 1);

        const otherTeam = await harness.memory.recall(
            {query: 'учет'},
            context({teamId: 'T2', userId: 'u2'}),
        );
        assert.deepEqual(otherTeam.hits, []);
    } finally {
        harness.close();
    }
});

void test('a remembered entry carries its vector and a digest of the text it came from', async () => {
    const harness = await vectorHarness();
    try {
        const written = await harness.memory.remember({
            candidates: [{
                ref: 'a',
                entity: 'VectorNote',
                data: {title: 'Deploy checklist', body: 'Restart the worker first.'},
                relations: [],
            }],
        }, context({userId: 'u1'}));

        const stored = await harness.store.nodes.VectorNote.getById(written.entries[0].id);
        assert.ok(stored !== null && stored !== undefined);
        assert.equal((stored[MEMORY_EMBEDDING_FIELD] as readonly number[]).length, DIMENSIONS);
        assert.equal(typeof stored[DIGEST_FIELD], 'string');
        // Neither key reaches the caller: the payload is what the agent declared.
        assert.deepEqual(Object.keys(written.entries[0].data).sort(), ['body', 'title']);
    } finally {
        harness.close();
    }
});

void test('correcting an entry replaces its vector rather than leaving a stale one', async () => {
    // `collection.update` merges, so omitting the key would silently preserve a
    // vector that no longer describes the stored text.
    const harness = await vectorHarness();
    try {
        const writer = context({userId: 'u1'});
        const written = await harness.memory.remember({
            candidates: [{
                ref: 'a',
                entity: 'VectorNote',
                data: {title: 'Учёт', body: 'Первая версия правил учёта.'},
                relations: [],
            }],
        }, writer);
        const before = await harness.store.nodes.VectorNote.getById(written.entries[0].id);

        const corrected = await harness.memory.correct({
            entity: 'VectorNote',
            id: written.entries[0].id,
            expectedVersion: written.entries[0].version,
            data: {body: 'Совершенно другая тема: развёртывание сервиса.'},
            reason: 'wrong',
        }, writer);

        const after = await harness.store.nodes.VectorNote.getById(corrected.entry.id);
        assert.ok(before !== null && before !== undefined && after !== null && after !== undefined);
        assert.notDeepEqual(after[MEMORY_EMBEDDING_FIELD], before[MEMORY_EMBEDDING_FIELD]);
        assert.notEqual(after[DIGEST_FIELD], before[DIGEST_FIELD]);
    } finally {
        harness.close();
    }
});

void test('an entry written while embedding was off is left without a vector', async () => {
    const harness = await createHarness(undefined, {entities: [VECTOR_NOTE_DESCRIPTOR]});
    try {
        const written = await harness.memory.remember({
            candidates: [{
                ref: 'a',
                entity: 'VectorNote',
                data: {title: 'Deploy checklist', body: 'Restart the worker first.'},
                relations: [],
            }],
        }, context({userId: 'u1'}));

        const stored = await harness.store.nodes.VectorNote.getById(written.entries[0].id);
        assert.ok(stored !== null && stored !== undefined);
        assert.equal(stored[MEMORY_EMBEDDING_FIELD], undefined);
        assert.equal(stored[DIGEST_FIELD], undefined);
    } finally {
        harness.close();
    }
});
