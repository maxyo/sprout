import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {FreshBaseline1786300000000} from '../../src/platform/persistence/migrations/1786300000000-fresh-baseline';
import {AddCatalogLaunchApproval1786466000000} from '../../src/platform/persistence/migrations/1786466000000-add-catalog-launch-approval';
import {RemoveWorkflowCatalogSnapshots1786468000000} from '../../src/platform/persistence/migrations/1786468000000-remove-workflow-catalog-snapshots';
import {WorkflowResultEnvelopeSchema} from '../../src/features/workflows/engine/result-envelope';

void test('workflow live-catalog migration removes catalog tables but preserves durable run identity columns', async () => {
    const catalogId = 'catalog-before-upgrade';
    const configId = 'config-before-upgrade';
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        migrationsRun: false,
        migrations: [
            FreshBaseline1786300000000,
            AddCatalogLaunchApproval1786466000000,
        ],
    });
    await dataSource.initialize();
    try {
        await dataSource.runMigrations({transaction: 'each'});
        await insertRunningCatalogWorkflow(dataSource);
        const runner = dataSource.createQueryRunner();
        await runner.startTransaction();
        try {
            await new RemoveWorkflowCatalogSnapshots1786468000000().up(runner);
            await runner.commitTransaction();
        } catch (error) {
            await runner.rollbackTransaction();
            throw error;
        } finally {
            await runner.release();
        }
        const tables = await dataSource.query(
            `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table'`,
        ) as Array<{name: string}>;
        const names = new Set(tables.map(({name}) => name));
        for (const removed of [
            'workflow_catalog_snapshots',
            'workflow_catalog_packages',
            'workflow_catalog_package_modules',
            'workflow_catalog_contracts',
            'workflow_configs',
        ]) assert.equal(names.has(removed), false, removed);

        const runColumns = await dataSource.query(
            'PRAGMA table_info("workflow_runs")',
        ) as Array<{name: string}>;
        const runColumnNames = new Set(runColumns.map(({name}) => name));
        for (const retained of [
            'workflowConfigId',
            'dynamicWorkflowDefinitionDigest',
            'catalogSnapshotId',
            'executableSnapshotJson',
        ]) assert.equal(runColumnNames.has(retained), true, retained);
        const workflowRunForeignKeys = await dataSource.query(
            'PRAGMA foreign_key_list("workflow_runs")',
        ) as Array<{table: string}>;
        assert.deepEqual(
            workflowRunForeignKeys.map(({table}) => table).sort(),
            [],
        );

        const dynamicColumns = await dataSource.query(
            'PRAGMA table_info("dynamic_workflow_definitions")',
        ) as Array<{name: string}>;
        assert.deepEqual(
            dynamicColumns.map(({name}) => name),
            [
                'id',
                'conversationBindingId',
                'ownerUserId',
                'ownerTeamId',
                'workflowName',
                'description',
                'sourceDigest',
                'encryptedSource',
                'conversationBindingRevision',
                'createdAt',
            ],
        );
        const migratedRun = await dataSource.query(
            `SELECT "status", "error", "resultEnvelopeJson", "workflowConfigId",
                    "catalogSnapshotId", "dynamicWorkflowDefinitionDigest",
                    "executableSnapshotJson"
             FROM "workflow_runs"
             WHERE "id" = ?`,
            ['running-before-upgrade'],
        ) as Array<{
            status: string;
            error: string;
            resultEnvelopeJson: string;
            workflowConfigId: string;
            catalogSnapshotId: string;
            dynamicWorkflowDefinitionDigest: string | null;
            executableSnapshotJson: string;
        }>;
        assert.equal(migratedRun[0]?.status, 'failed');
        assert.equal(migratedRun[0]?.error, 'workflow_definition_changed_by_upgrade');
        assert.equal(migratedRun[0]?.workflowConfigId, configId);
        assert.equal(migratedRun[0]?.catalogSnapshotId, catalogId);
        assert.equal(migratedRun[0]?.dynamicWorkflowDefinitionDigest, null);
        assert.equal(migratedRun[0]?.executableSnapshotJson, 'encrypted');
        assert.equal(
            WorkflowResultEnvelopeSchema.parse(JSON.parse(
                migratedRun[0]?.resultEnvelopeJson ?? '',
            ) as unknown).status,
            'failed',
        );
        const triggers = await dataSource.query(
            `SELECT "name" FROM "sqlite_master" WHERE "type" = 'trigger' AND "name" LIKE 'TRG_workflow_%'`,
        ) as Array<{name: string}>;
        const triggerNames = new Set(triggers.map(({name}) => name));
        for (const required of [
            'TRG_workflow_step_states_fence_insert',
            'TRG_workflow_provider_attempt_fence_insert',
            'TRG_workflow_run_relation_fence_insert',
            'TRG_workflow_run_relation_terminal_update',
        ]) assert.equal(triggerNames.has(required), true, required);
    } finally {
        await dataSource.destroy();
    }
});

