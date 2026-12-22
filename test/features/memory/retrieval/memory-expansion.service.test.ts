import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineEntity, defineRelation} from '@sprout/sdk';
import {z} from 'zod';
import type {MemoryNodeRef} from '../../../../src/features/memory/memory.contracts';
import type {
    MemoryEdgeCollection,
    MemoryNodeCollection,
    MemoryStore,
} from '../../../../src/features/memory/memory-store.types';
import {MemoryExpansionService} from '../../../../src/features/memory/retrieval/memory-expansion.service';
import {
    buildEntityDefinition,
    buildRelationDefinition,
    MEMORY_RETRACTED_PROPERTY,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../../src/features/memory/memory-graph-schema';
import {context, createHarness, memoryTestConfig, NOTE_DESCRIPTOR, RELATES_TO_DESCRIPTOR} from '../memory-harness';

function definitions(): Readonly<{
    entities: ReadonlyMap<string, MemoryEntityDefinition>;
    relations: ReadonlyMap<string, MemoryRelationDefinition>;
}> {
    const entities = new Map<string, MemoryEntityDefinition>([[
        NOTE_DESCRIPTOR.name,
        buildEntityDefinition('@sprout/test', NOTE_DESCRIPTOR, () => undefined),
    ]]);
    const relations = new Map<string, MemoryRelationDefinition>([[
        RELATES_TO_DESCRIPTOR.name,
        buildRelationDefinition('@sprout/test', RELATES_TO_DESCRIPTOR, entities),
    ]]);
    return {entities, relations};
}

type Counters = Readonly<{edgeReads: number; nodeReads: number}>;

/**
 * Wraps a live store so the number of round trips can be asserted. Proxies
 * rather than spreads: the store's collection maps are resolved lazily, so
 * enumerating them up front yields nothing.
 */
function counting(store: MemoryStore): Readonly<{store: MemoryStore; counters: Counters}> {
    const counters = {edgeReads: 0, nodeReads: 0};
    const edges = new Proxy(store.edges, {
        get: (target, name: string): MemoryEdgeCollection | undefined => {
            const collection = target[name];
            if (collection === undefined) return undefined;
            return {
                ...collection,
                bulkFindFrom: (...args: Parameters<MemoryEdgeCollection['bulkFindFrom']>) => {
                    counters.edgeReads += 1;
                    return collection.bulkFindFrom(...args);
                },
                bulkFindTo: (...args: Parameters<MemoryEdgeCollection['bulkFindTo']>) => {
                    counters.edgeReads += 1;
                    return collection.bulkFindTo(...args);
                },
            };
        },
    });
    const nodes = new Proxy(store.nodes, {
        get: (target, name: string): MemoryNodeCollection | undefined => {
            const collection = target[name];
            if (collection === undefined) return undefined;
            return {
                ...collection,
                getByIds: (ids: readonly string[]) => {
                    counters.nodeReads += 1;
                    return collection.getByIds(ids);
                },
            };
        },
    });
    return {
        store: {...store, edges, nodes} as unknown as MemoryStore,
        counters: counters as Counters,
    };
}

const CALLER = context({teamId: 'T1', userId: 'U1'});

const EXPANSION_ENTITY_SCHEMA = z.object({name: z.string().min(1)}).strict();
const SERVICE_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-expansion-service',
    name: 'Service',
    description: 'A service used as an expansion seed.',
    schema: EXPANSION_ENTITY_SCHEMA,
});
const PROJECT_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-expansion-project',
    name: 'Project',
    description: 'A project related to a service.',
    schema: EXPANSION_ENTITY_SCHEMA,
});
const ENVIRONMENT_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-expansion-environment',
    name: 'Environment',
    description: 'An environment related to a service.',
    schema: EXPANSION_ENTITY_SCHEMA,
});
const REPOSITORY_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/test-expansion-repository',
    name: 'Repository',
    description: 'A repository related to a service.',
    schema: EXPANSION_ENTITY_SCHEMA,
});
const SERVICE_PROJECT_RELATION = defineRelation({
    id: 'sprout://relations/test-service-project',
    name: 'serviceProject',
    description: 'Connects a service to its project.',
    from: ['Service'],
    to: ['Project'],
    expansion: {direction: 'out', transit: false, priority: 30},
});
const SERVICE_ENVIRONMENT_RELATION = defineRelation({
    id: 'sprout://relations/test-service-environment',
    name: 'serviceEnvironment',
    description: 'Connects a service to its environment.',
    from: ['Service'],
    to: ['Environment'],
    expansion: {direction: 'out', transit: false, priority: 20},
});
const SERVICE_REPOSITORY_RELATION = defineRelation({
    id: 'sprout://relations/test-service-repository',
    name: 'serviceRepository',
    description: 'Connects a service to its repository.',
    from: ['Service'],
    to: ['Repository'],
    expansion: {direction: 'out', transit: false, priority: 10},
});
const ENGINE_HUB_RELATION = defineRelation({
    id: 'sprout://relations/test-belongs-to-team',
    name: 'belongsToTeam',
    description: 'A deliberately expandable descriptor for denylist regression coverage.',
    from: [],
    to: ['Team'],
    expansion: {direction: 'both', transit: true, priority: 100},
});
const UNLISTED_RELATION = defineRelation({
    id: 'sprout://relations/test-unlisted-neighbor',
    name: 'unlistedNeighbor',
    description: 'A relation without an expansion descriptor.',
    from: ['Service'],
    to: ['Note'],
});

