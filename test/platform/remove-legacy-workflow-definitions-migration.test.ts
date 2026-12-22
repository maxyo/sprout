import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {RemoveLegacyWorkflowDefinitions1789510000000} from '../../src/platform/persistence/migrations/1789510000000-remove-legacy-workflow-definitions';

void test('DSL upgrade deletes only old dynamic definitions and preserves run evidence', async (t) => {
    const database = new DataSource({type: 'better-sqlite3', database: ':memory:'});
    await database.initialize();
    t.after(async () => database.destroy());
    await database.query('CREATE TABLE dynamic_workflow_definitions (id TEXT PRIMARY KEY, sourceJson TEXT NOT NULL)');
    await database.query('CREATE TABLE workflow_runs (id TEXT PRIMARY KEY, definitionId TEXT, status TEXT, evidence TEXT)');
    const definitions = [
        ['v1', '{"dslVersion":1}'], ['v2', '{"dslVersion":2}'],
        ['v3', '{"dslVersion":3}'], ['future', '{"dslVersion":4}'],
        ['invalid', '{broken'], ['missing', '{}'], ['string', '{"dslVersion":"2"}'],
    ];
    for (const row of definitions) {
        await database.query('INSERT INTO dynamic_workflow_definitions VALUES (?, ?)', row);
    }
    await database.query('INSERT INTO workflow_runs VALUES (?, ?, ?, ?)',
        ['run', 'v2', 'waiting', 'original snapshot and journal']);
    const runner = database.createQueryRunner();
    const migration = new RemoveLegacyWorkflowDefinitions1789510000000();
    await migration.up(runner);
    await migration.up(runner);
    const rows = z.array(z.object({id: z.string(), sourceJson: z.string()})).parse(
        await database.query('SELECT * FROM dynamic_workflow_definitions ORDER BY id'),
    );
    assert.deepEqual(rows.map((row) => row.id), ['future', 'invalid', 'missing', 'string', 'v3']);
    assert.deepEqual(await database.query('SELECT * FROM workflow_runs'), [{
        id: 'run', definitionId: 'v2', status: 'waiting', evidence: 'original snapshot and journal',
    }]);
    await assert.rejects(migration.down(), /cannot be restored/u);
});
