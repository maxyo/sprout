import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {MEMORY_IMPORTANCE_PROPERTY} from '../../../src/features/memory/memory-graph-schema';
import {context, createHarness} from './memory-harness';

function projectionContext(index: number): McpToolContext {
    const runId = `projection-run-${index}`;
    return context({
        userId: 'U1',
        origin: {
            kind: 'workflow',
            workflowName: 'projection-test',
            runId,
            stepId: 'project-memory',
        },
        workflowRun: {id: runId, workflowName: 'projection-test'},
        idempotencyKey: `memory-projection:${runId}`,
    });
}

function note(ref: string, title: string, body: string) {
    return {
        ref,
        entity: 'Note',
        data: {title, body},
        relations: [],
    } as const;
}

void test('projection importance is hard-capped before persistence without changing explicit writes', async (t) => {
    const harness = await createHarness(undefined, {
        config: {memoryProjectionMaxImportance: 0.12},
    });
    t.after(harness.close);

    const projected = await harness.memory.rememberForProjection({
        candidates: [note('projected', 'Projected observation', 'Machine-derived state')],
        intent: {importance: 1},
    }, projectionContext(1));
    const explicit = await harness.memory.remember({
        candidates: [note('explicit', 'Explicit knowledge', 'User-authored fact')],
        intent: {importance: 1},
    }, context({userId: 'U1'}));

    assert.equal(projected.entries[0]?.system.importance, 0.12);
    assert.equal(explicit.entries[0]?.system.importance, 1);
    const stored = await harness.store.nodes.Note.getById(projected.entries[0]?.id ?? '');
    assert.equal(stored?.[MEMORY_IMPORTANCE_PROPERTY], 0.12);
});

void test('projection flood cannot consume the topical retrieval window', async (t) => {
    const harness = await createHarness(undefined, {
        config: {
            memoryRetrievalOverFetch: 1,
            memoryRetrievalCandidatePoolMax: 10,
        },
    });
    t.after(harness.close);

    const explicit = await harness.memory.remember({
        candidates: [note(
            'human-fact',
            'Deployment archive',
            'The durable deployment archive is atlas.',
        )],
        intent: {importance: 0.9},
    }, context({userId: 'U1'}));
    for (let index = 0; index < 20; index += 1) {
        await harness.memory.rememberForProjection({
            candidates: [note(
                `projection-${index}`,
                `Deployment archive machine event ${index}`,
                'Deployment archive deployment archive machine event.',
            )],
            intent: {importance: 1},
        }, projectionContext(index + 10));
    }

    const topical = await harness.memory.searchForPromptContext({
        query: 'deployment archive',
        lane: 'topical',
        detail: 'title',
        entities: ['Note'],
        limit: 1,
    }, context({userId: 'U1'}));
    const projections = await harness.memory.searchForPromptContext({
        query: 'deployment archive',
        lane: 'projection',
        detail: 'title',
        entities: ['Note'],
        limit: 3,
    }, context({userId: 'U1'}));

    assert.deepEqual(topical.map(({id}) => id), [explicit.entries[0]?.id]);
    assert.equal(projections.length, 3);
    assert.ok(projections.every(({system}) => system.sourceKind === 'projection'));
});
