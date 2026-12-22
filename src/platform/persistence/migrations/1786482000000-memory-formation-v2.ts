import type {MigrationInterface, QueryRunner} from 'typeorm';

export class MemoryFormationV21786482000000 implements MigrationInterface {
    name = 'MemoryFormationV21786482000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('memory_formation_jobs')) return;
        if (await queryRunner.hasColumn('memory_formation_jobs', 'sourceMaterialJson')) {
            return;
        }
        await queryRunner.query(`
            CREATE TABLE "temporary_memory_formation_jobs_v2" (
                "id" varchar PRIMARY KEY NOT NULL,
                "jobKind" varchar NOT NULL,
                "observationKey" varchar NOT NULL,
                "curatorVersion" varchar NOT NULL,
                "extractionModel" varchar NOT NULL,
                "reconcileModel" varchar NOT NULL,
                "sourceRunId" integer NOT NULL,
                "sourceAgentName" varchar NOT NULL,
                "teamId" varchar NOT NULL,
                "sourceWorkflowRunId" varchar,
                "sourceWorkflowNodeId" varchar,
                "sourceWorkflowStepAttemptId" integer,
                "sourceMaterialJson" text,
                "evidenceRegistryJson" text,
                "sourceProvider" varchar NOT NULL,
                "sourceModel" varchar NOT NULL,
                "sourceReasoningEffort" varchar,
                "sourceLlmParametersJson" text,
                "requestingUserId" varchar NOT NULL,
                "credentialOwnerUserId" varchar NOT NULL,
                "credentialSource" varchar NOT NULL,
                "memoryDefinitionDigest" varchar NOT NULL,
                "status" varchar NOT NULL,
                "availableAt" datetime NOT NULL,
                "attempts" integer NOT NULL DEFAULT (0),
                "leaseEpoch" integer NOT NULL DEFAULT (0),
                "leaseOwnerId" varchar,
                "leaseToken" varchar,
                "leaseExpiresAt" datetime,
                "candidatesJson" text,
                "decisionsJson" text,
                "publishedEntryCount" integer,
                "publicationPlanJson" text,
                "publicationReceiptJson" text,
                "errorCode" varchar,
                "errorMessage" text,
                "errorAt" datetime,
                "startedAt" datetime,
                "finishedAt" datetime,
                "expiresAt" datetime NOT NULL,
                "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
                "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
                CONSTRAINT "FK_memory_formation_jobs_source_run"
                    FOREIGN KEY ("sourceRunId") REFERENCES "runs" ("id")
                    ON DELETE CASCADE ON UPDATE NO ACTION,
                CONSTRAINT "CHK_memory_formation_jobs_source_run" CHECK ("sourceRunId" > 0),
                CONSTRAINT "CHK_memory_formation_jobs_kind"
                    CHECK ("jobKind" IN ('turn', 'consolidation')),
                CONSTRAINT "CHK_memory_formation_jobs_provider"
                    CHECK ("sourceProvider" IN ('openai', 'anthropic')),
                CONSTRAINT "CHK_memory_formation_jobs_credential_source"
                    CHECK ("credentialSource" IN ('personal', 'team')),
                CONSTRAINT "CHK_memory_formation_jobs_status"
                    CHECK ("status" IN ('queued', 'deferred', 'running', 'completed', 'failed')),
                CONSTRAINT "CHK_memory_formation_jobs_attempts" CHECK ("attempts" BETWEEN 0 AND 5),
                CONSTRAINT "CHK_memory_formation_jobs_lease_epoch" CHECK ("leaseEpoch" >= 0),
                CONSTRAINT "CHK_memory_formation_jobs_llm_parameters_json"
                    CHECK ("sourceLlmParametersJson" IS NULL OR json_valid("sourceLlmParametersJson")),
                CONSTRAINT "CHK_memory_formation_jobs_evidence_registry_json"
                    CHECK ("evidenceRegistryJson" IS NULL OR json_valid("evidenceRegistryJson")),
                CONSTRAINT "CHK_memory_formation_jobs_evidence_registry_present"
                    CHECK ("evidenceRegistryJson" IS NOT NULL),
                CONSTRAINT "CHK_memory_formation_jobs_source_material_present"
                    CHECK ("status" IN ('completed', 'failed') OR "sourceMaterialJson" IS NOT NULL),
                CONSTRAINT "CHK_memory_formation_jobs_candidates_json"
                    CHECK ("candidatesJson" IS NULL OR json_valid("candidatesJson")),
                CONSTRAINT "CHK_memory_formation_jobs_decisions_json"
                    CHECK ("decisionsJson" IS NULL OR json_valid("decisionsJson")),
                CONSTRAINT "CHK_memory_formation_jobs_published_entries"
                    CHECK ("publishedEntryCount" IS NULL OR "publishedEntryCount" >= 0),
                CONSTRAINT "CHK_memory_formation_jobs_publication_plan_json"
                    CHECK ("publicationPlanJson" IS NULL OR json_valid("publicationPlanJson")),
                CONSTRAINT "CHK_memory_formation_jobs_publication_receipt_json"
                    CHECK ("publicationReceiptJson" IS NULL OR json_valid("publicationReceiptJson")),
                CONSTRAINT "CHK_memory_formation_jobs_publication_receipt_plan"
                    CHECK ("publicationReceiptJson" IS NULL OR "publicationPlanJson" IS NOT NULL),
                CONSTRAINT "CHK_memory_formation_jobs_completed_publication" CHECK (
                    "status" <> 'completed' OR "publicationPlanJson" IS NULL
                    OR ("publicationReceiptJson" IS NOT NULL
                        AND "decisionsJson" IS NOT NULL AND "publishedEntryCount" IS NOT NULL)
                ),
                CONSTRAINT "CHK_memory_formation_jobs_running_lease" CHECK (
                    ("status" = 'running' AND "leaseOwnerId" IS NOT NULL
                        AND "leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL)
                    OR ("status" <> 'running' AND "leaseOwnerId" IS NULL
                        AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL)
                ),
                CONSTRAINT "CHK_memory_formation_jobs_completed_candidates" CHECK (
                    ("status" = 'completed' AND "candidatesJson" IS NOT NULL AND "finishedAt" IS NOT NULL)
                    OR ("status" <> 'completed' AND "candidatesJson" IS NULL
                        AND "decisionsJson" IS NULL AND "publishedEntryCount" IS NULL)
                ),
                CONSTRAINT "CHK_memory_formation_jobs_terminal_finished" CHECK (
                    ("status" IN ('completed', 'failed') AND "finishedAt" IS NOT NULL)
                    OR ("status" IN ('queued', 'deferred', 'running') AND "finishedAt" IS NULL)
                )
            )
        `);
        await queryRunner.query(`
            INSERT INTO "temporary_memory_formation_jobs_v2" (
                "id", "jobKind", "observationKey", "curatorVersion", "extractionModel",
                "reconcileModel", "sourceRunId", "sourceAgentName", "teamId",
                "sourceWorkflowRunId", "sourceWorkflowNodeId", "sourceWorkflowStepAttemptId",
                "sourceMaterialJson", "evidenceRegistryJson",
                "sourceProvider", "sourceModel", "sourceReasoningEffort", "sourceLlmParametersJson",
                "requestingUserId", "credentialOwnerUserId", "credentialSource",
                "memoryDefinitionDigest", "status", "availableAt", "attempts", "leaseEpoch",
                "leaseOwnerId", "leaseToken", "leaseExpiresAt", "candidatesJson", "decisionsJson",
                "publishedEntryCount", "publicationPlanJson", "publicationReceiptJson",
                "errorCode", "errorMessage", "errorAt", "startedAt", "finishedAt", "expiresAt",
                "createdAt", "updatedAt"
            )
            SELECT
                "id", 'turn', "observationKey", "curatorVersion", "sourceModel",
                "reconcileModel", "sourceRunId", "sourceAgentName", "teamId",
                NULL, NULL, NULL, NULL, "evidenceRegistryJson",
                "sourceProvider", "sourceModel", "sourceReasoningEffort", "sourceLlmParametersJson",
                "requestingUserId", "credentialOwnerUserId", "credentialSource",
                "memoryDefinitionDigest",
                CASE WHEN "status" IN ('queued', 'running') THEN 'failed' ELSE "status" END,
                "availableAt", "attempts", "leaseEpoch", NULL, NULL, NULL,
                "candidatesJson", "decisionsJson", "publishedEntryCount",
                "publicationPlanJson", "publicationReceiptJson",
                CASE WHEN "status" IN ('queued', 'running')
                    THEN 'memory_formation_v2_material_unavailable' ELSE "errorCode" END,
                CASE WHEN "status" IN ('queued', 'running')
                    THEN 'Formation job predates role-preserving source material.'
                    ELSE "errorMessage" END,
                CASE WHEN "status" IN ('queued', 'running') THEN datetime('now') ELSE "errorAt" END,
                "startedAt",
                CASE WHEN "status" IN ('queued', 'running') THEN datetime('now') ELSE "finishedAt" END,
                CASE WHEN "status" IN ('queued', 'running') THEN datetime('now', '+7 days') ELSE "expiresAt" END,
                "createdAt", "updatedAt"
            FROM "memory_formation_jobs"
        `);
        await queryRunner.query('DROP TABLE "memory_formation_jobs"');
        await queryRunner.query(
            'ALTER TABLE "temporary_memory_formation_jobs_v2" RENAME TO "memory_formation_jobs"',
        );
        await queryRunner.query(`CREATE UNIQUE INDEX "UQ_memory_formation_jobs_observation_curator"
            ON "memory_formation_jobs" ("observationKey", "curatorVersion")`);
        await queryRunner.query(`CREATE INDEX "IDX_memory_formation_jobs_claim"
            ON "memory_formation_jobs" ("status", "availableAt", "leaseExpiresAt")`);
        await queryRunner.query(`CREATE INDEX "IDX_memory_formation_jobs_expires"
            ON "memory_formation_jobs" ("expiresAt")`);
        await queryRunner.query(`CREATE INDEX "IDX_memory_formation_jobs_admission_user"
            ON "memory_formation_jobs" ("requestingUserId", "createdAt")`);
        await queryRunner.query(`CREATE INDEX "IDX_memory_formation_jobs_admission_team"
            ON "memory_formation_jobs" ("teamId", "createdAt")`);
        await queryRunner.query(`CREATE INDEX "IDX_memory_formation_jobs_workflow_attempt"
            ON "memory_formation_jobs"
            ("sourceWorkflowRunId", "sourceWorkflowNodeId", "sourceWorkflowStepAttemptId")`);
    }

    down(): Promise<void> {
        return Promise.reject(new Error('MemoryFormationV21786482000000 is irreversible.'));
    }
}
