import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddAgentRunCompletionOutbox1786481000000 implements MigrationInterface {
    name = 'AddAgentRunCompletionOutbox1786481000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE "agent_run_completion_outbox" (
                "runId" integer PRIMARY KEY NOT NULL,
                "payloadJson" text NOT NULL,
                "attempts" integer NOT NULL DEFAULT (0),
                "availableAt" datetime NOT NULL,
                "lastError" text,
                "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
                "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
                CONSTRAINT "FK_agent_run_completion_outbox_run"
                    FOREIGN KEY ("runId") REFERENCES "runs" ("id")
                    ON DELETE CASCADE ON UPDATE NO ACTION,
                CONSTRAINT "CHK_agent_run_completion_outbox_attempts"
                    CHECK ("attempts" >= 0),
                CONSTRAINT "CHK_agent_run_completion_outbox_payload"
                    CHECK (json_valid("payloadJson"))
            )
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_agent_run_completion_outbox_pending"
            ON "agent_run_completion_outbox" ("availableAt", "createdAt")
        `);
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('DROP INDEX "IDX_agent_run_completion_outbox_pending"');
        await queryRunner.query('DROP TABLE "agent_run_completion_outbox"');
    }
}
