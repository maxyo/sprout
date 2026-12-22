import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {MemoryAccessDeniedError} from '../../../src/features/memory/memory.contracts';
import {withAdministratorMemoryContext} from '../../../src/features/memory/memory-administrator-context';
import {isRetentionEligible} from '../../../src/features/memory/retention/memory-retention-writer';
import {context, createHarness} from './memory-harness';
import {KNOWLEDGE_ENTITIES} from '../../../packages/core/src/entities/knowledge-entities';
import {MEMORY_SOURCE_KIND_PROPERTY, MEMORY_REVIEW_STATE_PROPERTY} from '../../../src/features/memory/memory-graph-schema';

void test('administrator memory writes are scoped, attributed, and do not grant an agent access', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const memory = harness.withoutPolicy();
    const actor = {userId: 'admin', teamId: 'T2'};
    const request = {candidates: [{ref: 'note', entity: 'Note', data: {title: 'Team process', body: 'Run the release checks.'}, relations: []}]};
    await assert.rejects(memory.remember(request, actor), MemoryAccessDeniedError);
    const saved = await withAdministratorMemoryContext({actorUserId: 'admin', teamId: 'T2', auditId: randomUUID()},
        () => memory.remember(request, actor));
    assert.equal(saved.entries[0]?.system.sourceKind, 'human_explicit');
    const otherTeam = await withAdministratorMemoryContext({actorUserId: 'admin', teamId: 'T1', auditId: randomUUID()},
        () => memory.list({}, {userId: 'admin', teamId: 'T1'}));
    assert.equal(otherTeam.some((entry) => entry.data.title === 'Team process'), false);
    await assert.rejects(memory.remember(request, actor), MemoryAccessDeniedError);
    await withAdministratorMemoryContext({actorUserId: 'admin', teamId: 'T2', auditId: randomUUID()}, async () => {
        await assert.rejects(memory.remember(request, {userId: 'agent-user', teamId: 'T2'}), MemoryAccessDeniedError);
    });
});

void test('administrator correction and forgetting reject a stale version', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const seeded = await harness.seed.save({entity: 'Ticket', data: {id: 'T-1', kind: 'bug', title: 'Old'}}, context());
    const memory = harness.withoutPolicy();
    const actor = {userId: 'admin', teamId: 'T1'};
    await withAdministratorMemoryContext({actorUserId: 'admin', teamId: 'T1', auditId: randomUUID()}, async () => {
        await memory.correct({entity: 'Ticket', id: seeded.id, expectedVersion: seeded.version,
            data: {title: 'New'}, reason: 'changed'}, actor);
        await assert.rejects(memory.correct({entity: 'Ticket', id: seeded.id, expectedVersion: seeded.version,
            data: {title: 'Lost update'}, reason: 'changed'}, actor), /version changed/);
    });
    await withAdministratorMemoryContext({actorUserId: 'admin', teamId: 'T1', auditId: randomUUID(), expectedVersion: seeded.version}, async () => {
        await assert.rejects(memory.forget({entity: 'Ticket', id: seeded.id, mode: 'erase'}, actor), /version changed/);
        const [current] = await memory.get({entity: 'Ticket', ids: [seeded.id]}, actor);
        assert.equal(current?.data.title, 'New');
    });
});

void test('administrator entries remain protected from automatic retirement', async (t) => {
    const harness = await createHarness();
    t.after(harness.close);
    const actor = {userId: 'admin', teamId: 'T1'};
    const saved = await withAdministratorMemoryContext({actorUserId: 'admin', teamId: 'T1', auditId: randomUUID()}, () =>
        harness.withoutPolicy().remember({candidates: [{ref: 'note', entity: 'Note', data: {title: 'Rule', body: 'Keep this rule.'}, relations: []}]}, actor));
    const node = await harness.store.nodes.Note.getById(saved.entries[0]!.id);
    assert.ok(node);
    const entity = harness.definitions.entities.get('Note');
    assert.ok(entity);
    assert.equal(isRetentionEligible(entity, node, 'quarantine'), false);
});

void test('administrator adoption preserves automatic origin and records the actual human decision', async (t) => {
    const rule = KNOWLEDGE_ENTITIES.find(entity => entity.name === 'OperatingRule');
    assert.ok(rule);
    const harness = await createHarness(undefined, {entities: [rule]});
    t.after(harness.close);
    const node = await harness.store.nodes.OperatingRule.create({statement: 'Review release changes', exceptions: [], tags: [],
        [MEMORY_SOURCE_KIND_PROPERTY]: 'formation_auto', [MEMORY_REVIEW_STATE_PROPERTY]: 'proposed'});
    const memory = harness.withoutPolicy();
    const actor = {userId: 'admin', teamId: 'T1'};
    const request = {entity: 'OperatingRule' as const, id: node.id, expectedVersion: node.meta.version};
    await assert.rejects(memory.adoptAsAdministrator(request, actor), /Administrator memory authority/);
    const auditId = randomUUID();
    const adopted = await withAdministratorMemoryContext({actorUserId: 'admin', teamId: 'T1', auditId}, () => memory.adoptAsAdministrator(request, actor));
    assert.equal(adopted.system.sourceKind, 'formation_auto');
    assert.equal(adopted.system.reviewState, 'active');
    assert.deepEqual(adopted.system.administratorAction, {actorUserId: 'admin', auditId});
    assert.equal(adopted.data.statement, 'Review release changes');
    await withAdministratorMemoryContext({actorUserId: 'admin', teamId: 'T1', auditId: randomUUID()}, async () => {
        await assert.rejects(memory.adoptAsAdministrator(request, actor), /version changed/);
    });
});
