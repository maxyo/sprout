import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {IntegrationInvocationService} from '../../../src/features/integrations/audit/integration-invocation.service';
import {initializeConnectionHistory} from '../../helpers/connection-history.helper';

const binding = {packageName: '@sprout/example', packageVersion: '1.0.0', credentialSchemaVersion: 1, configRevision: 'schema-v1'};
const connection = {provider: 'jira', connectionRef: 'declared:jira:team:core:shared', scope: {kind: 'team' as const, id: 'core'}, packageBinding: binding};

async function database(execute: (db: DataSource, audit: IntegrationInvocationService) => Promise<void>) {
    const db = new DataSource({type: 'better-sqlite3', database: ':memory:', entities: []});
    await db.initialize();
    try {
        await initializeConnectionHistory(db);
        await db.query('CREATE TABLE resume_events (id TEXT, waitRequestId TEXT, sequence INTEGER, type TEXT, action TEXT, actorUserId TEXT, payloadJson TEXT)');
        await db.query('CREATE TABLE workflow_approval_uses (approvalId TEXT, actionSetId TEXT)');
        await execute(db, new IntegrationInvocationService(db));
    } finally { await db.destroy(); }
}

void test('invocation starts durably before effect, retains multiple connection snapshots without secret payloads', async () => database(async (db, audit) => {
    let calls = 0;
    await audit.invoke({operation: 'merge_results', source: 'workflow', attribution: {teamId: 'core', actorUserId: 'initiator', workflowRunId: 'workflow-1', stepId: 'merge'},
        connections: [connection, {...connection, provider: 'gitlab', connectionRef: 'connection_gitlab'}]}, async () => {
        calls += 1;
        const history = await audit.list('core', {});
        assert.equal(history.items[0]?.status, 'running');
        assert.equal(history.items[0]?.connections.length, 2);
        return {accessToken: 'not-for-history'};
    });
    assert.equal(calls, 1);
    const history = await audit.list('core', {connectionRef: connection.connectionRef});
    assert.equal(history.items[0]?.status, 'success');
    assert.equal(history.items[0]?.actorUserId, 'initiator');
    assert.ok(history.items[0]?.endedAt);
    assert.equal(JSON.stringify(history).includes('not-for-history'), false);
    assert.equal((await audit.list('another-team', {})).total, 0);
    const persisted: unknown = await db.query('SELECT * FROM integration_invocation_connections');
    assert.equal(JSON.stringify(persisted).includes('accessToken'), false);
}));

void test('crash and uncertain mutation results never become successful and survive a new service instance', async () => database(async (db, audit) => {
    await audit.start({operation: 'remote_write', source: 'mcp', attribution: {teamId: 'core'}, connections: [connection]});
    const restarted = new IntegrationInvocationService(db);
    await restarted.recoverInterrupted();
    let history = await restarted.list('core', {});
    assert.equal(history.items[0]?.status, 'unknown');
    assert.equal(history.items[0]?.failureCode, 'process_interrupted');
    assert.equal(history.items[0]?.endedAt, null);
    await assert.rejects(() => restarted.invoke({operation: 'remote_write', source: 'workflow', attribution: {teamId: 'core'}, connections: [connection], mutating: true}, async () => {throw new Error('secret-token');}));
    history = await restarted.list('core', {});
    assert.equal(history.items.every(item => item.status === 'unknown'), true);
    assert.equal(JSON.stringify(history).includes('secret-token'), false);
    await restarted.invoke({operation: 'read_after_delete', source: 'service', attribution: {teamId: 'core'}, connections: [connection]}, async () => null);
    assert.equal((await restarted.list('core', {source: 'service'})).total, 1);
}));

void test('approval links select the actual decision actor, preserve inherited links and distinguish policy', async () => database(async (db, audit) => {
    await db.query('INSERT INTO resume_events VALUES (?, ?, ?, ?, ?, ?, ?)', ['decision-human', 'grant-human', 2, 'wait_request.resumed', 'approve', 'actual-approver', '{}']);
    await db.query('INSERT INTO resume_events VALUES (?, ?, ?, ?, ?, ?, ?)', ['decision-policy', 'grant-policy', 1, 'wait_request.resumed', 'approve', null, '{"source":"policy"}']);
    await db.query('INSERT INTO workflow_approval_uses VALUES (?, ?)', ['grant-human', 'action-set']);
    for (const attribution of [
        {actionSetId: 'action-set'},
        {approvalGrantId: 'grant-policy'},
        {approvalGrantId: 'grant-human', approvalMode: 'inherited' as const},
        {},
    ]) await audit.invoke({operation: 'tool', source: 'workflow', attribution: {teamId: 'core', actorUserId: 'initiator', ...attribution}, connections: [connection]}, async () => null);
    const history = await audit.list('core', {});
    const human = history.items.find(item => item.approvalMode === 'human');
    assert.equal(human?.approvalGrantId, 'grant-human');
    assert.equal(human?.approvalDecisionEventId, 'decision-human');
    assert.equal(human?.approverUserId, 'actual-approver');
    assert.equal(history.items.find(item => item.approvalMode === 'policy')?.approverUserId, null);
    assert.equal(history.items.find(item => item.approvalMode === 'inherited')?.approverUserId, 'actual-approver');
    assert.equal(history.items.find(item => item.approvalMode === 'not_required')?.approverUserId, null);
}));

void test('365-day pruning removes both invocation rows and connection snapshots', async () => database(async (db, audit) => {
    const id = await audit.start({operation: 'read', source: 'service', attribution: {teamId: 'core'}, connections: [connection]});
    await db.query('UPDATE integration_invocations SET startedAt = ? WHERE id = ?', ['2020-01-01T00:00:00.000Z', id]);
    await audit.prune(new Date('2022-01-01T00:00:00.000Z'));
    assert.equal((await audit.list('core', {})).total, 0);
    assert.deepEqual(await db.query('SELECT * FROM integration_invocation_connections'), []);
}));
