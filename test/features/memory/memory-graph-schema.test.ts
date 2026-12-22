import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    defineEntity,
    defineRelation,
    MEMORY_ENTRY_SYSTEM_PROPERTY_NAMES,
} from '@sprout/sdk';
import {z} from 'zod';
import {buildMemoryGraphConfig} from '../../../src/features/memory/memory-graph-definitions';
import {MEMORY_FORMATION_JOURNAL_KIND} from '../../../src/features/memory/formation/memory-formation-journal';
import {MEMORY_REMEMBER_JOURNAL_KIND} from '../../../src/features/memory/memory-remember-journal';
import {
    aliasedPropertyName,
    buildEntityDefinition,
    buildRelationDefinition,
    MemorySchemaError,
    type MemoryEntityDefinition,
} from '../../../src/features/memory/memory-graph-schema';

const NoteSchema = z.object({
    title: z.string().min(1),
    body: z.string().min(1),
    tags: z.array(z.string()).default([]),
}).strict();

function noteEntity(): MemoryEntityDefinition {
    return buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/test-note',
            name: 'Note',
            description: 'A test note.',
            schema: NoteSchema,
            searchable: ['title', 'body'],
        }),
        () => undefined,
    );
}

function teamEntity(): MemoryEntityDefinition {
    return buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/test-team',
            name: 'Team',
            description: 'The canonical team boundary.',
            schema: z.object({key: z.string(), name: z.string()}).strict(),
            identity: ['key'],
        }),
        () => undefined,
    );
}

void test('entity node schema keeps package props and adds memory system props', () => {
    const entity = noteEntity();
    const shape = entity.nodeType.schema.shape;

    assert.deepEqual(
        Object.keys(shape).sort(),
        [
            'body',
            // The entry lifecycle block. Every one is optional, which is what
            // makes adding it to a populated kind an automatic migration.
            ...MEMORY_ENTRY_SYSTEM_PROPERTY_NAMES,
            'sproutAdministratorActorId',
            'sproutAdministratorAuditId',
            'tags',
            'title',
        ].sort(),
    );
    assert.equal(entity.propertyAliases.size, 0);
});

void test('entity payload schema stays the exact package schema', () => {
    const entity = noteEntity();

    assert.equal(entity.payloadSchema, NoteSchema);
    assert.equal(entity.payloadSchema.safeParse({title: 'a', body: 'b', extra: 1}).success, false);
    assert.equal(entity.payloadSchema.safeParse({title: '', body: 'b'}).success, false);
});

void test('entity memory guidance is bounded descriptor metadata and context names must be textual', () => {
    const base = {
        id: 'sprout://entities/guided-note', name: 'GuidedNote', description: 'A guided note.',
        schema: NoteSchema,
        memoryGuidance: {
            write: ['Resolve the exact object.'], recall: ['Use its aliases.'],
            update: ['Cite current evidence.'],
        },
        contextSubject: {fields: ['title', 'tags']},
    };
    const entity = buildEntityDefinition('@sprout/test', defineEntity(base), () => undefined);
    assert.deepEqual(entity.descriptor.memoryGuidance, base.memoryGuidance);
    assert.deepEqual(Object.keys(entity.payloadSchema.shape).sort(), ['body', 'tags', 'title']);
    for (const invalid of [
        {...base.memoryGuidance, write: []},
        {...base.memoryGuidance, recall: ['x'.repeat(1_001)]},
        {...base.memoryGuidance, update: Array.from({length: 9}, () => 'Rule.')},
    ]) assert.throws(() => defineEntity({...base, memoryGuidance: invalid}), z.ZodError);
    assert.throws(() => defineEntity({...base, contextSubject: {fields: ['title', 'title']}}), z.ZodError);
    for (const field of ['missing', 'count']) {
        assert.throws(() => buildEntityDefinition('@sprout/test', defineEntity({
            ...base, schema: NoteSchema.extend({count: z.number()}), contextSubject: {fields: [field]},
        }), () => undefined), /context subject field/u);
    }
});

