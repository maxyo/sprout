import assert from 'node:assert/strict';
import {test} from 'node:test';
import {KNOWLEDGE_ENTITIES} from '../../../packages/core/src/entities/knowledge-entities';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {MemoryNodeRef} from '../../../src/features/memory/memory.contracts';
import type {MemoryService} from '../../../src/features/memory/memory.service';
import {
    MEMORY_CLAIM_SLOT_DIGEST_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
} from '../../../src/features/memory/memory-graph-schema';
import {memoryFormationEntryStateDigest} from '../../../src/features/memory/formation/memory-formation-publication';
import {ABOUT_DESCRIPTOR, context, createHarness, FULL_ACCESS_POLICY} from './memory-harness';

const FACT = KNOWLEDGE_ENTITIES.find(({name}) => name === 'Fact');
assert.ok(FACT);

function formationContext(jobId: string): McpToolContext {
    return context({
        origin: {kind: 'agent', agentName: 'memory-curator'},
        agentName: 'memory-curator',
        teamId: 'T1',
        userId: 'U1',
        scopeId: 'slack:C1:task-status',
        idempotencyKey: jobId,
    });
}

function provenance(jobId: string) {
    return {jobId, maxImportance: 0.5, memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`};
}

function taskStatus(ref: string, taskId: string, status: 'BACKLOG' | 'DONE') {
    return {
        ref,
        entity: 'Fact',
        data: {statement: `${taskId} is ${status}.`, tags: []},
        relations: [],
        subject: {kind: 'team'},
        attribute: `task.${taskId}.status`,
        observation: 'current',
    } as const;
}

async function expectedTarget(memory: MemoryService, ref: MemoryNodeRef) {
    const snapshots = await memory.listForFormationSnapshots(
        {entities: [ref.entity], limit: 20}, formationContext('snapshot'),
    );
    const snapshot = snapshots.find(({entry}) => entry.id === ref.id);
    assert.ok(snapshot);
    return {
        entity: ref.entity,
        id: ref.id,
        expectedVersion: snapshot.revision,
        expectedStateDigest: memoryFormationEntryStateDigest(snapshot.entry),
        reason: 'changed' as const,
    };
}

void test('formation updates one identified team task to DONE and preserves another task BACKLOG', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {entities: [FACT], relations: [ABOUT_DESCRIPTOR]});
    t.after(harness.close);
    const observedAt = new Date(Date.now() - 1_000).toISOString();
    const initialJob = '94000000-0000-4000-8000-000000000001';
    const initial = await harness.memory.rememberForFormation({
        candidates: [taskStatus('task-a', 'ACME-5897', 'BACKLOG'), taskStatus('task-b', 'ACME-6000', 'BACKLOG')],
        intent: {observedAt},
    }, formationContext(initialJob), provenance(initialJob));
    const taskA = initial.entries.find(({data}) => data.statement === 'ACME-5897 is BACKLOG.');
    const taskB = initial.entries.find(({data}) => data.statement === 'ACME-6000 is BACKLOG.');
    assert.ok(taskA);
    assert.ok(taskB);
    const taskABefore = await harness.store.nodes.Fact.getById(taskA.id);
    const taskBBefore = await harness.store.nodes.Fact.getById(taskB.id);
    assert.ok(taskABefore);
    assert.ok(taskBBefore);
    assert.notEqual(taskABefore[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY], taskBBefore[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]);

    const updateJob = '94000000-0000-4000-8000-000000000002';
    const updated = await harness.memory.rememberForFormation({
        candidates: [taskStatus('task-a-done', 'ACME-5897', 'DONE')],
        intent: {observedAt: new Date().toISOString()},
        targets: {'task-a-done': await expectedTarget(harness.memory, taskA)},
    }, formationContext(updateJob), provenance(updateJob));
    const done = updated.entries[0];
    assert.ok(done);
    assert.equal(done.data.statement, 'ACME-5897 is DONE.');
    const current = await harness.memory.list({entities: ['Fact'], limit: 20}, context({userId: 'U1'}));
    assert.deepEqual(new Set(current.map(({data}) => data.statement)), new Set([
        'ACME-5897 is DONE.', 'ACME-6000 is BACKLOG.',
    ]));
    assert.deepEqual(await harness.store.nodes.Fact.getById(taskB.id), taskBBefore);
    assert.equal((await harness.store.nodes.Fact.getById(done.id))?.[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY],
        taskABefore[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]);
    assert.equal((await harness.store.nodes.Fact.getById(taskA.id, {temporalMode: 'includeEnded'}))
        ?.[MEMORY_SUPERSEDED_BY_PROPERTY], done.id);
    assert.deepEqual((await harness.store.edges.supersedes.findFrom({kind: 'Fact', id: done.id}))
        .map(({toKind, toId}) => ({entity: toKind, id: toId})), [{entity: 'Fact', id: taskA.id}]);
    assert.deepEqual(new Set((await harness.memory.findExistingSubjectRefsForFormation([
        {entity: 'Fact', id: taskA.id}, {entity: 'Fact', id: taskB.id}, {entity: 'Fact', id: done.id},
    ], formationContext('read-current'))).map(({id}) => id)), new Set([taskB.id, done.id]));
});

void test('formation concrete subject lookup returns only current refs from the requested team without mutating nodes', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const owner = context({teamId: 'T1', userId: 'U1'});
    const existing = await harness.seed.save({entity: 'Note', id: 'visible-subject', data: {
        title: 'Known subject', body: 'A private body must not be included in subject lookup.',
    }}, owner);
    const retired = await harness.seed.save({entity: 'Note', id: 'retired-subject', data: {
        title: 'Old subject', body: 'This subject was retired.',
    }}, owner);
    await harness.memory.forget({entity: retired.entity, id: retired.id}, owner);
    await harness.seed.save({entity: 'Note', id: 'other-team-subject', data: {
        title: 'Other team', body: 'Only team T2 owns this subject.',
    }}, context({teamId: 'T2', userId: 'U2'}));
    const before = await harness.store.nodes.Note.getById(existing.id);
    const found = await harness.memory.findExistingSubjectRefsForFormation([
        {entity: 'Note', id: existing.id},
        {entity: 'Note', id: existing.id},
        {entity: 'Note', id: retired.id},
        {entity: 'Note', id: 'missing-subject'},
        {entity: 'Note', id: 'other-team-subject'},
        {entity: 'Unknown', id: existing.id},
    ], formationContext('lookup'));
    assert.deepEqual(found, [{entity: 'Note', id: existing.id}]);
    assert.deepEqual(await harness.store.nodes.Note.getById(existing.id), before);
    assert.deepEqual(await harness.memory.findExistingSubjectRefsForFormation([
        {entity: 'Note', id: 'other-team-subject'}, {entity: 'Note', id: existing.id},
    ], context({teamId: 'T2', userId: 'U2'})), [{entity: 'Note', id: 'other-team-subject'}]);
});

void test('formation cannot retarget a concrete task claim to another existing subject', async (t) => {
    const harness = await createHarness(FULL_ACCESS_POLICY, {entities: [FACT], relations: [ABOUT_DESCRIPTOR]});
    t.after(harness.close);
    const owner = context({userId: 'U1'});
    const tasks = await Promise.all(['ACME-5897', 'ACME-6000'].map((id) => harness.seed.save({
        entity: 'Note', id, data: {title: id, body: `Task ${id}`},
    }, owner)));
    const [taskA, taskB] = tasks;
    assert.ok(taskA);
    assert.ok(taskB);
    const initialJob = '94000000-0000-4000-8000-000000000003';
    const original = (await harness.memory.rememberForFormation({
        candidates: [{...taskStatus('original', 'ACME-5897', 'BACKLOG'),
            subject: {kind: 'refs', refs: [{entity: taskA.entity, id: taskA.id}]}, attribute: 'status'}],
        intent: {observedAt: new Date().toISOString()},
    }, formationContext(initialJob), provenance(initialJob))).entries[0];
    assert.ok(original);
    const updateJob = '94000000-0000-4000-8000-000000000004';
    await assert.rejects(harness.memory.rememberForFormation({
        candidates: [{...taskStatus('wrong-subject', 'ACME-6000', 'DONE'),
            subject: {kind: 'refs', refs: [{entity: taskB.entity, id: taskB.id}]}, attribute: 'status'}],
        targets: {'wrong-subject': await expectedTarget(harness.memory, original)},
        intent: {observedAt: new Date().toISOString()},
    }, formationContext(updateJob), provenance(updateJob)), /must match the candidate subject/u);
    assert.deepEqual((await harness.memory.list({entities: ['Fact'], limit: 20}, owner))
        .map(({id, data}) => ({id, statement: data.statement})), [{id: original.id, statement: 'ACME-5897 is BACKLOG.'}]);
    assert.deepEqual((await harness.store.edges.about.findFrom({kind: 'Fact', id: original.id}))
        .map(({toKind, toId}) => ({entity: toKind, id: toId})), [{entity: taskA.entity, id: taskA.id}]);
});
