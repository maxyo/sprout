import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddConversationTurnQueue1786472000000 implements MigrationInterface {
    name = 'AddConversationTurnQueue1786472000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('conversation_turn_queue')) return;
        await queryRunner.query(`
            CREATE TABLE "conversation_turn_queue" (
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
                "attempts" integer NOT NULL DEFAULT (0),
                "leaseEpoch" integer NOT NULL DEFAULT (0),
                "batchId" varchar,
                "leaseOwnerId" varchar,
                "leaseToken" varchar,
                "leaseExpiresAt" datetime,
                "agentRunId" integer,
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
                CHECK ("resultJson" IS NULL OR "status" = 'completed')
            )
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
        return Promise.reject(new Error('The conversation turn queue migration cannot be reverted.'));
    }
}
