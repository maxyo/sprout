import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {
    RemoveMemoryFormationAdmissionQuotas1786483000000,
} from '../../src/platform/persistence/migrations/1786483000000-remove-memory-formation-admission-quotas';

void test('quota removal drops only retired formation admission indexes and is idempotent', async () => {
    const dataSource = new DataSource({type: 'better-sqlite3', database: ':memory:'});
    await dataSource.initialize();
    try {
        await dataSource.query(`
            CREATE TABLE "memory_formation_jobs" (
                "id" varchar PRIMARY KEY NOT NULL,
                "requestingUserId" varchar NOT NULL,
                "teamId" varchar NOT NULL,
                "createdAt" datetime NOT NULL
            )
        `);
        await dataSource.query(`CREATE INDEX "IDX_memory_formation_jobs_admission_user"
            ON "memory_formation_jobs" ("requestingUserId", "createdAt")`);
        await dataSource.query(`CREATE INDEX "IDX_memory_formation_jobs_admission_team"
            ON "memory_formation_jobs" ("teamId", "createdAt")`);
        await dataSource.query(`CREATE INDEX "IDX_memory_formation_jobs_keep"
            ON "memory_formation_jobs" ("createdAt")`);
        const queryRunner = dataSource.createQueryRunner();
        await queryRunner.connect();
        try {
            const migration = new RemoveMemoryFormationAdmissionQuotas1786483000000();
            await migration.up(queryRunner);
            await migration.up(queryRunner);
        } finally {
            await queryRunner.release();
        }

        const indexes = await dataSource.query(
            'PRAGMA index_list("memory_formation_jobs")',
        ) as Array<{name: string}>;
        const names = indexes.map(({name}) => name);
        assert.equal(names.includes('IDX_memory_formation_jobs_admission_user'), false);
        assert.equal(names.includes('IDX_memory_formation_jobs_admission_team'), false);
        assert.equal(names.includes('IDX_memory_formation_jobs_keep'), true);
    } finally {
        await dataSource.destroy();
    }
});
