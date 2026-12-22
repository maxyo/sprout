import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {
    MemoryFulltextHit,
    MemoryFulltextOptions,
    MemoryHybridHit,
    MemoryHybridOptions,
    MemoryNodeAccessor,
    MemoryPredicate,
    MemoryStore,
    MemoryStoreNode,
} from '../../../../src/features/memory/memory-store.types';
import {MemoryRetrievalService} from '../../../../src/features/memory/retrieval/memory-retrieval.service';
import {MemoryUnavailableError} from '../../../../src/features/memory/memory.contracts';
import {buildEntityDefinition} from '../../../../src/features/memory/memory-graph-schema';
import {defineEntity, MEMORY_EMBEDDING_FIELD} from '@sprout/sdk';
import {z} from 'zod';
import {context, createHarness, memoryTestConfig} from '../memory-harness';

const NOTE = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/retrieval-note',
    name: 'Note',
    description: 'A remembered fact.',
    schema: z.object({title: z.string(), body: z.string()}).strict(),
    searchable: ['title', 'body'],
}), () => undefined);

const TICKET = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/retrieval-ticket',
    name: 'Ticket',
    description: 'A ticket.',
    schema: z.object({title: z.string()}).strict(),
    searchable: ['title'],
}), () => undefined);

const EMBEDDED_NOTE = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/retrieval-embedded-note',
    name: 'EmbeddedNote',
    description: 'A remembered fact with an embedding.',
    schema: z.object({title: z.string(), body: z.string()}).strict(),
    searchable: ['title', 'body'],
    embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: 3}],
}), () => undefined);

const ALLOW_ALL = (accessor: MemoryNodeAccessor): MemoryPredicate =>
    accessor.id.isNotNull();

function node(id: string, updatedAt = '2026-01-01T00:00:00.000Z'): MemoryStoreNode {
    return {
        id,
        kind: 'Note',
        title: `title ${id}`,
        body: `body ${id}`,
        meta: {version: 1, createdAt: updatedAt, updatedAt},
    };
}

function fakeStore(
    fulltext: (kind: string, options: MemoryFulltextOptions) => Promise<readonly MemoryFulltextHit[]>,
): MemoryStore {
    return {
        nodes: {},
        edges: {},
        search: {fulltext},
        transaction: <T>(run: (transaction: never) => Promise<T>) => run(undefined as never),
    } as unknown as MemoryStore;
}

function fakeHybridStore(
    fulltext: (kind: string, options: MemoryFulltextOptions) => Promise<readonly MemoryFulltextHit[]>,
    hybrid: (kind: string, options: MemoryHybridOptions) => Promise<readonly MemoryHybridHit[]>,
): MemoryStore {
    return {
        nodes: {},
        edges: {},
        search: {fulltext, hybrid},
        transaction: <T>(run: (transaction: never) => Promise<T>) => run(undefined as never),
    } as unknown as MemoryStore;
}

void test('a punctuation-only query costs no store call and returns nothing', async () => {
    let calls = 0;
    const service = new MemoryRetrievalService(memoryTestConfig());
    const store = fakeStore(() => {
        calls += 1;
        return Promise.resolve([]);
    });

    const hits = await service.search({
        store,
        entities: [NOTE],
        query: '...',
        limit: 10,
        where: ALLOW_ALL,
    });

    assert.deepEqual(hits, []);
    // The point of the guard: `raw` with an empty expression is a bare
    // SqliteError, so there must be no call at all.
    assert.equal(calls, 0);
});

void test('one kind failing costs that kind its hits and nothing else', async () => {
    const service = new MemoryRetrievalService(memoryTestConfig());
    const store = fakeStore((kind) => {
        if (kind === 'Ticket') return Promise.reject(new Error('no such column: whatever'));
        return Promise.resolve([{node: node('n1'), score: -1.2, rank: 0}]);
    });

    const hits = await service.search({
        store,
        entities: [NOTE, TICKET],
        query: 'deploy cache',
        limit: 10,
        where: ALLOW_ALL,
    });

    assert.deepEqual(hits.map((entry) => entry.id), ['n1']);
});

void test('every retrieval pass failing reports unavailable instead of a successful empty recall', async () => {
    const service = new MemoryRetrievalService(memoryTestConfig());
    const store = fakeStore(() => Promise.reject(new Error('index is gone')));
    await assert.rejects(service.search({
        store,
        entities: [NOTE, TICKET],
        query: 'deploy cache',
        limit: 10,
        where: ALLOW_ALL,
    }), MemoryUnavailableError);
});

void test('a successful empty pass remains distinguishable from total retrieval failure', async () => {
    const service = new MemoryRetrievalService(memoryTestConfig());
    const store = fakeStore((kind) => kind === 'Ticket'
        ? Promise.reject(new Error('index is gone'))
        : Promise.resolve([]));
    const hits = await service.search({
        store,
        entities: [NOTE, TICKET],
        query: 'deploy cache',
        limit: 10,
        where: ALLOW_ALL,
    });
    assert.deepEqual(hits, []);
});

void test('a kind with no searchable field is skipped without a store call', async () => {
    const plain = buildEntityDefinition('@sprout/test', defineEntity({
        id: 'sprout://entities/retrieval-plain',
        name: 'Plain',
        description: 'No searchable field.',
        schema: z.object({value: z.string()}).strict(),
    }), () => undefined);

    let calls = 0;
    const service = new MemoryRetrievalService(memoryTestConfig());
    const store = fakeStore(() => {
        calls += 1;
        return Promise.resolve([]);
    });
    await service.search({store, entities: [plain], query: 'deploy', limit: 10, where: ALLOW_ALL});
    assert.equal(calls, 0);
});

