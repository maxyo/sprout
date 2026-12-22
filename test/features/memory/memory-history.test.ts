import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MemoryHistoryService, deliveredReferences} from '../../../src/features/memory/history/memory-history.service';
import {MemoryHistoryAttributionSchema, MemoryHistoryEnvelopeSchema, MemoryHistoryChangeSnapshotSchema,
    MemoryHistoryLegacyNodeSnapshotSchema, MemoryHistoryRelationSnapshotSchema, withMemoryHistoryContext} from '../../../src/features/memory/history/memory-history.contracts';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {MEMORY_REMEMBER_JOURNAL_KIND} from '../../../src/features/memory/memory-remember-journal';
import {toNodeProps} from '../../../src/features/memory/memory-node-mapping';
import {context, createHarness} from './memory-harness';

const owner = context({userId: 'user-1', parentRunId: 1, scopeId: 'slack:C1:thread'});
const request = {candidates: [{ref: 'note', entity: 'Note', data: {title: 'Historical release', body: 'Release at eleven.'}, relations: []}]};
async function seedRun(harness: Awaited<ReturnType<typeof createHarness>>): Promise<void> {
    await harness.appDataSource.query('INSERT INTO runs(id,teamId,conversationTraceId,scopeId) VALUES (1,?,?,?)', ['T1', 'conversation-1', 'slack:C1:thread']);
    await harness.appDataSource.query('INSERT INTO panel_conversation_turns VALUES (?,1,?,?,?,?)', ['message-1','T1','conversation-1','slack','thread']);
}

void test('relation-only transactions retain exact before/after and actor without writing nodes or inflating node counts', async (t) => {
    const harness = await createHarness(); t.after(harness.close); await seedRun(harness);
    const from = await harness.store.nodes.Note.create({title: 'Service', body: 'Existing source'});
    const to = await harness.store.nodes.Note.create({title: 'Repository', body: 'Existing target'});
    const store = harness.history.instrumentStore(harness.store, harness.definitions, {...owner, idempotencyKey: 'link-source'});
    const created = await store.transaction(transaction => transaction.edges.relatesTo.create(from, to, {reason: 'Initial private explanation'}));
    await store.transaction(transaction => transaction.edges.relatesTo.update(created.id, {reason: 'Corrected explanation'}));
    await store.transaction(transaction => transaction.edges.relatesTo.update(created.id, {reason: 'Corrected explanation'}));
    await store.transaction(transaction => transaction.edges.relatesTo.delete(created.id));
    await store.transaction(transaction => transaction.edges.relatesTo.delete(created.id));
    const history = await harness.history.listEvents({teamId: 'T1', conversationKey: 'conversation-1'});
    assert.deepEqual(history.items.map(event => event.operation).sort(), ['relation_added', 'relation_changed', 'relation_removed']);
    assert.ok(history.items.every(event => event.recordId === from.id && event.entity === 'Note'
        && event.attributions[0].userId === 'user-1' && event.attributions[0].messageId === 'message-1'));
    const snapshots = await Promise.all(history.items.map(async event => {
        const saved = await harness.history.getSnapshot('T1', event.snapshotId ?? '');
        if (saved.status !== 'available') assert.fail('A relation change must retain its encrypted snapshot.');
        return {operation: event.operation, ...MemoryHistoryRelationSnapshotSchema.parse(saved.payload)};
    }));
    const addition = snapshots.find(snapshot => snapshot.operation === 'relation_added'); assert.ok(addition);
    assert.equal(addition.before, null); assert.equal(addition.after?.data.reason, 'Initial private explanation');
    assert.deepEqual(addition.after?.from, {entity: 'Note', id: from.id});
    assert.deepEqual(addition.after?.to, {entity: 'Note', id: to.id});
    const correction = snapshots.find(snapshot => snapshot.operation === 'relation_changed'); assert.ok(correction);
    assert.equal(correction.before?.data.reason, 'Initial private explanation');
    assert.equal(correction.after?.data.reason, 'Corrected explanation');
    assert.notEqual(correction.before?.revision, correction.after?.revision);
    const removal = snapshots.find(snapshot => snapshot.operation === 'relation_removed'); assert.ok(removal);
    assert.equal(removal.before?.id, created.id); assert.equal(removal.after, null);
    assert.deepEqual(await harness.store.nodes.Note.getById(from.id), from);
    assert.deepEqual(await harness.store.nodes.Note.getById(to.id), to);
    const day = new Date().toISOString().slice(0, 10);
    const daily = await harness.history.daily({teamId: 'T1', from: day, to: day, timezone: 'UTC'});
    assert.equal(daily.days[0].created, 0); assert.equal(daily.days[0].changed, 0);
});

