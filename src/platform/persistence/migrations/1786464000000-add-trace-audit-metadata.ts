import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddTraceAuditMetadata1786464000000 implements MigrationInterface {
    name = 'AddTraceAuditMetadata1786464000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await addColumnIfMissing(queryRunner, 'runs', 'errorCode', 'varchar');
        await addColumnIfMissing(queryRunner, 'runs', 'errorMessage', 'text');
        await addColumnIfMissing(queryRunner, 'runs', 'errorAt', 'datetime');
        await addColumnIfMissing(queryRunner, 'tool_call_logs', 'errorCode', 'varchar');
        await addColumnIfMissing(queryRunner, 'tool_call_logs', 'errorMessage', 'text');
        await addColumnIfMissing(queryRunner, 'tool_call_logs', 'errorAt', 'datetime');
        await addColumnIfMissing(
            queryRunner,
            'workflow_runs',
            'workflowDisplayName',
            'varchar',
        );
        await addColumnIfMissing(
            queryRunner,
            'workflow_runs',
            'workflowDescription',
            'text',
        );

        await queryRunner.query(`
            UPDATE "workflow_runs"
            SET
                "workflowDisplayName" = (
                    SELECT "definition"."workflowName"
                    FROM "dynamic_workflow_definitions" AS "definition"
                    WHERE "definition"."id" = "workflow_runs"."dynamicWorkflowDefinitionId"
                      AND "definition"."definitionDigest"
                        = "workflow_runs"."dynamicWorkflowDefinitionDigest"
                ),
                "workflowDescription" = (
                    SELECT "definition"."description"
                    FROM "dynamic_workflow_definitions" AS "definition"
                    WHERE "definition"."id" = "workflow_runs"."dynamicWorkflowDefinitionId"
                      AND "definition"."definitionDigest"
                        = "workflow_runs"."dynamicWorkflowDefinitionDigest"
                )
            WHERE "workflowSource" = 'dynamic'
              AND "workflowDisplayName" IS NULL
              AND EXISTS (
                  SELECT 1
                  FROM "dynamic_workflow_definitions" AS "definition"
                  WHERE "definition"."id" = "workflow_runs"."dynamicWorkflowDefinitionId"
                    AND "definition"."definitionDigest"
                      = "workflow_runs"."dynamicWorkflowDefinitionDigest"
              )
        `);
        await queryRunner.query(`
            UPDATE "workflow_runs"
            SET "workflowDisplayName" = "workflowName"
            WHERE "workflowDisplayName" IS NULL
        `);

        const triggers = await queryRunner.query(
            `SELECT "name" FROM "sqlite_master"
             WHERE "type" = 'trigger'
               AND "name" = 'TRG_workflow_runs_display_metadata_immutable'`,
        ) as Array<{name: string}>;
        if (triggers.length === 0) {
            await queryRunner.query(`
                CREATE TRIGGER "TRG_workflow_runs_display_metadata_immutable"
                BEFORE UPDATE OF "workflowDisplayName", "workflowDescription"
                ON "workflow_runs"
                WHEN NEW."workflowDisplayName" IS NOT OLD."workflowDisplayName"
                    OR NEW."workflowDescription" IS NOT OLD."workflowDescription"
                BEGIN
                    SELECT RAISE(ABORT, 'workflow run display metadata is immutable');
                END
            `);
        }
    }

    down(): Promise<void> {
        return Promise.reject(new Error('The trace audit metadata migration cannot be reverted.'));
    }
}

async function addColumnIfMissing(
    queryRunner: QueryRunner,
    table: 'runs' | 'tool_call_logs' | 'workflow_runs',
    column: string,
    type: 'varchar' | 'text' | 'datetime',
): Promise<void> {
    const columns = await queryRunner.query(
        `PRAGMA table_info("${table}")`,
    ) as Array<{name: string}>;
    if (columns.some((candidate) => candidate.name === column)) return;
    await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "${column}" ${type}`,
    );
}
