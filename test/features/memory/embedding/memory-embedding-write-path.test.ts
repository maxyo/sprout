import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineEntity} from '@sprout/sdk';
import {z} from 'zod';
import type {AgentConfigService} from '../../../../src/features/agent-configs/agent-config.service';
import type {McpToolContext} from '../../../../src/features/mcp/contracts/mcp-tool.types';
import type {EmbeddingProvider} from '../../../../src/features/memory/embedding/embedding-provider';
import {
    buildEntityDefinition,
    embeddingDigestProperty,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../../src/features/memory/memory-graph-schema';
import {toNodeProps, toPayload} from '../../../../src/features/memory/memory-node-mapping';
import {MemoryService} from '../../../../src/features/memory/memory.service';
import {MemoryAccessStampService} from '../../../../src/features/memory/memory-access-stamp.service';
import type {MemoryGraphService} from '../../../../src/features/memory/memory-graph.service';
import type {
    MemoryStore,
    MemoryStoreNode,
} from '../../../../src/features/memory/memory-store.types';
import {MEMORY_TOMBSTONE_KIND} from '../../../../src/features/memory/memory-tombstone';
import {MemoryExpansionService} from '../../../../src/features/memory/retrieval/memory-expansion.service';
import {MemoryRetrievalService} from '../../../../src/features/memory/retrieval/memory-retrieval.service';
import {MemoryUserContextService} from '../../../../src/features/memory/retrieval/memory-user-context.service';
import {MemoryStandingContextService} from '../../../../src/features/memory/retrieval/memory-standing-context.service';
import {
    FULL_ACCESS_POLICY,
    memoryEmbeddingService,
    memoryServiceWithTestSeed,
    memoryTestSeedWriter,
    memoryTestConfig,
} from '../memory-harness';

const DIMENSIONS = 3;
const FIELD = 'sproutEmbedding';
const DIGEST_FIELD = embeddingDigestProperty(FIELD);

const NOTE = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/write-path-note',
    name: 'Note',
    description: 'A remembered fact.',
    schema: z.object({title: z.string(), body: z.string()}).strict(),
    searchable: ['title', 'body'],
    embeddings: [{field: FIELD, dimensions: DIMENSIONS}],
}), () => undefined);

const TEAM = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/write-path-team',
    name: 'Team',
    description: 'The canonical team boundary.',
    schema: z.object({
        key: z.string(),
        name: z.string(),
        summary: z.string(),
        links: z.array(z.string()),
        tags: z.array(z.string()),
    }).strict(),
    identity: ['key'],
}), () => undefined);

/**
 * A store that reports whether control is currently inside a transaction.
 *
 * The flag is the whole point of this file: better-sqlite3 is synchronous and a
 * transaction holds the database's write lock for its entire duration, so an
 * awaited HTTP call inside one serializes every other memory write in the
 * process behind this request's network latency. Nothing in the type system
 * prevents that, so a test has to.
 */
class TransactionFlaggingStore {
    inTransaction = false;
    hybridCalls = 0;
    readonly rows = new Map<string, MemoryStoreNode>();
    readonly teamRows = new Map<string, MemoryStoreNode>();
    readonly tombstones = new Map<string, MemoryStoreNode>();
    readonly writes: Record<string, unknown>[] = [];

    readonly nodes: Readonly<Record<string, unknown>>;
    readonly edges: Readonly<Record<string, unknown>>;
    readonly search: MemoryStore['search'];

    constructor() {
        this.nodes = {
            Note: this.collection('Note', this.rows, true),
            Team: this.collection('Team', this.teamRows, false),
            [MEMORY_TOMBSTONE_KIND]: this.collection(
                MEMORY_TOMBSTONE_KIND,
                this.tombstones,
                false,
            ),
        };
        this.edges = {};
        this.search = {
            fulltext: () => Promise.resolve([]),
            hybrid: (_kind, options) => {
                this.hybridCalls += 1;
                const rows = [...this.rows.values()].filter(
                    (row) => Array.isArray(row[options.vector.fieldPath]),
                );
                return Promise.resolve(rows.map((row, index) => ({
                    node: row,
                    score: 1,
                    rank: index + 1,
                    vector: {node: row, score: 1, rank: index + 1},
                })));
            },
        };
    }