void test('edge rollback, create-then-remove and reverting a payload produce no phantom relation history', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const from = await harness.store.nodes.Note.create({title: 'From', body: 'Source'});
    const to = await harness.store.nodes.Note.create({title: 'To', body: 'Target'});
    const store = harness.history.instrumentStore(harness.store, harness.definitions, owner);
    await assert.rejects(store.transaction(async transaction => {
        await transaction.edges.relatesTo.create(from, to, {reason: 'Rolled back'});
        throw new Error('edge rollback');
    }), /edge rollback/);
    assert.equal((await harness.store.edges.relatesTo.findFrom(from)).length, 0);
    await store.transaction(async transaction => {
        const created = await transaction.edges.relatesTo.create(from, to, {});
        await transaction.edges.relatesTo.hardDelete(created.id);
    });
    const existing = await harness.store.edges.relatesTo.create(from, to, {reason: 'Original'});
    await store.transaction(async transaction => {
        await transaction.edges.relatesTo.update(existing.id, {reason: 'Temporary'});
        await transaction.edges.relatesTo.update(existing.id, {reason: 'Original'});
    });
    assert.equal((await harness.history.listEvents({teamId: 'T1'})).total, 0);
});

void test('relation outbox survives a file-backed restart and projects idempotently with original attribution', async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'sprout-relation-history-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const options = {databasePath: join(directory, 'graph.sqlite'), appDatabasePath: join(directory, 'application.sqlite')};
    const before = await createHarness(undefined, options); await seedRun(before);
    const from = await before.store.nodes.Note.create({title: 'From', body: 'Source'});
    const to = await before.store.nodes.Note.create({title: 'To', body: 'Target'});
    const store = before.history.instrumentStore(before.store, before.definitions, owner);
    await store.transaction(async transaction => {
        const edge = await transaction.edges.relatesTo.create(from, to, {reason: 'Intermediate'});
        await transaction.edges.relatesTo.update(edge.id, {reason: 'Committed secret explanation'});
    });
    const database = before.graph.historyDatabase(); assert.ok(database);
    assert.equal(JSON.stringify(database.prepare('SELECT payload FROM sprout_memory_history_outbox').all()).includes('Committed secret explanation'), false);
    await before.appDataSource.query('DELETE FROM panel_conversation_turns'); await before.appDataSource.query('DELETE FROM runs');
    before.close();
    const after = await createHarness(undefined, options); t.after(after.close);
    await after.history.project(); await after.history.project();
    const history = await after.history.listEvents({teamId: 'T1', conversationKey: 'conversation-1'});
    assert.equal(history.total, 1); assert.equal(history.items[0].operation, 'relation_added');
    assert.equal(history.items[0].attributions[0].messageId, 'message-1');
    const saved = await after.history.getSnapshot('T1', history.items[0].snapshotId ?? '');
    if (saved.status !== 'available') assert.fail('Retained relation snapshot missing.');
    const snapshot = MemoryHistoryRelationSnapshotSchema.parse(saved.payload);
    assert.equal(snapshot.before, null); assert.equal(snapshot.after?.data.reason, 'Committed secret explanation');
    assert.deepEqual(await after.history.getSnapshot('T2', history.items[0].snapshotId ?? ''), {status: 'unavailable'});
});