void test('a contract-backed entity resolves its schema from the contract registry', () => {
    const contractSchema = z.object({key: z.string(), title: z.string()}).strict();
    const entity = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/test-task',
            name: 'Task',
            description: 'A task.',
            contractId: 'sprout://contracts/test-task',
            searchable: ['title'],
            identity: ['key'],
        }),
        (contractId) => contractId === 'sprout://contracts/test-task' ? contractSchema : undefined,
    );

    assert.equal(entity.payloadSchema, contractSchema);
    assert.deepEqual(entity.identity, ['key']);
});

void test('an unresolved contract reference fails the entity', () => {
    assert.throws(
        () => buildEntityDefinition(
            '@sprout/test',
            defineEntity({
                id: 'sprout://entities/test-missing',
                name: 'Missing',
                description: 'Missing contract.',
                contractId: 'sprout://contracts/absent',
            }),
            () => undefined,
        ),
        MemorySchemaError,
    );
});

void test('automatic-formation review is compiled from the entity contract', () => {
    const entity = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/test-reviewed-claim',
            name: 'ReviewedClaim',
            description: 'A claim that requires confirmation after automatic formation.',
            schema: z.object({statement: z.string()}).strict(),
            preview: {title: {kind: 'claim'}, summaryField: 'statement'},
            claim: {},
            review: {automaticFormation: 'confirmation_required'},
        }),
        () => undefined,
    );

    assert.deepEqual(entity.review, {automaticFormation: 'confirmation_required'});
});

void test('automatic-formation review requires claim metadata', () => {
    assert.throws(
        () => buildEntityDefinition(
            '@sprout/test',
            defineEntity({
                id: 'sprout://entities/test-reviewed-note',
                name: 'ReviewedNote',
                description: 'An invalid reviewed non-claim.',
                schema: z.object({title: z.string()}).strict(),
                review: {automaticFormation: 'confirmation_required'},
            }),
            () => undefined,
        ),
        /cannot require automatic-formation review without declaring claim metadata/u,
    );
});

void test('graph-reserved contract props are aliased instead of rejected', () => {
    const contractSchema = z.object({
        id: z.string(),
        kind: z.enum(['bug', 'feature']),
        title: z.string(),
    }).strict();
    const entity = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/test-aliased',
            name: 'Aliased',
            description: 'Uses reserved property names.',
            contractId: 'sprout://contracts/test-aliased',
        }),
        () => contractSchema,
    );

    assert.equal(entity.propertyAliases.get('id'), 'sproutPropId');
    assert.equal(entity.propertyAliases.get('kind'), 'sproutPropKind');
    assert.equal(entity.propertyAliases.has('title'), false);

    const shape = entity.nodeType.schema.shape;
    assert.equal('id' in shape, false);
    assert.equal('kind' in shape, false);
    assert.equal(aliasedPropertyName('meta'), 'sproutPropMeta');
    assert.equal('sproutPropId' in shape, true);
    assert.equal('sproutPropKind' in shape, true);
});

void test('a reserved property alias cannot overwrite a declared payload property', () => {
    assert.throws(
        () => buildEntityDefinition(
            '@sprout/test',
            defineEntity({
                id: 'sprout://entities/test-alias-collision',
                name: 'AliasCollision',
                description: 'Declares both a reserved property and its storage alias.',
                schema: z.object({
                    id: z.string(),
                    sproutPropId: z.string(),
                }).strict(),
            }),
            () => undefined,
        ),
        /property "id" aliases to already declared property "sproutPropId"/u,
    );
});

void test('a searchable field must exist and be a string', () => {
    assert.throws(
        () => buildEntityDefinition(
            '@sprout/test',
            defineEntity({
                id: 'sprout://entities/test-bad-searchable',
                name: 'BadSearchable',
                description: 'Indexes a missing field.',
                schema: z.object({title: z.string()}).strict(),
                searchable: ['absent'],
            }),
            () => undefined,
        ),
        MemorySchemaError,
    );

    assert.throws(
        () => buildEntityDefinition(
            '@sprout/test',
            defineEntity({
                id: 'sprout://entities/test-nullable-searchable',
                name: 'NullableSearchable',
                description: 'Indexes a nullable string.',
                schema: z.object({title: z.string().nullable()}).strict(),
                searchable: ['title'],
            }),
            () => undefined,
        ),
        /searchable field "title" must not be nullable/u,
    );

    assert.throws(
        () => buildEntityDefinition(
            '@sprout/test',
            defineEntity({
                id: 'sprout://entities/test-nonstring-searchable',
                name: 'NonStringSearchable',
                description: 'Indexes a non-string field.',
                schema: z.object({count: z.number()}).strict(),
                searchable: ['count'],
            }),
            () => undefined,
        ),
        MemorySchemaError,
    );
});

