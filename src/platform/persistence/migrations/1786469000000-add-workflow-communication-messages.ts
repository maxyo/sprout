import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddWorkflowCommunicationMessages1786469000000 implements MigrationInterface {
    name = 'AddWorkflowCommunicationMessages1786469000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS "workflow_communication_messages" (
                "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
                "workflowRunId" varchar NOT NULL,
                "workflowName" varchar NOT NULL,
                "room" varchar NOT NULL,
                "senderAgent" varchar NOT NULL,
                "senderStepId" varchar NOT NULL,
                "body" text NOT NULL,
                "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
                CHECK (length("room") BETWEEN 1 AND 256),
                CHECK (length("senderAgent") BETWEEN 1 AND 256),
                CHECK (length("body") BETWEEN 1 AND 8000)
            )
        `);
        await queryRunner.query(
            'CREATE INDEX IF NOT EXISTS "IDX_workflow_communication_messages_room_order" '
            + 'ON "workflow_communication_messages" ("workflowRunId", "room", "id")',
        );
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('The workflow communication messages migration cannot be reverted.'),
        );
    }
}