void test('the first edit of a legacy entry retains exact before and after without requiring an earlier snapshot', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const created = await harness.memory.remember({candidates:[{ref:'ticket',entity:'Ticket',data:{id:'OLD-1',kind:'bug',title:'Original legacy title'},relations:[]}]},owner);
    const {action: _action, ...original} = created.entries[0];
    const database = harness.graph.historyDatabase(); assert.ok(database);
    database.prepare('DELETE FROM sprout_memory_history_outbox').run();
    const corrected = await harness.memory.correct({entity:'Ticket',id:original.id,expectedVersion:original.version,
        data:{title:'First audited title'},reason:'changed'},owner);
    const events = await harness.history.listEvents({teamId:'T1'});
    assert.equal(events.total,1);
    assert.equal(events.items[0].operation,'changed');
    const saved = await harness.history.getSnapshot('T1',events.items[0].snapshotId ?? '');
    assert.equal(saved.status,'available');
    if (saved.status !== 'available') assert.fail('Expected both versions to be available.');
    const change = MemoryHistoryChangeSnapshotSchema.parse(saved.payload);
    assert.deepEqual(change.before,original);
    assert.deepEqual(change.after,corrected.entry);
    assert.equal(change.before?.id,change.after?.id);
});

void test('legacy one-sided snapshots stay readable and never borrow the current version', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const result = await harness.memory.remember(request,owner);
    const {action: _action, ...original} = result.entries[0];
    await harness.appDataSource.query('INSERT INTO memory_history_snapshots VALUES (?,?,?,?)',[
        'legacy-one-sided','T1',new TokenCipherService(harness.config).encrypt(JSON.stringify(original)),new Date(Date.now()+86400000).toISOString()]);
    await harness.memory.correct({entity:'Note',id:original.id,expectedVersion:original.version,data:{body:'Current unrelated value'},reason:'changed'},owner);
    const legacy = await harness.history.getSnapshot('T1','legacy-one-sided');
    assert.equal(legacy.status,'available');
    if (legacy.status !== 'available') assert.fail('Legacy payload must remain readable.');
    assert.deepEqual(legacy.payload,original);
    assert.equal(MemoryHistoryChangeSnapshotSchema.safeParse(legacy.payload).success,false);
    assert.equal(MemoryHistoryLegacyNodeSnapshotSchema.safeParse(legacy.payload).success,true);
});

void test('get-or-create updates retain the existing identity value before the graph changes it', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const initial = await harness.memory.remember({candidates:[{ref:'ticket',entity:'Ticket',data:{id:'ID-1',kind:'bug',title:'Original identity value'},relations:[]}]},owner);
    const {action: _action, ...original} = initial.entries[0];
    const definition = harness.definitions.entities.get('Ticket'); assert.ok(definition?.identityConstraint);
    const constraintName = definition.identityConstraint.name;
    const store = harness.history.instrumentStore(harness.store,harness.definitions,owner);
    await store.transaction((transaction) => transaction.nodes.Ticket.getOrCreateByConstraint(constraintName,
        toNodeProps(definition,{id:'ID-1',kind:'bug',title:'Updated identity value'}),{ifExists:'update'}));
    const [event] = (await harness.history.listEvents({teamId:'T1',operation:'changed'})).items;
    assert.ok(event?.snapshotId);
    const saved = await harness.history.getSnapshot('T1',event.snapshotId);
    if (saved.status !== 'available') assert.fail('Both identity versions must be available.');
    const payload = MemoryHistoryChangeSnapshotSchema.parse(saved.payload);
    assert.deepEqual(payload.before,original);
    assert.equal(payload.after?.data.title,'Updated identity value');
    assert.equal(payload.before?.id,payload.after?.id);
});

void test('memory history commits with graph, encrypts snapshots, projects idempotently and survives source deletion', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    await seedRun(harness);
    const result = await harness.memory.remember(request, {...owner, idempotencyKey: 'write-1'});
    const database = harness.graph.historyDatabase(); assert.ok(database);
    const raw = JSON.stringify(database.prepare('SELECT payload FROM sprout_memory_history_outbox').all());
    const pending = database.prepare<[], {eventId: string; teamId: string; payload: string; occurredAt: string}>(
        'SELECT eventId,teamId,payload,occurredAt FROM sprout_memory_history_outbox').all();
    assert.equal(raw.includes('Release at eleven'), false);
    const first = await harness.history.listEvents({teamId: 'T1', conversationKey: 'conversation-1'});
    assert.equal(first.total, 1);
    assert.equal(first.items[0].operation, 'created');
    assert.equal(first.items[0].attributions[0].messageId, 'message-1');
    for (const row of pending) database.prepare('INSERT INTO sprout_memory_history_outbox(eventId,teamId,payload,occurredAt) VALUES (?,?,?,?)')
        .run(row.eventId,row.teamId,row.payload,row.occurredAt);
    const snapshotId = first.items[0].snapshotId; assert.ok(snapshotId);
    await harness.memory.forget({entity: 'Note', id: result.entries[0].id, mode: 'erase'}, owner);
    const restarted = new MemoryHistoryService(harness.graph, harness.appDataSource, new TokenCipherService(harness.config));
    await restarted.project(); await restarted.project();
    const snapshot = await restarted.getSnapshot('T1', snapshotId);
    assert.equal(snapshot.status, 'available');
    if (snapshot.status === 'available') assert.equal(JSON.stringify(snapshot.payload).includes('Release at eleven.'), true);
    assert.deepEqual(await restarted.getSnapshot('T2', snapshotId), {status: 'unavailable'});
    assert.equal((await restarted.listEvents({teamId: 'T1'})).items.filter((event) => event.operation === 'created').length, 1);
});