void test('global recency does not reorder entries the lexical passes rank identically', async () => {
    const service = new MemoryRetrievalService(memoryTestConfig());
    const store = fakeStore(() => Promise.resolve([
        {node: node('old', '2025-06-01T00:00:00.000Z'), score: -1, rank: 0},
        {node: node('new', '2026-05-31T00:00:00.000Z'), score: -1, rank: 1},
    ]));

    const hits = await service.search({
        store,
        entities: [NOTE],
        query: 'deploy cache',
        limit: 10,
        where: ALLOW_ALL,
    });
    assert.deepEqual(hits.map((entry) => entry.id), ['old', 'new']);
});

void test('rejected candidates do not consume the final result limit', async () => {
    const service = new MemoryRetrievalService(memoryTestConfig());
    const store = fakeStore(() => Promise.resolve([
        {node: node('unsafe', '2026-05-31T00:00:00.000Z'), score: -1, rank: 0},
        {node: node('safe', '2026-05-30T00:00:00.000Z'), score: -1, rank: 1},
    ]));

    const hits = await service.search({
        store,
        entities: [NOTE],
        query: 'deploy cache',
        limit: 1,
        where: ALLOW_ALL,
        accept: (_entity, candidate) => candidate.id !== 'unsafe',
    });

    assert.deepEqual(hits.map((entry) => entry.id), ['safe']);
});

void test('the loose pass runs as a second, lower-weighted source per kind', async () => {
    const expressions: string[] = [];
    const service = new MemoryRetrievalService(memoryTestConfig());
    const store = fakeStore((_, options) => {
        expressions.push(options.query);
        assert.equal(options.mode, 'raw');
        return Promise.resolve([]);
    });
    await service.search({
        store,
        entities: [NOTE],
        query: 'деплой кэша',
        limit: 10,
        where: ALLOW_ALL,
    });
    assert.deepEqual(expressions, [
        '("деплой кэша") OR ("депло"* AND "кэша")',
        '("депло"*) OR ("кэша")',
    ]);
});

void test('turning the loose weight off leaves exactly one pass per kind', async () => {
    const expressions: string[] = [];
    const service = new MemoryRetrievalService(memoryTestConfig({memoryRetrievalLooseWeight: 0}));
    const store = fakeStore((_, options) => {
        expressions.push(options.query);
        return Promise.resolve([]);
    });
    await service.search({
        store,
        entities: [NOTE],
        query: 'деплой кэша',
        limit: 10,
        where: ALLOW_ALL,
    });
    assert.equal(expressions.length, 1);
});

void test('strict lexical recall remains an independent vote beside hybrid retrieval', async () => {
    const exact = {...node('exact'), kind: 'EmbeddedNote', title: 'Rack Fest'};
    const semantic = {...node('semantic'), kind: 'EmbeddedNote', title: 'Racing event'};
    const store = fakeHybridStore(
        (_kind, options) => Promise.resolve(options.query.includes(' AND ')
            ? [{node: exact, score: -10, rank: 1}]
            : [
                {node: exact, score: -10, rank: 1},
                {node: semantic, score: -1, rank: 2},
            ]),
        () => Promise.resolve([{
            node: semantic,
            score: 1,
            rank: 1,
            vector: {node: semantic, score: 0.99, rank: 1},
        }]),
    );
    const service = new MemoryRetrievalService(memoryTestConfig({
        memoryRetrievalWeights: {
            relevance: 1,
            similarity: 0,
            importance: 0,
        },
    }));

    const hits = await service.search({
        store,
        entities: [EMBEDDED_NOTE],
        query: 'Rack Fest event',
        queryVector: [1, 0, 0],
        limit: 10,
        where: ALLOW_ALL,
    });

    assert.deepEqual(hits.map((hit) => hit.id), ['exact', 'semantic']);
});

void test('recall finds a Russian entry through an inflected query it used to miss', async () => {
    const harness = await createHarness();
    const caller = context({teamId: 'T1', userId: 'U1'});
    try {
        await harness.seed.save({
            entity: 'Note',
            data: {
                title: 'Кэширование артефактов',
                body: 'Мы кэшируем артефакты сборки в общем томе, чтобы деплой был быстрее.',
            },
        }, caller);

        // Before this batch these queries went to FTS5 as exact terms under
        // `websearch` and returned nothing: porter stems Latin only.
        for (const query of ['кэшировании', 'кэшировать', 'кэширования']) {
            const hits = await harness.memory.search({query}, caller);
            assert.equal(hits.length, 1, query);
            assert.equal(hits[0].data.title, 'Кэширование артефактов');
        }
    } finally {
        harness.close();
    }
});

void test('recall still finds the exact word it always did', async () => {
    const harness = await createHarness();
    const caller = context({teamId: 'T1', userId: 'U1'});
    try {
        await harness.seed.save({
            entity: 'Note',
            data: {title: 'WAL mode', body: 'Memory opens its database with WAL journaling.'},
        }, caller);
        const hits = await harness.memory.search({query: 'journaling'}, caller);
        assert.equal(hits.length, 1);
        assert.equal(hits[0].data.title, 'WAL mode');
    } finally {
        harness.close();
    }
});
