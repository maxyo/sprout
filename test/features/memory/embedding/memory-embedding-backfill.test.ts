import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defineEntity} from '@sprout/sdk';
import {z} from 'zod';
import {
    buildEntityDefinition,
    embeddingDigestProperty,
} from '../../../../src/features/memory/memory-graph-schema';
import {planMemoryEmbeddingBackfill} from '../../../../src/features/memory/embedding/memory-embedding-backfill';
import {memoryEmbeddingDigest} from '../../../../src/features/memory/embedding/memory-embedding-text';
import type {MemoryStoreNode} from '../../../../src/features/memory/memory-store.types';

const MODEL = 'fake-model';
const DIMENSIONS = 4;
const MAX_INPUT_CHARS = 8_000;
const FIELD = 'sproutEmbedding';
const DIGEST_FIELD = embeddingDigestProperty(FIELD);

const NOTE = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/backfill-note',
    name: 'Note',
    description: 'A remembered fact.',
    schema: z.object({title: z.string(), body: z.string()}).strict(),
    searchable: ['title', 'body'],
    embeddings: [{field: FIELD, dimensions: DIMENSIONS}],
}), () => undefined);

const NO_SLOT = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://entities/backfill-plain',
    name: 'Plain',
    description: 'No vector slot.',
    schema: z.object({title: z.string()}).strict(),
    searchable: ['title'],
}), () => undefined);

function node(
    id: string,
    props: Readonly<Record<string, unknown>> = {},
): MemoryStoreNode {
    return {
        id,
        kind: 'Note',
        title: `title ${id}`,
        body: `body ${id}`,
        meta: {version: 1, createdAt: 'now', updatedAt: 'now'},
        ...props,
    };
}

function currentDigest(id: string): string {
    return memoryEmbeddingDigest(
        MODEL,
        DIMENSIONS,
        MAX_INPUT_CHARS,
        `title ${id}\nbody ${id}`,
    );
}

function plan(nodes: readonly MemoryStoreNode[], staleOnly: boolean) {
    return planMemoryEmbeddingBackfill({
        entity: NOTE,
        nodes,
        model: MODEL,
        dimensions: DIMENSIONS,
        maxInputChars: MAX_INPUT_CHARS,
        staleOnly,
    });
}

void test('a full pass targets every row that has prose', () => {
    const result = plan([node('a'), node('b')], false);
    assert.equal(result.field, FIELD);
    assert.deepEqual(result.targets.map((target) => target.id), ['a', 'b']);
    assert.equal(result.targets[0].digest, currentDigest('a'));
});

void test('--stale-only skips a row whose digest and vector both match the text', () => {
    const fresh = node('a', {[FIELD]: [1, 2, 3, 4], [DIGEST_FIELD]: currentDigest('a')});
    const result = plan([fresh], true);
    assert.deepEqual(result.targets, []);
    assert.equal(result.fresh, 1);
});

void test('--stale-only re-embeds a row whose text changed under a stored digest', () => {
    // This is the exact state a failed re-embed leaves behind: `update` merges,
    // so the old vector survived the write that changed the prose.
    const stale = node('a', {[FIELD]: [1, 2, 3, 4], [DIGEST_FIELD]: currentDigest('different')});
    const result = plan([stale], true);
    assert.deepEqual(result.targets.map((target) => target.id), ['a']);
    assert.equal(result.fresh, 0);
});

void test('--stale-only re-embeds a row whose digest matches but whose vector is gone', () => {
    // The digest alone is not the data: a matching digest over a missing vector
    // would otherwise mark the row current forever.
    const result = plan([node('a', {[DIGEST_FIELD]: currentDigest('a')})], true);
    assert.deepEqual(result.targets.map((target) => target.id), ['a']);
});

void test('a model change makes every row stale in one pass', () => {
    const rows = [
        node('a', {[FIELD]: [1, 2, 3, 4], [DIGEST_FIELD]: currentDigest('a')}),
        node('b', {[FIELD]: [1, 2, 3, 4], [DIGEST_FIELD]: currentDigest('b')}),
    ];
    assert.equal(plan(rows, true).targets.length, 0);

    const underNewModel = planMemoryEmbeddingBackfill({
        entity: NOTE,
        nodes: rows,
        model: 'text-embedding-3-large',
        dimensions: DIMENSIONS,
        maxInputChars: MAX_INPUT_CHARS,
        staleOnly: true,
    });
    assert.deepEqual(underNewModel.targets.map((target) => target.id), ['a', 'b']);
});

void test('an input-limit change makes existing vectors stale', () => {
    const row = node('a', {[FIELD]: [1, 2, 3, 4], [DIGEST_FIELD]: currentDigest('a')});
    assert.equal(plan([row], true).fresh, 1);

    const underNewLimit = planMemoryEmbeddingBackfill({
        entity: NOTE,
        nodes: [row],
        model: MODEL,
        dimensions: DIMENSIONS,
        maxInputChars: MAX_INPUT_CHARS + 1,
        staleOnly: true,
    });
    assert.deepEqual(underNewLimit.targets.map((target) => target.id), ['a']);
});

void test('rows with no indexable prose are counted, never embedded', () => {
    const blank: MemoryStoreNode = {
        id: 'blank',
        kind: 'Note',
        title: '',
        body: '   ',
        meta: {version: 1, createdAt: 'now', updatedAt: 'now'},
    };
    const result = plan([blank, node('a')], false);
    assert.equal(result.empty, 1);
    assert.deepEqual(result.targets.map((target) => target.id), ['a']);
});

void test('unsafe legacy rows are counted and never sent to the embedding provider', () => {
    const unsafe = node('unsafe', {
        body: 'Authorization: Bearer sk-live-abcdefghijklmnopqrstuvwxyz',
    });
    const result = plan([unsafe, node('safe')], false);
    assert.equal(result.unsafe, 1);
    assert.deepEqual(result.targets.map((target) => target.id), ['safe']);
});

void test('the transaction-time replan rejects a row that became unsafe after embedding', () => {
    const initial = plan([node('changed')], false);
    assert.equal(initial.targets.length, 1);

    const changed = node('changed', {
        body: 'postgres://operator:supersecret@example.test/sprout',
    });
    const replanned = plan([changed], false);
    assert.equal(replanned.unsafe, 1);
    assert.deepEqual(replanned.targets, []);
});

void test('an entity with no slot this runtime can fill plans nothing', () => {
    assert.deepEqual(
        planMemoryEmbeddingBackfill({
            entity: NO_SLOT,
            nodes: [node('a')],
            model: MODEL,
            dimensions: DIMENSIONS,
            maxInputChars: MAX_INPUT_CHARS,
            staleOnly: false,
        }).targets,
        [],
    );
    // A slot declared at a width the configured model does not produce is left
    // alone rather than written wrong: dimensions are fixed at schema time.
    const wrongWidth = planMemoryEmbeddingBackfill({
        entity: NOTE,
        nodes: [node('a')],
        model: MODEL,
        dimensions: 512,
        maxInputChars: MAX_INPUT_CHARS,
        staleOnly: false,
    });
    assert.equal(wrongWidth.field, null);
    assert.deepEqual(wrongWidth.targets, []);
});

void test('planning is idempotent once the plan has been applied', () => {
    const before = plan([node('a')], true);
    const applied = node('a', {[FIELD]: [1, 2, 3, 4], [DIGEST_FIELD]: before.targets[0].digest});
    assert.deepEqual(plan([applied], true).targets, []);
});
