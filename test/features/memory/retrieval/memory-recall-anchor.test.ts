import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MemoryRequestError} from '../../../../src/features/memory/memory.contracts';
import {
    MEMORY_ACCESS_COUNT_PROPERTY,
    MEMORY_LAST_ACCESSED_AT_PROPERTY,
} from '../../../../src/features/memory/memory-graph-schema';
import {context, createHarness} from '../memory-harness';

const CALLER = context({teamId: 'T1', userId: 'U1'});
const OTHER = context({teamId: 'T2', userId: 'U2'});

void test('an anchored recall returns the exact entry without searching for it', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Anchor', body: 'Wording nobody would ever type as a query.'},
        }, CALLER);

        const recalled = await harness.memory.recall({
            anchor: {entity: 'Note', id: saved.id},
        }, CALLER);

        assert.equal(recalled.hits.length, 1);
        assert.equal(recalled.hits[0].id, saved.id);
        assert.equal(recalled.hits[0].data.title, 'Anchor');
    } finally {
        harness.close();
    }
});

void test('an anchored memory_recall stamps the entry as used', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Stamped anchor', body: 'An exact anchored read uses this entry.'},
        }, CALLER);

        await harness.memory.recall({anchor: {entity: 'Note', id: saved.id}}, CALLER);

        const stored = await harness.store.nodes.Note.getById(saved.id);
        assert.ok(stored);
        assert.equal(stored[MEMORY_ACCESS_COUNT_PROPERTY], 1);
        assert.equal(typeof stored[MEMORY_LAST_ACCESSED_AT_PROPERTY], 'string');
    } finally {
        harness.close();
    }
});

void test('an anchored recall brings the neighbourhood with it', async () => {
    const harness = await createHarness();
    try {
        const hub = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Hub', body: 'The anchored entry.'},
        }, CALLER);
        const spoke = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Spoke', body: 'A neighbour.'},
        }, CALLER);
        await harness.seed.link({
            relation: 'relatesTo',
            from: {entity: 'Note', id: hub.id},
            to: {entity: 'Note', id: spoke.id},
        }, CALLER);

        const recalled = await harness.memory.recall({
            anchor: {entity: 'Note', id: hub.id},
            includeRelations: true,
        }, CALLER);

        assert.deepEqual(recalled.hits.map((hit) => hit.id), [hub.id]);
        assert.deepEqual(
            (recalled.relations ?? []).map((relation) => relation.node.id),
            [spoke.id],
        );
    } finally {
        harness.close();
    }
});

void test('anchor and query are mutually exclusive', async () => {
    const harness = await createHarness();
    try {
        const saved = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Anchor', body: 'Body.'},
        }, CALLER);
        await assert.rejects(
            harness.memory.recall({
                query: 'anchor',
                anchor: {entity: 'Note', id: saved.id},
            }, CALLER),
            MemoryRequestError,
        );
    } finally {
        harness.close();
    }
});

void test('an anchor cannot reach an entry in another team graph', async () => {
    const harness = await createHarness();
    try {
        const hidden = await harness.seed.save({
            entity: 'Note',
            data: {title: 'Private', body: 'Another team entry.'},
        }, OTHER);

        await assert.rejects(
            harness.memory.recall({anchor: {entity: 'Note', id: hidden.id}}, CALLER),
            MemoryRequestError,
        );
    } finally {
        harness.close();
    }
});

void test('an anchor on an unknown entity or id is a request error', async () => {
    const harness = await createHarness();
    try {
        await assert.rejects(
            harness.memory.recall({anchor: {entity: 'Nope', id: 'x'}}, CALLER),
            MemoryRequestError,
        );
        await assert.rejects(
            harness.memory.recall({anchor: {entity: 'Note', id: 'missing'}}, CALLER),
            MemoryRequestError,
        );
    } finally {
        harness.close();
    }
});

void test('recall with neither a query nor an anchor is still rejected', async () => {
    const harness = await createHarness();
    try {
        await assert.rejects(harness.memory.recall({}, CALLER), MemoryRequestError);
    } finally {
        harness.close();
    }
});