void test('graph rollback also rolls back audit snapshots and events', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const store = harness.history.instrumentStore(harness.store, harness.definitions, owner);
    await assert.rejects(store.transaction(async (transaction) => {
        await transaction.nodes.Note.create({title: 'Rollback', body: 'Must never appear'});
        throw new Error('force rollback');
    }), /force rollback/);
    assert.equal((await harness.history.listEvents({teamId: 'T1'})).total, 0);
    assert.equal((await harness.store.nodes.Note.find()).length, 0);
});

void test('history reads drain a restart backlog across projection batches', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    await harness.history.recordDelivery(owner,'same exact payload',[{entity:'Note',id:'one'}],'first','context_preparation');
    const database = harness.graph.historyDatabase(); assert.ok(database);
    const row = database.prepare<[],{payload:string}>('SELECT payload FROM sprout_memory_history_outbox').get(); assert.ok(row);
    const envelope = MemoryHistoryEnvelopeSchema.parse(JSON.parse(row.payload));
    database.transaction(() => {
        for (let index=0;index<1000;index+=1) {
            const event = {...envelope.event,eventId:`backlogged-${index}`};
            database.prepare('INSERT INTO sprout_memory_history_outbox(eventId,teamId,payload,occurredAt) VALUES (?,?,?,?)')
                .run(event.eventId,event.teamId,JSON.stringify({...envelope,event}),event.occurredAt);
        }
    })();
    assert.equal((await harness.history.listEvents({teamId:'T1',operation:'used'})).total,1001);
    assert.equal(database.prepare<[],{count:number}>('SELECT COUNT(*) AS count FROM sprout_memory_history_outbox').get()?.count,0);
});

void test('file-backed outbox recovers after reopen before projection and preserves frozen messages, edits, deletes and original replay', async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'sprout-memory-history-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const options = {databasePath: join(directory, 'graph.sqlite'), appDatabasePath: join(directory, 'application.sqlite')};
    const before = await createHarness(undefined, options);
    await seedRun(before);
    const ctx = {...owner, idempotencyKey: 'durable-original'};
    const original = await before.memory.remember(request, ctx);
    await before.memory.correct({entity: 'Note', id: original.entries[0].id, expectedVersion: original.entries[0].version,
        data: {body: 'Corrected later.'}, reason: 'changed'}, owner);
    const latest = (await before.memory.recall({query: 'Historical release'}, owner)).hits[0];
    assert.ok(latest);
    await before.memory.forget({entity: 'Note', id: latest.id, mode: 'erase'}, owner);
    const exactDelivered = 'Final bounded memory bytes: «Release at eleven.»';
    await before.history.recordDelivery(owner, exactDelivered, [{entity: 'Note', id: original.entries[0].id}], 'prompt-durable', 'context_preparation');
    assert.equal((await before.appDataSource.query('SELECT eventId FROM memory_history_events')).length, 0);
    await before.appDataSource.query('DELETE FROM panel_conversation_turns');
    await before.appDataSource.query('DELETE FROM runs');
    before.close();
    const after = await createHarness(undefined, options); t.after(after.close);
    const history = await after.history.listEvents({teamId: 'T1', conversationKey: 'conversation-1'});
    assert.deepEqual(history.items.map((event) => event.operation).sort(), ['changed', 'created', 'deleted', 'relation_added', 'used']);
    assert.ok(history.items.every((event) => event.attributions[0].messageId === 'message-1'));
    for (const event of history.items.filter((item) => ['created', 'changed', 'deleted'].includes(item.operation))) {
        const saved = await after.history.getSnapshot('T1',event.snapshotId ?? '');
        if (saved.status !== 'available') assert.fail('Mutation versions must survive reopening.');
        const change = MemoryHistoryChangeSnapshotSchema.parse(saved.payload);
        if (event.operation === 'created') { assert.equal(change.before,null); assert.equal(change.after?.data.body,'Release at eleven.'); }
        if (event.operation === 'changed') {
            assert.equal(change.before?.data.body,'Release at eleven.');
            assert.equal(change.after?.data.body,'Corrected later.');
            assert.notEqual(change.before?.id,change.after?.id);
        }
        if (event.operation === 'deleted') { assert.equal(change.after,null); assert.equal(change.before?.data.body,'Corrected later.'); }
    }
    const usage = history.items.find((event) => event.operation === 'used'); assert.ok(usage?.snapshotId);
    const snapshot = await after.history.getSnapshot('T1', usage.snapshotId);
    assert.equal(snapshot.status, 'available');
    if (snapshot.status === 'available') assert.equal(snapshot.payload, exactDelivered);
    assert.deepEqual((await after.memory.remember(request, ctx)).entries, original.entries);
    await after.history.project();
    assert.equal((await after.history.listEvents({teamId: 'T1'})).total, 5);
});

