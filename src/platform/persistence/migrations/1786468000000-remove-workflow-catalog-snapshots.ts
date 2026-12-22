import {TableCheck, type MigrationInterface, type QueryRunner} from 'typeorm';

const UPGRADE_ERROR = 'workflow_definition_changed_by_upgrade';

export class RemoveWorkflowCatalogSnapshots1786468000000 implements MigrationInterface {
    name = 'RemoveWorkflowCatalogSnapshots1786468000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('workflow_catalog_snapshots')) return;

        const finishedAt = new Date().toISOString();
        await queryRunner.query(
            `UPDATE "workflow_runs"
             SET "status" = 'failed',
                 "completionSequence" = CASE
                     WHEN "completionSequence" < 1 THEN 1
                     ELSE "completionSequence" + 1
                 END,
                 "outputsJson" = NULL,
                 "recoveryJson" = NULL,
                 "pendingPromptJson" = NULL,
                 "resumeRequestedAt" = NULL,
                 "cancellationRequestedAt" = NULL,
                 "error" = ?,
                 "finishedAt" = ?,
                 "lockExpiresAt" = ?,
                 "resultEnvelopeJson" = json_set(
                     "resultEnvelopeJson",
                     '$.status', 'failed',
                     '$.output', NULL,
                     '$.error', json_object(
                         'code', ?,
                         'category', 'availability',
                         'message', 'Workflow definition is unavailable after catalog storage removal.',
                         'stepId', NULL,
                         'actionId', NULL
                     ),
                     '$.recovery', NULL,
                     '$.runtimeMetadata.startedAt', COALESCE(
                         json_extract("resultEnvelopeJson", '$.runtimeMetadata.startedAt'),
                         json_extract("resultEnvelopeJson", '$.runtimeMetadata.createdAt')
                     ),
                     '$.runtimeMetadata.finishedAt', ?,
                     '$.runtimeMetadata.durationMs', NULL
                 )
             WHERE "status" IN ('queued', 'running', 'waiting', 'cancelling')`,
            [UPGRADE_ERROR, finishedAt, finishedAt, UPGRADE_ERROR, finishedAt],
        );

        await queryRunner.dropTable('dynamic_workflow_definitions', true);
        await queryRunner.query(`
            CREATE TABLE "dynamic_workflow_definitions" (
                "id" varchar PRIMARY KEY NOT NULL,
                "conversationBindingId" varchar NOT NULL,
                "ownerUserId" varchar NOT NULL,
                "ownerTeamId" varchar,
                "workflowName" varchar NOT NULL,
                "description" text,
                "sourceDigest" varchar NOT NULL,
                "encryptedSource" text NOT NULL,
                "conversationBindingRevision" integer NOT NULL,
                "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
                CONSTRAINT "FK_dynamic_workflow_conversation_binding"
                    FOREIGN KEY ("conversationBindingId")
                    REFERENCES "agent_conversation_bindings" ("id")
                    ON DELETE CASCADE ON UPDATE NO ACTION
            )
        `);
        await queryRunner.query(
            `CREATE UNIQUE INDEX "UQ_dynamic_workflow_binding_definition"
             ON "dynamic_workflow_definitions" ("conversationBindingId", "sourceDigest")`,
        );
        await queryRunner.query(
            `CREATE INDEX "IDX_dynamic_workflow_owner_binding_created"
             ON "dynamic_workflow_definitions"
                ("ownerUserId", "ownerTeamId", "conversationBindingId", "createdAt")`,
        );
        await queryRunner.query(`
            CREATE TRIGGER "TRG_dynamic_workflow_definition_quota"
            BEFORE INSERT ON "dynamic_workflow_definitions"
            WHEN (
                SELECT COUNT(*) FROM "dynamic_workflow_definitions"
                WHERE "conversationBindingId" = NEW."conversationBindingId"
            ) >= 128
            BEGIN SELECT RAISE(ABORT, 'dynamic_workflow_definition_quota_exceeded'); END
        `);