void test('expansion follows only whitelisted domain edges and never reads engine hub edges', async () => {
    const harness = await createHarness(undefined, {
        entities: [
            SERVICE_DESCRIPTOR,
            PROJECT_DESCRIPTOR,
            ENVIRONMENT_DESCRIPTOR,
            REPOSITORY_DESCRIPTOR,
        ],
        relations: [
            SERVICE_PROJECT_RELATION,
            SERVICE_ENVIRONMENT_RELATION,
            SERVICE_REPOSITORY_RELATION,
            ENGINE_HUB_RELATION,
            UNLISTED_RELATION,
        ],
    });
    try {
        const service = await harness.seed.save({entity: 'Service', data: {name: 'billing'}}, CALLER);
        const project = await harness.seed.save({entity: 'Project', data: {name: 'commerce'}}, CALLER);
        const environment = await harness.seed.save({
            entity: 'Environment',
            data: {name: 'production'},
        }, CALLER);
        const repository = await harness.seed.save({
            entity: 'Repository',
            data: {name: 'billing-api'},
        }, CALLER);
        const team = await harness.seed.save({
            entity: 'Team',
            data: {key: 'team:T1', name: 'Team T1', summary: 'Expansion hub'},
        }, CALLER);
        const noise = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Unlisted noise', body: 'Must never enter expansion.'},
        }, CALLER);
        for (const [relation, target] of [
            ['serviceProject', project],
            ['serviceEnvironment', environment],
            ['serviceRepository', repository],
            ['belongsToTeam', team],
            ['unlistedNeighbor', noise],
        ] as const) {
            await harness.seed.link({
                relation,
                from: {entity: 'Service', id: service.id},
                to: {entity: target.entity, id: target.id},
            }, CALLER);
        }

        const wrapped = counting(harness.store);
        const expanded = await new MemoryExpansionService(memoryTestConfig()).expand({
            store: wrapped.store,
            entities: harness.definitions.entities,
            relations: harness.definitions.relations,
            seeds: [{entity: 'Service', id: service.id}],
            relationNames: [
                'belongsToTeam',
                'serviceEnvironment',
                'serviceProject',
                'serviceRepository',
                'unlistedNeighbor',
            ],
            depth: 2,
            limit: 10,
        });

        assert.deepEqual(
            expanded.map(({relation, node}) => [relation, node.entity, node.data.name]),
            [
                ['serviceProject', 'Project', 'commerce'],
                ['serviceEnvironment', 'Environment', 'production'],
                ['serviceRepository', 'Repository', 'billing-api'],
            ],
        );
        assert.equal(
            wrapped.counters.edgeReads,
            3,
            'hub degree must not matter because its edge collection is never queried',
        );
        assert.equal(wrapped.counters.nodeReads, 3);
    } finally {
        harness.close();
    }
});

void test('the number of store reads scales with relations, not with hits', async () => {
    const harness = await createHarness();
    try {
        const hub = await harness.seed.save({
            entity: 'Note',
            data: {title: 'hub', body: 'the centre of the neighbourhood'},
        }, CALLER);
        const seeds: MemoryNodeRef[] = [{entity: 'Note', id: hub.id}];
        for (let index = 0; index < 12; index += 1) {
            const spoke = await harness.seed.save({
                entity: 'Note',
                data: {title: `spoke ${index}`, body: 'a neighbour of the hub'},
            }, CALLER);
            await harness.seed.link({
                relation: 'relatesTo',
                from: {entity: 'Note', id: hub.id},
                to: {entity: 'Note', id: spoke.id},
            }, CALLER);
            seeds.push({entity: 'Note', id: spoke.id});
        }

        const wrapped = counting(harness.store);
        const {entities, relations} = definitions();
        const service = new MemoryExpansionService(memoryTestConfig());
        const found = await service.expand({
            store: wrapped.store,
            entities,
            relations,
            seeds,
        });

        assert.ok(found.length > 0);
        // Thirteen seeds, one relation kind, two directions: two bulk edge
        // reads, not twenty-six single-endpoint ones.
        assert.equal(wrapped.counters.edgeReads, 2);
        // Hydration is one getByIds per neighbour kind.
        assert.equal(wrapped.counters.nodeReads, 1);
    } finally {
        harness.close();
    }
});

