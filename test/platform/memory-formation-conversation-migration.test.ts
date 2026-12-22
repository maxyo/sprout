import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {
    AddMemoryFormationConversation1786484000000,
} from '../../src/platform/persistence/migrations/1786484000000-add-memory-formation-conversation';

void test('memory formation conversation migration preserves rows and adds lookup index', async (t) => {
    const dataSource = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [],
        migrations: [AddMemoryFormationConversation1786484000000],
        migrationsRun: false,
    }).initialize();
    t.after(async () => dataSource.destroy());
    await dataSource.query(`
        CREATE TABLE "memory_formation_jobs" (
            "id" varchar PRIMARY KEY NOT NULL,
            "jobKind" varchar NOT NULL,
            "sourceRunId" integer NOT NULL,
            "createdAt" datetime NOT NULL,
            CONSTRAINT "CHK_memory_formation_jobs_kind"
                CHECK ("jobKind" IN ('turn', 'consolidation'))
        )
    `);
    await dataSource.query(`
        INSERT INTO "memory_formation_jobs" ("id", "jobKind", "sourceRunId", "createdAt")
        VALUES ('job-1', 'turn', 1, '2026-09-02 00:00:00')
    `);

    await dataSource.runMigrations({transaction: 'all'});

    const table = await dataSource.createQueryRunner().getTable('memory_formation_jobs');
    assert.ok(table?.findColumnByName('conversationKey')?.isNullable);
    assert.equal(table?.findColumnByName('sourceTurnJobIdsJson')?.isNullable, false);
    assert.ok(table?.indices.some((index) => (
        index.name === 'IDX_memory_formation_jobs_conversation'
        && index.columnNames.join(',') === 'jobKind,conversationKey,createdAt,sourceRunId'
    )));
    assert.deepEqual(await dataSource.query(
        'SELECT "id", "conversationKey", "sourceTurnJobIdsJson" '
        + 'FROM "memory_formation_jobs"',
    ), [{id: 'job-1', conversationKey: null, sourceTurnJobIdsJson: '[]'}]);
    const sqliteSchema = await dataSource.query(
        `SELECT "type", "name", "sql" FROM "sqlite_master"
        WHERE "tbl_name" = 'memory_formation_jobs'`,
    ) as Array<{type: string; name: string; sql: string}>;
    assert.match(
        sqliteSchema.find(({type}) => type === 'table')?.sql ?? '',
        /CHK_memory_formation_jobs_kind/u,
        'adding consolidation metadata must preserve existing table constraints',
    );
    assert.deepEqual(
        sqliteSchema
            .filter(({type, name}) => type === 'trigger' && name.includes('source_turn_jobs'))
            .map(({name}) => name)
            .sort(),
        [
            'TRG_memory_formation_jobs_source_turn_jobs_insert',
            'TRG_memory_formation_jobs_source_turn_jobs_update',
        ],
    );
    await assert.rejects(
        dataSource.query(`UPDATE "memory_formation_jobs"
            SET "sourceTurnJobIdsJson" = '["00000000-0000-4000-8000-000000000001"]'
            WHERE "id" = 'job-1'`),
        /memory_formation_source_turn_jobs_invalid/u,
    );
});
