import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createStoreWithSchema} from '@nicia-ai/typegraph';
import {createSqliteBackend} from '@nicia-ai/typegraph/adapters/drizzle/sqlite';
import {defineGraph} from '@nicia-ai/typegraph/core';
import {defineEntity, defineRelation} from '@sprout/sdk';
import Database from 'better-sqlite3';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import {z} from 'zod';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {TeamService} from '../../../src/features/identity/users/team.service';
import type {MetricsSink} from '../../../src/platform/metrics/metrics-sink';
import {MemoryUnavailableError} from '../../../src/features/memory/memory.contracts';
import {buildMemoryGraphConfig} from '../../../src/features/memory/memory-graph-definitions';
import type {MemoryGraphDefinitions} from '../../../src/features/memory/memory-graph-definitions';
import {
    buildEntityDefinition,
    buildRelationDefinition,
    MEMORY_ACCESS_COUNT_PROPERTY,
    MEMORY_CLAIM_SLOT_DIGEST_PROPERTY,
    MEMORY_IMPORTANCE_PROPERTY,
    MEMORY_INVALIDATED_REASON_PROPERTY,
    MEMORY_LAST_ACCESSED_AT_PROPERTY,
    MEMORY_OBSERVED_AT_PROPERTY,
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
    MEMORY_TRUST_TIER_PROPERTY,
    MEMORY_VOLATILITY_PROPERTY,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../src/features/memory/memory-graph-schema';
import type {MemoryGraphService} from '../../../src/features/memory/memory-graph.service';
import type {
    MemoryNodeCollection,
    MemoryStore,
    MemoryStoreNode,
} from '../../../src/features/memory/memory-store.types';
import {MemoryRetentionMetricsService} from '../../../src/features/memory/retention/memory-retention.metrics';
import {
    MemoryRetentionService,
    allocateRetentionPartitionBudgets,
} from '../../../src/features/memory/retention/memory-retention.service';
import {effectiveImportance} from '../../../src/features/memory/retention/memory-retention-ranking';

/**
 * Retention is a system pass: it holds no `McpToolContext`, obeys no agent
 * policy, and reads the whole graph. So this harness wires the service against
 * a real store the way the runtime does — through `buildMemoryGraphConfig`, so
 * registration details cannot drift — and seeds rows directly rather than
 * through `MemoryService`, which is the only way to produce the engine-owned
 * combinations (an automatic entry, a live observation dated last week) that
 * the passes exist to act on.
 */

const HOUR_MS = 60 * 60 * 1_000;
/**
 * Every seed starts its validity window slightly in the past, so a pinned
 * read has an instant to aim at: an entry created and invalidated inside the
 * same millisecond has no window to look into.
 */
const SEED_AGE_MS = 10_000;
const DAY_MS = 24 * HOUR_MS;

const NOTE_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/retention-note',
    name: 'Note',
    description: 'A remembered fact with no natural key, which is why it needs deduplication.',
    schema: z.object({
        title: z.string().min(1).max(200),
        body: z.string().min(1).max(4_000),
    }).strict(),
    searchable: ['title', 'body'],
});

const FACT_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/retention-fact',
    name: 'Fact',
    description: 'A second kind, so per-kind budgeting and grouping are exercised.',
    schema: z.object({statement: z.string().min(1).max(2_000)}).strict(),
    searchable: ['statement'],
    preview: {title: {kind: 'claim'}, summaryField: 'statement'},
    claim: {},
});

const PROTECTED_FACT_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/retention-protected-fact',
    name: 'ProtectedFact',
    description: 'A review-gated claim protected from automatic retirement.',
    schema: z.object({statement: z.string().min(1).max(2_000)}).strict(),
    searchable: ['statement'],
    preview: {title: {kind: 'claim'}, summaryField: 'statement'},
    claim: {},
    review: {automaticFormation: 'confirmation_required'},
    retention: {quarantine: 'protected'},
});

const TEAM_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/retention-team',
    name: 'Team',
    description: 'Canonical retention test team.',
    schema: z.object({
        key: z.string().min(1),
        name: z.string().min(1),
        summary: z.string().min(1),
        platformTeamId: z.string().optional(),
        links: z.array(z.string()).default([]),
        tags: z.array(z.string()).default([]),
    }).strict(),
    identity: ['key'],
});

const ASSERTION_SHAPE = {
    status: z.string().min(1).max(32).optional(),
    validFrom: z.string().min(1).max(64).optional(),
    validUntil: z.string().min(1).max(64).optional(),
    reason: z.string().min(1).max(2_000).optional(),
};

const CONTRADICTS_DESCRIPTOR = defineRelation({
    id: 'sprout://relations/retention-contradicts',
    name: 'contradicts',
    description: 'Two entries that cannot both be true.',
    from: [],
    to: [],
    schema: z.object(ASSERTION_SHAPE).strict(),
});

const SUPERSEDES_DESCRIPTOR = defineRelation({
    id: 'sprout://relations/retention-supersedes',
    name: 'supersedes',
    description: 'The source replaces the target.',
    from: [],
    to: [],
    schema: z.object(ASSERTION_SHAPE).strict(),
});

type Counters = {
    nodesRead: number;
    writes: number;
    hardDeletes: number;
};

