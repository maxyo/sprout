import type {MigrationInterface, QueryRunner} from 'typeorm';

/**
 * Adds the durable execution stage to the conversation turn queue.
 *
 * The table is rebuilt rather than altered because two of the invariants are table-level CHECKs
 * spanning several columns, and SQLite can only attach a CHECK to a column it is added with. A
 * rebuild keeps a migrated database byte-identical to a freshly created one, which is what makes
 * the schema tests meaningful for both.
 */
export class AddConversationTurnExecutionStage1786473000000 implements MigrationInterface {
    name = 'AddConversationTurnExecutionStage1786473000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('conversation_turn_queue')) return;
        if (await queryRunner.hasColumn('conversation_turn_queue', 'stage')) return;

        const hasExecutionColumns = await queryRunner
            .hasColumn('conversation_turn_queue', 'executionJson');
        const executionSelect = hasExecutionColumns
            ? '"executionJson", "executedAt"'
            : 'NULL, NULL';

        await queryRunner.query(`
            CREATE TABLE "conversation_turn_queue_new" (
                "sequence" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
                "id" varchar NOT NULL,
                "idempotencyKey" varchar NOT NULL,
                "conversationKey" varchar NOT NULL,
                "kind" varchar NOT NULL,
                "channel" varchar NOT NULL,
                "channelId" varchar NOT NULL,
                "threadId" varchar,
                "externalUserId" varchar NOT NULL,
                "userId" varchar NOT NULL,
                "tenantId" varchar,
                "isDirectMessage" boolean NOT NULL,
                "payloadJson" text NOT NULL,
                "status" varchar NOT NULL,
                "stage" varchar NOT NULL DEFAULT ('queued'),
                "attempts" integer NOT NULL DEFAULT (0),
                "leaseEpoch" integer NOT NULL DEFAULT (0),
                "batchId" varchar,
                "leaseOwnerId" varchar,
                "leaseToken" varchar,
                "leaseExpiresAt" datetime,
                "agentRunId" integer,
                "executionJson" text,
                "executedAt" datetime,
                "resultJson" text,
                "errorCode" varchar,
                "errorMessage" text,
                "startedAt" datetime,
                "finishedAt" datetime,
                "expiresAt" datetime NOT NULL,
                "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
                "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
                CHECK ("kind" IN ('user_messages', 'workflow_completion')),
                CHECK ("status" IN ('pending', 'processing', 'completed', 'failed')),
                CHECK ("channel" IN ('slack', 'telegram')),
                CHECK ("stage" IN ('queued', 'executing', 'executed', 'delivering')),
                CHECK ("attempts" >= 0),
                CHECK ("leaseEpoch" >= 0),
                CHECK (length("payloadJson") > 0),
                CHECK ((("status" = 'processing' AND "leaseOwnerId" IS NOT NULL
                    AND "leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL
                    AND "batchId" IS NOT NULL)
                    OR ("status" <> 'processing' AND "leaseOwnerId" IS NULL
                    AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL))),
                CHECK ((("status" IN ('completed', 'failed') AND "finishedAt" IS NOT NULL)
                    OR ("status" IN ('pending', 'processing') AND "finishedAt" IS NULL))),
                CHECK ("resultJson" IS NULL OR "status" = 'completed'),
                CHECK (("executedAt" IS NULL AND "executionJson" IS NULL)
                    OR ("executedAt" IS NOT NULL AND "executionJson" IS NOT NULL))
            )
        `);
        await queryRunner.query(`
            INSERT INTO "conversation_turn_queue_new" (
                "sequence", "id", "idempotencyKey", "conversationKey", "kind", "channel",
                "channelId", "threadId", "externalUserId", "userId", "tenantId", "isDirectMessage",
                "payloadJson", "status", "stage", "attempts", "leaseEpoch", "batchId",
                "leaseOwnerId", "leaseToken", "leaseExpiresAt", "agentRunId", "executionJson",
                "executedAt", "resultJson", "errorCode", "errorMessage", "startedAt",
                "finishedAt", "expiresAt", "createdAt", "updatedAt"
            )
            SELECT
                "sequence", "id", "idempotencyKey", "conversationKey", "kind", "channel",
                "channelId", "threadId", "externalUserId", "userId", "tenantId", "isDirectMessage",
                "payloadJson", "status", 'queued', "attempts", "leaseEpoch", "batchId",
                "leaseOwnerId", "leaseToken", "leaseExpiresAt", "agentRunId", ${executionSelect},
                "resultJson", "errorCode", "errorMessage", "startedAt",
                "finishedAt", "expiresAt", "createdAt", "updatedAt"
            FROM "conversation_turn_queue"
        `);
        await queryRunner.query(`DROP TABLE "conversation_turn_queue"`);
        await queryRunner.query(`
            ALTER TABLE "conversation_turn_queue_new" RENAME TO "conversation_turn_queue"
        `);
        await queryRunner.query(`
            CREATE UNIQUE INDEX "UQ_conversation_turn_queue_id"
                ON "conversation_turn_queue" ("id")
        `);
        await queryRunner.query(`
            CREATE UNIQUE INDEX "UQ_conversation_turn_queue_idempotency_key"
                ON "conversation_turn_queue" ("idempotencyKey")
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_conversation_turn_queue_conversation"
                ON "conversation_turn_queue" ("conversationKey", "status", "sequence")
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_conversation_turn_queue_status"
                ON "conversation_turn_queue" ("status", "sequence")
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_conversation_turn_queue_lease"
                ON "conversation_turn_queue" ("status", "leaseExpiresAt")
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_conversation_turn_queue_batch"
                ON "conversation_turn_queue" ("batchId")
        `);
        await queryRunner.query(`
            CREATE INDEX "IDX_conversation_turn_queue_expires"
                ON "conversation_turn_queue" ("expiresAt")
        `);
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('The conversation turn execution stage migration cannot be reverted.'),
        );
    }
}
