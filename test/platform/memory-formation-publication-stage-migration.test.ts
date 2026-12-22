import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {
    AddMemoryFormationPublicationStage1786477000000,
} from '../../src/platform/persistence/migrations/1786477000000-add-memory-formation-publication-stage';

void test('formation publication staging migration preserves legacy rows and indexes', async () => {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: false,
    });
    await dataSource.initialize();
    try {
        await dataSource.query(`
            CREATE TABLE "memory_formation_jobs" (
                "id" varchar PRIMARY KEY NOT NULL,
                "status" varchar NOT NULL,
                "payload" text NOT NULL
            )
        `);
        await dataSource.query(`
            CREATE INDEX "IDX_memory_formation_jobs_test"
            ON "memory_formation_jobs" ("status")
        `);
        await dataSource.query(`
            INSERT INTO "memory_formation_jobs" ("id", "status", "payload")
            VALUES ('job-1', 'queued', 'legacy payload')
        `);

        const migration = new AddMemoryFormationPublicationStage1786477000000();
        await migration.up(dataSource.createQueryRunner());
        await migration.up(dataSource.createQueryRunner());

        const columns = await dataSource.query(
            'PRAGMA table_info("memory_formation_jobs")',
        ) as Array<{name: string}>;
        assert.deepEqual(columns.map(({name}) => name), [
            'id',
            'status',
            'payload',
            'publicationPlanJson',
            'publicationReceiptJson',
        ]);
        assert.deepEqual(
            await dataSource.query(`
                SELECT "id", "payload", "publicationPlanJson", "publicationReceiptJson"
                FROM "memory_formation_jobs"
            `),
            [{
                id: 'job-1',
                payload: 'legacy payload',
                publicationPlanJson: null,
                publicationReceiptJson: null,
            }],
        );
        const indexes = await dataSource.query(
            'PRAGMA index_list("memory_formation_jobs")',
        ) as Array<{name: string}>;
        assert.ok(indexes.some(({name}) => name === 'IDX_memory_formation_jobs_test'));

        await assert.rejects(
            dataSource.query(`
                UPDATE "memory_formation_jobs" SET "publicationPlanJson" = '{'
                WHERE "id" = 'job-1'
            `),
            /CHECK constraint failed/u,
        );
        await assert.rejects(
            dataSource.query(`
                UPDATE "memory_formation_jobs" SET "publicationReceiptJson" = '{}'
                WHERE "id" = 'job-1'
            `),
            /CHECK constraint failed/u,
        );
        await dataSource.query(`
            UPDATE "memory_formation_jobs"
            SET "publicationPlanJson" = '{}', "publicationReceiptJson" = '{}'
            WHERE "id" = 'job-1'
        `);
    } finally {
        await dataSource.destroy();
    }
});