type Harness = Readonly<{
    service: MemoryRetentionService;
    store: MemoryStore;
    counters: Counters;
    metricNames: string[];
    seed(input: SeedInput): Promise<MemoryStoreNode>;
    contradict(
        left: MemoryStoreNode,
        right: MemoryStoreNode,
        props?: Readonly<Record<string, unknown>>,
        id?: string,
    ): Promise<void>;
    live(entity: string): Promise<readonly MemoryStoreNode[]>;
    close(): void;
}>;

type SeedInput = Readonly<{
    entity?: 'Note' | 'Fact' | 'ProtectedFact';
    payload?: Readonly<Record<string, unknown>>;
    system?: Readonly<Record<string, unknown>>;
    /** How long ago the entry started being believed. */
    ageMs?: number;
}>;

function retentionConfig(overrides: Partial<AppConfig> = {}): AppConfig {
    return {
        memoryEnabled: true,
        memoryRetentionEnabled: true,
        memoryRetentionIntervalMs: 3_600_000,
        memoryRetentionNodeBudgetPerTick: 2_000,
        memoryRetentionLiveObservationEnabled: true,
        memoryRetentionLiveObservationTtlMs: 72 * HOUR_MS,
        memoryRetentionQuarantineEnabled: true,
        memoryRetentionQuarantineAgeMs: 14 * DAY_MS,
        memoryRetentionContradictionEnabled: true,
        memoryRetentionDedupEnabled: true,
        memoryRetentionDedupSimilarity: 0.9,
        memoryRetentionImportanceHalfLifeDays: 90,
        ...overrides,
    } as AppConfig;
}

function buildDefinitions(): MemoryGraphDefinitions {
    const entities = new Map<string, MemoryEntityDefinition>();
    for (const descriptor of [
        TEAM_DESCRIPTOR,
        NOTE_DESCRIPTOR,
        FACT_DESCRIPTOR,
        PROTECTED_FACT_DESCRIPTOR,
    ]) {
        entities.set(
            descriptor.name,
            buildEntityDefinition('@sprout/test', descriptor, () => undefined),
        );
    }
    const relations = new Map<string, MemoryRelationDefinition>();
    for (const descriptor of [CONTRADICTS_DESCRIPTOR, SUPERSEDES_DESCRIPTOR]) {
        relations.set(
            descriptor.name,
            buildRelationDefinition('@sprout/test', descriptor, entities),
        );
    }
    return {activationDigest: 'retention-test', entities, relations};
}

/** One collection, counted. */
function wrapCollection(
    collection: MemoryNodeCollection,
    counters: Counters,
): MemoryNodeCollection {
    return {
        find: async (options) => {
            const found = await collection.find(options);
            counters.nodesRead += found.length;
            return found;
        },
        getById: async (id) => {
            counters.nodesRead += 1;
            return collection.getById(id);
        },
        getByIds: async (ids) => {
            counters.nodesRead += ids.length;
            return collection.getByIds(ids);
        },
        create: async (props, options) => {
            counters.writes += 1;
            return collection.create(props, options);
        },
        upsertById: async (id, props) => {
            counters.writes += 1;
            return collection.upsertById(id, props);
        },
        update: async (id, props, options) => {
            counters.writes += 1;
            return collection.update(id, props, options);
        },
        getOrCreateByConstraint: async (name, props, options) => {
            counters.writes += 1;
            return collection.getOrCreateByConstraint(name, props, options);
        },
        delete: async (id) => {
            counters.writes += 1;
            return collection.delete(id);
        },
        hardDelete: () => {
            counters.hardDeletes += 1;
            throw new Error('retention must never hard-delete a memory entry');
        },
    };
}

/**
 * Wraps every node collection so a test can count what actually reached the
 * store. `hardDelete` throws rather than counting: retention has no code path
 * to it, and a test that merely counted zero would keep passing if one were
 * added and happened not to fire on that fixture.
 *
 * A proxy rather than a spread because the store's collection maps are lazy —
 * spreading them yields an empty object.
 */
