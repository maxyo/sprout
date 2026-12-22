import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {
    AddUserTimezone1786485000000,
} from '../../src/platform/persistence/migrations/1786485000000-add-user-timezone';

void test('user timezone migration adds a bounded nullable column and is idempotent', async () => {
    const dataSource = new DataSource({type: 'better-sqlite3', database: ':memory:'});
    await dataSource.initialize();
    try {
        await dataSource.query(`
            CREATE TABLE "users" (
                "userId" varchar PRIMARY KEY NOT NULL,
                "teamId" varchar NOT NULL
            )
        `);
        await dataSource.query(`
            INSERT INTO "users" ("userId", "teamId") VALUES ('user-1', 'team-1')
        `);
        const queryRunner = dataSource.createQueryRunner();
        await queryRunner.connect();
        try {
            const migration = new AddUserTimezone1786485000000();
            await migration.up(queryRunner);
            await migration.up(queryRunner);
        } finally {
            await queryRunner.release();
        }

        const columns = await dataSource.query('PRAGMA table_info("users")') as Array<{
            name: string;
            notnull: number;
        }>;
        assert.equal(columns.some(({name, notnull}) => name === 'timezone' && notnull === 0), true);
        assert.deepEqual(
            await dataSource.query('SELECT "userId", "timezone" FROM "users"'),
            [{userId: 'user-1', timezone: null}],
        );
        await dataSource.query(`UPDATE "users" SET "timezone" = 'Europe/Nicosia'`);
        await assert.rejects(
            dataSource.query(`UPDATE "users" SET "timezone" = ''`),
            /CHECK constraint failed/u,
        );
        await assert.rejects(
            dataSource.query(`UPDATE "users" SET "timezone" = '${'x'.repeat(129)}'`),
            /CHECK constraint failed/u,
        );
    } finally {
        await dataSource.destroy();
    }
});