    transaction<T>(run: (transaction: unknown) => Promise<T>): Promise<T> {
        this.inTransaction = true;
        return run(this).finally(() => {
            this.inTransaction = false;
        });
    }

    materializeIndexes(): Promise<unknown> {
        return Promise.resolve(undefined);
    }

    reembedVectorField(): Promise<Readonly<{recreated: boolean; reembedded: number}>> {
        return Promise.resolve({recreated: false, reembedded: 0});
    }

    private collection(
        kind: string,
        rows: Map<string, MemoryStoreNode>,
        recordWrites: boolean,
    ): Record<string, unknown> {
        const write = (id: string, props: Readonly<Record<string, unknown>>): MemoryStoreNode => {
            if (recordWrites) this.writes.push({...props});
            const existing = rows.get(id);
            const merged: Record<string, unknown> = {...(existing ?? {})};
            for (const [property, value] of Object.entries(props)) {
                if (value === undefined) {
                    delete merged[property];
                } else {
                    merged[property] = value;
                }
            }
            const node: MemoryStoreNode = {
                ...merged,
                id,
                kind,
                meta: {version: 1, createdAt: 'now', updatedAt: 'now'},
            };
            rows.set(id, node);
            return node;
        };
        return {
            create: (props: Readonly<Record<string, unknown>>, options?: Readonly<{id?: string}>) =>
                Promise.resolve(write(options?.id ?? `${kind.toLowerCase()}-${String(rows.size + 1)}`, props)),
            update: (id: string, props: Readonly<Record<string, unknown>>) =>
                Promise.resolve(write(id, props)),
            upsertById: (id: string, props: Readonly<Record<string, unknown>>) =>
                Promise.resolve(write(id, props)),
            getById: (id: string) => Promise.resolve(rows.get(id) ?? null),
            getByIds: (ids: readonly string[]) =>
                Promise.resolve(ids.map((id) => rows.get(id) ?? null)),
            find: () => Promise.resolve([...rows.values()]),
            getOrCreateByConstraint: (
                _constraint: string,
                props: Readonly<Record<string, unknown>>,
            ) => {
                const existing = [...rows.values()].find((row) => row.key === props.key);
                return existing === undefined
                    ? Promise.resolve({
                        action: 'created',
                        node: write(`${kind.toLowerCase()}-${String(rows.size + 1)}`, props),
                    })
                    : Promise.resolve({action: 'found', node: existing});
            },
            delete: () => Promise.resolve(undefined),
            hardDelete: () => Promise.resolve(undefined),
        };
    }
}

/** Refuses to be called while the store says a transaction is open. */
function transactionAwareProvider(store: TransactionFlaggingStore): EmbeddingProvider {
    return {
        model: 'fake-model',
        dimensions: DIMENSIONS,
        embed: (texts) => {
            assert.equal(
                store.inTransaction,
                false,
                'the embedding provider was awaited inside store.transaction; '
                + 'better-sqlite3 holds the write lock for the whole transaction, so this '
                + 'serializes every other memory write behind one HTTP round trip',
            );
            return Promise.resolve(texts.map((_text, index) => [index, index + 1, index + 2]));
        },
    };
}

function buildService(
    store: TransactionFlaggingStore,
    provider: EmbeddingProvider,
): MemoryService {
    const entities = new Map<string, MemoryEntityDefinition>([['Note', NOTE], ['Team', TEAM]]);
    const relations = new Map<string, MemoryRelationDefinition>();
    const graph = {
        requireForTeam: () => Promise.resolve({
            activationDigest: 'test',
            definitions: {activationDigest: 'test', entities, relations},
            store: store as unknown as MemoryStore,
            vectorEnabled: true,
        }),
    } as unknown as MemoryGraphService;
    const config = memoryTestConfig({
        memoryVectorEnabled: true,
        memoryEmbeddingEnabled: true,
        memoryEmbeddingDimensions: DIMENSIONS,
    });
    return memoryServiceWithTestSeed((register) => new MemoryService(
        graph,
        config,
        {byName: () => ({memory: FULL_ACCESS_POLICY})} as unknown as AgentConfigService,
        new MemoryRetrievalService(config),
        new MemoryExpansionService(config),
        new MemoryUserContextService(),
        new MemoryStandingContextService(),
        memoryEmbeddingService(provider, {memoryEmbeddingDimensions: DIMENSIONS}),
        new MemoryAccessStampService(config),
        register,
    ));
}

