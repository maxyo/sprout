import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {
    RemoveNonCredentialEncryption1786490000000,
} from '../../src/platform/persistence/migrations/1786490000000-remove-non-credential-encryption';

void test('non-credential encryption migration purges runtime data and preserves credentials', async () => {
    const dataSource = new DataSource({type: 'better-sqlite3', database: ':memory:'});
    await dataSource.initialize();
    try {
        const runner = dataSource.createQueryRunner();
        await runner.query('PRAGMA foreign_keys = ON');
        await runner.query('CREATE TABLE "teams" ("teamId" text PRIMARY KEY, "name" text NOT NULL)');
        await runner.query('CREATE TABLE "users" ("userId" text PRIMARY KEY, "teamId" text NOT NULL)');
        await runner.query('CREATE TABLE "oauth_credentials" ("provider" text, "userId" text, "accessToken" text, PRIMARY KEY ("provider", "userId"))');
        await runner.query('CREATE TABLE "integration_connections" ("id" text PRIMARY KEY, "credentialCiphertext" text NOT NULL, "configCiphertext" text NOT NULL)');
        await runner.query('CREATE TABLE "runs" ("id" integer PRIMARY KEY, "status" text NOT NULL)');
        await runner.query('CREATE TABLE "llm_continuations" ("id" text PRIMARY KEY, "stateCiphertext" text NOT NULL)');
        await runner.query('CREATE TABLE "workflow_runs" ("id" text PRIMARY KEY, "executableSnapshotEncrypted" text NOT NULL, "connectionBindingsEncrypted" text NOT NULL)');
        await runner.query('CREATE TABLE "workflow_step_states" ("id" integer PRIMARY KEY, "workflowRunId" text NOT NULL REFERENCES "workflow_runs" ("id"))');
        await runner.query(`CREATE TRIGGER "TRG_test_workflow_step_fence"
            BEFORE INSERT ON "workflow_step_states"
            WHEN NOT EXISTS (SELECT 1 FROM "workflow_runs" WHERE "id" = NEW."workflowRunId")
            BEGIN SELECT RAISE(ABORT, 'missing workflow run'); END`);

        await runner.query('INSERT INTO "teams" VALUES (?, ?)', ['team-1', 'Team']);
        await runner.query('INSERT INTO "users" VALUES (?, ?)', ['user-1', 'team-1']);
        await runner.query('INSERT INTO "oauth_credentials" VALUES (?, ?, ?)', ['openai', 'user-1', 'enc:v1:oauth']);
        await runner.query('INSERT INTO "integration_connections" VALUES (?, ?, ?)', ['connection-1', 'enc:v1:credential', 'enc:v1:config']);
        await runner.query('INSERT INTO "runs" VALUES (?, ?)', [1, 'completed']);
        await runner.query('INSERT INTO "llm_continuations" VALUES (?, ?)', ['continuation-1', 'enc:v1:state']);
        await runner.query('INSERT INTO "workflow_runs" VALUES (?, ?, ?)', ['workflow-1', 'enc:v1:snapshot', 'enc:v1:bindings']);
        await runner.query('INSERT INTO "workflow_step_states" VALUES (?, ?)', [1, 'workflow-1']);

        await new RemoveNonCredentialEncryption1786490000000().up(runner);

        assert.deepEqual(await runner.query('SELECT * FROM "teams"'), [{teamId: 'team-1', name: 'Team'}]);
        assert.deepEqual(await runner.query('SELECT * FROM "users"'), [{userId: 'user-1', teamId: 'team-1'}]);
        assert.deepEqual(await runner.query('SELECT * FROM "oauth_credentials"'), [{
            provider: 'openai', userId: 'user-1', accessToken: 'enc:v1:oauth',
        }]);
        assert.deepEqual(await runner.query('SELECT * FROM "integration_connections"'), [{
            id: 'connection-1',
            credentialCiphertext: 'enc:v1:credential',
            configCiphertext: 'enc:v1:config',
        }]);
        assert.deepEqual(await runner.query('SELECT * FROM "runs"'), []);
        assert.deepEqual(await runner.query('SELECT * FROM "llm_continuations"'), []);
        assert.deepEqual(await runner.query('SELECT * FROM "workflow_runs"'), []);
        assert.deepEqual(await runner.query('SELECT * FROM "workflow_step_states"'), []);

        const continuationColumns = await runner.query(
            'SELECT "name" FROM pragma_table_info(\'llm_continuations\') ORDER BY "cid"',
        ) as Array<{name: string}>;
        assert.deepEqual(continuationColumns.map(({name}) => name), ['id', 'stateJson']);
        const workflowColumns = await runner.query(
            'SELECT "name" FROM pragma_table_info(\'workflow_runs\') ORDER BY "cid"',
        ) as Array<{name: string}>;
        assert.deepEqual(workflowColumns.map(({name}) => name), [
            'id', 'executableSnapshotJson', 'connectionBindingsJson',
        ]);
        assert.deepEqual(await runner.query(
            'SELECT "name" FROM "sqlite_master" WHERE "type" = \'trigger\' AND "name" = ?',
            ['TRG_test_workflow_step_fence'],
        ), [{name: 'TRG_test_workflow_step_fence'}]);
    } finally {
        await dataSource.destroy();
    }
});