function instrument(store: MemoryStore, counters: Counters): MemoryStore {
    const cache = new Map<string, MemoryNodeCollection>();
    const nodes = new Proxy({} as Record<string, MemoryNodeCollection>, {
        get: (_target, key) => {
            if (typeof key !== 'string') return undefined;
            const cached = cache.get(key);
            if (cached !== undefined) return cached;
            const collection = store.nodes[key];
            if (collection === undefined) return undefined;
            const wrapped = wrapCollection(collection, counters);
            cache.set(key, wrapped);
            return wrapped;
        },
    });
    return new Proxy(store, {
        // `target` rather than the proxy as the receiver: the store is a class
        // instance with private fields, and running its getters with the proxy
        // as `this` makes them throw.
        get: (target, key) => {
            if (key === 'nodes') return nodes;
            const value = Reflect.get(target, key, target) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}

async function createRetentionHarness(
    overrides: Partial<AppConfig> = {},
): Promise<Harness> {
    const definitions = buildDefinitions();
    const graph = defineGraph({
        id: 'sprout_memory_retention_test',
        ...buildMemoryGraphConfig(definitions),
    });
    const database = new Database(':memory:');
    const backend = createSqliteBackend(drizzle(database), {});
    const [raw] = await createStoreWithSchema(graph, backend);
    const real = raw as unknown as MemoryStore;
    await real.materializeIndexes();

    const counters: Counters = {nodesRead: 0, writes: 0, hardDeletes: 0};
    const store = instrument(real, counters);
    const graphs = {
        requireForTeam: () => Promise.resolve({
            activationDigest: definitions.activationDigest,
            definitions,
            store,
            vectorEnabled: false,
            historyEnabled: false,
        }),
    } as unknown as MemoryGraphService;

    const metricNames: string[] = [];
    const sink: MetricsSink = {
        recordOperation: (event) => metricNames.push(event.name),
        recordMeasurement: (event) => metricNames.push(event.name),
    };
    const service = new MemoryRetentionService(
        retentionConfig(overrides),
        graphs,
        new MemoryRetentionMetricsService(sink),
        {list: async () => [{teamId: 'T1'}]} as TeamService,
    );

    return {
        service,
        store: real,
        counters,
        metricNames,
        seed: async (input) => {
            const entity = input.entity ?? 'Note';
            const payload = input.payload ?? (entity === 'Note'
                ? {title: 'Title', body: 'Body'}
                : {statement: 'A statement.'});
            const validFrom = new Date(Date.now() - (input.ageMs ?? SEED_AGE_MS)).toISOString();
            return real.nodes[entity].create(
                {...payload, ...input.system},
                {validFrom},
            );
        },
        contradict: async (left, right, props = {}, id) => {
            await real.edges.contradicts.create(
                {id: left.id, kind: left.kind},
                {id: right.id, kind: right.kind},
                props,
                id === undefined ? undefined : {id},
            );
        },
        live: (entity) => real.nodes[entity].find({}),
        close: () => database.close(),
    };
}

function ids(nodes: readonly MemoryStoreNode[]): readonly string[] {
    return [...nodes].map((node) => node.id).sort();
}

async function retired(
    harness: Harness,
    entity: string,
    id: string,
): Promise<MemoryStoreNode> {
    // The row survives its own invalidation; a pinned read is how anyone sees
    // what memory held before the pass ran, and the only way to read the reason.
    const before = new Date(Date.now() - SEED_AGE_MS / 2).toISOString();
    const node = await harness.store.asOf(before).nodes[entity].getById(id);
    assert.ok(node !== null && node !== undefined, `retired node ${entity}/${id} is unreadable`);
    return node;
}

void test('a live observation expires from the moment it describes, not from when it was written', async () => {
    const harness = await createRetentionHarness();
    try {
        const stale = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'SPR-1 is in review.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_VOLATILITY_PROPERTY]: 'live',
                [MEMORY_OBSERVED_AT_PROPERTY]: new Date(Date.now() - 100 * HOUR_MS).toISOString(),
            },
        });
        const fresh = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'SPR-2 is in review.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_VOLATILITY_PROPERTY]: 'live',
                [MEMORY_OBSERVED_AT_PROPERTY]: new Date(Date.now() - HOUR_MS).toISOString(),
            },
        });
        // Written long ago but not marked live: a stable fact does not expire. Stamped as
        // recalled so the quarantine pass — which retires automatic entries nothing has ever
        // reached — leaves it to the live pass this test is about.
        const stable = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The team stands up at ten.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_ACCESS_COUNT_PROPERTY]: 3,
                [MEMORY_LAST_ACCESSED_AT_PROPERTY]: new Date(Date.now() - HOUR_MS).toISOString(),
            },
            ageMs: 400 * DAY_MS,
        });

        await harness.service.tick();

        assert.deepEqual(ids(await harness.live('Fact')), ids([fresh, stable]));
        assert.equal(
            (await retired(harness, 'Fact', stale.id))[MEMORY_INVALIDATED_REASON_PROPERTY],
            'retention:live_observation_ttl',
        );
    } finally {
        harness.close();
    }
});

void test('automatic entries nothing has ever recalled are quarantined; recalled ones are kept', async () => {
    const harness = await createRetentionHarness({memoryRetentionDedupEnabled: false});
    try {
        const unread = await harness.seed({
            payload: {title: 'Unread', body: 'Nobody ever asked for this.'},
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto'},
            ageMs: 30 * DAY_MS,
        });
        const recalled = await harness.seed({
            payload: {title: 'Recalled', body: 'This one answered a question.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_ACCESS_COUNT_PROPERTY]: 2,
                [MEMORY_LAST_ACCESSED_AT_PROPERTY]: new Date(Date.now() - DAY_MS).toISOString(),
            },
            ageMs: 30 * DAY_MS,
        });
        const young = await harness.seed({
            payload: {title: 'Young', body: 'Written yesterday and not yet judged.'},
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto'},
            ageMs: DAY_MS,
        });

        await harness.service.tick();

        assert.deepEqual(ids(await harness.live('Note')), ids([recalled, young]));
        assert.equal(
            (await retired(harness, 'Note', unread.id))[MEMORY_INVALIDATED_REASON_PROPERTY],
            'retention:quarantine',
        );
    } finally {
        harness.close();
    }
});

void test('quarantine obeys the entity retention contract', async () => {
    const harness = await createRetentionHarness({
        memoryRetentionLiveObservationEnabled: false,
        memoryRetentionContradictionEnabled: false,
        memoryRetentionDedupEnabled: false,
    });
    try {
        const protectedEntry = await harness.seed({
            entity: 'ProtectedFact',
            payload: {statement: 'This proposal still requires review.'},
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto'},
            ageMs: 30 * DAY_MS,
        });

        await harness.service.tick();

        assert.deepEqual(ids(await harness.live('ProtectedFact')), ids([protectedEntry]));
    } finally {
        harness.close();
    }
});

