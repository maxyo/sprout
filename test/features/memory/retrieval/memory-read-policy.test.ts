import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineEntity} from '@sprout/sdk';
import {z} from 'zod';
import {MemoryRequestError} from '../../../../src/features/memory/memory.contracts';
import {resolveMemoryAccessPolicy} from '../../../../src/features/memory/memory-policy';
import {
    buildEntityDefinition,
    buildRelationDefinition,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../../src/features/memory/memory-graph-schema';
import {
    requireEntity,
    resolveFilter,
    resolveLimit,
    resolveSearchEntities,
    allowedEntities,
    allowedRelations,
} from '../../../../src/features/memory/retrieval/memory-read-policy';
import {NOTE_DESCRIPTOR, RELATES_TO_DESCRIPTOR} from '../memory-harness';

const OTHER_DESCRIPTOR = defineEntity({
    id: 'sprout://entities/read-policy-other',
    name: 'Other',
    description: 'A second kind.',
    schema: z.object({value: z.string()}).strict(),
    searchable: ['value'],
});

function entityMap(): Map<string, MemoryEntityDefinition> {
    return new Map([NOTE_DESCRIPTOR, OTHER_DESCRIPTOR].map((descriptor) => [
        descriptor.name,
        buildEntityDefinition('@sprout/test', descriptor, () => undefined),
    ]));
}

function relationMap(
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
): Map<string, MemoryRelationDefinition> {
    return new Map([[
        RELATES_TO_DESCRIPTOR.name,
        buildRelationDefinition('@sprout/test', RELATES_TO_DESCRIPTOR, entities),
    ]]);
}

void test('an omitted entity list exposes every kind in the selected team graph', () => {
    const entities = entityMap();
    const policy = resolveMemoryAccessPolicy({read: true, write: false, maxImportance: 1});
    assert.equal(allowedEntities(entities, policy).size, entities.size);
});

void test('a kind outside the agent allowlist is absent', () => {
    const entities = entityMap();
    const policy = resolveMemoryAccessPolicy({
        read: true,
        write: false,
        maxImportance: 1,
        entities: ['Note'],
    });
    const allowed = allowedEntities(entities, policy);
    assert.deepEqual([...allowed.keys()], ['Note']);
    assert.throws(() => requireEntity(allowed, 'Other'), MemoryRequestError);
});

void test('a relation is usable only when every endpoint kind is allowed', () => {
    const entities = entityMap();
    const relations = relationMap(entities);
    assert.equal(allowedRelations(relations, entities).size, 1);
    assert.equal(allowedRelations(relations, new Map()).size, 0);
});

void test('limits and entity selections are bounded', () => {
    const entities = entityMap();
    assert.equal(resolveLimit(undefined, 25), 25);
    assert.equal(resolveLimit(500, 25), 25);
    assert.deepEqual(
        resolveSearchEntities(entities, ['Note']).map((entity) => entity.name),
        ['Note'],
    );
    assert.throws(() => resolveSearchEntities(entities, ['Nope']), MemoryRequestError);
});

void test('an empty business filter adds no row predicate', () => {
    assert.deepEqual(resolveFilter({}), {});
});

void test('legacy identity fields are not accepted as row filters', () => {
    const filters: readonly Record<string, string>[] = [
        {userId: 'U1'},
        {sessionId: 'S1'},
        {teamId: 'T1'},
    ];
    for (const filter of filters) {
        assert.throws(
            () => resolveFilter({filter}),
            MemoryRequestError,
        );
    }
});

void test('business filters validate shared identity fields and translate payload aliases', () => {
    const descriptor = defineEntity({id: 'sprout://entities/filterable', name: 'Filterable', description: 'Filterable.',
        schema: z.object({id: z.string().min(1), provider: z.enum(['gitlab', 'github']),
            repository: z.string().trim().min(1), title: z.string(), teamId: z.string()}).strict(),
        identity: ['id', 'provider', 'repository', 'teamId'], searchable: ['title']});
    const entity = buildEntityDefinition('@sprout/test', descriptor, () => undefined);
    assert.deepEqual(resolveFilter({filter: {provider: 'gitlab', repository: ' team/project ', id: 'payload-id'}}, [entity]),
        {provider: 'gitlab', repository: 'team/project', sproutPropId: 'payload-id'});
    const invalid: Array<Record<string, string | boolean>> = [
        {provider: 'unsupported'}, {provider: true}, {title: 'not-identity'}, {teamId: 'other'},
    ];
    for (const filter of invalid) {
        assert.throws(() => resolveFilter({filter}, [entity]), MemoryRequestError);
    }
    assert.throws(() => resolveFilter({filter: {repository: 'team/project'}}, [entity, ...entityMap().values()]), /does not support repository/);
});
