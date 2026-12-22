import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createStoreWithSchema} from '@nicia-ai/typegraph';
import {createSqliteBackend} from '@nicia-ai/typegraph/adapters/drizzle/sqlite';
import {defineGraph} from '@nicia-ai/typegraph/core';
import type {SproutEntity, SproutRelation, SproutSchema} from '@sprout/sdk';
import Database from 'better-sqlite3';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import type {z} from 'zod';
import {
    CORE_ENTITIES,
    CORE_RELATIONS,
} from '../../../packages/core/src/entities/core-entities';
import {
    MEMORY_PROJECTION_ENTITIES,
    MEMORY_TASK_CONFIDENCE_LEVELS,
    MEMORY_TASK_CRITICALITIES,
    MEMORY_TASK_KINDS,
    MEMORY_TASK_SCOPES,
    MemoryTaskProfileV1Schema,
    MemoryTaskV1Schema,
    projectTaskProfileToMemoryV1,
    projectTaskToMemoryV1,
} from '../../../packages/core/src/entities/memory-projections';
import {TaskSchema} from '../../../packages/core/src/contracts/task-definition';
import {TaskProfileSchema} from '../../../packages/core/src/contracts/task-taxonomy';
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

/** The kinds that existed before the stable task projections were declared. */
const PRE_PROJECTION_ENTITIES: readonly SproutEntity[] =
    CORE_ENTITIES.filter((descriptor) => !MEMORY_PROJECTION_ENTITIES.includes(descriptor));

const PRINCIPAL_EVIDENCE = {
    id: '00000000-0000-4000-8000-0000000003ee',
    source: {
        kind: 'human_principal',
        principal: {kind: 'sprout_user', userId: '00000000-0000-4000-8000-000000000001'},
    },
    summary: 'The caller supplied the task.',
    observedAt: '2026-07-28T10:00:00.000Z',
} as const;

/**
 * A task with every collection the aggregate owns populated. The projection has
 * to ignore all of it: memory is a hint, not a second copy of the aggregate.
 */
const FULL_TASK = TaskSchema.parse({
    key: 'jira:BILL-42',
    title: 'Add a summary badge to one billing report screen',
    description:
        '  Add one new summary badge to an existing billing report screen inside a single '
        + 'service.  ',
    target: {
        type: 'artifact',
        artifactKind: 'technical_plan',
        existingArtifactId: null,
    },
    acceptanceCriteria: [{
        id: '00000000-0000-4000-8000-0000000003ea',
        description: 'The billing report screen shows the new badge.',
        verification: 'Open the screen and confirm the badge appears.',
    }],
    requirements: [{
        id: '00000000-0000-4000-8000-0000000003eb',
        text: 'Keep the change isolated to the billing report component.',
    }],
    constraints: [{
        id: '00000000-0000-4000-8000-0000000003ec',
        text: 'Do not alter unrelated reporting flows.',
    }],
    decisions: [{
        id: '00000000-0000-4000-8000-0000000003f0',
        decision: 'Render the badge client-side.',
        rationale: 'The value is already in the report payload.',
        evidences: [PRINCIPAL_EVIDENCE],
    }],
    dependencies: [{
        taskKey: 'jira:BILL-41',
        relation: 'blocked_by',
    }],
    references: [
        {
            id: '00000000-0000-4000-8000-0000000003f1',
            kind: 'task',
            taskKey: 'jira:BILL-41',
        },
        {
            id: '00000000-0000-4000-8000-0000000003f2',
            kind: 'url',
            url: 'https://tracker.example.com/browse/BILL-42',
        },
    ],
    artifacts: [],
    openQuestions: [{
        id: '00000000-0000-4000-8000-0000000003f3',
        text: 'Which currency should the badge use?',
        context: 'The report mixes currencies for multi-region accounts.',
        blocking: false,
        choices: [],
        selectionMode: 'free_text',
        minSelections: null,
        maxSelections: null,
        targetPrincipals: [],
        source: 'planning',
        provenanceEvidenceIds: [PRINCIPAL_EVIDENCE.id],
    }],
});

/**
 * A task carrying nothing but what the contract makes mandatory, including an
 * empty description — which is legal, and which the projection must not turn
 * into an empty `summary` the schema would reject.
 */
const MINIMAL_TASK = TaskSchema.parse({
    key: 'sprout:orphan',
    title: 'Untitled work item',
    description: '',
    target: null,
    acceptanceCriteria: [],
    requirements: [],
    constraints: [],
    decisions: [],
    dependencies: [],
    references: [],
    artifacts: [],
    openQuestions: [],
});

const FULL_PROFILE = TaskProfileSchema.parse({
    taskKey: 'jira:BILL-42',
    kind: 'feature',
    scope: 'component',
    criticality: 'medium',
    confidence: 'high',
    evidences: [PRINCIPAL_EVIDENCE],
});

const MINIMAL_PROFILE = TaskProfileSchema.parse({
    taskKey: 'sprout:orphan',
    kind: 'research',
    scope: 'local',
    criticality: 'low',
    confidence: 'low',
    evidences: [],
});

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