void test('heuristic retention cannot retire review-gated claims', async () => {
    const harness = await createRetentionHarness({
        memoryRetentionLiveObservationEnabled: false,
        memoryRetentionQuarantineEnabled: false,
    });
    try {
        const first = await harness.seed({
            entity: 'ProtectedFact',
            payload: {statement: 'Deploys require review.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_TRUST_TIER_PROPERTY]: 'verified',
                [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: `sha256:${'d'.repeat(64)}`,
                [MEMORY_REVIEW_STATE_PROPERTY]: 'proposed',
            },
        });
        const duplicate = await harness.seed({
            entity: 'ProtectedFact',
            payload: {statement: 'Deploys require review!'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: `sha256:${'d'.repeat(64)}`,
                [MEMORY_REVIEW_STATE_PROPERTY]: 'proposed',
            },
        });
        const asserted = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'Deploys do not require review.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_TRUST_TIER_PROPERTY]: 'observed',
            },
        });
        await harness.contradict(first, asserted);

        await harness.service.tick();

        assert.deepEqual(
            ids(await harness.live('ProtectedFact')),
            ids([first, duplicate]),
        );
        assert.ok(ids(await harness.live('Fact')).includes(asserted.id));
    } finally {
        harness.close();
    }
});

void test('a contradiction with a clear winner retires the loser and records the supersession', async () => {
    const harness = await createRetentionHarness();
    try {
        const weak = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'Deploys go out on Friday.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_TRUST_TIER_PROPERTY]: 'observed',
            },
        });
        const strong = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'Deploys never go out on Friday.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_TRUST_TIER_PROPERTY]: 'verified',
            },
        });
        await harness.contradict(weak, strong, {status: 'asserted'});

        const report = await harness.service.tick();

        assert.deepEqual(ids(await harness.live('Fact')), ids([strong]));
        assert.equal(report.contradictions.resolved, 1);
        const loser = await retired(harness, 'Fact', weak.id);
        assert.equal(loser[MEMORY_INVALIDATED_REASON_PROPERTY], 'retention:contradiction');
        assert.equal(loser[MEMORY_SUPERSEDED_BY_PROPERTY], strong.id);
        const supersedes = await harness.store.edges.supersedes.findFrom({
            id: strong.id,
            kind: 'Fact',
        });
        assert.equal(supersedes.length, 1);
        assert.equal(supersedes[0]?.toId, weak.id);
    } finally {
        harness.close();
    }
});

void test('a future-dated contradiction does not become evidence before its validFrom', async () => {
    const harness = await createRetentionHarness();
    try {
        const weak = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The old rollout rule.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_TRUST_TIER_PROPERTY]: 'observed',
            },
        });
        const strong = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The future rollout rule.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_TRUST_TIER_PROPERTY]: 'verified',
            },
        });
        await harness.contradict(weak, strong, {
            status: 'asserted',
            validFrom: new Date(Date.now() + DAY_MS).toISOString(),
        });

        const report = await harness.service.tick();

        assert.deepEqual(ids(await harness.live('Fact')), ids([weak, strong]));
        assert.equal(report.contradictions.resolved, 0);
        assert.equal(report.contradictions.stale_edge, 1);
    } finally {
        harness.close();
    }
});

void test('a retracted duplicate edge cannot mask a later live contradiction', async () => {
    const harness = await createRetentionHarness();
    try {
        const weak = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The weak claim.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_TRUST_TIER_PROPERTY]: 'observed',
            },
        });
        const strong = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The verified claim.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_TRUST_TIER_PROPERTY]: 'verified',
            },
        });
        await harness.contradict(weak, strong, {status: 'retracted'}, '000-retracted');
        await harness.contradict(weak, strong, {status: 'asserted'}, '001-live');

        const report = await harness.service.tick();

        assert.deepEqual(ids(await harness.live('Fact')), ids([strong]));
        assert.equal(report.contradictions.resolved, 1);
        assert.equal(report.contradictions.stale_edge, 1);
    } finally {
        harness.close();
    }
});

void test('contradiction edge fan-out is capped and reported', async () => {
    const harness = await createRetentionHarness();
    try {
        const weak = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The weak high-degree claim.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_TRUST_TIER_PROPERTY]: 'observed',
            },
        });
        const strong = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The verified high-degree claim.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_TRUST_TIER_PROPERTY]: 'verified',
            },
        });
        for (let index = 0; index <= 50; index += 1) {
            await harness.contradict(
                weak,
                strong,
                {status: 'asserted'},
                `fanout-${String(index).padStart(3, '0')}`,
            );
        }

        const report = await harness.service.tick();

        assert.equal(report.contradictions.fanout_limited, 1);
        assert.equal(report.contradictions.resolved, 1);
        assert.deepEqual(ids(await harness.live('Fact')), ids([strong]));
    } finally {
        harness.close();
    }
});

void test('a contradiction the signals cannot separate leaves both entries and is counted', async () => {
    const harness = await createRetentionHarness();
    try {
        const observedAt = new Date(Date.now() - HOUR_MS).toISOString();
        const system = {
            [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
            [MEMORY_TRUST_TIER_PROPERTY]: 'asserted',
            [MEMORY_OBSERVED_AT_PROPERTY]: observedAt,
        };
        const left = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The retry limit is three.'},
            system,
        });
        const right = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The retry limit is five.'},
            system,
        });
        await harness.contradict(left, right);

        const report = await harness.service.tick();

        assert.deepEqual(ids(await harness.live('Fact')), ids([left, right]));
        assert.equal(report.contradictions.tie, 1);
        assert.equal(report.contradictions.resolved, 0);
        assert.ok(harness.metricNames.includes('memory.retention.contradiction'));
    } finally {
        harness.close();
    }
});

