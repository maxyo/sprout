import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {
    AddRunMemoryFormationLifecycle1786486000000,
} from '../../src/platform/persistence/migrations/1786486000000-add-run-memory-formation-lifecycle';

void test('run formation lifecycle migration is additive, idempotent and preserves rows', async (t) => {
    const dataSource = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
    }).initialize();
    t.after(() => dataSource.destroy());
    const runner = dataSource.createQueryRunner();
    await runner.query(
        'CREATE TABLE "runs" ("id" integer PRIMARY KEY, "agent" varchar NOT NULL)',
    );
    await runner.query('INSERT INTO "runs" ("id", "agent") VALUES (1, \'assistant\')');
    const migration = new AddRunMemoryFormationLifecycle1786486000000();

    await migration.up(runner);
    await migration.up(runner);

    const table = await runner.getTable('runs');
    assert.ok(table);
    assert.deepEqual(
        [
            'memoryFormationAdmissionStatus',
            'memoryFormationAdmissionReason',
            'memoryFormationAdmissionRecordedAt',
            'memoryFormationAdmissionAvailableAt',
        ].filter((name) => table.findColumnByName(name) !== undefined),
        [
            'memoryFormationAdmissionStatus',
            'memoryFormationAdmissionReason',
            'memoryFormationAdmissionRecordedAt',
            'memoryFormationAdmissionAvailableAt',
        ],
    );
    assert.deepEqual(
        await runner.query('SELECT "id", "agent" FROM "runs"'),
        [{id: 1, agent: 'assistant'}],
    );
});
