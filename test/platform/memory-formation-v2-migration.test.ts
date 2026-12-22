import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {
    AddMemoryFormationReconciliationColumns1786481500000,
} from '../../src/platform/persistence/migrations/1786481500000-add-memory-formation-reconciliation-columns';
import {
    MemoryFormationV21786482000000,
} from '../../src/platform/persistence/migrations/1786482000000-memory-formation-v2';

void test('memory formation v2 upgrades the deployed pre-v2 schema', async (t) => {
    const dataSource = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [],
        migrations: [
            MemoryFormationV21786482000000,
            AddMemoryFormationReconciliationColumns1786481500000,
        ],
        migrationsRun: false,
    }).initialize();
    t.after(async () => dataSource.destroy());

    await dataSource.query('CREATE TABLE "runs" ("id" integer PRIMARY KEY NOT NULL)');
    await dataSource.query('INSERT INTO "runs" ("id") VALUES (1)');
    await dataSource.query(`
        CREATE TABLE "memory_formation_jobs" (
            "id" varchar PRIMARY KEY NOT NULL,
            "observationKey" varchar NOT NULL,
            "curatorVersion" varchar NOT NULL,
            "sourceRunId" integer NOT NULL,
            "sourceAgentName" varchar NOT NULL,
            "teamId" varchar NOT NULL,
            "sourceContinuationId" varchar NOT NULL,
            "sourceContinuationStateDigest" varchar NOT NULL,
            "sourceProvider" varchar NOT NULL,
            "sourceModel" varchar NOT NULL,
            "sourceReasoningEffort" varchar,
            "sourceLlmParametersJson" text,
            "requestingUserId" varchar NOT NULL,
            "credentialOwnerUserId" varchar NOT NULL,
            "credentialSource" varchar NOT NULL,
            "memoryDefinitionDigest" varchar NOT NULL,
            "seedContinuationId" varchar NOT NULL,
            "seedContinuationStateDigest" varchar NOT NULL,
            "attemptContinuationId" varchar,
            "attemptContinuationStateDigest" varchar,
            "status" varchar NOT NULL,
            "availableAt" datetime NOT NULL,
            "attempts" integer NOT NULL DEFAULT (0),
            "leaseEpoch" integer NOT NULL DEFAULT (0),
            "leaseOwnerId" varchar,
            "leaseToken" varchar,
            "leaseExpiresAt" datetime,
            "candidatesJson" text,
            "errorCode" varchar,
            "errorMessage" text,
            "errorAt" datetime,
            "startedAt" datetime,
            "finishedAt" datetime,
            "expiresAt" datetime NOT NULL,
            "createdAt" datetime NOT NULL,
            "updatedAt" datetime NOT NULL,
            "publicationPlanJson" text,
            "publicationReceiptJson" text,
            "evidenceRegistryJson" text NOT NULL
        )
    `);
    await dataSource.query(`
        CREATE UNIQUE INDEX "UQ_memory_formation_jobs_observation_curator"
        ON "memory_formation_jobs" ("observationKey", "curatorVersion")
    `);
    await dataSource.query(`
        INSERT INTO "memory_formation_jobs" (
            "id", "observationKey", "curatorVersion", "sourceRunId",
            "sourceAgentName", "teamId", "sourceContinuationId",
            "sourceContinuationStateDigest", "sourceProvider", "sourceModel",
            "requestingUserId", "credentialOwnerUserId", "credentialSource",
            "memoryDefinitionDigest", "seedContinuationId",
            "seedContinuationStateDigest", "status", "availableAt", "expiresAt",
            "createdAt", "updatedAt", "evidenceRegistryJson"
        ) VALUES (
            'job-1', 'observation-1', 'curator-v1', 1,
            'assistant', 'team-1', 'continuation-1',
            'continuation-digest', 'openai', 'gpt-legacy',
            'user-1', 'user-1', 'personal',
            'definition-digest', 'seed-continuation-1',
            'seed-digest', 'queued', '2026-09-01 10:00:00',
            '2026-09-08 10:00:00', '2026-09-01 10:00:00',
            '2026-09-01 10:00:00', '{}'
        )
    `);

    const migrations = await dataSource.runMigrations({transaction: 'all'});

    assert.deepEqual(
        migrations.map(({name}) => name),
        [
            'AddMemoryFormationReconciliationColumns1786481500000',
            'MemoryFormationV21786482000000',
        ],
    );
    assert.deepEqual(await dataSource.query(`
        SELECT
            "id", "jobKind", "extractionModel", "reconcileModel", "status",
            "decisionsJson", "publishedEntryCount", "errorCode"
        FROM "memory_formation_jobs"
    `), [{
        id: 'job-1',
        jobKind: 'turn',
        extractionModel: 'gpt-legacy',
        reconcileModel: 'gpt-legacy',
        status: 'failed',
        decisionsJson: null,
        publishedEntryCount: null,
        errorCode: 'memory_formation_v2_material_unavailable',
    }]);

    const queryRunner = dataSource.createQueryRunner();
    t.after(async () => queryRunner.release());
    const table = await queryRunner.getTable('memory_formation_jobs');
    assert.equal(table?.findColumnByName('reconcileModel')?.isNullable, false);
    assert.equal(table?.findColumnByName('decisionsJson')?.isNullable, true);
    assert.equal(table?.findColumnByName('publishedEntryCount')?.isNullable, true);
    assert.equal(table?.findColumnByName('sourceContinuationId'), undefined);
    assert.ok(table?.indices.some(({name}) => (
        name === 'UQ_memory_formation_jobs_observation_curator'
    )));
    assert.ok(table?.indices.some(({name}) => name === 'IDX_memory_formation_jobs_claim'));

    const reconciliationMigration =
        new AddMemoryFormationReconciliationColumns1786481500000();
    await reconciliationMigration.up(queryRunner);
    await new MemoryFormationV21786482000000().up(queryRunner);
    assert.equal(
        (await dataSource.query(
            'SELECT COUNT(*) AS "count" FROM "memory_formation_jobs"',
        ) as Array<{count: number}>)[0]?.count,
        1,
    );
});

void test('memory formation reconciliation migration is irreversible', async () => {
    await assert.rejects(
        new AddMemoryFormationReconciliationColumns1786481500000().down(),
        /irreversible/u,
    );
});