void test('a contradiction inside one team graph is resolved by trust', async () => {
    const harness = await createRetentionHarness();
    try {
        const mine = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'I prefer short reviews.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_TRUST_TIER_PROPERTY]: 'observed',
            },
        });
        const theirs = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The team prefers long reviews.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_TRUST_TIER_PROPERTY]: 'verified',
            },
        });
        await harness.contradict(mine, theirs);

        const report = await harness.service.tick();

        assert.deepEqual(ids(await harness.live('Fact')), ids([theirs]));
        assert.equal(report.contradictions.resolved, 1);
    } finally {
        harness.close();
    }
});

void test('a contradiction whose loser a person asked for is left standing and counted as protected', async () => {
    const harness = await createRetentionHarness();
    try {
        const asked = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'Call me Alex.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
                [MEMORY_TRUST_TIER_PROPERTY]: 'observed',
            },
        });
        const guessed = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'Call them Alexander.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_TRUST_TIER_PROPERTY]: 'verified',
            },
        });
        await harness.contradict(asked, guessed);

        const report = await harness.service.tick();

        assert.deepEqual(ids(await harness.live('Fact')), ids([asked, guessed]));
        assert.equal(report.contradictions.protected, 1);
    } finally {
        harness.close();
    }
});

void test('notes that say the same thing in one team graph collapse onto one survivor', async () => {
    const harness = await createRetentionHarness({memoryRetentionQuarantineEnabled: false});
    try {
        const kept = await harness.seed({
            payload: {title: 'Учёт расходов', body: 'Отчёт сдаётся до пятого числа.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_IMPORTANCE_PROPERTY]: 0.9,
            },
        });
        const duplicate = await harness.seed({
            // Different case, different punctuation, `е` for `ё` — the exact
            // spread the fulltext tokenizer folds neither way.
            payload: {title: 'учет расходов!', body: 'отчет сдается до пятого числа'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_IMPORTANCE_PROPERTY]: 0.1,
            },
        });
        const anotherDuplicate = await harness.seed({
            payload: {title: 'Учёт расходов', body: 'Отчёт сдаётся до пятого числа.'},
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'workflow'},
        });

        const report = await harness.service.tick();

        assert.deepEqual(ids(await harness.live('Note')), ids([kept]));
        const collapsed = await retired(harness, 'Note', duplicate.id);
        assert.equal(collapsed[MEMORY_INVALIDATED_REASON_PROPERTY], 'retention:duplicate');
        assert.equal(collapsed[MEMORY_SUPERSEDED_BY_PROPERTY], kept.id);
        const anotherCollapsed = await retired(harness, 'Note', anotherDuplicate.id);
        assert.equal(anotherCollapsed[MEMORY_SUPERSEDED_BY_PROPERTY], kept.id);
        assert.equal(report.passes.find((pass) => pass.pass === 'dedup')?.invalidated, 2);
    } finally {
        harness.close();
    }
});

void test('deduplication converges on the same survivor whichever order the copies were written in', async () => {
    const survivors: string[] = [];
    for (const reversed of [false, true]) {
        const harness = await createRetentionHarness({memoryRetentionQuarantineEnabled: false});
        try {
            const important = {
                payload: {title: 'Release day', body: 'Releases ship on Tuesday.'},
                system: {
                    [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                    [MEMORY_IMPORTANCE_PROPERTY]: 0.9,
                },
            } as const;
            const trivial = {
                payload: {title: 'release day', body: 'releases ship on tuesday'},
                system: {
                    [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                    [MEMORY_IMPORTANCE_PROPERTY]: 0.1,
                },
            } as const;
            const order = reversed ? [trivial, important] : [important, trivial];
            const seeded = [await harness.seed(order[0]), await harness.seed(order[1])];

            await harness.service.tick();

            const remaining = await harness.live('Note');
            assert.equal(remaining.length, 1);
            const winner = seeded.find((node) => node.id === remaining[0]?.id);
            assert.ok(winner !== undefined);
            survivors.push(String(winner[MEMORY_IMPORTANCE_PROPERTY]));
        } finally {
            harness.close();
        }
    }
    assert.deepEqual(survivors, ['0.9', '0.9']);
});

void test('automatic entries of one kind and team graph collapse above the similarity threshold only', async () => {
    const harness = await createRetentionHarness({memoryRetentionQuarantineEnabled: false});
    try {
        const original = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The build cache lives in the shared npm volume.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: `sha256:${'a'.repeat(64)}`,
            },
        });
        const restatement = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The build cache lives in the shared npm volume!'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: `sha256:${'a'.repeat(64)}`,
            },
        });
        const different = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'Integration tests run against a disposable Postgres.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: `sha256:${'b'.repeat(64)}`,
            },
        });
        const sameTextDifferentSubject = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The build cache lives in the shared npm volume.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: `sha256:${'c'.repeat(64)}`,
            },
        });

        await harness.service.tick();

        const remaining = ids(await harness.live('Fact'));
        assert.equal(remaining.length, 3);
        assert.ok(remaining.includes(different.id));
        assert.ok(remaining.includes(sameTextDifferentSubject.id));
        assert.ok(remaining.includes(original.id) !== remaining.includes(restatement.id));
    } finally {
        harness.close();
    }
});

