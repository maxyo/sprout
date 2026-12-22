import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddLlmRawTraceEvents1786467000000 implements MigrationInterface {
    name = 'AddLlmRawTraceEvents1786467000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS "llm_raw_trace_events" (
                "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
                "runId" integer,
                "workflowRunId" varchar,
                "exchangeId" varchar,
                "kind" varchar NOT NULL,
                "sessionId" varchar,
                "provider" varchar,
                "model" varchar,
                "runtime" varchar,
                "payloadJson" text NOT NULL,
                "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
                CONSTRAINT "CHK_llm_raw_trace_events_kind"
                    CHECK ("kind" IN (
                        'run_context', 'provider_request', 'provider_response',
                        'provider_error', 'tool_request', 'tool_response', 'tool_error'
                    )),
                CONSTRAINT "CHK_llm_raw_trace_events_runtime"
                    CHECK ("runtime" IS NULL OR "runtime" IN ('api', 'cli')),
                CONSTRAINT "CHK_llm_raw_trace_events_owner"
                    CHECK ("runId" IS NOT NULL OR "workflowRunId" IS NOT NULL),
                CONSTRAINT "CHK_llm_raw_trace_events_exchange"
                    CHECK ("kind" = 'run_context' OR "exchangeId" IS NOT NULL),
                CONSTRAINT "CHK_llm_raw_trace_events_encrypted_payload"
                    CHECK (json_valid("payloadJson"))
            )
        `);
        await queryRunner.query(
            'CREATE INDEX IF NOT EXISTS "IDX_llm_raw_trace_events_run_order" '
            + 'ON "llm_raw_trace_events" ("runId", "id")',
        );
        await queryRunner.query(
            'CREATE INDEX IF NOT EXISTS "IDX_llm_raw_trace_events_workflow_run_order" '
            + 'ON "llm_raw_trace_events" ("workflowRunId", "id")',
        );
        await queryRunner.query(
            'CREATE INDEX IF NOT EXISTS "IDX_llm_raw_trace_events_exchange_order" '
            + 'ON "llm_raw_trace_events" ("exchangeId", "id")',
        );
        await queryRunner.query(
            'CREATE INDEX IF NOT EXISTS "IDX_llm_raw_trace_events_created_order" '
            + 'ON "llm_raw_trace_events" ("createdAt", "id")',
        );
    }

    down(): Promise<void> {
        return Promise.reject(new Error('The LLM raw trace events migration cannot be reverted.'));
    }
}
