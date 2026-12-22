import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddWorkflowStepReportDetails1786465000000 implements MigrationInterface {
    name = 'AddWorkflowStepReportDetails1786465000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await addColumnIfMissing(
            queryRunner,
            'workflow_step_states',
            'inputJson',
            'text',
        );
        await addColumnIfMissing(
            queryRunner,
            'runs',
            'workflowStepAttemptId',
            'integer',
        );

        const indexes = await queryRunner.query(
            `SELECT "name" FROM "sqlite_master"
             WHERE "type" = 'index'
               AND "name" = 'IDX_runs_workflow_step_attempt'`,
        ) as Array<{name: string}>;
        if (indexes.length === 0) {
            await queryRunner.query(`
                CREATE INDEX "IDX_runs_workflow_step_attempt"
                ON "runs" ("workflowStepAttemptId")
            `);
        }
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('The workflow step report details migration cannot be reverted.'),
        );
    }
}

async function addColumnIfMissing(
    queryRunner: QueryRunner,
    table: 'runs' | 'workflow_step_states',
    column: 'inputJson' | 'workflowStepAttemptId',
    type: 'integer' | 'text',
): Promise<void> {
    const columns = await queryRunner.query(
        `PRAGMA table_info("${table}")`,
    ) as Array<{name: string}>;
    if (columns.some((candidate) => candidate.name === column)) return;
    await queryRunner.query(
        `ALTER TABLE "${table}" ADD COLUMN "${column}" ${type}`,
    );
}
