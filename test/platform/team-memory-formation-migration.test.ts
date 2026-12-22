import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {
    TeamMemoryFormation1786480000000,
} from '../../src/platform/persistence/migrations/1786480000000-team-memory-formation';

async function legacySource(): Promise<DataSource> {
    const dataSource = new DataSource({type: 'better-sqlite3', database: ':memory:'});
    await dataSource.initialize();
    await dataSource.query(`
        CREATE TABLE "memory_formation_jobs" (
            "id" varchar PRIMARY KEY NOT NULL,
            "sourceScopeId" varchar NOT NULL,
            "sourceTeamId" varchar,
            "createdAt" datetime NOT NULL DEFAULT (datetime('now'))
        )
    `);
    await dataSource.query(`
        CREATE INDEX "IDX_memory_formation_jobs_admission_scope"
        ON "memory_formation_jobs" ("sourceScopeId", "createdAt")
    `);
    return dataSource;
}

void test('formation migration replaces runtime source fields with one required team id', async () => {
    const dataSource = await legacySource();
    try {
        await dataSource.query(`
            INSERT INTO "memory_formation_jobs" ("id", "sourceScopeId", "sourceTeamId")
            VALUES ('job-1', 'slack:C1:T1', 'team-1')
        `);
        const queryRunner = dataSource.createQueryRunner();
        await queryRunner.connect();
        try {
            const migration = new TeamMemoryFormation1786480000000();
            await migration.up(queryRunner);
            await migration.up(queryRunner);
        } finally {
            await queryRunner.release();
        }

        const columns = await dataSource.query(
            'PRAGMA table_info("memory_formation_jobs")',
        ) as Array<{name: string; notnull: number}>;
        assert.deepEqual(
            columns.map(({name, notnull}) => ({name, notnull})),
            [
                {name: 'id', notnull: 1},
                {name: 'teamId', notnull: 1},
                {name: 'createdAt', notnull: 1},
            ],
        );
        assert.deepEqual(
            await dataSource.query('SELECT "id", "teamId" FROM "memory_formation_jobs"'),
            [{id: 'job-1', teamId: 'team-1'}],
        );
        const indexes = await dataSource.query(
            'PRAGMA index_list("memory_formation_jobs")',
        ) as Array<{name: string}>;
        assert.equal(
            indexes.some(({name}) => name === 'IDX_memory_formation_jobs_admission_team'),
            true,
        );
        assert.equal(
            indexes.some(({name}) => name === 'IDX_memory_formation_jobs_admission_scope'),
            false,
        );
        await assert.rejects(
            dataSource.query(`
                INSERT INTO "memory_formation_jobs" ("id", "teamId")
                VALUES ('job-2', NULL)
            `),
            /NOT NULL constraint failed/u,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('formation migration refuses legacy jobs that have no canonical team', async () => {
    const dataSource = await legacySource();
    try {
        await dataSource.query(`
            INSERT INTO "memory_formation_jobs" ("id", "sourceScopeId", "sourceTeamId")
            VALUES ('unassigned-job', 'slack:C1:T1', NULL)
        `);
        const queryRunner = dataSource.createQueryRunner();
        await queryRunner.connect();
        try {
            await assert.rejects(
                new TeamMemoryFormation1786480000000().up(queryRunner),
                /memory_formation_team_required: unassigned-job/u,
            );
        } finally {
            await queryRunner.release();
        }
    } finally {
        await dataSource.destroy();
    }
});
