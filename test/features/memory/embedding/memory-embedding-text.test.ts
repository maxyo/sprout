import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineEntity} from '@sprout/sdk';
import {z} from 'zod';
import {buildEntityDefinition} from '../../../../src/features/memory/memory-graph-schema';
import {
    memoryEmbeddingDigest,
    memoryEmbeddingInput,
    memoryEmbeddingText,
} from '../../../../src/features/memory/embedding/memory-embedding-text';

const NOTE = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/embedding-note',
    name: 'Note',
    description: 'A remembered fact.',
    schema: z.object({
        title: z.string(),
        body: z.string(),
        category: z.string(),
        tags: z.array(z.string()).default([]),
    }).strict(),
    searchable: ['title', 'body'],
}), () => undefined);

const PLAIN = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/embedding-plain',
    name: 'Plain',
    description: 'No searchable field.',
    schema: z.object({value: z.string()}).strict(),
}), () => undefined);

void test('the embedded text is the searchable fields in declaration order', () => {
    const text = memoryEmbeddingText(NOTE, {
        title: 'Deploy runbook',
        body: 'Restart the worker before the API.',
        category: 'convention',
        tags: ['deploy'],
    });
    assert.equal(text, 'Deploy runbook\nRestart the worker before the API.');
});

void test('a field that is not searchable stays out of the embedded text', () => {
    const text = memoryEmbeddingText(NOTE, {
        title: 'Deploy runbook',
        body: 'Restart the worker.',
        category: 'a-category-that-must-not-appear',
        tags: [],
    });
    assert.ok(text !== null && !text.includes('a-category-that-must-not-appear'));
});

void test('an entity with no searchable prose has no text to embed', () => {
    assert.equal(memoryEmbeddingText(PLAIN, {value: 'anything'}), null);
});

void test('blank and non-string values are skipped rather than embedded as gaps', () => {
    assert.equal(
        memoryEmbeddingText(NOTE, {title: '   ', body: 'Only the body.', category: 'fact', tags: []}),
        'Only the body.',
    );
    assert.equal(
        memoryEmbeddingText(NOTE, {title: 42, body: 'Only the body.', category: 'fact', tags: []}),
        'Only the body.',
    );
    assert.equal(memoryEmbeddingText(NOTE, {title: '', body: '  ', category: 'fact', tags: []}), null);
});

void test('the provider input is trimmed, bounded and never empty', () => {
    assert.equal(memoryEmbeddingInput('  abcdef  ', 4), 'abcd');
    assert.equal(memoryEmbeddingInput('   ', 4), ' ');
});

void test('the digest covers the exact provider input and all vector settings', () => {
    const base = memoryEmbeddingDigest('text-embedding-3-small', 1_024, 8, 'hello');
    assert.equal(base, memoryEmbeddingDigest('text-embedding-3-small', 1_024, 8, ' hello '));
    // A model swap has to invalidate every row at once — that is what turns it
    // into a `--stale-only` query instead of a manual table rewrite.
    assert.notEqual(base, memoryEmbeddingDigest('text-embedding-3-large', 1_024, 8, 'hello'));
    assert.notEqual(base, memoryEmbeddingDigest('text-embedding-3-small', 512, 8, 'hello'));
    assert.notEqual(base, memoryEmbeddingDigest('text-embedding-3-small', 1_024, 9, 'hello'));

    assert.equal(
        memoryEmbeddingDigest('text-embedding-3-small', 1_024, 5, 'helloX'),
        memoryEmbeddingDigest('text-embedding-3-small', 1_024, 5, 'helloY'),
        'text beyond the provider limit must not describe a different vector',
    );
});