async function insertRunningCatalogWorkflow(dataSource: DataSource): Promise<void> {
    const now = new Date().toISOString();
    const catalogId = 'catalog-before-upgrade';
    const configId = 'config-before-upgrade';
    const digest = `sha256:${'a'.repeat(64)}`;
    await dataSource.query(
        `INSERT INTO "workflow_catalog_snapshots"
            ("id", "catalogSnapshotHash", "status", "engineVersion", "sourceConfigDigest", "builtAt")
         VALUES (?, ?, 'staged', 'test', ?, ?)`,
        [catalogId, digest, digest, now],
    );
    await dataSource.query(
        `INSERT INTO "workflow_catalog_packages"
            ("id", "catalogSnapshotId", "name", "version", "manifestDigest", "contentDigest",
             "runtimePolicyJson", "runtimePolicyDigest", "builtAt")
         VALUES ('package-before-upgrade', ?, '@sprout/test', '1.0.0', ?, ?, '{}', ?, ?)`,
        [catalogId, digest, digest, digest, now],
    );
    await dataSource.query(
        `INSERT INTO "workflow_configs"
            ("id", "catalogSnapshotId", "packageName", "packageVersion", "name", "sourcePath",
             "yamlDigest", "graphDigest", "compiledGraphEncrypted", "inputSchemaJson",
             "outputSchemaJson", "builtAt")
         VALUES (?, ?, '@sprout/test', '1.0.0', 'upgrade-test', 'workflow.yaml', ?, ?,
                 'encrypted', '{}', '{}', ?)`,
        [configId, catalogId, digest, digest, now],
    );
    const envelope = JSON.stringify({
        runId: 'running-before-upgrade',
        status: 'running',
        output: null,
        error: null,
        recovery: null,
        runtimeMetadata: {
            catalogSnapshotHash: digest,
            workflowGraphHash: digest,
            executionEpoch: 1,
            createdAt: now,
            startedAt: now,
            finishedAt: null,
            durationMs: null,
        },
    });
    await dataSource.query(
        `INSERT INTO "workflow_runs" (
            "id", "workflowName", "scope", "ownerUserId", "createdByUserId",
            "workflowConfigId", "catalogSnapshotId", "workflowSource", "leaseOwnerId",
            "executionEpoch", "leaseToken", "executionPhase", "executableSnapshotJson",
            "launchExecutableDigest", "launchInputDigest", "launchCapabilityDigest",
            "launchPolicyDigest", "heartbeatAt", "lockExpiresAt", "status",
            "workflowConfigJson", "inputsJson", "callerContextJson", "connectionBindingsJson",
            "runtimePolicyJson", "resultEnvelopeJson", "completionSequence", "startedAt"
         ) VALUES (?, 'upgrade-test', 'personal', 'owner', 'owner', ?, ?, 'catalog', 'worker',
                   1, 'lease', 'source', 'encrypted', ?, ?, ?, ?, ?, ?, 'running',
                   '{}', '{}', '{}', 'encrypted', '{}', ?, 0, ?)`,
        [
            'running-before-upgrade', configId, catalogId,
            digest, digest, digest, digest, now,
            new Date(Date.now() + 60_000).toISOString(), envelope, now,
        ],
    );
}
