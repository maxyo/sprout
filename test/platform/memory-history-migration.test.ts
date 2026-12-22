import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {MemoryHistory1789603000000} from '../../src/platform/persistence/migrations/1789603000000-memory-history';
import {MemoryRelationHistory1789606000000} from '../../src/platform/persistence/migrations/1789606000000-memory-relation-history';
import {MemoryHistoryService} from '../../src/features/memory/history/memory-history.service';
import type {MemoryGraphService} from '../../src/features/memory/memory-graph.service';
import type {TokenCipherService} from '../../src/features/identity/auth/token-cipher.service';

void test('relation history migration preserves existing events and accepts only declared relation operations', async (t) => {
    const database = await new DataSource({type: 'better-sqlite3', database: ':memory:', entities: []}).initialize();
    t.after(async () => database.destroy());
    await database.query('CREATE TABLE teams(teamId TEXT PRIMARY KEY)');
    await new MemoryHistory1789603000000().up(database.createQueryRunner());
    const previous = ['old-event', 'team-a', '2026-09-17T10:00:00.000Z', 'created', 'agent_explicit', 'tool_delivery', 'Note', 'old-record',
        'snapshot-original', 'available', 'invocation-original', '[]', '2027-09-17T10:00:00.000Z'];
    await database.query('INSERT INTO memory_history_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', previous);
    const original = await database.query('SELECT * FROM memory_history_events');
    await database.transaction(manager => new MemoryRelationHistory1789606000000().up(manager.queryRunner ?? database.createQueryRunner()));
    assert.deepEqual(await database.query('SELECT * FROM memory_history_events'), original);
    for (const operation of ['relation_added', 'relation_changed', 'relation_removed']) {
        const row = [...previous]; row[0] = operation; row[3] = operation;
        await database.query('INSERT INTO memory_history_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', row);
    }
    const invalid = [...previous]; invalid[0] = 'invalid'; invalid[3] = 'unknown_relation_operation';
    await assert.rejects(database.query('INSERT INTO memory_history_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', invalid), /CHECK constraint/);
    const indexes: Array<{name: string}> = await database.query("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='memory_history_events'");
    assert.ok(indexes.some(index => index.name === 'IDX_memory_history_team_time'));
    assert.ok(indexes.some(index => index.name === 'IDX_memory_history_expiry'));
});

void test('memory history migration archives formation states and all source runs atomically without retaining evidence payloads', async (t) => {
    const database = await new DataSource({type:'better-sqlite3',database:':memory:',entities:[]}).initialize();
    t.after(async () => database.destroy());
    await database.query('CREATE TABLE teams(teamId TEXT PRIMARY KEY)');
    await database.query('INSERT INTO teams VALUES (?)',['team-a']);
    await database.query('CREATE TABLE runs(id INTEGER PRIMARY KEY,teamId TEXT,conversationTraceId TEXT)');
    await database.query('INSERT INTO runs VALUES (1,?,?),(2,?,?)',['team-a','conversation-1','team-a','conversation-1']);
    await database.query('CREATE TABLE panel_conversation_turns(agentRunId INTEGER,teamId TEXT,conversationId TEXT)');
    await database.query(`CREATE TABLE memory_formation_jobs(id TEXT PRIMARY KEY,teamId TEXT,jobKind TEXT,status TEXT,
        sourceRunId INTEGER,sourceTurnJobIdsJson TEXT,conversationKey TEXT,sourceAgentName TEXT,sourceWorkflowRunId TEXT,
        sourceWorkflowNodeId TEXT,phaseTelemetryJson TEXT,publicationReceiptJson TEXT,createdAt TEXT,updatedAt TEXT,finishedAt TEXT,
        evidenceRegistryJson TEXT)`);
    const insert = async (id:string,runId:number,sourceIds:string[],kind='turn'):Promise<void> => {
        await database.query(`INSERT INTO memory_formation_jobs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [id,'team-a',kind,'queued',runId,JSON.stringify(sourceIds),'opaque-formation-key','assistant',null,null,null,null,
                '2026-09-16 12:00:00','2026-09-16 12:00:00',null,'private evidence must stay outside metadata']);
    };
    await insert('turn-1',1,[]);
    await new MemoryHistory1789603000000().up(database.createQueryRunner());
    await insert('turn-2',2,[]);
    await insert('consolidation',2,['turn-1','turn-2'],'consolidation');
    const history = new MemoryHistoryService({} as MemoryGraphService, database, {} as TokenCipherService);
    const pending = await history.listFormationStates({teamId: 'team-a', runId: 1});
    assert.equal(pending.total, 2);
    assert.ok(pending.items.every((job) => job.status === 'pending' && job.historyStatus === 'unavailable'));
    assert.deepEqual(await database.query('SELECT sourceRunIdsJson,conversationKey,status FROM memory_history_formation WHERE jobId=?',['consolidation']),
        [{sourceRunIdsJson:'[1,2]',conversationKey:'conversation-1',status:'queued'}]);
    await assert.rejects(database.transaction(async (manager) => {
        await manager.query("UPDATE memory_formation_jobs SET status='completed',publicationReceiptJson='{}' WHERE id='consolidation'");
        throw new Error('rollback');
    }),/rollback/);
    assert.deepEqual(await database.query('SELECT status FROM memory_history_formation WHERE jobId=?',['consolidation']),[{status:'queued'}]);
    await database.query("UPDATE memory_formation_jobs SET status='completed',publicationReceiptJson=?,finishedAt=? WHERE id='consolidation'",
        [JSON.stringify({version:2,changes:[],historyStatus:'available'}), '2026-09-16 12:01:00']);
    await database.query("UPDATE memory_formation_jobs SET status='failed',phaseTelemetryJson=? WHERE id='turn-1'",
        [JSON.stringify({phases:[{phase:'extraction',status:'failed'}]})]);
    await database.query('DELETE FROM memory_formation_jobs');
    await database.query('DELETE FROM runs');
    assert.deepEqual(await database.query('SELECT sourceRunIdsJson,conversationKey,status,receiptVersion FROM memory_history_formation WHERE jobId=?',['consolidation']),
        [{sourceRunIdsJson:'[1,2]',conversationKey:'conversation-1',status:'completed',receiptVersion:2}]);
    assert.equal(JSON.stringify(await database.query('SELECT * FROM memory_history_formation')).includes('private evidence'),false);
    assert.equal((await database.query('SELECT startedAt FROM memory_history_coverage')).length,1);
    const states = await history.listFormationStates({teamId:'team-a',conversationKey:'conversation-1'});
    assert.equal(states.items.find((job) => job.jobId === 'consolidation')?.historyStatus,'available');
    assert.equal(states.items.find((job) => job.jobId === 'consolidation')?.status,'completed');
    assert.deepEqual(states.items.find((job) => job.jobId === 'turn-1')?.phases,[{phase:'extraction',status:'failed'}]);
    assert.equal(states.items.find((job) => job.jobId === 'turn-1')?.status,'failed');
    assert.equal((await history.listFormationStates({teamId:'team-b'})).total,0);
});