/** Required means the property rejects both an absent and a null value. */
function isRequired(schema: z.ZodType): boolean {
    return !schema.safeParse(undefined).success && !schema.safeParse(null).success;
}

/**
 * Renames the properties the graph store reserves for itself. `MemoryTaskProfile`
 * declares `kind`, which the store owns on every node, so the memory service
 * stores it under a prefixed alias and translates it back on read. Writing
 * straight to the store here has to do the same.
 */
function toStoreProps(
    definition: MemoryEntityDefinition,
    payload: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    const props: Record<string, unknown> = {};
    for (const [property, value] of Object.entries(payload)) {
        props[definition.propertyAliases.get(property) ?? property] = value;
    }
    return props;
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

void test('projectTaskToMemoryV1 is total over a fully populated task', () => {
    const projected = projectTaskToMemoryV1(FULL_TASK, {
        observedAt: '2026-07-29T12:30:00.000Z',
        sourceUpdatedAt: '2026-07-29T12:30:00.000Z',
    });

    assert.deepEqual(MemoryTaskV1Schema.parse(projected), projected);
    assert.deepEqual(projected, {
        schemaVersion: 1,
        key: 'jira:BILL-42',
        title: 'Add a summary badge to one billing report screen',
        summary:
            'Add one new summary badge to an existing billing report screen inside a single '
            + 'service.',
        provider: 'jira',
        externalId: 'BILL-42',
        url: 'https://tracker.example.com/browse/BILL-42',
        sourceUpdatedAt: '2026-07-29T12:30:00.000Z',
        observedAt: '2026-07-29T12:30:00.000Z',
    });
});

void test('projectTaskToMemoryV1 is total over a task with only its required fields', () => {
    const projected = projectTaskToMemoryV1(MINIMAL_TASK, {
        observedAt: '2026-07-28T10:00:00.000Z',
    });

    assert.deepEqual(MemoryTaskV1Schema.parse(projected), projected);
    // An empty description must not become an empty summary: the schema rejects
    // one, and a blank hint is worse than no hint.
    assert.equal('summary' in projected, false);
    assert.equal('url' in projected, false);
    assert.equal(projected.provider, 'sprout');
    assert.equal(projected.externalId, 'orphan');
});

void test('the projection carries the source task key verbatim', () => {
    for (const task of [FULL_TASK, MINIMAL_TASK]) {
        assert.equal(projectTaskToMemoryV1(task, {
            observedAt: '2026-07-29T12:30:00.000Z',
        }).key, task.key);
    }
    assert.equal(
        projectTaskProfileToMemoryV1(FULL_PROFILE).taskKey,
        FULL_PROFILE.taskKey,
    );
});

void test('a projected status is never stored without the moment it was observed', () => {
    const observed = projectTaskToMemoryV1(FULL_TASK, {
        statusRaw: 'In Review',
        observedAt: '2026-08-01T08:00:00.000Z',
        ownerKey: 'dana-reed',
        projectKey: 'billing-platform',
    });

    assert.deepEqual(MemoryTaskV1Schema.parse(observed), observed);
    assert.equal(observed.statusRaw, 'In Review');
    assert.equal(observed.observedAt, '2026-08-01T08:00:00.000Z');

    assert.equal(projectTaskToMemoryV1(FULL_TASK, {
        statusRaw: 'Done',
        observedAt: '2026-08-01T08:00:00.000Z',
    }).observedAt, '2026-08-01T08:00:00.000Z');

    const {observedAt: _dropped, ...undated} = observed;
    assert.equal(MemoryTaskV1Schema.safeParse(undated).success, false);
    assert.ok(isRequired(shapeOf(MemoryTaskV1Schema).observedAt));
});

void test('projectTaskProfileToMemoryV1 is total over the profile contract', () => {
    for (const profile of [FULL_PROFILE, MINIMAL_PROFILE]) {
        const projected = projectTaskProfileToMemoryV1(profile);
        assert.deepEqual(MemoryTaskProfileV1Schema.parse(projected), projected);
        assert.equal(projected.schemaVersion, 1);
        assert.equal(projected.kind, profile.kind);
        assert.equal(projected.scope, profile.scope);
        assert.equal(projected.criticality, profile.criticality);
        assert.equal(projected.confidence, profile.confidence);
    }
});

void test('every contract vocabulary member survives the projection as a plain string', () => {
    // The vocabularies are exported arrays rather than z.enum on purpose: adding
    // a member to an enum changes the serialized property type, which a
    // populated memory kind cannot migrate through.
    const shape = shapeOf(MemoryTaskProfileV1Schema);
    for (const field of ['kind', 'scope', 'criticality', 'confidence']) {
        assert.equal(schemaType(unwrap(shape[field])), 'string');
    }
    for (const kind of MEMORY_TASK_KINDS) {
        assert.equal(
            projectTaskProfileToMemoryV1({...MINIMAL_PROFILE, kind}).kind,
            kind,
        );
    }
    for (const scope of MEMORY_TASK_SCOPES) {
        assert.equal(
            projectTaskProfileToMemoryV1({...MINIMAL_PROFILE, scope}).scope,
            scope,
        );
    }
    for (const criticality of MEMORY_TASK_CRITICALITIES) {
        assert.equal(
            projectTaskProfileToMemoryV1({...MINIMAL_PROFILE, criticality}).criticality,
            criticality,
        );
    }
    for (const confidence of MEMORY_TASK_CONFIDENCE_LEVELS) {
        assert.equal(
            projectTaskProfileToMemoryV1({...MINIMAL_PROFILE, confidence}).confidence,
            confidence,
        );
    }
});

void test('a projection is not a second copy of the task aggregate', () => {
    const declared = Object.keys(shapeOf(MemoryTaskV1Schema));
    for (const forbidden of [
        'acceptanceCriteria',
        'requirements',
        'constraints',
        'decisions',
        'dependencies',
        'references',
        'artifacts',
        'openQuestions',
        'provenance',
        'target',
    ]) {
        assert.equal(
            declared.includes(forbidden),
            false,
            `"${forbidden}" belongs to the task aggregate, not to a memory hint`,
        );
    }
});

void test('the projection kinds compile with required identity fields', () => {
    const entities = entityDefinitions(MEMORY_PROJECTION_ENTITIES);

    assert.deepEqual(
        [...entities.keys()].sort(),
        ['MemoryTask', 'MemoryTaskProfile'],
    );
    assert.deepEqual(entities.get('MemoryTask')?.identity, ['key']);
    assert.deepEqual(entities.get('MemoryTask')?.searchable, ['title', 'summary']);
    assert.deepEqual(entities.get('MemoryTaskProfile')?.identity, ['taskKey']);

    for (const definition of entities.values()) {
        const shape = shapeOf(definition.payloadSchema);
        assert.equal(definition.nodeType.kind, definition.name);
        for (const field of [...definition.identity, ...definition.searchable]) {
            assert.ok(
                shape[field] !== undefined,
                `entity "${definition.name}" declares unknown field "${field}"`,
            );
        }
        for (const field of definition.identity) {
            assert.ok(
                isRequired(shape[field]),
                `entity "${definition.name}" identity field "${field}" must be required: `
                + 'a NULL key collides with every other NULL key in the uniqueness constraint',
            );
        }
        // The version literal is what makes a stored row readable later: the
        // next shape is a new entity, never an edit to this one.
        assert.equal(schemaType(shape.schemaVersion), 'literal');
        assert.ok(isRequired(shape.schemaVersion));
    }
});

void test('a store holding the existing core kinds accepts the projections as a migration', async () => {
    const database = new Database(':memory:');
    try {
        const beforeEntities = entityDefinitions(PRE_PROJECTION_ENTITIES);
        const beforeRelations = relationDefinitions(CORE_RELATIONS, beforeEntities);
        const [beforeStore, beforeResult] = await createStoreWithSchema(
            memoryGraph('sprout_memory_task_projection', beforeEntities, beforeRelations),
            createSqliteBackend(drizzle(database)),
        );
        assert.equal(beforeResult.status, 'initialized');

        const created = await (beforeStore as unknown as MemoryStore).nodes.Note.create({
            title: 'Badge work',
            body: 'The billing badge lives in the report component.',
            category: 'fact',
            tags: [],
        });

        const entities = entityDefinitions(CORE_ENTITIES);
        const relations = relationDefinitions(CORE_RELATIONS, entities);
        const [store, result] = await createStoreWithSchema(
            memoryGraph('sprout_memory_task_projection', entities, relations),
            createSqliteBackend(drizzle(database)),
        );

        assert.equal(result.status, 'migrated');

        const survivor = await (store as unknown as MemoryStore).nodes.Note.getById(created.id);
        assert.ok(survivor);
        assert.equal(survivor.title, 'Badge work');

        // The new kinds are usable on the migrated store, not merely declared.
        const task = await (store as unknown as MemoryStore).nodes.MemoryTask.create(
            toStoreProps(
                entities.get('MemoryTask') as MemoryEntityDefinition,
                projectTaskToMemoryV1(FULL_TASK, {
                    statusRaw: 'In Review',
                    observedAt: '2026-07-29T12:30:00.000Z',
                    sourceUpdatedAt: '2026-07-29T12:30:00.000Z',
                }),
            ),
        );
        assert.equal(task.kind, 'MemoryTask');
        assert.equal(task.key, 'jira:BILL-42');
        assert.equal(task.statusRaw, 'In Review');
        assert.equal(task.observedAt, '2026-07-29T12:30:00.000Z');

        const profile = await (store as unknown as MemoryStore).nodes.MemoryTaskProfile.create(
            toStoreProps(
                entities.get('MemoryTaskProfile') as MemoryEntityDefinition,
                projectTaskProfileToMemoryV1(FULL_PROFILE),
            ),
        );
        assert.equal(profile.kind, 'MemoryTaskProfile');
        assert.equal(profile.taskKey, 'jira:BILL-42');
        assert.equal(profile.sproutPropKind, 'feature');
    } finally {
        database.close();
    }
});
