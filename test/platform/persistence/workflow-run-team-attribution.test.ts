import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {WorkflowRunTeamAttribution1789604000000} from '../../../src/platform/persistence/migrations/1789604000000-workflow-run-team-attribution';

void test('historical team backfill uses stored evidence only and remains immutable after user transfer', async (t) => {
    const db = await new DataSource({type: 'better-sqlite3', database: ':memory:'}).initialize();
    t.after(() => db.destroy());
    const runner = db.createQueryRunner();
    await runner.query('CREATE TABLE users (userId text, teamId text)');
    await runner.query("INSERT INTO users VALUES ('author', 'new-team')");
    await runner.query('CREATE TABLE workflow_runs (id text PRIMARY KEY, direction text, callerContextJson text, createdByUserId text, createdAt text)');
    await runner.query('CREATE TABLE runs (workflowRunId text, teamId text)');
    for (const [id, direction, context] of [['team', 'original-team', '{}'], ['context', null, '{"teamId":"original-team"}'], ['agent', null, '{}'], ['unknown', null, '{}'], ['conflicting', null, '{}'], ['malformed', null, 'bad-json']]) {
        await runner.query('INSERT INTO workflow_runs VALUES (?, ?, ?, ?, ?)', [id, direction, context, 'author', '2026-01-01']);
    }
    await runner.query("INSERT INTO runs VALUES ('agent', 'original-team'), ('conflicting', 'original-team'), ('conflicting', 'new-team')");
    await new WorkflowRunTeamAttribution1789604000000().up(runner);
    const rows: unknown = await runner.query('SELECT id, attributionTeamId FROM workflow_runs ORDER BY id');
    assert.deepEqual(rows, [
        {id: 'agent', attributionTeamId: 'original-team'}, {id: 'conflicting', attributionTeamId: null},
        {id: 'context', attributionTeamId: 'original-team'}, {id: 'malformed', attributionTeamId: null},
        {id: 'team', attributionTeamId: 'original-team'}, {id: 'unknown', attributionTeamId: null},
    ]);
    await assert.rejects(runner.query("UPDATE workflow_runs SET attributionTeamId = 'new-team' WHERE id = 'team'"), /immutable/u);
});
