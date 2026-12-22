import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {WorkflowMemoryOrigin1789605000000} from '../../../src/platform/persistence/migrations/1789605000000-workflow-memory-origin';

void test('workflow memory origin migration preserves old rows without guessing and makes new attribution immutable', async (t) => {
    const db = await new DataSource({type: 'better-sqlite3', database: ':memory:'}).initialize();
    t.after(() => db.destroy());
    const runner = db.createQueryRunner();
    await runner.query('CREATE TABLE workflow_runs (id TEXT PRIMARY KEY, conversationTraceId TEXT)');
    await runner.query("INSERT INTO workflow_runs VALUES ('legacy','conversation-1')");
    await new WorkflowMemoryOrigin1789605000000().up(runner);
    assert.deepEqual(await runner.query('SELECT sourceAgentRunId FROM workflow_runs'), [{sourceAgentRunId: null}]);
    await runner.query("INSERT INTO workflow_runs VALUES ('new','conversation-1',42)");
    await assert.rejects(runner.query("UPDATE workflow_runs SET sourceAgentRunId=43 WHERE id='new'"), /immutable/u);
    await runner.query("UPDATE workflow_runs SET sourceAgentRunId=42 WHERE id='new'");
    await new WorkflowMemoryOrigin1789605000000().down(runner);
    assert.deepEqual(await runner.query('SELECT id FROM workflow_runs ORDER BY id'), [{id: 'legacy'}, {id: 'new'}]);
});