void test('an entry a person asked to remember survives every pass that would otherwise take it', async () => {
    const harness = await createRetentionHarness();
    try {
        // Due for quarantine, but protected by its source kind alone.
        const protectedEntry = await harness.seed({
            payload: {title: 'Remember this', body: 'The user asked for this by name.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
            },
            ageMs: 400 * DAY_MS,
        });
        const twin = await harness.seed({
            payload: {title: 'Remember this', body: 'The user asked for this by name.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
            },
            ageMs: 400 * DAY_MS,
        });

        const report = await harness.service.tick();

        assert.equal(report.ran, true);
        assert.deepEqual(ids(await harness.live('Note')), ids([protectedEntry, twin]));
        assert.equal(harness.counters.writes, 0);
    } finally {
        harness.close();
    }
});

void test('a stale live observation expires even when a person asked for it', async () => {
    const harness = await createRetentionHarness({
        memoryRetentionQuarantineEnabled: false,
        memoryRetentionDedupEnabled: false,
    });
    try {
        // The one deliberate exception to the agent_explicit rule, and it is the rule
        // applied honestly rather than a hole in it: `volatility: 'live'` is the writer's
        // own statement that this is a dated observation — a task status, a build result
        // — not a durable claim. Keeping it forever would turn an observation into a
        // standing assertion nobody made. Without this, remembering a task's status is
        // permanently unsafe, which is exactly what the live TTL exists to prevent.
        const staleObservation = await harness.seed({
            payload: {title: 'SP-12', body: 'SP-12 is in review.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit',
                [MEMORY_VOLATILITY_PROPERTY]: 'live',
                [MEMORY_OBSERVED_AT_PROPERTY]: new Date(Date.now() - 400 * DAY_MS).toISOString(),
            },
            ageMs: 400 * DAY_MS,
        });
        const durable = await harness.seed({
            payload: {title: 'Convention', body: 'Releases go out on Tuesdays.'},
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit'},
            ageMs: 400 * DAY_MS,
        });

        const report = await harness.service.tick();

        assert.equal(report.ran, true);
        // The observation is gone from live reads; the durable claim beside it is not.
        assert.deepEqual(ids(await harness.live('Note')), ids([durable]));
        // It is retired, not destroyed: the row still exists at a pinned coordinate.
        const retiredNode = await retired(harness, 'Note', staleObservation.id);
        assert.equal(retiredNode.id, staleObservation.id);
    } finally {
        harness.close();
    }
});

void test('a retired entry keeps its dimensions and its payload exactly as they were', async () => {
    const harness = await createRetentionHarness({memoryRetentionQuarantineEnabled: false});
    try {
        const kept = await harness.seed({
            payload: {title: 'Retro', body: 'The retro is on Thursday.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_IMPORTANCE_PROPERTY]: 0.9,
            },
        });
        const duplicate = await harness.seed({
            payload: {title: 'retro', body: 'the retro is on thursday'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_IMPORTANCE_PROPERTY]: 0.1,
            },
        });

        await harness.service.tick();

        const collapsed = await retired(harness, 'Note', duplicate.id);
        assert.equal(collapsed.title, 'retro');
        assert.equal(collapsed.body, 'the retro is on thursday');
        assert.equal(collapsed[MEMORY_IMPORTANCE_PROPERTY], 0.1);

        const survivor = await harness.store.nodes.Note.getById(kept.id);
        assert.equal(survivor?.title, 'Retro');
        assert.equal(survivor?.[MEMORY_IMPORTANCE_PROPERTY], 0.9);
        assert.equal(survivor?.[MEMORY_SUPERSEDED_BY_PROPERTY], undefined);
    } finally {
        harness.close();
    }
});

/**
 * The most valuable assertion in the batch. Under `memory.history.enabled` the
 * store appends a full-property snapshot row per write, so a decay pass that
 * rewrote importance would grow the database with the clock rather than with
 * what is remembered. Nothing here is due for any pass, every entry has a
 * decayed importance, and the tick must therefore touch nothing at all.
 */