void test('maintenance, unchanged identity writes and remember replay do not count as meaningfully changed', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const ticket = {candidates: [{ref: 'ticket', entity: 'Ticket', data: {id: 'OPS-1', kind: 'bug', title: 'Stable'}, relations: []}]} as const;
    const first = await harness.memory.remember(ticket, {...owner, idempotencyKey: 'ticket-first'});
    await harness.memory.remember(ticket, {...owner, idempotencyKey: 'ticket-first'});
    await harness.memory.remember(ticket, {...owner, idempotencyKey: 'ticket-second'});
    const store = harness.history.instrumentStore(harness.store, harness.definitions, owner);
    await store.transaction(async (transaction) => {
        await transaction.nodes.Ticket.update(first.entries[0].id, {sproutAccessCount: 100, sproutLastAccessedAt: new Date().toISOString()});
    });
    const events = await harness.history.listEvents({teamId: 'T1'});
    assert.equal(events.items.filter((event) => event.operation === 'created').length, 1);
    assert.equal(events.items.filter((event) => event.operation === 'changed').length, 0);
});

for (const reason of ['changed','wrong'] as const) void test(`correction successor (${reason}) retains both exact versions in one meaningful change`, async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const first = await harness.memory.remember(request, owner);
    const corrected = await harness.memory.correct({entity: 'Note', id: first.entries[0].id, expectedVersion: first.entries[0].version,
        data: {body: 'Release at twelve.'}, reason}, owner);
    const events = (await harness.history.listEvents({teamId: 'T1'})).items;
    assert.equal(events.filter((event) => event.operation === 'created').length, 1);
    assert.equal(events.filter((event) => event.operation === 'changed').length, 1);
    const changed = events.find((event) => event.operation === 'changed'); assert.ok(changed?.snapshotId);
    const saved = await harness.history.getSnapshot('T1',changed.snapshotId);
    if (saved.status !== 'available') assert.fail('Expected a retained correction.');
    const payload = MemoryHistoryChangeSnapshotSchema.parse(saved.payload);
    const {action: _action, ...original} = first.entries[0];
    assert.deepEqual(payload.before,original);
    assert.deepEqual(payload.after,corrected.entry);
    assert.notEqual(payload.before?.id,payload.after?.id);
});

