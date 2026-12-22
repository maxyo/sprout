import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createStoreWithSchema} from '@nicia-ai/typegraph';
import {createSqliteBackend} from '@nicia-ai/typegraph/adapters/drizzle/sqlite';
import {defineGraph} from '@nicia-ai/typegraph/core';
import {MEMORY_SYSTEM_PROPERTY_NAMES} from '@sprout/sdk';
import type {SproutEntity, SproutRelation, SproutSchema} from '@sprout/sdk';
import Database from 'better-sqlite3';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import type {z} from 'zod';
import {
    CORE_ENTITIES,
    CORE_RELATIONS,
} from '../../../packages/core/src/entities/core-entities';
import {KNOWLEDGE_ENTITIES} from '../../../packages/core/src/entities/knowledge-entities';
import {KNOWLEDGE_RELATIONS} from '../../../packages/core/src/entities/knowledge-relations';
import {
    CORE_PACKAGE_CONTRACT_SCHEMAS,
} from '../../../packages/core/src/domain/core-package-contracts';
import {buildMemoryGraphConfig} from '../../../src/features/memory/memory-graph-definitions';
import {
    buildEntityDefinition,
    buildRelationDefinition,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../src/features/memory/memory-graph-schema';
import type {MemoryStore} from '../../../src/features/memory/memory-store.types';

const PACKAGE_NAME = '@sprout/core';

/** The kinds that existed before the typed knowledge kinds were declared. */
const LEGACY_ENTITIES: readonly SproutEntity[] =
    CORE_ENTITIES.filter((descriptor) =>
        !KNOWLEDGE_ENTITIES.includes(descriptor) || descriptor.name === 'Team'
    );
const LEGACY_RELATIONS: readonly SproutRelation[] =
    CORE_RELATIONS.filter((descriptor) => !KNOWLEDGE_RELATIONS.includes(descriptor));

function resolveContract(contractId: string): SproutSchema | undefined {
    return CORE_PACKAGE_CONTRACT_SCHEMAS[contractId] as SproutSchema | undefined;
}

function entityDefinitions(
    descriptors: readonly SproutEntity[],
): Map<string, MemoryEntityDefinition> {
    const entities = new Map<string, MemoryEntityDefinition>();
    for (const descriptor of descriptors) {
        entities.set(
            descriptor.name,
            buildEntityDefinition(PACKAGE_NAME, descriptor, resolveContract),
        );
    }
    return entities;
}

function relationDefinitions(
    descriptors: readonly SproutRelation[],
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
): Map<string, MemoryRelationDefinition> {
    const relations = new Map<string, MemoryRelationDefinition>();
    for (const descriptor of descriptors) {
        relations.set(
            descriptor.name,
            buildRelationDefinition(PACKAGE_NAME, descriptor, entities),
        );
    }
    return relations;
}

type ZodDefView = Readonly<{_zod?: {def?: {type?: string; innerType?: unknown}}}>;

function schemaType(schema: z.ZodType): string | undefined {
    return (schema as unknown as ZodDefView)._zod?.def?.type;
}

/** Peels `optional`/`default`/`nullable` wrappers off a declared property. */
function unwrap(schema: z.ZodType): z.ZodType {
    const def = (schema as unknown as ZodDefView)._zod?.def;
    if (
        def !== undefined
        && def.innerType !== undefined
        && (def.type === 'optional' || def.type === 'default' || def.type === 'nullable')
    ) {
        return unwrap(def.innerType as z.ZodType);
    }
    return schema;
}

function shapeOf(schema: z.ZodObject): Readonly<Record<string, z.ZodType>> {
    return schema.shape as Readonly<Record<string, z.ZodType>>;
}

/**
 * Required means the property rejects both an absent and a null value. Both
 * halves matter: a uniqueness constraint treats NULL as a value, so a nullable
 * key lets two null-keyed rows collide and quietly reduces the kind to one row.
 */
function isRequired(schema: z.ZodType): boolean {
    return !schema.safeParse(undefined).success && !schema.safeParse(null).success;
}

function memoryGraph(
    id: string,
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
    relations: ReadonlyMap<string, MemoryRelationDefinition>,
): ReturnType<typeof defineGraph> {
    return defineGraph({
        id,
        ...buildMemoryGraphConfig({activationDigest: 'test', entities, relations}),
    });
}

void test('the knowledge kinds are declared through the core entity set', () => {
    assert.equal(KNOWLEDGE_ENTITIES.length, 20);
    assert.equal(KNOWLEDGE_RELATIONS.length, 17);

    for (const descriptor of KNOWLEDGE_ENTITIES) {
        assert.ok(
            CORE_ENTITIES.includes(descriptor),
            `entity "${descriptor.name}" must reach the runtime through CORE_ENTITIES`,
        );
    }
    for (const descriptor of KNOWLEDGE_RELATIONS) {
        assert.ok(
            CORE_RELATIONS.includes(descriptor),
            `relation "${descriptor.name}" must reach the runtime through CORE_RELATIONS`,
        );
    }
});

void test('entity and relation names stay unique across the core set', () => {
    const entityNames = CORE_ENTITIES.map((descriptor) => descriptor.name);
    const relationNames = CORE_RELATIONS.map((descriptor) => descriptor.name);
    const entityIds = CORE_ENTITIES.map((descriptor) => descriptor.id);
    const relationIds = CORE_RELATIONS.map((descriptor) => descriptor.id);

    assert.equal(new Set(entityNames).size, entityNames.length);
    assert.equal(new Set(relationNames).size, relationNames.length);
    assert.equal(new Set(entityIds).size, entityIds.length);
    assert.equal(new Set(relationIds).size, relationIds.length);
});

void test('every core entity descriptor compiles into a graph definition', () => {
    const entities = entityDefinitions(CORE_ENTITIES);

    assert.equal(entities.size, CORE_ENTITIES.length);
    for (const definition of entities.values()) {
        assert.equal(definition.nodeType.kind, definition.name);
        for (const field of definition.searchable) {
            assert.ok(
                Object.prototype.hasOwnProperty.call(shapeOf(definition.nodeType.schema), field),
                `entity "${definition.name}" indexes unknown field "${field}"`,
            );
        }
    }
});

void test('every declared identity field is required in its schema', () => {
    const entities = entityDefinitions(CORE_ENTITIES);

    for (const definition of entities.values()) {
        const shape = shapeOf(definition.payloadSchema);
        for (const field of definition.identity) {
            const declared = shape[field];
            assert.ok(
                declared !== undefined,
                `entity "${definition.name}" identity field "${field}" is not declared`,
            );
            assert.ok(
                isRequired(declared),
                `entity "${definition.name}" identity field "${field}" must be required: `
                + 'a NULL key collides with every other NULL key in the uniqueness constraint',
            );
        }
    }
});

void test('only object-like knowledge kinds declare an identity', () => {
    const keylessAssertions = new Set([
        'Decision',
        'Episode',
        'Fact',
        'OperatingRule',
        'Preference',
    ]);
    for (const descriptor of KNOWLEDGE_ENTITIES) {
        if (keylessAssertions.has(descriptor.name)) {
            assert.deepEqual(descriptor.identity ?? [], []);
            assert.equal(
                Object.prototype.hasOwnProperty.call(shapeOf(descriptor.schema as z.ZodObject), 'key'),
                false,
                `assertion-like entity "${descriptor.name}" must not expose a model-invented key`,
            );
        } else {
            assert.ok(
                (descriptor.identity ?? []).length > 0,
                `object-like entity "${descriptor.name}" must declare an identity`,
            );
        }
    }
    const note = CORE_ENTITIES.find((descriptor) => descriptor.name === 'Note');
    assert.ok(note);
    assert.deepEqual(note.identity ?? [], []);
});

void test('an Episode accepts resolved, unresolved, and recurring temporal modes', () => {
    const descriptor = KNOWLEDGE_ENTITIES.find(({name}) => name === 'Episode');
    assert.ok(descriptor);
    assert.ok(descriptor.schema);
    const schema = descriptor.schema;
    const base = {
        title: 'Team standup',
        summary: 'The team holds a recurring standup.',
        participants: [],
        tags: [],
    };

    assert.equal(schema.safeParse({...base, recurrence: 'Every Monday at 10:00 Europe/Moscow'}).success, true);
    assert.equal(schema.safeParse({...base, occurredAt: '2026-09-07T07:00:00.000Z'}).success, true);
    assert.equal(schema.safeParse({
        ...base,
        occurredAt: '2026-09-07T07:00:00.000Z',
        timePrecision: 'month',
        timeDescription: 'last month',
    }).success, true);
    assert.equal(schema.safeParse({...base, timeDescription: 'last month'}).success, true);
    assert.equal(schema.safeParse({
        ...base,
        timePrecision: 'month',
        timeDescription: 'last month',
    }).success, false);
    assert.equal(schema.safeParse({
        ...base,
        occurredAt: '2026-09-07T07:00:00.000Z',
        recurrence: 'Every Monday at 10:00 Europe/Moscow',
    }).success, false);
    assert.equal(schema.safeParse({
        ...base,
        recurrence: 'Every Monday at 10:00 Europe/Moscow',
        timePrecision: 'exact',
    }).success, false);
    assert.equal(schema.safeParse({
        ...base,
        recurrence: 'Every Monday at 10:00 Europe/Moscow',
        timeDescription: 'every Monday',
    }).success, false);
    assert.equal(schema.safeParse(base).success, false);
});

void test('a Fact keeps an unresolved calendar anchor separate from a resolved instant', () => {
    const descriptor = KNOWLEDGE_ENTITIES.find(({name}) => name === 'Fact');
    assert.ok(descriptor?.schema);
    const base = {statement: 'The migration is due next sprint.', tags: []};

    assert.equal(descriptor.schema.safeParse({...base, relativeAnchor: 'next sprint'}).success, true);
    assert.equal(descriptor.schema.safeParse({
        ...base,
        validAt: '2026-09-14T09:00:00.000Z',
    }).success, true);
    assert.equal(descriptor.schema.safeParse({
        ...base,
        validAt: '2026-09-14T09:00:00.000Z',
        relativeAnchor: 'next sprint',
    }).success, false);
});

void test('MessageSource accepts only a mechanical address and content digest', () => {
    const descriptor = KNOWLEDGE_ENTITIES.find(({name}) => name === 'MessageSource');
    assert.ok(descriptor?.schema);
    const message = {
        sourceType: 'slack',
        sessionId: 'thread-42',
        messageId: '1712345678.000100',
        sessionNumber: 1,
        messageNumber: 3,
        role: 'user',
        observedAt: '2026-09-02T10:00:00.000Z',
        contentDigest: `sha256:${'a'.repeat(64)}`,
    };

    assert.equal(descriptor.schema.safeParse(message).success, true);
    assert.equal(
        descriptor.schema.safeParse({...message, excerpt: 'private source text'}).success,
        false,
    );
});

void test('no descriptor declares an engine-owned system property', () => {
    const system = new Set<string>(MEMORY_SYSTEM_PROPERTY_NAMES);
    const entities = entityDefinitions(CORE_ENTITIES);
    const relations = relationDefinitions(CORE_RELATIONS, entities);

    for (const definition of entities.values()) {
        for (const property of Object.keys(shapeOf(definition.payloadSchema))) {
            assert.equal(
                system.has(property),
                false,
                `entity "${definition.name}" declares engine-owned property "${property}"`,
            );
        }
        for (const field of [
            ...(definition.descriptor.searchable ?? []),
            ...definition.identity,
        ]) {
            assert.equal(system.has(field), false);
        }
    }
    for (const definition of relations.values()) {
        for (const property of Object.keys(shapeOf(definition.payloadSchema))) {
            assert.equal(
                system.has(property),
                false,
                `relation "${definition.name}" declares engine-owned property "${property}"`,
            );
        }
    }
});

void test('every relation endpoint resolves against the entity set', () => {
    const entities = entityDefinitions(CORE_ENTITIES);
    const relations = relationDefinitions(CORE_RELATIONS, entities);

    assert.equal(relations.size, CORE_RELATIONS.length);
    for (const definition of relations.values()) {
        for (const name of [...definition.from, ...definition.to]) {
            assert.ok(
                entities.has(name),
                `relation "${definition.name}" points at unknown entity "${name}"`,
            );
        }
    }
    assert.equal(
        relations.get('aliasOf')?.descriptor.cardinality,
        'oneActive',
        'an alias with two active targets is a merge, not an alias',
    );
    assert.equal(
        relations.get('authoredBy')?.descriptor.cardinality,
        'oneActive',
        'one exact source message cannot acquire two active authors',
    );
});

void test('a knowledge kind never encodes a growable vocabulary as an enum', () => {
    // Adding a member to an enum changes the serialized property type, and a
    // property type change on a kind that already holds rows is a migration the
    // store refuses. Closed vocabularies live in the description instead.
    const entities = entityDefinitions(KNOWLEDGE_ENTITIES);
    const relations = relationDefinitions(
        KNOWLEDGE_RELATIONS,
        entityDefinitions(CORE_ENTITIES),
    );

    for (const definition of [...entities.values(), ...relations.values()]) {
        for (const [property, declared] of Object.entries(shapeOf(definition.payloadSchema))) {
            assert.notEqual(
                schemaType(unwrap(declared)),
                'enum',
                `"${definition.name}.${property}" must not be a z.enum`,
            );
        }
    }
});

void test('an observed-state field is paired with a required observedAt', () => {
    const entities = entityDefinitions(KNOWLEDGE_ENTITIES);
    const observed: string[] = [];

    for (const definition of entities.values()) {
        const shape = shapeOf(definition.payloadSchema);
        const rawFields = Object.keys(shape).filter((property) => property.endsWith('Raw'));
        if (rawFields.length === 0) continue;
        observed.push(definition.name);
        const observedAt = shape.observedAt;
        assert.ok(
            observedAt !== undefined && isRequired(observedAt),
            `entity "${definition.name}" carries observed state (${rawFields.join(', ')}) `
            + 'and must require observedAt: a status without a time is not a fact',
        );
    }

    assert.deepEqual(observed.sort(), ['AutomationIntent', 'Incident']);
});

void test('the full core graph initializes over an empty store', async () => {
    const entities = entityDefinitions(CORE_ENTITIES);
    const relations = relationDefinitions(CORE_RELATIONS, entities);
    const database = new Database(':memory:');
    try {
        const [, result] = await createStoreWithSchema(
            memoryGraph('sprout_memory_knowledge_full', entities, relations),
            createSqliteBackend(drizzle(database)),
        );

        assert.equal(result.status, 'initialized');
    } finally {
        database.close();
    }
});

void test('a store holding the legacy kinds accepts the knowledge kinds as a migration', async () => {
    const database = new Database(':memory:');
    try {
        const legacyEntities = entityDefinitions(LEGACY_ENTITIES);
        const legacyRelations = relationDefinitions(LEGACY_RELATIONS, legacyEntities);
        const [legacyStore, legacyResult] = await createStoreWithSchema(
            memoryGraph('sprout_memory_knowledge_migration', legacyEntities, legacyRelations),
            createSqliteBackend(drizzle(database)),
        );
        assert.equal(legacyResult.status, 'initialized');

        const created = await (legacyStore as unknown as MemoryStore).nodes.Note.create({
            title: 'WAL mode',
            body: 'Memory opens its database with WAL journaling.',
            category: 'fact',
            tags: [],
        });

        const entities = entityDefinitions(CORE_ENTITIES);
        const relations = relationDefinitions(CORE_RELATIONS, entities);
        const [store, result] = await createStoreWithSchema(
            memoryGraph('sprout_memory_knowledge_migration', entities, relations),
            createSqliteBackend(drizzle(database)),
        );

        assert.equal(result.status, 'migrated');

        const survivor = await (store as unknown as MemoryStore).nodes.Note.getById(created.id);
        assert.ok(survivor);
        assert.equal(survivor.title, 'WAL mode');

        // The new kinds are usable on the migrated store, not merely declared.
        const decision = await (store as unknown as MemoryStore).nodes.Decision.create({
            title: 'Open memory with WAL journaling',
            statement: 'The memory database is opened in WAL mode so reads never block writes.',
            alternatives: [],
            tags: [],
        });
        assert.equal(decision.kind, 'Decision');
    } finally {
        database.close();
    }
});

void test('authorship cardinality hardening migrates a populated one-author graph', async () => {
    const database = new Database(':memory:');
    try {
        const entities = entityDefinitions(CORE_ENTITIES);
        const legacyDescriptors = CORE_RELATIONS.map((descriptor): SproutRelation => {
            if (descriptor.name !== 'authoredBy') return descriptor;
            const {cardinality: _cardinality, ...legacy} = descriptor;
            return legacy;
        });
        const legacyRelations = relationDefinitions(legacyDescriptors, entities);
        const [legacyStore, legacyResult] = await createStoreWithSchema(
            memoryGraph('sprout_memory_authorship_cardinality_migration', entities, legacyRelations),
            createSqliteBackend(drizzle(database)),
        );
        assert.equal(legacyResult.status, 'initialized');
        const legacy = legacyStore as unknown as MemoryStore;
        const message = await legacy.nodes.MessageSource.create({
            sourceType: 'slack',
            sessionId: 'C1',
            messageId: 'm1',
            sessionNumber: 1,
            messageNumber: 1,
            role: 'user',
            contentDigest: `sha256:${'a'.repeat(64)}`,
        });
        const alice = await legacy.nodes.PrincipalIdentity.create({
            platform: 'slack',
            externalId: 'U-alice',
            displayName: 'Alice',
            tags: [],
        });
        await legacy.edges.authoredBy.create(
            {kind: 'MessageSource', id: message.id},
            {kind: 'PrincipalIdentity', id: alice.id},
            {},
        );

        const relations = relationDefinitions(CORE_RELATIONS, entities);
        const [migratedStore, result] = await createStoreWithSchema(
            memoryGraph('sprout_memory_authorship_cardinality_migration', entities, relations),
            createSqliteBackend(drizzle(database)),
        );
        assert.equal(result.status, 'migrated');
        const migrated = migratedStore as unknown as MemoryStore;
        const bob = await migrated.nodes.PrincipalIdentity.create({
            platform: 'slack',
            externalId: 'U-bob',
            displayName: 'Bob',
            tags: [],
        });
        await assert.rejects(
            migrated.edges.authoredBy.create(
                {kind: 'MessageSource', id: message.id},
                {kind: 'PrincipalIdentity', id: bob.id},
                {},
            ),
            /oneActive|cardinality/u,
        );
    } finally {
        database.close();
    }
});
