import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddWorkflowRunFeedback1786470000000 implements MigrationInterface {
    name = 'AddWorkflowRunFeedback1786470000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS "workflow_run_feedback" (
                "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
                "workflowRunId" varchar NOT NULL,
                "actorUserId" varchar NOT NULL,
                "rating" varchar NOT NULL,
                "source" varchar NOT NULL DEFAULT ('slack'),
                "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
                "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
                CONSTRAINT "CHK_workflow_run_feedback_rating"
                    CHECK ("rating" IN ('positive', 'negative')),
                CONSTRAINT "CHK_workflow_run_feedback_source"
                    CHECK ("source" = 'slack'),
                CONSTRAINT "FK_workflow_run_feedback_run"
                    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id")
                    ON DELETE CASCADE,
                CONSTRAINT "FK_workflow_run_feedback_actor"
                    FOREIGN KEY ("actorUserId") REFERENCES "users" ("userId")
                    ON DELETE CASCADE
            )
        `);
        await queryRunner.query(
            'CREATE UNIQUE INDEX IF NOT EXISTS "UQ_workflow_run_feedback_run_actor" '
            + 'ON "workflow_run_feedback" ("workflowRunId", "actorUserId")',
        );
    }

    down(): Promise<void> {
        return Promise.reject(new Error('The workflow run feedback migration cannot be reverted.'));
    }
}