void test('a tick that only decays importance performs zero writes', async () => {
    const harness = await createRetentionHarness();
    try {
        const seeded: MemoryStoreNode[] = [];
        for (let index = 0; index < 25; index += 1) {
            seeded.push(await harness.seed({
                entity: 'Fact',
                payload: {statement: `Distinct statement number ${index} about the system.`},
                system: {
                    [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                    [MEMORY_IMPORTANCE_PROPERTY]: 0.8,
                    [MEMORY_LAST_ACCESSED_AT_PROPERTY]:
                        new Date(Date.now() - 180 * DAY_MS).toISOString(),
                },
                ageMs: 200 * DAY_MS,
            }));
        }
        harness.counters.writes = 0;
        harness.counters.nodesRead = 0;

        const report = await harness.service.tick();

        assert.equal(report.ran, true);
        assert.equal(harness.counters.writes, 0, 'a decay-only tick wrote to the store');
        assert.ok(harness.counters.nodesRead > 0, 'the tick did not actually read anything');
        assert.equal(
            report.passes.reduce((total, pass) => total + pass.invalidated, 0),
            0,
        );
        // The decay really is happening, it is simply never stored: the same
        // row scores its full stated importance today and a faded one later,
        // while the stored property never moves.
        const stored = seeded[0];
        assert.ok(stored !== undefined);
        assert.ok(effectiveImportance(stored, Date.now(), 90) > 0.79);
        assert.ok(effectiveImportance(stored, Date.now() + 180 * DAY_MS, 90) < 0.2);
        const reread = await harness.store.nodes.Fact.getById(stored.id);
        assert.equal(reread?.[MEMORY_IMPORTANCE_PROPERTY], 0.8);
    } finally {
        harness.close();
    }
});

void test('a tick never reads more nodes than the configured per-tick budget', async () => {
    const harness = await createRetentionHarness({memoryRetentionNodeBudgetPerTick: 10});
    try {
        for (let index = 0; index < 60; index += 1) {
            await harness.seed({
                entity: index % 2 === 0 ? 'Note' : 'Fact',
                payload: index % 2 === 0
                    ? {title: `Note ${index}`, body: `Body number ${index}.`}
                    : {statement: `Statement number ${index}.`},
                system: {
                    [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                },
                ageMs: 400 * DAY_MS,
            });
        }
        harness.counters.nodesRead = 0;

        const report = await harness.service.tick();

        assert.ok(
            harness.counters.nodesRead <= 10,
            `read ${harness.counters.nodesRead} nodes against a budget of 10`,
        );
        assert.equal(
            report.passes.reduce((total, pass) => total + pass.examined, 0),
            harness.counters.nodesRead,
        );
        // Work is left over rather than skipped: the next tick picks it up.
        assert.ok((await harness.live('Note')).length + (await harness.live('Fact')).length > 0);
    } finally {
        harness.close();
    }
});

void test('retention partitions share one hard budget without starving contradiction endpoints', () => {
    const partitions = Array.from({length: 3}, () => [
        'live_observation_ttl',
        'quarantine',
        'contradiction',
        'dedup',
    ] as const).flat();
    const allocations = allocateRetentionPartitionBudgets(partitions, 10, 0);

    assert.equal(allocations.reduce((total, allocation) => total + allocation, 0), 10);
    assert.ok(allocations.every((allocation) => allocation >= 0));
    assert.ok(partitions.every((pass, index) => (
        pass !== 'contradiction' || allocations[index] !== 1
    )));
    assert.notDeepEqual(
        allocateRetentionPartitionBudgets(partitions, 10, 1),
        allocations,
        'the scarce partitions must rotate between ticks',
    );
});

void test('a second tick started while the first is running does nothing', async () => {
    const harness = await createRetentionHarness();
    try {
        await harness.seed({
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'system'},
            ageMs: 400 * DAY_MS,
        });

        const first = harness.service.tick();
        const second = await harness.service.tick();
        const firstReport = await first;

        assert.equal(second.ran, false);
        assert.equal(second.skipped, 'reentrant');
        assert.deepEqual(second.passes, []);
        assert.equal(firstReport.ran, true);
        assert.equal(
            firstReport.passes.reduce((total, pass) => total + pass.invalidated, 0),
            0,
        );
    } finally {
        harness.close();
    }
});

void test('a tick does nothing when the memory graph is not ready', async () => {
    const graphs = {
        requireForTeam: () => Promise.reject(
            new MemoryUnavailableError('the memory graph is not initialized.'),
        ),
    } as unknown as MemoryGraphService;
    const names: string[] = [];
    const service = new MemoryRetentionService(
        retentionConfig(),
        graphs,
        new MemoryRetentionMetricsService({
            recordOperation: (event) => names.push(event.name),
            recordMeasurement: (event) => names.push(event.name),
        }),
        {list: async () => [{teamId: 'T1'}]} as TeamService,
    );

    const report = await service.tick();

    assert.equal(report.ran, false);
    assert.equal(report.skipped, 'unavailable');
    assert.deepEqual(report.passes, []);
    assert.deepEqual(names, ['memory.retention.tick']);
});

void test('a tick does nothing when retention or memory itself is switched off', async () => {
    for (const overrides of [{memoryRetentionEnabled: false}, {memoryEnabled: false}]) {
        const harness = await createRetentionHarness(overrides);
        try {
            await harness.seed({
                system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'system'},
                ageMs: 400 * DAY_MS,
            });
            harness.counters.nodesRead = 0;

            const report = await harness.service.tick();

            assert.equal(report.skipped, 'disabled');
            assert.equal(harness.counters.nodesRead, 0);
            assert.equal(harness.counters.writes, 0);
            assert.deepEqual(harness.metricNames, []);
        } finally {
            harness.close();
        }
    }
});

void test('each pass is gated on its own, and a disabled pass leaves its work alone', async () => {
    const harness = await createRetentionHarness({
        memoryRetentionQuarantineEnabled: false,
        memoryRetentionContradictionEnabled: false,
        memoryRetentionDedupEnabled: false,
    });
    try {
        const durable = await harness.seed({
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'system'},
            ageMs: 400 * DAY_MS,
        });

        const report = await harness.service.tick();

        assert.deepEqual(report.passes.map((pass) => pass.pass), ['live_observation_ttl']);
        assert.deepEqual(ids(await harness.live('Note')), ids([durable]));
    } finally {
        harness.close();
    }
});