const CONTEXT: McpToolContext = {agentName: 'assistant', userId: 'u1', teamId: 'T1'};

void test('remember embeds before the transaction, never inside it', async () => {
    const store = new TransactionFlaggingStore();
    const memory = buildService(store, transactionAwareProvider(store));

    const result = await memory.remember({
        candidates: [
            {ref: 'a', entity: 'Note', data: {title: 'One', body: 'First'}, relations: []},
            {ref: 'b', entity: 'Note', data: {title: 'Two', body: 'Second'}, relations: []},
        ],
    }, CONTEXT);

    assert.equal(result.entries.length, 2);
    for (const props of store.writes) {
        assert.ok(Array.isArray(props[FIELD]), 'every written row carries its vector');
        assert.equal(typeof props[DIGEST_FIELD], 'string');
    }
});

void test('one remember of many candidates is one batched provider call', async () => {
    // Per-candidate calls inside a loop would multiply the latency the write
    // path pays by the batch size for no gain: the provider batches natively.
    const store = new TransactionFlaggingStore();
    let calls = 0;
    const memory = buildService(store, {
        model: 'fake-model',
        dimensions: DIMENSIONS,
        embed: (texts) => {
            calls += 1;
            return Promise.resolve(texts.map(() => [1, 2, 3]));
        },
    });

    await memory.remember({
        candidates: [
            {ref: 'a', entity: 'Note', data: {title: 'One', body: 'First'}, relations: []},
            {ref: 'b', entity: 'Note', data: {title: 'Two', body: 'Second'}, relations: []},
            {ref: 'c', entity: 'Note', data: {title: 'Three', body: 'Third'}, relations: []},
        ],
    }, CONTEXT);

    assert.equal(calls, 1);
});

void test('memory mutations forward the MCP cancellation signal and never enter the transaction', async () => {
    for (const operation of ['remember', 'correct'] as const) {
        const store = new TransactionFlaggingStore();
        const controller = new AbortController();
        const reason = new Error(`cancel ${operation}`);
        let calls = 0;
        const memory = buildService(store, {
            model: 'fake-model',
            dimensions: DIMENSIONS,
            embed: (texts, options) => {
                calls += 1;
                assert.equal(options?.signal, controller.signal);
                controller.abort(reason);
                return Promise.resolve(texts.map(() => [1, 2, 3]));
            },
        });
        let request: Promise<unknown>;
        if (operation === 'remember') {
            request = memory.remember({
                candidates: [{
                    ref: 'cancelled',
                    entity: 'Note',
                    data: {title: 'Cancelled', body: 'Must not be written.'},
                    relations: [],
                }],
            }, {...CONTEXT, signal: controller.signal});
        } else {
            store.rows.set('cancelled-correction', {
                ...toNodeProps(NOTE, {title: 'Original', body: 'Must stay unchanged.'}),
                id: 'cancelled-correction',
                kind: 'Note',
                meta: {version: 1, createdAt: 'before', updatedAt: 'before'},
            });
            request = memory.correct({
                entity: 'Note',
                id: 'cancelled-correction',
                expectedVersion: 1,
                data: {body: 'Cancelled replacement.'},
                reason: 'wrong',
            }, {...CONTEXT, signal: controller.signal});
        }

        await assert.rejects(request, (error: unknown) => error === reason);
        assert.equal(calls, 1);
        assert.equal(store.writes.length, 0);
    }
});

void test('recall forwards cancellation to query embedding and performs no read-side stamp', async () => {
    const store = new TransactionFlaggingStore();
    const controller = new AbortController();
    const reason = new Error('cancel recall');
    let calls = 0;
    const memory = buildService(store, {
        model: 'fake-model',
        dimensions: DIMENSIONS,
        embed: (texts, options) => {
            calls += 1;
            assert.equal(options?.signal, controller.signal);
            controller.abort(reason);
            return Promise.resolve(texts.map(() => [1, 2, 3]));
        },
    });

    await assert.rejects(
        memory.recall({query: 'cancelled query'}, {...CONTEXT, signal: controller.signal}),
        (error: unknown) => error === reason,
    );

    assert.equal(calls, 1);
    assert.equal(store.hybridCalls, 0);
    assert.equal(store.writes.length, 0);
});