void test('exact final deliveries deduplicate transport retries, separate cached replays, and preserve multi-turn attribution', async (t) => {
    const harness = await createHarness(); t.after(harness.close); await seedRun(harness);
    const exact = {hits: [{entity: 'Note', id: 'then-deleted', data: {title: 'Only delivered fields'}}], truncated: true};
    await harness.history.recordToolDelivery(owner, 'memory_recall', exact, 'invocation-1');
    await harness.history.recordToolDelivery(owner, 'memory_recall', exact, 'invocation-1');
    await harness.history.recordToolDelivery(owner, 'memory_recall', exact, 'cache-replay-2', 'invocation-1');
    const events = await harness.history.listEvents({teamId: 'T1', operation: 'used'});
    assert.equal(events.total, 2);
    assert.equal(new Set(events.items.map((event) => event.snapshotId)).size, 1);
    const snapshot = await harness.history.getSnapshot('T1', events.items[0].snapshotId ?? '');
    assert.equal(snapshot.status, 'available');
    if (snapshot.status === 'available') assert.deepEqual(snapshot.payload, exact);
    const attribution = [1,2].map((runId) => MemoryHistoryAttributionSchema.parse({runId, formationJobId: 'consolidation-1'}));
    await withMemoryHistoryContext({attributions: attribution, stage: 'consolidation', source: 'formation_auto'},
        () => harness.memory.remember(request, owner));
    const written = (await harness.history.listEvents({teamId: 'T1', stage: 'consolidation'})).items;
    assert.equal(written.length, 1);
    assert.deepEqual(written[0].attributions.map((entry) => entry.runId), [1,2]);
});

void test('remember replays original committed actions and payload after correction; legacy receipts are unavailable', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    const ctx = {...owner, idempotencyKey: 'historical-result'};
    const first = await harness.memory.remember(request, ctx);
    await harness.memory.correct({entity: 'Note', id: first.entries[0].id, expectedVersion: first.entries[0].version,
        data: {body: 'A later revision'}, reason: 'wrong'}, owner);
    const replay = await harness.memory.remember(request, ctx);
    assert.deepEqual(replay.entries, first.entries);
    assert.equal(replay.historyStatus, 'available');
    const journal = (await harness.store.nodes[MEMORY_REMEMBER_JOURNAL_KIND].find())[0];
    await harness.store.nodes[MEMORY_REMEMBER_JOURNAL_KIND].update(journal.id, {version: 1});
    const legacy = await harness.memory.remember(request, ctx);
    assert.equal(legacy.historyStatus, 'unavailable');
    assert.deepEqual(legacy.entries, []);
});

void test('daily aggregation distinguishes unknown history, partial coverage, zero days and delivery sources', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    await harness.history.recordDelivery(owner, 'exact text', [{entity:'Note',id:'one'}], 'prepared-1','context_preparation');
    await harness.history.recordToolDelivery(owner, 'memory_recall', {entity:'Note',id:'one',data:{title:'one'}}, 'tool-1');
    const today = new Date().toISOString().slice(0,10);
    const yesterday = new Date(Date.now()-86_400_000).toISOString().slice(0,10);
    const result = await harness.history.daily({teamId:'T1', from:yesterday, to:today, timezone:'UTC'});
    assert.equal(result.days[0].usageHits, null);
    assert.equal(result.days[1].partial, true);
    assert.equal(result.days[1].usageHits, 2);
    assert.equal(result.days[1].distinctUsed, 1);
    assert.deepEqual(result.days[1].sources,{context_preparation:1,tool_delivery:1});
});

void test('delivery extraction includes only returned data, including bounded serialized tool content', () => {
    assert.deepEqual(deliveredReferences({content:JSON.stringify({hits:[{entity:'Note',id:'one',data:{title:'one'}}],
        omitted:[{entity:'Note',id:'discarded'}]})}), [{entity:'Note',id:'one'}]);
});

void test('subagent deliveries retain the actual child run and link to the originating conversation message', async (t) => {
    const harness = await createHarness(); t.after(harness.close); await seedRun(harness);
    await harness.appDataSource.query('INSERT INTO runs VALUES (2,?,NULL,?,1)', ['T1','subagent:2']);
    await harness.history.recordToolDelivery({...owner,parentRunId:2,scopeId:'subagent:2',agentName:'researcher'},
        'memory_recall',{entity:'Note',id:'record',data:{title:'Delivered'}},'call-1');
    const [event] = (await harness.history.listEvents({teamId:'T1',conversationKey:'conversation-1'})).items;
    assert.equal(event.attributions[0].runId,2);
    assert.equal(event.attributions[0].messageId,'message-1');
    assert.equal(event.attributions[0].agentId,'researcher');
});