void test('a non-object entity schema is rejected', () => {
    assert.throws(
        () => buildEntityDefinition(
            '@sprout/test',
            defineEntity({
                id: 'sprout://entities/test-union',
                name: 'UnionEntity',
                description: 'Not an object.',
                contractId: 'sprout://contracts/test-union',
            }),
            () => z.union([z.object({a: z.string()}), z.object({b: z.string()})]),
        ),
        MemorySchemaError,
    );
});

void test('relations resolve their endpoints against declared entities', () => {
    const entities = new Map([['Note', noteEntity()]]);
    const relation = buildRelationDefinition(
        '@sprout/test',
        defineRelation({
            id: 'sprout://relations/test-relates-to',
            name: 'relatesTo',
            description: 'Associates two notes.',
            from: ['Note'],
            to: ['Note'],
        }),
        entities,
    );

    assert.equal(relation.edgeType.kind, 'relatesTo');
    assert.deepEqual(relation.from, ['Note']);

    assert.throws(
        () => buildRelationDefinition(
            '@sprout/test',
            defineRelation({
                id: 'sprout://relations/test-dangling',
                name: 'dangling',
                description: 'Points at an unknown entity.',
                from: ['Note'],
                to: ['Absent'],
            }),
            entities,
        ),
        MemorySchemaError,
    );
});

void test('relation definitions retain their exact package payload schema', () => {
    const payloadSchema = z.object({confidence: z.number().min(0).max(1)}).strict();
    const relation = buildRelationDefinition(
        '@sprout/test',
        defineRelation({
            id: 'sprout://relations/test-with-payload',
            name: 'withPayload',
            description: 'Carries validated relation data.',
            from: ['Note'],
            to: ['Note'],
            schema: payloadSchema,
        }),
        new Map([['Note', noteEntity()]]),
    );

    assert.equal(relation.payloadSchema, payloadSchema);
    assert.equal(relation.payloadSchema.safeParse({confidence: 0.5}).success, true);
    assert.equal(relation.payloadSchema.safeParse({confidence: 2}).success, false);
    assert.equal(relation.payloadSchema.safeParse({confidence: 0.5, extra: true}).success, false);
});

void test('graph edge registrations preserve cardinality and one-sided wildcards', () => {
    const note = noteEntity();
    const person = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/test-person',
            name: 'Person',
            description: 'A person.',
            schema: z.object({name: z.string()}).strict(),
        }),
        () => undefined,
    );
    const entities = new Map([
        [note.name, note],
        [person.name, person],
        ['Team', teamEntity()],
    ]);
    const relation = buildRelationDefinition(
        '@sprout/test',
        defineRelation({
            id: 'sprout://relations/test-points-to-note',
            name: 'pointsToNote',
            description: 'Any entity can point to one note.',
            from: [],
            to: ['Note'],
            cardinality: 'one',
        }),
        entities,
    );
    const graph = buildMemoryGraphConfig({
        activationDigest: 'test',
        entities,
        relations: new Map([[relation.name, relation]]),
    });
    const registered = graph.edges.pointsToNote;

    assert.ok(registered);
    assert.equal(registered.type, relation.edgeType);
    assert.deepEqual(
        registered.from.map((node) => node.kind).sort(),
        ['Note', 'Person', 'Team'],
    );
    assert.deepEqual(registered.to.map((node) => node.kind), ['Note']);
    assert.equal(registered.cardinality, 'one');
    assert.ok(graph.nodes[MEMORY_FORMATION_JOURNAL_KIND]);
    assert.ok(graph.nodes[MEMORY_REMEMBER_JOURNAL_KIND]);
    assert.equal(
        registered.from.some((node) => node.kind === MEMORY_FORMATION_JOURNAL_KIND),
        false,
        'the internal journal must not join public wildcard relation endpoints',
    );
    assert.equal(
        registered.from.some((node) => node.kind === MEMORY_REMEMBER_JOURNAL_KIND),
        false,
        'the explicit-write journal must not join public wildcard relation endpoints',
    );
});

