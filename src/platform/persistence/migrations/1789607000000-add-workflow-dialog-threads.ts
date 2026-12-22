import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddWorkflowDialogThreads1789607000000 implements MigrationInterface {
    name = 'AddWorkflowDialogThreads1789607000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            ALTER TABLE "workflow_question_sets"
            ADD COLUMN "mode" varchar NOT NULL DEFAULT ('form') CHECK ("mode" IN ('form', 'reply'))
        `);
        await queryRunner.query(`
            ALTER TABLE "workflow_question_sets"
            ADD COLUMN "threadBindingId" varchar NULL
        `);
        await queryRunner.query(`
            CREATE TABLE "workflow_thread_bindings" (
                "id" varchar PRIMARY KEY NOT NULL,
                "rootWorkflowRunId" varchar NOT NULL,
                "ownerWorkflowRunId" varchar NOT NULL,
                "ownerStepId" varchar NOT NULL,
                "channel" varchar NOT NULL,
                "channelId" varchar NOT NULL,
                "threadId" varchar NOT NULL,
                "respondersJson" text NOT NULL,
                "status" varchar NOT NULL,
                "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
                "closedAt" datetime,
                CONSTRAINT "CHK_workflow_thread_binding_lifecycle" CHECK (
                    ("status" = 'active' AND "closedAt" IS NULL)
                    OR ("status" = 'closed' AND "closedAt" IS NOT NULL)
                ),
                CONSTRAINT "CHK_workflow_thread_binding_channel" CHECK ("channel" IN ('slack', 'telegram')),
                FOREIGN KEY ("rootWorkflowRunId") REFERENCES "workflow_runs" ("id")
                    ON DELETE CASCADE ON UPDATE NO ACTION
            )
        `);
        await queryRunner.query(`
            CREATE UNIQUE INDEX "UQ_workflow_thread_binding_active"
            ON "workflow_thread_bindings" ("channel", "channelId", "threadId") WHERE "status" = 'active'
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_workflow_thread_binding_root"
            ON "workflow_thread_bindings" ("rootWorkflowRunId", "status")
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_workflow_thread_binding_owner"
            ON "workflow_thread_bindings" ("ownerWorkflowRunId", "ownerStepId", "status")
        `);
        await queryRunner.query(`
            CREATE TABLE "workflow_thread_inbox" (
                "id" varchar PRIMARY KEY NOT NULL,
                "bindingId" varchar NOT NULL,
                "channel" varchar NOT NULL,
                "channelId" varchar NOT NULL,
                "externalMessageId" varchar NOT NULL,
                "sequence" integer NOT NULL,
                "actorUserId" varchar NOT NULL,
                "text" text NOT NULL,
                "status" varchar NOT NULL,
                "questionSetId" varchar,
                "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
                "consumedAt" datetime,
                CONSTRAINT "CHK_workflow_thread_inbox_status"
                    CHECK ("status" IN ('pending', 'consumed', 'discarded')),
                CONSTRAINT "CHK_workflow_thread_inbox_consumption" CHECK (
                    ("status" = 'pending' AND "consumedAt" IS NULL AND "questionSetId" IS NULL)
                    OR ("status" = 'consumed' AND "consumedAt" IS NOT NULL AND "questionSetId" IS NOT NULL)
                    OR ("status" = 'discarded' AND "consumedAt" IS NOT NULL)
                ),
                FOREIGN KEY ("bindingId") REFERENCES "workflow_thread_bindings" ("id")
                    ON DELETE CASCADE ON UPDATE NO ACTION
            )
        `);
        await queryRunner.query(`
            CREATE UNIQUE INDEX "UQ_workflow_thread_inbox_message"
            ON "workflow_thread_inbox" ("channel", "channelId", "externalMessageId")
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_workflow_thread_inbox_pending"
            ON "workflow_thread_inbox" ("bindingId", "status", "sequence")
        `);
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('DROP INDEX "IDX_workflow_thread_inbox_pending"');
        await queryRunner.query('DROP INDEX "UQ_workflow_thread_inbox_message"');
        await queryRunner.query('DROP TABLE "workflow_thread_inbox"');
        await queryRunner.query('DROP INDEX "IDX_workflow_thread_binding_owner"');
        await queryRunner.query('DROP INDEX "IDX_workflow_thread_binding_root"');
        await queryRunner.query('DROP INDEX "UQ_workflow_thread_binding_active"');
        await queryRunner.query('DROP TABLE "workflow_thread_bindings"');
        await queryRunner.query('ALTER TABLE "workflow_question_sets" DROP COLUMN "threadBindingId"');
        await queryRunner.query('ALTER TABLE "workflow_question_sets" DROP COLUMN "mode"');
    }
}