void test('event projection writes stay lexical and leave vectors to backfill', async () => {
    const store = new TransactionFlaggingStore();
    let calls = 0;
    const memory = buildService(store, {
        model: 'fake-model',
        dimensions: DIMENSIONS,
        embed: (texts) => {
            calls += 1;
            return Promise.resolve(texts.map(() => [1, 2, 3]));
        },
    });

    const result = await memory.rememberForProjection({
        candidates: [{
            ref: 'episode',
            entity: 'Note',
            data: {title: 'Projected run', body: 'Stored from a terminal event.'},
            relations: [],
        }],
    }, {
        origin: {kind: 'workflow', workflowName: 'deploy', runId: 'run-1', stepId: 'projection'},
        workflowRun: {id: 'run-1', workflowName: 'deploy'},
        userId: 'u1',
        teamId: 'T1',
    });

    assert.equal(result.entries.length, 1);
    assert.equal(calls, 0);
    assert.equal(store.writes[0]?.[FIELD], undefined);
    assert.equal(store.writes[0]?.[DIGEST_FIELD], undefined);
});

void test('correct embeds before the transaction too', async () => {
    const store = new TransactionFlaggingStore();
    const memory = buildService(store, transactionAwareProvider(store));

    const written = await memory.remember({
        candidates: [{ref: 'a', entity: 'Note', data: {title: 'One', body: 'First'}, relations: []}],
    }, CONTEXT);
    store.writes.length = 0;

    const corrected = await memory.correct({
        entity: 'Note',
        id: written.entries[0].id,
        expectedVersion: written.entries[0].version,
        data: {body: 'Corrected body'},
        reason: 'wrong',
    }, CONTEXT);

    assert.notEqual(corrected.entry.id, written.entries[0].id);
    assert.equal(store.writes.length, 2);
    assert.ok(Array.isArray(store.writes[0][FIELD]));
});

void test('unsafe legacy content never reaches embeddings through merge-based writes', async () => {
    const operations = [
        (memory: MemoryService, id: string, version: number) => memory.correct({
            entity: 'Note',
            id,
            expectedVersion: version,
            data: {title: 'Safe correction'},
            reason: 'wrong',
        }, CONTEXT),
        (memory: MemoryService, id: string, _version: number) => memoryTestSeedWriter(memory).save({
            entity: 'Note',
            id,
            data: {title: 'Safe save delta'},
        }, CONTEXT),
        (memory: MemoryService, id: string, _version: number) => memoryTestSeedWriter(memory).update({
            entity: 'Note',
            id,
            data: {title: 'Safe update delta'},
        }, CONTEXT),
    ] as const;

    for (const [index, operation] of operations.entries()) {
        const store = new TransactionFlaggingStore();
        const id = `unsafe-legacy-${index}`;
        const seeded: MemoryStoreNode = {
            ...toNodeProps(NOTE, {
                title: 'Imported legacy row',
                body: 'Imported token sk-legacy-secret-123456 must stay local.',
            }),
            id,
            kind: 'Note',
            meta: {version: 7, createdAt: 'before', updatedAt: 'before'},
        };
        store.rows.set(id, seeded);
        let embeddingCalls = 0;
        const memory = buildService(store, {
            model: 'fake-model',
            dimensions: DIMENSIONS,
            embed: (texts) => {
                embeddingCalls += 1;
                return Promise.resolve(texts.map(() => [1, 2, 3]));
            },
        });

        await assert.rejects(
            operation(memory, id, seeded.meta.version),
            /sensitive content/u,
        );
        assert.equal(embeddingCalls, 0);
        assert.equal(store.writes.length, 0);
        assert.deepEqual(store.rows.get(id), seeded);
    }
});