void test('retention never hard-deletes, even with every pass firing at once', async () => {
    const harness = await createRetentionHarness();
    try {
        const stale = await harness.seed({
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto'},
            ageMs: 400 * DAY_MS,
        });
        const staleTwin = await harness.seed({
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto'},
            ageMs: 400 * DAY_MS,
        });
        const left = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The window is open.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                [MEMORY_TRUST_TIER_PROPERTY]: 'observed',
                [MEMORY_VOLATILITY_PROPERTY]: 'live',
                [MEMORY_OBSERVED_AT_PROPERTY]: new Date(Date.now() - 200 * HOUR_MS).toISOString(),
            },
        });
        const right = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'The window is shut.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'workflow',
                [MEMORY_TRUST_TIER_PROPERTY]: 'verified',
            },
        });
        await harness.contradict(left, right);

        const report = await harness.service.tick();

        assert.equal(report.ran, true, `tick failed: ${String(report.skipped)}`);
        assert.equal(harness.counters.hardDeletes, 0);
        // Every retired row is still readable at a pinned coordinate, which is
        // the difference between invalidation and deletion.
        for (const node of [stale, staleTwin, left]) {
            await retired(harness, node.kind, node.id);
        }
        assert.deepEqual(ids(await harness.live('Fact')), ids([right]));
        assert.deepEqual(ids(await harness.live('Note')), []);
    } finally {
        harness.close();
    }
});

/**
 * A pass that decides nothing is due writes nothing, so nothing drops out of its predicate.
 * Without a scan cursor the next tick re-reads the identical first page and the rows behind
 * it are never examined — on a graph larger than one budget that starvation is permanent,
 * which is the opposite of the documented "work left over is picked up by the next tick".
 */
void test('quarantine reaches rows behind the first page on a later tick', async () => {
    // A budget small enough that one tick cannot see the whole set.
    const harness = await createRetentionHarness({
        memoryRetentionDedupEnabled: false,
        memoryRetentionNodeBudgetPerTick: 10,
    });
    try {
        const young = [];
        for (let index = 0; index < 6; index += 1) {
            young.push(await harness.seed({
                payload: {title: `Young ${index}`, body: 'Written yesterday, not yet judged.'},
                system: {
                    [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
                },
                ageMs: DAY_MS,
            }));
        }
        // Behind them, and due: nothing retires the young rows, so only a cursor gets here.
        const stale = await harness.seed({
            payload: {title: 'Stale', body: 'Nobody ever asked for this.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
            },
            ageMs: 30 * DAY_MS,
        });

        let retiredStale = false;
        for (let tick = 0; tick < 8 && !retiredStale; tick += 1) {
            await harness.service.tick();
            retiredStale = !ids(await harness.live('Note')).includes(stale.id);
        }

        assert.ok(retiredStale, 'a later tick must reach past the first page');
        assert.equal(
            (await retired(harness, 'Note', stale.id))[MEMORY_INVALIDATED_REASON_PROPERTY],
            'retention:quarantine',
        );
        assert.deepEqual(
            [...ids(await harness.live('Note'))].sort(),
            [...ids(young)].sort(),
            'the rows that were not due must survive',
        );
    } finally {
        harness.close();
    }
});

void test('a pass rotates across entity kinds when its budget is smaller than the catalog', async () => {
    const harness = await createRetentionHarness({
        memoryRetentionLiveObservationEnabled: false,
        memoryRetentionContradictionEnabled: false,
        memoryRetentionDedupEnabled: false,
        memoryRetentionNodeBudgetPerTick: 1,
    });
    try {
        await harness.seed({
            entity: 'Note',
            payload: {title: 'Young', body: 'Consumes the first bounded scan.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
            },
            ageMs: DAY_MS,
        });
        const staleFact = await harness.seed({
            entity: 'Fact',
            payload: {statement: 'This later entity kind must not starve.'},
            system: {
                [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto',
            },
            ageMs: 30 * DAY_MS,
        });

        await harness.service.tick();
        assert.ok(ids(await harness.live('Fact')).includes(staleFact.id));

        await harness.service.tick();
        assert.ok(!ids(await harness.live('Fact')).includes(staleFact.id));
        assert.equal(
            (await retired(harness, 'Fact', staleFact.id))[MEMORY_INVALIDATED_REASON_PROPERTY],
            'retention:quarantine',
        );
    } finally {
        harness.close();
    }
});

/**
 * Automatic formation, workflow-authored memory and projections all need a bounded lifetime
 * when nothing ever recalls them. The explicit source remains protected.
 */
void test('quarantine retires every unused automatic source kind', async () => {
    const harness = await createRetentionHarness({memoryRetentionDedupEnabled: false});
    try {
        const formed = await harness.seed({
            payload: {title: 'Formed', body: 'Automatic extraction, never recalled.'},
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto'},
            ageMs: 30 * DAY_MS,
        });
        const workflow = await harness.seed({
            payload: {title: 'Workflow', body: 'A workflow write, never recalled.'},
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'workflow'},
            ageMs: 30 * DAY_MS,
        });
        const projected = await harness.seed({
            payload: {title: 'Projected', body: 'One run, never asked about again.'},
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'projection'},
            ageMs: 30 * DAY_MS,
        });
        const explicit = await harness.seed({
            payload: {title: 'Explicit', body: 'A person asked for this one.'},
            system: {[MEMORY_SOURCE_KIND_PROPERTY]: 'agent_explicit'},
            ageMs: 30 * DAY_MS,
        });

        await harness.service.tick();

        assert.deepEqual(ids(await harness.live('Note')), ids([explicit]));
        for (const automatic of [formed, workflow, projected]) {
            assert.equal(
                (await retired(harness, 'Note', automatic.id))[
                    MEMORY_INVALIDATED_REASON_PROPERTY
                ],
                'retention:quarantine',
            );
        }
    } finally {
        harness.close();
    }
});
