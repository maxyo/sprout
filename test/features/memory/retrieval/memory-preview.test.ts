import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineEntity} from '@sprout/sdk';
import {z} from 'zod';
import {
    EMPTY_MEMORY_ENTRY_SYSTEM,
    type MemorySearchHit,
} from '../../../../src/features/memory/memory.contracts';
import {
    buildEntityDefinition,
    type MemoryEntityDefinition,
} from '../../../../src/features/memory/memory-graph-schema';
import {projectMemoryPreviewHits} from '../../../../src/features/memory/retrieval/memory-preview';

const NAMED = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/preview-named',
    name: 'Named',
    description: 'Named test entity.',
    schema: z.object({name: z.string(), description: z.string()}).strict(),
    searchable: ['name', 'description'],
    preview: {title: {kind: 'field', field: 'name'}, summaryField: 'description'},
}), () => undefined);

const CLAIM = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/preview-claim',
    name: 'Claim',
    description: 'Claim test entity.',
    schema: z.object({statement: z.string()}).strict(),
    searchable: ['statement'],
    preview: {title: {kind: 'claim'}, summaryField: 'statement'},
    claim: {},
}), () => undefined);

const HIDDEN = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/preview-none',
    name: 'NoPreview',
    description: 'No preview metadata.',
    schema: z.object({text: z.string()}).strict(),
    searchable: ['text'],
}), () => undefined);

const ENTITIES = new Map<string, MemoryEntityDefinition>([
    [NAMED.name, NAMED],
    [CLAIM.name, CLAIM],
    [HIDDEN.name, HIDDEN],
]);

function hit(entity: string, data: Record<string, string>): MemorySearchHit {
    return {
        entity,
        id: `${entity}-1`,
        version: 1,
        system: EMPTY_MEMORY_ENTRY_SYSTEM,
        data,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        score: 1,
        snippet: 'must not cross the preparation boundary',
    };
}

void test('title detail exposes only the declared naming field', () => {
    const [projected] = projectMemoryPreviewHits([
        hit('Named', {name: 'Atlas', description: 'Internal database details.'}),
    ], ENTITIES, 'title');
    assert.deepEqual(projected.data, {title: 'Atlas'});
    assert.equal(projected.snippet, undefined);
});

void test('summary detail uses the bounded declared summary and engine claim title', () => {
    const source = hit('Claim', {statement: `Value ${'x'.repeat(2_000)}`});
    const [projected] = projectMemoryPreviewHits([{
        ...source,
        system: {...source.system, claimTitle: 'Atlas: database'},
    }], ENTITIES, 'summary');
    assert.equal(projected.data.title, 'Atlas: database');
    assert.ok(String(projected.data.summary).length <= 800);
});

void test('an entity without preview metadata is omitted fail-closed', () => {
    assert.deepEqual(projectMemoryPreviewHits([
        hit('NoPreview', {text: 'secret-shaped arbitrary payload'}),
    ], ENTITIES, 'summary'), []);
});