void test('a failed embedding stores the entry without a vector rather than failing the write', async () => {
    const store = new TransactionFlaggingStore();
    const memory = buildService(store, {
        model: 'fake-model',
        dimensions: DIMENSIONS,
        embed: () => Promise.reject(new Error('provider is down')),
    });

    const result = await memory.remember({
        candidates: [{ref: 'a', entity: 'Note', data: {title: 'One', body: 'First'}, relations: []}],
    }, CONTEXT);

    assert.equal(result.entries.length, 1);
    assert.equal(store.writes[0][FIELD], undefined);
    // Neither key is written: a digest without its vector would mark the row
    // current and hide it from `--stale-only` backfill forever.
    assert.equal(store.writes[0][DIGEST_FIELD], undefined);
});

void test('a failed re-embed unsets the old vector before hybrid recall can use it', async () => {
    const store = new TransactionFlaggingStore();
    let calls = 0;
    const memory = buildService(store, {
        model: 'fake-model',
        dimensions: DIMENSIONS,
        embed: (texts) => {
            calls += 1;
            if (calls === 2) {
                return Promise.reject(new Error('provider failed during semantic update'));
            }
            return Promise.resolve(texts.map(() => [1, 2, 3]));
        },
    });
    const seed = memoryTestSeedWriter(memory);
    const created = await seed.save({
        entity: 'Note',
        id: 'semantic-note',
        data: {title: 'Original title', body: 'Original body'},
    }, CONTEXT);
    assert.ok(Array.isArray(store.rows.get(created.id)?.[FIELD]));

    await seed.update({
        entity: 'Note',
        id: created.id,
        data: {body: 'Semantically different body'},
    }, CONTEXT);

    const updated = store.rows.get(created.id);
    assert.ok(updated !== undefined);
    assert.equal(FIELD in updated, false);
    assert.equal(DIGEST_FIELD in updated, false);

    const recalled = await memory.search({query: 'original semantic meaning'}, CONTEXT);
    assert.equal(store.hybridCalls, 1);
    assert.deepEqual(recalled, []);
});

void test('a slot declared at a width this runtime does not produce is left alone', async () => {
    const store = new TransactionFlaggingStore();
    const memory = buildService(store, {
        model: 'fake-model',
        dimensions: DIMENSIONS + 1,
        embed: () => Promise.reject(new Error('must not be called')),
    });

    await memory.remember({
        candidates: [{ref: 'a', entity: 'Note', data: {title: 'One', body: 'First'}, relations: []}],
    }, CONTEXT);

    assert.equal(store.writes[0][FIELD], undefined);
});

void test('an agent cannot hand the store a vector even through a non-strict schema', () => {
    // `payloadSchema` is the primary guard, but a package that forgot `.strict()`
    // would let an unknown key survive parsing untouched. Writing a vector is a
    // memory-owned act, so the mapping drops both keys unconditionally.
    const loose = buildEntityDefinition('@sprout/test', defineEntity({
        id: 'sprout://entities/write-path-loose',
        name: 'Loose',
        description: 'A schema that never called strict().',
        schema: z.object({title: z.string()}),
        searchable: ['title'],
        embeddings: [{field: FIELD, dimensions: DIMENSIONS}],
    }), () => undefined);

    const props = toNodeProps(loose, {
        title: 'Injected',
        [FIELD]: [9, 9, 9],
        [DIGEST_FIELD]: 'forged',
    });

    assert.deepEqual(props, {title: 'Injected'});
});

void test('the slot and its digest never appear in a payload handed back to a caller', () => {
    const node: MemoryStoreNode = {
        id: 'n1',
        kind: 'Note',
        title: 'One',
        body: 'First',
        [FIELD]: [1, 2, 3],
        [DIGEST_FIELD]: 'abc',
        meta: {version: 1, createdAt: 'now', updatedAt: 'now'},
    };
    assert.deepEqual(toPayload(NOTE, node), {title: 'One', body: 'First'});
});

void test('the embedding slot is absent from the entity payload schema by construction', () => {
    assert.deepEqual(Object.keys(NOTE.payloadSchema.shape).sort(), ['body', 'title']);
    // ...and the materialized node schema is where it lives instead.
    const nodeShape = Object.keys(
        (NOTE.nodeType as unknown as {schema: z.ZodObject}).schema.shape,
    );
    assert.ok(nodeShape.includes(FIELD));
    assert.ok(nodeShape.includes(DIGEST_FIELD));
});