void test('the relation budget is separate from the hit limit and is honoured', async () => {
    const harness = await createHarness();
    try {
        const hub = await harness.seed.save({
            entity: 'Note',
            data: {title: 'hub', body: 'the centre'},
        }, CALLER);
        for (let index = 0; index < 10; index += 1) {
            const spoke = await harness.seed.save({
                entity: 'Note',
                data: {title: `spoke ${index}`, body: 'neighbour'},
            }, CALLER);
            await harness.seed.link({
                relation: 'relatesTo',
                from: {entity: 'Note', id: hub.id},
                to: {entity: 'Note', id: spoke.id},
            }, CALLER);
        }

        const {entities, relations} = definitions();
        const service = new MemoryExpansionService(memoryTestConfig({
            memoryRetrievalRelationLimit: 3,
        }));
        const found = await service.expand({
            store: harness.store,
            entities,
            relations,
            seeds: [{entity: 'Note', id: hub.id}],
        });
        assert.equal(found.length, 3);

        const none = await service.expand({
            store: harness.store,
            entities,
            relations,
            seeds: [{entity: 'Note', id: hub.id}],
            limit: 0,
        });
        assert.deepEqual(none, []);
    } finally {
        harness.close();
    }
});

void test('expansion is identical across conversation sessions in the same team graph', async () => {
    const harness = await createHarness();
    const author = context({teamId: 'T1', userId: 'U1', scopeId: 'S2'});
    try {
        const hub = await harness.seed.save({
            entity: 'Note',
            data: {title: 'hub', body: 'visible start'},
        }, author);
        const hidden = await harness.seed.save({
            entity: 'Note',
            data: {title: 'hidden', body: 'a note owned by another session'},
        }, author);
        const tail = await harness.seed.save({
            entity: 'Note',
            data: {title: 'tail', body: 'two hops away'},
        }, author);
        await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: hub.id},
            to: {entity: 'Note', id: hidden.id},
        }, author);
        await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: hidden.id},
            to: {entity: 'Note', id: tail.id},
        }, author);

        const {entities, relations} = definitions();
        const service = new MemoryExpansionService(memoryTestConfig());
        const found = await service.expand({
            store: harness.store,
            entities,
            relations,
            seeds: [{entity: 'Note', id: hub.id}],
            depth: 2,
        });

        const reached = found.map((relation) => relation.node.data.title);
        assert.ok(reached.includes('hidden'));
        assert.ok(reached.includes('tail'));

        const authorSees = await service.expand({
            store: harness.store,
            entities,
            relations,
            seeds: [{entity: 'Note', id: hub.id}],
            depth: 2,
        });
        assert.deepEqual(
            authorSees.map((relation) => relation.node.data.title),
            found.map((relation) => relation.node.data.title),
        );
    } finally {
        harness.close();
    }
});

void test('relation expansion never resurfaces retracted knowledge', async () => {
    const harness = await createHarness();
    try {
        const hub = await harness.seed.save({
            entity: 'Note',
            data: {title: 'hub', body: 'visible start'},
        }, CALLER);
        const withdrawn = await harness.seed.save({
            entity: 'Note',
            data: {title: 'withdrawn', body: 'the source retracted this'},
        }, CALLER);
        await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: hub.id},
            to: {entity: 'Note', id: withdrawn.id},
        }, CALLER);
        await harness.store.nodes.Note.update(
            withdrawn.id,
            {[MEMORY_RETRACTED_PROPERTY]: true},
        );

        const {entities, relations} = definitions();
        const service = new MemoryExpansionService(memoryTestConfig());
        const found = await service.expand({
            store: harness.store,
            entities,
            relations,
            seeds: [{entity: 'Note', id: hub.id}],
        });

        assert.deepEqual(found, []);
    } finally {
        harness.close();
    }
});

void test('a second hop does reach past a node the caller can read', async () => {
    const harness = await createHarness();
    try {
        const hub = await harness.seed.save({
            entity: 'Note',
            data: {title: 'hub', body: 'visible start'},
        }, CALLER);
        const middle = await harness.seed.save({
            entity: 'Note',
            data: {title: 'middle', body: 'one hop away'},
        }, CALLER);
        const tail = await harness.seed.save({
            entity: 'Note',
            data: {title: 'tail', body: 'two hops away'},
        }, CALLER);
        await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: hub.id},
            to: {entity: 'Note', id: middle.id},
        }, CALLER);
        await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: middle.id},
            to: {entity: 'Note', id: tail.id},
        }, CALLER);

        const {entities, relations} = definitions();
        const service = new MemoryExpansionService(memoryTestConfig());
        const oneHop = await service.expand({
            store: harness.store,
            entities,
            relations,
            seeds: [{entity: 'Note', id: hub.id}],
            depth: 1,
        });
        assert.deepEqual(oneHop.map((relation) => relation.node.data.title), ['middle']);

        const twoHops = await service.expand({
            store: harness.store,
            entities,
            relations,
            seeds: [{entity: 'Note', id: hub.id}],
            depth: 2,
        });
        assert.deepEqual(
            [...new Set(twoHops.map((relation) => relation.node.data.title))].sort(),
            ['hub', 'middle', 'tail'],
        );
    } finally {
        harness.close();
    }
});