        await dropColumnsIfPresent(queryRunner, 'workflow_session_checkpoints', [
            'catalogSnapshotId',
        ]);
        await queryRunner.query('DROP INDEX IF EXISTS "UQ_workflow_run_relation_step_item"');
        await dropColumnsIfPresent(queryRunner, 'workflow_run_relations', [
            'catalogSnapshotId',
        ]);
        await queryRunner.query(
            `CREATE UNIQUE INDEX "UQ_workflow_run_relation_step_item"
             ON "workflow_run_relations" ("parentWorkflowRunId", "stepId", COALESCE("itemKey", ''))`,
        );
        const workflowRunTriggers = await queryRunner.query(
            `SELECT "name", "sql" FROM "sqlite_master"
             WHERE "type" = 'trigger' AND "sql" LIKE '%workflow_runs%'`,
        ) as Array<{name: string; sql: string}>;
        for (const {name} of workflowRunTriggers) {
            if (!/^[A-Za-z0-9_]+$/u.test(name)) throw new Error('Invalid SQLite trigger name.');
            await queryRunner.query(`DROP TRIGGER IF EXISTS "${name}"`);
        }
        await dropWorkflowRunCatalogForeignKeysAndDefinitionCheck(queryRunner);
        await queryRunner.createCheckConstraint('workflow_runs', new TableCheck({
            name: 'CHK_workflow_runs_definition_source',
            expression: `(
                "workflowSource" = 'catalog'
                AND "workflowConfigId" IS NOT NULL
                AND "dynamicWorkflowDefinitionId" IS NULL
                AND "dynamicWorkflowDefinitionDigest" IS NULL
                AND "dynamicLaunchApprovalAttestationJson" IS NULL
            ) OR (
                "workflowSource" = 'dynamic'
                AND "workflowConfigId" IS NULL
                AND "dynamicWorkflowDefinitionId" IS NOT NULL
                AND "dynamicWorkflowDefinitionDigest" IS NOT NULL
                AND "dynamicLaunchApprovalAttestationJson" IS NOT NULL
                AND json_valid("dynamicLaunchApprovalAttestationJson")
                AND json_type("dynamicLaunchApprovalAttestationJson") = 'object'
            )`,
        }));
        for (const trigger of workflowRunTriggers) {
            if (trigger.name.startsWith('TRG_workflow_run_relation_')) continue;
            await queryRunner.query(trigger.sql);
        }
        for (const sql of LIVE_RELATION_TRIGGERS) await queryRunner.query(sql);

        for (const table of [
            'workflow_configs',
            'workflow_catalog_contracts',
            'workflow_catalog_package_modules',
            'workflow_catalog_packages',
            'workflow_catalog_snapshots',
        ]) {
            if (await queryRunner.hasTable(table)) await queryRunner.dropTable(table, true);
        }
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('Workflow catalog snapshot removal cannot be reverted.'),
        );
    }
}

async function dropWorkflowRunCatalogForeignKeysAndDefinitionCheck(
    queryRunner: QueryRunner,
): Promise<void> {
    const metadata = await queryRunner.getTable('workflow_runs');
    if (metadata === undefined) return;
    const foreignKeys = metadata.foreignKeys.filter((foreignKey) =>
        foreignKey.columnNames.some((column) =>
            column === 'workflowConfigId' || column === 'catalogSnapshotId'
        )
    );
    if (foreignKeys.length > 0) await queryRunner.dropForeignKeys('workflow_runs', foreignKeys);
    const checks = metadata.checks.filter((check) =>
        check.expression?.includes('"workflowConfigId"') === true
        || check.expression?.includes('"dynamicWorkflowDefinitionDigest"') === true
    );
    for (const check of checks) await queryRunner.dropCheckConstraint('workflow_runs', check);
}