void test('the internal formation journal kind cannot be declared by a package', () => {
    const reserved = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/test-reserved-formation-journal',
            name: MEMORY_FORMATION_JOURNAL_KIND,
            description: 'Must remain runtime-owned.',
            schema: z.object({value: z.string()}).strict(),
        }),
        () => undefined,
    );

    assert.throws(
        () => buildMemoryGraphConfig({
            activationDigest: 'test',
            entities: new Map([[reserved.name, reserved]]),
            relations: new Map(),
        }),
        MemorySchemaError,
    );
});

void test('the internal remember journal kind cannot be declared by a package', () => {
    const reserved = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/test-reserved-remember-journal',
            name: MEMORY_REMEMBER_JOURNAL_KIND,
            description: 'Must remain runtime-owned.',
            schema: z.object({value: z.string()}).strict(),
        }),
        () => undefined,
    );

    assert.throws(
        () => buildMemoryGraphConfig({
            activationDigest: 'test',
            entities: new Map([[reserved.name, reserved]]),
            relations: new Map(),
        }),
        MemorySchemaError,
    );
});

void test('an identity materializes a uniqueness constraint that includes the dimensions', () => {
    const entity = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/test-keyed',
            name: 'Keyed',
            description: 'Has a natural key.',
            schema: z.object({key: z.string().min(1), title: z.string()}).strict(),
            identity: ['key'],
        }),
        () => undefined,
    );

    assert.ok(entity.identityConstraint);
    assert.equal(entity.identityConstraint.name, 'memory_Keyed_identity');
    assert.deepEqual(entity.identityConstraint.fields, ['key']);
    assert.equal(entity.identityConstraint.collation, 'binary');
});

void test('an entity without an identity gets no constraint', () => {
    assert.equal(noteEntity().identityConstraint, null);
});

void test('a claim entity cannot also converge on a natural-key identity', () => {
    assert.throws(
        () => buildEntityDefinition(
            '@sprout/test',
            defineEntity({
                id: 'sprout://entities/test-keyed-claim',
                name: 'KeyedClaim',
                description: 'An invalid claim whose natural key would permit in-place rewrites.',
                schema: z.object({key: z.string().min(1), statement: z.string().min(1)}).strict(),
                searchable: ['statement'],
                identity: ['key'],
                preview: {title: {kind: 'claim'}, summaryField: 'statement'},
                claim: {},
            }),
            () => undefined,
        ),
        /cannot declare both claim metadata and a natural-key identity/u,
    );
});

void test('an identity field must be required', () => {
    assert.throws(
        () => buildEntityDefinition(
            '@sprout/test',
            defineEntity({
                id: 'sprout://entities/test-optional-key',
                name: 'OptionalKey',
                description: 'Nullable natural key.',
                schema: z.object({key: z.string().optional(), title: z.string()}).strict(),
                identity: ['key'],
            }),
            () => undefined,
        ),
        /identity field "key" must be required/u,
    );

    assert.throws(
        () => buildEntityDefinition(
            '@sprout/test',
            defineEntity({
                id: 'sprout://entities/test-nullable-key',
                name: 'NullableKey',
                description: 'Nullable natural key.',
                schema: z.object({key: z.string().nullable(), title: z.string()}).strict(),
                identity: ['key'],
            }),
            () => undefined,
        ),
        /identity field "key" must be required/u,
    );
});

void test('a reserved identity property is keyed by its stored alias', () => {
    const entity = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/test-aliased-key',
            name: 'AliasedKey',
            description: 'Natural key collides with a graph-reserved name.',
            contractId: 'sprout://contracts/test-aliased-key',
            identity: ['id'],
        }),
        () => z.object({id: z.string().min(1), title: z.string()}).strict(),
    );

    assert.ok(entity.identityConstraint);
    assert.equal(entity.identityConstraint.fields[0], 'sproutPropId');
});

void test('an entity cannot declare memory-owned system properties', () => {
    assert.throws(
        () => defineEntity({
            id: 'sprout://entities/test-system-clash',
            name: 'SystemClash',
            description: 'Collides with memory-owned props.',
            schema: z.object({sproutSourceKind: z.string()}).strict(),
        }),
        /memory-owned property/u,
    );
});