const LIVE_RELATION_TRIGGERS = [
    `CREATE TRIGGER "TRG_workflow_run_relation_fence_insert"
     BEFORE INSERT ON "workflow_run_relations"
     WHEN NOT EXISTS (
         SELECT 1 FROM "workflow_runs" AS "parent"
         INNER JOIN "workflow_runs" AS "child" ON "child"."id" = NEW."childWorkflowRunId"
         WHERE "parent"."id" = NEW."parentWorkflowRunId" AND NEW."status" = 'active'
           AND "parent"."workflowSource" = "child"."workflowSource"
           AND ("parent"."workflowSource" <> 'dynamic'
                OR "parent"."dynamicWorkflowDefinitionId" = "child"."dynamicWorkflowDefinitionId")
           AND "parent"."status" IN ('running', 'waiting')
           AND "child"."status" IN ('queued', 'running', 'waiting')
           AND "parent"."cancellationRequestedAt" IS NULL
           AND "child"."cancellationRequestedAt" IS NULL
           AND "parent"."executionEpoch" = NEW."parentExecutionEpoch"
           AND "child"."executionEpoch" = NEW."childExecutionEpoch"
           AND length("parent"."leaseToken") > 0
           AND datetime("parent"."lockExpiresAt") > datetime('now')
           AND "parent"."scope" = "child"."scope"
           AND "parent"."ownerUserId" IS "child"."ownerUserId"
           AND "parent"."direction" IS "child"."direction"
           AND "parent"."createdByUserId" = "child"."createdByUserId"
     )
     BEGIN SELECT RAISE(ABORT, 'workflow run relation lost its creation execution fence'); END`,
    `CREATE TRIGGER "TRG_workflow_run_relation_immutable_update"
     BEFORE UPDATE ON "workflow_run_relations"
     WHEN NEW."parentWorkflowRunId" IS NOT OLD."parentWorkflowRunId"
       OR NEW."childWorkflowRunId" IS NOT OLD."childWorkflowRunId"
       OR NEW."stepId" IS NOT OLD."stepId" OR NEW."itemKey" IS NOT OLD."itemKey"
       OR NEW."parentExecutionEpoch" IS NOT OLD."parentExecutionEpoch"
     BEGIN SELECT RAISE(ABORT, 'workflow run relation identity is immutable'); END`,
    `CREATE TRIGGER "TRG_workflow_run_relation_epoch_update"
     BEFORE UPDATE OF "childExecutionEpoch" ON "workflow_run_relations"
     WHEN NEW."childExecutionEpoch" <> OLD."childExecutionEpoch"
       AND NOT (
         NEW."childExecutionEpoch" = OLD."childExecutionEpoch" + 1
         AND NEW."status" = OLD."status" AND OLD."status" IN ('active', 'cancelling')
         AND EXISTS (
           SELECT 1 FROM "workflow_runs" AS "child"
           WHERE "child"."id" = NEW."childWorkflowRunId"
             AND "child"."executionEpoch" = NEW."childExecutionEpoch"
             AND length("child"."leaseToken") > 0
             AND datetime("child"."lockExpiresAt") > datetime('now')
             AND ((NEW."status" = 'active' AND "child"."status" = 'running'
                    AND "child"."cancellationRequestedAt" IS NULL)
                  OR (NEW."status" = 'cancelling' AND "child"."status" = 'cancelling'
                    AND "child"."cancellationRequestedAt" IS NOT NULL))
         )
       )
     BEGIN SELECT RAISE(ABORT, 'workflow run relation lost its child execution fence'); END`,
    `CREATE TRIGGER "TRG_workflow_run_relation_terminal_update"
     BEFORE UPDATE OF "status", "terminalStatus", "terminalCompletionSequence", "terminalResultDigest", "terminalAt"
     ON "workflow_run_relations"
     WHEN NEW."status" IN ('completed', 'failed', 'cancelled', 'recovery_required')
       AND NOT (
         OLD."status" IN ('active', 'cancelling') AND NEW."terminalStatus" = NEW."status"
         AND EXISTS (
           SELECT 1 FROM "workflow_runs" AS "child"
           WHERE "child"."id" = NEW."childWorkflowRunId"
             AND "child"."status" = NEW."status"
             AND "child"."executionEpoch" = NEW."childExecutionEpoch"
             AND "child"."completionSequence" = NEW."terminalCompletionSequence"
             AND "child"."resultEnvelopeJson" IS NOT NULL
             AND "child"."finishedAt" = NEW."terminalAt"
         )
       )
     BEGIN SELECT RAISE(ABORT, 'workflow run relation terminal attestation does not match child run'); END`,
] as const;

async function dropColumnsIfPresent(
    queryRunner: QueryRunner,
    table: string,
    columns: readonly string[],
): Promise<void> {
    const existing: string[] = [];
    for (const column of columns) {
        if (await queryRunner.hasColumn(table, column)) existing.push(column);
    }
    if (existing.length === 0) return;
    const metadata = await queryRunner.getTable(table);
    if (metadata !== undefined) {
        const foreignKeys = metadata.foreignKeys.filter((foreignKey) =>
            foreignKey.columnNames.some((column) => existing.includes(column))
        );
        if (foreignKeys.length > 0) await queryRunner.dropForeignKeys(table, foreignKeys);
        const indices = metadata.indices.filter((index) =>
            index.columnNames.some((column) => existing.includes(column))
        );
        if (indices.length > 0) await queryRunner.dropIndices(table, indices);
        const checks = metadata.checks.filter((check) =>
            existing.some((column) => check.expression?.includes(`"${column}"`) === true)
        );
        for (const check of checks) await queryRunner.dropCheckConstraint(table, check);
    }
    await queryRunner.dropColumns(table, existing);
}
