import type {MigrationInterface, QueryRunner} from 'typeorm';
import {DatabaseResetRequiredError} from '../database-reset-required.error';

export class FreshBaseline1786300000000 implements MigrationInterface {
    name = 'FreshBaseline1786300000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        const rows = await queryRunner.query(
            `SELECT "name" FROM "sqlite_master"
             WHERE "type" = 'table' AND "name" NOT IN ('migrations', 'sqlite_sequence')
             ORDER BY "name"`,
        ) as Array<{name: string}>;
        if (rows.length > 0) throw new DatabaseResetRequiredError(rows.map((row) => row.name));
        for (const statement of BASELINE_DDL) await queryRunner.query(statement);
    }

    down(): Promise<void> {
        return Promise.reject(new Error('The fresh-only baseline migration cannot be reverted.'));
    }
}

const BASELINE_DDL = String.raw`
CREATE TABLE "teams" (
    "teamId" varchar PRIMARY KEY NOT NULL,
    "name" varchar NOT NULL,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now'))
);
-- statement
CREATE TABLE "users" (
    "userId" varchar PRIMARY KEY NOT NULL,
    "role" varchar NOT NULL DEFAULT ('user'),
    "name" varchar, "email" varchar, "timezone" varchar, "customPrompt" text, "teamId" varchar NOT NULL,
    "shareLlmSubscription" boolean NOT NULL DEFAULT (0),
    "useTeamLlmQuota" boolean NOT NULL DEFAULT (0),
    "onboardingCompletedAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CHECK ("timezone" IS NULL OR (length("timezone") BETWEEN 1 AND 128 AND "timezone" = trim("timezone"))),
    FOREIGN KEY ("teamId") REFERENCES "teams" ("teamId") ON DELETE RESTRICT
);
-- statement
CREATE INDEX "IDX_users_team" ON "users" ("teamId");
-- statement
CREATE TABLE "user_identities" (
    "channel" varchar NOT NULL, "externalId" varchar NOT NULL, "userId" varchar NOT NULL,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY ("channel", "externalId")
);
-- statement
CREATE INDEX "IDX_user_identities_user" ON "user_identities" ("userId");
-- statement
CREATE TABLE "oauth_credentials" (
    "provider" varchar NOT NULL, "userId" varchar NOT NULL, "accessToken" varchar NOT NULL,
    "refreshToken" varchar, "idToken" varchar, "expiresAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY ("provider", "userId")
);
-- statement
CREATE TABLE "integration_oauth_states" (
    "state" varchar PRIMARY KEY NOT NULL, "userId" varchar NOT NULL, "provider" varchar NOT NULL,
    "signature" varchar NOT NULL, "configJson" text NOT NULL,
    "expiresAt" datetime NOT NULL,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now'))
);
-- statement
CREATE INDEX "IDX_integration_oauth_states_expires" ON "integration_oauth_states" ("expiresAt");
-- statement
CREATE TABLE "integration_connections" (
    "id" varchar PRIMARY KEY NOT NULL, "connectionRef" varchar NOT NULL, "provider" varchar NOT NULL,
    "packageName" varchar NOT NULL, "packageVersion" varchar NOT NULL,
    "credentialSchemaVersion" integer NOT NULL, "configRevision" varchar NOT NULL,
    "ownerKind" varchar NOT NULL, "ownerId" varchar NOT NULL, "normalizedAlias" varchar NOT NULL,
    "state" varchar NOT NULL, "stateChangedAt" datetime NOT NULL,
    "capabilitiesJson" text NOT NULL, "grantsJson" text NOT NULL, "credentialCiphertext" text NOT NULL,
    "configCiphertext" text NOT NULL,
    "idempotencyKey" varchar NOT NULL, "requestFingerprint" varchar NOT NULL,
    "tombstonedAt" datetime, "tombstonedBy" varchar,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CHECK ("ownerKind" IN ('user', 'team')),
    CHECK ("state" IN ('enabled', 'disabled', 'stale', 'unavailable', 'tombstoned')),
    CHECK (("state" = 'tombstoned' AND "tombstonedAt" IS NOT NULL)
        OR ("state" <> 'tombstoned' AND "tombstonedAt" IS NULL))
);
-- statement
CREATE UNIQUE INDEX "UQ_integration_connections_ref" ON "integration_connections" ("connectionRef");
-- statement
CREATE UNIQUE INDEX "UQ_integration_connections_scope_alias"
    ON "integration_connections" ("ownerKind", "ownerId", "provider", "normalizedAlias");
-- statement
CREATE UNIQUE INDEX "UQ_integration_connections_scope_idempotency"
    ON "integration_connections" ("ownerKind", "ownerId", "provider", "idempotencyKey");
-- statement
CREATE INDEX "IDX_integration_connections_active_scope_provider"
    ON "integration_connections" ("ownerKind", "ownerId", "provider", "tombstonedAt");
-- statement
CREATE TABLE "llm_continuations" (
    "id" varchar PRIMARY KEY NOT NULL, "parentId" varchar, "usage" varchar NOT NULL,
    "provider" varchar NOT NULL, "model" varchar NOT NULL, "runtimeMode" varchar NOT NULL,
    "principalUserId" varchar, "credentialOwnerUserId" varchar, "teamId" varchar,
    "credentialFingerprint" varchar NOT NULL,
    "bindingDigest" varchar, "compatibilityDigest" varchar NOT NULL,
    "agentName" varchar NOT NULL, "scopeId" varchar, "credentialSource" varchar,
    "stateKind" varchar NOT NULL,
    "stateJson" text NOT NULL, "stateDigest" varchar NOT NULL,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')), "expiresAt" datetime NOT NULL,
    CHECK ("usage" IN ('interactive', 'workflow', 'formation_seed', 'formation_attempt')),
    CHECK ("provider" IN ('claude', 'codex')),
    CHECK ("credentialSource" IS NULL OR "credentialSource" IN ('personal', 'team')),
    CHECK ("runtimeMode" IN ('api', 'cli')),
    CHECK ("stateKind" IN ('openai_responses_input', 'anthropic_messages', 'executor_state')),
    CHECK ("parentId" IS NULL OR "parentId" <> "id"),
    FOREIGN KEY ("parentId") REFERENCES "llm_continuations" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);
-- statement
CREATE INDEX "IDX_llm_continuations_agent_scope_usage"
    ON "llm_continuations" ("agentName", "scopeId", "provider", "usage");
-- statement
CREATE INDEX "IDX_llm_continuations_authority_lookup"
    ON "llm_continuations" (
        "agentName", "scopeId", "provider", "usage", "principalUserId",
        "credentialOwnerUserId", "teamId", "credentialSource", "createdAt"
    );
-- statement
CREATE INDEX "IDX_llm_continuations_parent" ON "llm_continuations" ("parentId");
-- statement
CREATE INDEX "IDX_llm_continuations_expires" ON "llm_continuations" ("expiresAt");
-- statement
CREATE TABLE "llm_continuation_revocations" (
    "continuationId" varchar PRIMARY KEY NOT NULL,
    "revokedAt" datetime NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY ("continuationId") REFERENCES "llm_continuations" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE INDEX "IDX_llm_continuation_revocations_revoked"
    ON "llm_continuation_revocations" ("revokedAt");
-- statement
CREATE TRIGGER "TRG_llm_continuations_immutable"
BEFORE UPDATE ON "llm_continuations"
BEGIN SELECT RAISE(ABORT, 'llm continuations are immutable'); END;
-- statement
CREATE TABLE "agent_conversation_bindings" (
    "id" varchar PRIMARY KEY NOT NULL,
    "callerAgent" varchar NOT NULL, "principalUserId" varchar NOT NULL,
    "teamKey" varchar NOT NULL, "targetAgent" varchar NOT NULL,
    "headContinuationId" varchar, "revision" integer NOT NULL DEFAULT (0),
    "leaseToken" varchar, "leaseExpiresAt" datetime, "expiresAt" datetime NOT NULL,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_agent_conversation_bindings_revision" CHECK ("revision" >= 0),
    CONSTRAINT "CHK_agent_conversation_bindings_lease" CHECK (
        ("leaseToken" IS NULL AND "leaseExpiresAt" IS NULL)
        OR ("leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL)
    ),
    FOREIGN KEY ("headContinuationId") REFERENCES "llm_continuations" ("id")
        ON DELETE RESTRICT ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_agent_conversation_bindings_scope"
    ON "agent_conversation_bindings" ("callerAgent", "principalUserId", "teamKey", "targetAgent");
-- statement
CREATE INDEX "IDX_agent_conversation_bindings_head"
    ON "agent_conversation_bindings" ("headContinuationId");
-- statement
CREATE INDEX "IDX_agent_conversation_bindings_expires"
    ON "agent_conversation_bindings" ("expiresAt");
-- statement
CREATE TABLE "runs" (
    "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "agent" varchar NOT NULL,
    "provider" varchar, "model" varchar, "reasoningEffort" varchar,
    "llmCredentialOwnerUserId" varchar, "llmCredentialSource" varchar,
    "mode" varchar NOT NULL, "sessionId" varchar, "issueKey" varchar,
    "scopeSource" varchar, "scopeId" varchar, "workflowRunId" varchar,
    "workflowName" varchar, "workflowNodeId" varchar, "executionPhase" varchar NOT NULL DEFAULT ('source'),
    "rootWorkflowName" varchar, "executingWorkflowName" varchar, "status" varchar NOT NULL,
    "parentRunId" integer, "prompt" text, "response" text,
    "inputTokens" integer, "cachedInputTokens" integer, "outputTokens" integer, "totalTokens" integer,
    "cachedInputStatus" varchar, "cachedInputSource" varchar, "tokenUsageRawJson" text,
    "pricingAttributionJson" text, "promptMetadataJson" text,
    "memoryFormationAdmissionStatus" varchar, "memoryFormationAdmissionReason" varchar,
    "memoryFormationAdmissionRecordedAt" datetime, "memoryFormationAdmissionAvailableAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now'))
);
-- statement
CREATE INDEX "IDX_runs_agent" ON "runs" ("agent");
-- statement
CREATE INDEX "IDX_runs_session_id" ON "runs" ("sessionId");
-- statement
CREATE INDEX "IDX_runs_issue_key" ON "runs" ("issueKey");
-- statement
CREATE INDEX "IDX_runs_scope_id" ON "runs" ("scopeId");
-- statement
CREATE INDEX "IDX_runs_scope_source" ON "runs" ("scopeSource");
-- statement
CREATE INDEX "IDX_runs_agent_scope" ON "runs" ("agent", "scopeSource", "scopeId");
-- statement
CREATE INDEX "IDX_runs_workflow_run_id" ON "runs" ("workflowRunId");
-- statement
CREATE INDEX "IDX_runs_workflow_node" ON "runs" ("workflowRunId", "workflowName", "workflowNodeId");
-- statement
CREATE INDEX "IDX_runs_llm_variant" ON "runs" ("provider", "model", "reasoningEffort");
-- statement
CREATE INDEX "IDX_runs_parent_run_id" ON "runs" ("parentRunId");
-- statement
CREATE TABLE "memory_formation_jobs" (
    "id" varchar PRIMARY KEY NOT NULL, "observationKey" varchar NOT NULL,
    "curatorVersion" varchar NOT NULL, "reconcileModel" varchar NOT NULL,
    "sourceRunId" integer NOT NULL,
    "sourceAgentName" varchar NOT NULL, "teamId" varchar NOT NULL,
    "sourceContinuationId" varchar NOT NULL, "sourceContinuationStateDigest" varchar NOT NULL,
    "evidenceRegistryJson" text NOT NULL,
    "sourceProvider" varchar NOT NULL, "sourceModel" varchar NOT NULL,
    "sourceReasoningEffort" varchar, "sourceLlmParametersJson" text,
    "requestingUserId" varchar NOT NULL, "credentialOwnerUserId" varchar NOT NULL,
    "credentialSource" varchar NOT NULL, "memoryDefinitionDigest" varchar NOT NULL,
    "seedContinuationId" varchar NOT NULL, "seedContinuationStateDigest" varchar NOT NULL,
    "attemptContinuationId" varchar, "attemptContinuationStateDigest" varchar,
    "status" varchar NOT NULL, "availableAt" datetime NOT NULL,
    "attempts" integer NOT NULL DEFAULT (0),
    "leaseEpoch" integer NOT NULL DEFAULT (0), "leaseOwnerId" varchar,
    "leaseToken" varchar, "leaseExpiresAt" datetime, "candidatesJson" text,
    "decisionsJson" text, "publishedEntryCount" integer,
    "publicationPlanJson" text, "publicationReceiptJson" text,
    "phaseTelemetryJson" text,
    "errorCode" varchar, "errorMessage" text, "errorAt" datetime,
    "startedAt" datetime, "finishedAt" datetime, "expiresAt" datetime NOT NULL,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CHECK ("sourceRunId" > 0),
    CHECK ("sourceProvider" IN ('openai', 'anthropic')),
    CHECK ("credentialSource" IN ('personal', 'team')),
    CHECK ("status" IN ('queued', 'running', 'completed', 'failed')),
    CHECK ("attempts" BETWEEN 0 AND 5),
    CHECK ("leaseEpoch" >= 0),
    CHECK ("sourceLlmParametersJson" IS NULL OR json_valid("sourceLlmParametersJson")),
    CHECK (json_valid("evidenceRegistryJson")),
    CHECK ("candidatesJson" IS NULL OR json_valid("candidatesJson")),
    CHECK ("decisionsJson" IS NULL OR json_valid("decisionsJson")),
    CHECK ("publishedEntryCount" IS NULL OR "publishedEntryCount" >= 0),
    CHECK ("publicationPlanJson" IS NULL OR json_valid("publicationPlanJson")),
    CHECK ("publicationReceiptJson" IS NULL OR json_valid("publicationReceiptJson")),
    CHECK ("publicationReceiptJson" IS NULL OR "publicationPlanJson" IS NOT NULL),
    CHECK ("phaseTelemetryJson" IS NULL OR CASE WHEN json_valid("phaseTelemetryJson") THEN COALESCE(
        json_extract("phaseTelemetryJson", '$.version') = 1
        AND json_type("phaseTelemetryJson", '$.complete') IN ('true', 'false')
        AND json_type("phaseTelemetryJson", '$.truncated') IN ('true', 'false')
        AND json_type("phaseTelemetryJson", '$.phases') = 'array'
        AND json_array_length(json_extract("phaseTelemetryJson", '$.phases')) <= 10
        AND length(CAST("phaseTelemetryJson" AS BLOB)) <= 16384, 0) ELSE 0 END),
    CHECK ("status" <> 'completed' OR "publicationPlanJson" IS NULL
        OR ("publicationReceiptJson" IS NOT NULL
        AND "decisionsJson" IS NOT NULL AND "publishedEntryCount" IS NOT NULL)),
    CHECK (("status" = 'running' AND "leaseOwnerId" IS NOT NULL
        AND "leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL)
        OR ("status" <> 'running' AND "leaseOwnerId" IS NULL
        AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL)),
    CHECK (("status" = 'completed' AND "candidatesJson" IS NOT NULL
        AND "attemptContinuationId" IS NOT NULL
        AND "attemptContinuationStateDigest" IS NOT NULL AND "finishedAt" IS NOT NULL)
        OR ("status" <> 'completed' AND "candidatesJson" IS NULL
        AND "attemptContinuationId" IS NULL AND "attemptContinuationStateDigest" IS NULL
        AND "decisionsJson" IS NULL AND "publishedEntryCount" IS NULL)),
    CHECK (("status" IN ('completed', 'failed') AND "finishedAt" IS NOT NULL)
        OR ("status" IN ('queued', 'running') AND "finishedAt" IS NULL)),
    FOREIGN KEY ("sourceRunId") REFERENCES "runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
    FOREIGN KEY ("sourceContinuationId") REFERENCES "llm_continuations" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
    FOREIGN KEY ("seedContinuationId") REFERENCES "llm_continuations" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
    FOREIGN KEY ("attemptContinuationId") REFERENCES "llm_continuations" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_memory_formation_jobs_observation_curator"
    ON "memory_formation_jobs" ("observationKey", "curatorVersion");
-- statement
CREATE INDEX "IDX_memory_formation_jobs_claim"
    ON "memory_formation_jobs" ("status", "availableAt", "leaseExpiresAt", "expiresAt");
-- statement
CREATE INDEX "IDX_memory_formation_jobs_expires" ON "memory_formation_jobs" ("expiresAt");
-- statement
CREATE INDEX "IDX_memory_formation_jobs_source_continuation"
    ON "memory_formation_jobs" ("sourceContinuationId");
-- statement
CREATE INDEX "IDX_memory_formation_jobs_seed_continuation"
    ON "memory_formation_jobs" ("seedContinuationId");
-- statement
CREATE INDEX "IDX_memory_formation_jobs_attempt_continuation"
    ON "memory_formation_jobs" ("attemptContinuationId");
-- statement
CREATE TABLE "tool_call_logs" (
    "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "runId" integer, "workflowRunId" varchar,
    "executionPhase" varchar NOT NULL DEFAULT ('source'),
    "rootWorkflowName" varchar, "executingWorkflowName" varchar,
    "agentName" varchar NOT NULL, "toolName" varchar NOT NULL, "params" text, "response" text,
    "status" varchar NOT NULL, "errorType" varchar, "durationMs" integer,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now'))
);
-- statement
CREATE INDEX "IDX_tool_call_logs_run_id" ON "tool_call_logs" ("runId");
-- statement
CREATE INDEX "IDX_tool_call_logs_tool_name" ON "tool_call_logs" ("toolName");
-- statement
CREATE INDEX "IDX_tool_call_logs_agent_name" ON "tool_call_logs" ("agentName");
-- statement
CREATE INDEX "IDX_tool_call_logs_created_at" ON "tool_call_logs" ("createdAt");
-- statement
CREATE INDEX "IDX_tool_call_logs_workflow_run_id" ON "tool_call_logs" ("workflowRunId");
-- statement
CREATE INDEX "IDX_tool_call_logs_workflow_run_created_at"
    ON "tool_call_logs" ("workflowRunId", "createdAt" DESC);
-- statement
CREATE TABLE "agent_action_events" (
    "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "workflowRunId" varchar NOT NULL,
    "executionPhase" varchar NOT NULL DEFAULT ('source'),
    "rootWorkflowName" varchar, "executingWorkflowName" varchar, "runId" integer NOT NULL,
    "agentName" varchar NOT NULL, "provider" varchar, "kind" varchar NOT NULL, "sequence" integer NOT NULL,
    "toolKind" varchar, "toolName" varchar, "toolId" varchar, "status" varchar, "isError" boolean,
    "exitCode" integer, "inputJson" text, "outputJson" text, "text" text, "metadataJson" text,
    "inputTokens" integer, "cachedInputTokens" integer, "outputTokens" integer, "eventTimestamp" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now'))
);
-- statement
CREATE INDEX "IDX_agent_action_events_workflow_run_id" ON "agent_action_events" ("workflowRunId");
-- statement
CREATE INDEX "IDX_agent_action_events_run_id" ON "agent_action_events" ("runId");
-- statement
CREATE INDEX "IDX_agent_action_events_agent_name" ON "agent_action_events" ("agentName");
-- statement
CREATE INDEX "IDX_agent_action_events_kind" ON "agent_action_events" ("kind");
-- statement
CREATE INDEX "IDX_agent_action_events_created_at" ON "agent_action_events" ("createdAt");
-- statement
CREATE INDEX "IDX_agent_action_events_workflow_run_created_at"
    ON "agent_action_events" ("workflowRunId", "createdAt" DESC);
-- statement
CREATE TABLE "workflow_communication_messages" (
    "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    "workflowRunId" varchar NOT NULL, "workflowName" varchar NOT NULL,
    "room" varchar NOT NULL, "senderAgent" varchar NOT NULL,
    "senderStepId" varchar NOT NULL,
    "body" text NOT NULL,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    CHECK (length("room") BETWEEN 1 AND 256),
    CHECK (length("senderAgent") BETWEEN 1 AND 256),
    CHECK (length("body") BETWEEN 1 AND 8000)
);
-- statement
CREATE INDEX "IDX_workflow_communication_messages_room_order"
    ON "workflow_communication_messages" ("workflowRunId", "room", "id");
-- statement
CREATE TABLE "storages" (
    "id" varchar PRIMARY KEY NOT NULL, "name" varchar NOT NULL, "normalizedName" varchar NOT NULL,
    "description" text NOT NULL, "type" varchar NOT NULL, "ownerKind" varchar NOT NULL,
    "ownerId" varchar NOT NULL, "creatorKind" varchar NOT NULL, "creatorId" varchar NOT NULL,
    "aclJson" text NOT NULL, "status" varchar NOT NULL, "backendRef" varchar,
    "backendDriver" varchar NOT NULL, "backendConfigDigest" varchar NOT NULL,
    "lastOperation" varchar, "lastError" text, "checkoutMetadataJson" text, "lastUsedAt" datetime,
    "postTerminalRetentionMs" integer NOT NULL DEFAULT 0
        CHECK (typeof("postTerminalRetentionMs") = 'integer' AND "postTerminalRetentionMs" BETWEEN 0 AND 604800000),
    "deletionRequestedAt" datetime, "deletedAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP),
    "updatedAt" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP),
    CHECK ("type" = 'docker'), CHECK ("ownerKind" IN ('workflow', 'user', 'agent', 'team')),
    CHECK ("creatorKind" IN ('workflow', 'user', 'agent', 'team')),
    CHECK ("status" IN ('creating', 'active', 'deleting', 'deleted', 'error')),
    CHECK (length("name") BETWEEN 1 AND 128), CHECK (length("description") BETWEEN 1 AND 1000),
    CHECK (json_valid("aclJson")),
    CHECK (("status" = 'deleted' AND "deletedAt" IS NOT NULL)
        OR ("status" <> 'deleted' AND "deletedAt" IS NULL))
);
-- statement
CREATE UNIQUE INDEX "UQ_storages_active_owner_name"
    ON "storages" ("ownerKind", "ownerId", "normalizedName") WHERE "status" <> 'deleted';
-- statement
CREATE UNIQUE INDEX "UQ_storages_backend_ref" ON "storages" ("backendRef") WHERE "backendRef" IS NOT NULL;
-- statement
CREATE INDEX "IDX_storages_owner_name" ON "storages" ("ownerKind", "ownerId", "normalizedName");
-- statement
CREATE INDEX "IDX_storages_status_updated_at" ON "storages" ("status", "updatedAt");
-- statement
CREATE INDEX "IDX_storages_created_at" ON "storages" ("createdAt");
-- statement
CREATE TABLE "storage_lifecycle_pins" (
    "id" varchar PRIMARY KEY NOT NULL, "storageId" varchar NOT NULL, "consumerId" varchar NOT NULL,
    "access" varchar NOT NULL, "acquiredAt" datetime NOT NULL DEFAULT (CURRENT_TIMESTAMP),
    "expiresAt" datetime NOT NULL, "releasedAt" datetime,
    CHECK ("access" IN ('readOnly', 'readWrite')),
    FOREIGN KEY ("storageId") REFERENCES "storages" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE INDEX "IDX_storage_lifecycle_pins_storage_active"
    ON "storage_lifecycle_pins" ("storageId", "releasedAt", "expiresAt");
-- statement
CREATE INDEX "IDX_storage_lifecycle_pins_consumer" ON "storage_lifecycle_pins" ("consumerId");
-- statement
CREATE TABLE "trigger_idempotency_keys" (
    "idempotencyKey" varchar PRIMARY KEY NOT NULL, "triggerId" varchar NOT NULL, "provider" varchar NOT NULL,
    "type" varchar NOT NULL, "eventId" varchar NOT NULL, "correlationId" varchar NOT NULL,
    "status" varchar NOT NULL, "workflowRunId" varchar, "error" text, "finishedAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now'))
);
-- statement
CREATE INDEX "IDX_trigger_idempotency_status" ON "trigger_idempotency_keys" ("status");
-- statement
CREATE TABLE "trigger_audit_records" (
    "id" varchar PRIMARY KEY NOT NULL, "triggerId" varchar NOT NULL, "provider" varchar NOT NULL,
    "type" varchar NOT NULL, "status" varchar NOT NULL, "eventId" varchar NOT NULL,
    "idempotencyKey" varchar NOT NULL, "correlationId" varchar NOT NULL,
    "workflowName" varchar, "workflowRunId" varchar, "attempts" integer NOT NULL, "reason" text,
    "mappedInputsJson" text, "filtersJson" text, "integrationRefsJson" text, "metadataJson" text,
    "createdAt" datetime NOT NULL
);
-- statement
CREATE INDEX "IDX_trigger_audit_trigger_created_at" ON "trigger_audit_records" ("triggerId", "createdAt");
-- statement
CREATE INDEX "IDX_trigger_audit_provider_type_status_created_at"
    ON "trigger_audit_records" ("provider", "type", "status", "createdAt");
-- statement
CREATE INDEX "IDX_trigger_audit_correlation_id" ON "trigger_audit_records" ("correlationId");
-- statement
CREATE INDEX "IDX_trigger_audit_idempotency_key" ON "trigger_audit_records" ("idempotencyKey");
-- statement
CREATE INDEX "IDX_trigger_audit_created_at" ON "trigger_audit_records" ("createdAt");
-- statement
CREATE TABLE "scheduled_workflows" (
    "id" varchar PRIMARY KEY NOT NULL, "name" varchar NOT NULL, "workflowName" varchar NOT NULL,
    "definitionJson" text NOT NULL, "scope" varchar NOT NULL, "ownerUserId" varchar, "direction" varchar,
    "createdByUserId" varchar NOT NULL, "scheduleKind" varchar NOT NULL DEFAULT ('cron'),
    "cronExpression" varchar NOT NULL, "timezone" varchar NOT NULL, "runAt" datetime,
    "intervalSeconds" integer, "requestedDelaySeconds" integer, "triggerProvider" varchar,
    "triggerType" varchar, "triggerConfigJson" text, "inputsJson" text NOT NULL, "outputMode" varchar NOT NULL,
    "outputChannel" varchar, "outputChannelId" varchar, "outputThreadId" varchar,
    "outputExternalUserId" varchar, "outputUserId" varchar, "outputTenantId" varchar,
    "outputIsDirectMessage" boolean NOT NULL DEFAULT (0),
    "realtimeReport" boolean NOT NULL DEFAULT (0), "status" varchar NOT NULL DEFAULT ('active'),
    "failureCount" integer NOT NULL DEFAULT (0), "lastFailureAt" datetime, "nextRunAt" datetime,
    "lastRunAt" datetime, "disabledReason" text,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CHECK (json_valid("definitionJson") AND json_type("definitionJson", '$.version') = 'integer'
        AND json_extract("definitionJson", '$.version') = 1
        AND json_type("definitionJson", '$.source') = 'object'
        AND json_type("definitionJson", '$.action') = 'object'
        AND json_type("definitionJson", '$.output') = 'object'),
    CHECK ("failureCount" >= 0)
);
-- statement
CREATE INDEX "IDX_scheduled_workflows_owner" ON "scheduled_workflows" ("ownerUserId");
-- statement
CREATE INDEX "IDX_scheduled_workflows_team" ON "scheduled_workflows" ("direction", "scope");
-- statement
CREATE INDEX "IDX_scheduled_workflows_due" ON "scheduled_workflows" ("status", "nextRunAt");
-- statement
CREATE INDEX "IDX_scheduled_workflows_trigger"
    ON "scheduled_workflows" ("scheduleKind", "triggerProvider", "triggerType");
-- statement
CREATE TABLE "scheduled_workflow_runs" (
    "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "scheduleId" varchar NOT NULL,
    "scheduledFor" datetime NOT NULL, "idempotencyKey" varchar, "leaseOwner" varchar,
    "lockExpiresAt" datetime, "startedAt" datetime, "finishedAt" datetime, "status" varchar NOT NULL,
    "workflowRunId" varchar, "outputJson" text, "outputText" text, "error" text,
    "durationMs" integer, "postedMessageId" varchar,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CHECK ("status" IN ('running', 'queued', 'succeeded', 'failed', 'skipped', 'recovery_required'))
);
-- statement
CREATE INDEX "IDX_scheduled_workflow_runs_schedule" ON "scheduled_workflow_runs" ("scheduleId");
-- statement
CREATE INDEX "IDX_scheduled_workflow_runs_status" ON "scheduled_workflow_runs" ("status");
-- statement
CREATE INDEX "IDX_scheduled_workflow_runs_scheduled_for" ON "scheduled_workflow_runs" ("scheduledFor");
-- statement
CREATE UNIQUE INDEX "UQ_scheduled_workflow_runs_idempotency_key"
    ON "scheduled_workflow_runs" ("idempotencyKey");
-- statement
CREATE INDEX "IDX_scheduled_workflow_runs_lock_expires_at" ON "scheduled_workflow_runs" ("lockExpiresAt");
-- statement
CREATE TABLE "wait_requests" (
    "id" varchar PRIMARY KEY NOT NULL, "workflowRunId" varchar, "workflowName" varchar,
    "workflowSource" varchar, "stepId" varchar, "originKind" varchar NOT NULL DEFAULT ('workflow'),
    "subjectKind" varchar NOT NULL DEFAULT ('workflow_step'), "subjectKey" varchar, "subjectDigest" varchar,
    "executableDigest" varchar, "inputDigest" varchar, "capabilityDigest" varchar, "rootWorkflowRunId" varchar,
    "executionEpoch" integer, "stepPathJson" text, "agentRunId" varchar, "definitionRevision" varchar,
    "type" varchar NOT NULL, "status" varchar NOT NULL, "promptJson" text NOT NULL,
    "resumeContractJson" text NOT NULL, "approvalLevel" varchar, "policyDigest" varchar,
    "requesterConstraintsJson" text, "approverConstraintsJson" text, "deliveryReferenceJson" text,
    "expiresAt" datetime, "consumedAt" datetime, "consumedByIdempotencyKey" varchar,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now'))
);
-- statement
CREATE INDEX "IDX_wait_requests_workflow_run" ON "wait_requests" ("workflowRunId");
-- statement
CREATE INDEX "IDX_wait_requests_root_workflow_run" ON "wait_requests" ("rootWorkflowRunId");
-- statement
CREATE INDEX "IDX_wait_requests_root_epoch_status"
    ON "wait_requests" ("rootWorkflowRunId", "executionEpoch", "status");
-- statement
CREATE INDEX "IDX_wait_requests_status_type" ON "wait_requests" ("status", "type");
-- statement
CREATE INDEX "IDX_wait_requests_subject" ON "wait_requests" ("subjectKey", "status");
-- statement
CREATE INDEX "IDX_wait_requests_grant_consumption"
    ON "wait_requests" ("consumedByIdempotencyKey") WHERE "consumedByIdempotencyKey" IS NOT NULL;
-- statement
CREATE UNIQUE INDEX "UQ_wait_requests_active_subject_digest"
    ON "wait_requests" ("subjectKey", "subjectDigest") WHERE "status" = 'active';
-- statement
CREATE UNIQUE INDEX "UQ_wait_requests_unconsumed_single_action_grant"
    ON "wait_requests" ("subjectDigest")
    WHERE "status" = 'resumed' AND "rootWorkflowRunId" IS NULL
        AND "consumedAt" IS NULL AND "subjectDigest" IS NOT NULL;
-- statement
CREATE TABLE "resume_events" (
    "id" varchar PRIMARY KEY NOT NULL, "waitRequestId" varchar NOT NULL, "sequence" integer NOT NULL,
    "type" varchar NOT NULL, "actorUserId" varchar, "actorJson" text, "action" varchar,
    "idempotencyKey" varchar, "payloadJson" text,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now'))
);
-- statement
CREATE UNIQUE INDEX "IDX_resume_events_wait_request_sequence"
    ON "resume_events" ("waitRequestId", "sequence");
-- statement
CREATE INDEX "IDX_resume_events_idempotency_key" ON "resume_events" ("idempotencyKey");
-- statement
CREATE INDEX "IDX_resume_events_created_at" ON "resume_events" ("createdAt");
-- statement
CREATE TABLE "approval_delivery_outbox" (
    "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "waitRequestId" varchar NOT NULL,
    "destinationJson" text NOT NULL, "payloadJson" text NOT NULL, "attempts" integer NOT NULL DEFAULT (0),
    "deliveredAt" datetime, "lastError" text, "claimToken" varchar, "claimExpiresAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now'))
);
-- statement
CREATE INDEX "IDX_approval_delivery_pending" ON "approval_delivery_outbox" ("deliveredAt", "createdAt");
-- statement
CREATE INDEX "IDX_approval_delivery_claim" ON "approval_delivery_outbox" ("deliveredAt", "claimExpiresAt");
-- statement
CREATE UNIQUE INDEX "UQ_approval_delivery_wait_request" ON "approval_delivery_outbox" ("waitRequestId");
-- statement
CREATE TABLE "workflow_catalog_snapshots" (
    "id" varchar PRIMARY KEY NOT NULL, "catalogSnapshotHash" varchar NOT NULL, "status" varchar NOT NULL,
    "engineVersion" varchar NOT NULL, "sourceConfigDigest" varchar NOT NULL, "builtAt" datetime NOT NULL,
    "activatedAt" datetime, "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_catalog_snapshot_status" CHECK ("status" IN ('staged', 'active', 'retired'))
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_catalog_snapshot_hash"
    ON "workflow_catalog_snapshots" ("catalogSnapshotHash");
-- statement
CREATE INDEX "IDX_workflow_catalog_snapshot_status" ON "workflow_catalog_snapshots" ("status");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_catalog_single_active"
    ON "workflow_catalog_snapshots" ("status") WHERE "status" = 'active';
-- statement
CREATE TABLE "workflow_catalog_packages" (
    "id" varchar PRIMARY KEY NOT NULL, "catalogSnapshotId" varchar NOT NULL, "name" varchar NOT NULL,
    "version" varchar NOT NULL, "manifestDigest" varchar NOT NULL, "contentDigest" varchar NOT NULL,
    "runtimePolicyJson" text NOT NULL, "runtimePolicyDigest" varchar NOT NULL, "builtAt" datetime NOT NULL,
    CONSTRAINT "CHK_workflow_catalog_package_runtime_policy" CHECK (
        json_valid("runtimePolicyJson") AND "runtimePolicyDigest" GLOB 'sha256:[0-9a-f]*'
        AND length("runtimePolicyDigest") = 71 AND substr("runtimePolicyDigest", 8) NOT GLOB '*[^0-9a-f]*'
    ),
    FOREIGN KEY ("catalogSnapshotId") REFERENCES "workflow_catalog_snapshots" ("id")
        ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_catalog_package_name"
    ON "workflow_catalog_packages" ("catalogSnapshotId", "name");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_catalog_package_exact"
    ON "workflow_catalog_packages" ("catalogSnapshotId", "name", "version");
-- statement
CREATE INDEX "IDX_workflow_catalog_package_snapshot" ON "workflow_catalog_packages" ("catalogSnapshotId");
-- statement
CREATE TABLE "workflow_catalog_package_modules" (
    "id" varchar PRIMARY KEY NOT NULL, "catalogSnapshotId" varchar NOT NULL,
    "packageName" varchar NOT NULL, "packageVersion" varchar NOT NULL,
    "artifactDigest" varchar NOT NULL, "descriptorDigest" varchar NOT NULL, "handlerDigest" varchar NOT NULL,
    "artifactBase64" text NOT NULL, "runtimeSnapshotJson" text NOT NULL, "builtAt" datetime NOT NULL,
    CONSTRAINT "CHK_workflow_catalog_package_module_digests" CHECK (
        ("artifactDigest" GLOB 'sha256:[0-9a-f]*' AND length("artifactDigest") = 71
            AND substr("artifactDigest", 8) NOT GLOB '*[^0-9a-f]*')
        AND ("descriptorDigest" GLOB 'sha256:[0-9a-f]*' AND length("descriptorDigest") = 71
            AND substr("descriptorDigest", 8) NOT GLOB '*[^0-9a-f]*')
        AND ("handlerDigest" GLOB 'sha256:[0-9a-f]*' AND length("handlerDigest") = 71
            AND substr("handlerDigest", 8) NOT GLOB '*[^0-9a-f]*')
    ),
    CONSTRAINT "CHK_workflow_catalog_package_module_payload" CHECK (
        json_valid("runtimeSnapshotJson") AND length("artifactBase64") > 0
        AND length("artifactBase64") % 4 = 0 AND "artifactBase64" NOT GLOB '*[^A-Za-z0-9+/=]*'
    ),
    FOREIGN KEY ("catalogSnapshotId", "packageName", "packageVersion")
        REFERENCES "workflow_catalog_packages" ("catalogSnapshotId", "name", "version")
        ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_catalog_package_module_exact"
    ON "workflow_catalog_package_modules" ("catalogSnapshotId", "packageName", "packageVersion");
-- statement
CREATE INDEX "IDX_workflow_catalog_package_module_snapshot"
    ON "workflow_catalog_package_modules" ("catalogSnapshotId");
-- statement
CREATE INDEX "IDX_workflow_catalog_package_module_artifact"
    ON "workflow_catalog_package_modules" ("artifactDigest");
-- statement
CREATE TABLE "workflow_catalog_contracts" (
    "id" varchar PRIMARY KEY NOT NULL, "catalogSnapshotId" varchar NOT NULL,
    "packageName" varchar NOT NULL, "packageVersion" varchar NOT NULL, "contractId" varchar NOT NULL,
    "sourcePath" varchar NOT NULL, "schemaDigest" varchar NOT NULL, "effectiveSchemaId" varchar NOT NULL,
    "schemaJson" text NOT NULL, "builtAt" datetime NOT NULL,
    CONSTRAINT "CHK_workflow_catalog_contract_effective_schema" CHECK (
        "schemaDigest" GLOB 'sha256:[0-9a-f]*' AND length("schemaDigest") = 71
        AND substr("schemaDigest", 8) NOT GLOB '*[^0-9a-f]*'
        AND "effectiveSchemaId" = ("contractId" || '#sha256=' || substr("schemaDigest", 8))
    ),
    FOREIGN KEY ("catalogSnapshotId") REFERENCES "workflow_catalog_snapshots" ("id")
        ON DELETE CASCADE ON UPDATE NO ACTION,
    FOREIGN KEY ("catalogSnapshotId", "packageName", "packageVersion")
        REFERENCES "workflow_catalog_packages" ("catalogSnapshotId", "name", "version")
        ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_catalog_contract_id"
    ON "workflow_catalog_contracts" ("catalogSnapshotId", "contractId");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_catalog_contract_source"
    ON "workflow_catalog_contracts" ("catalogSnapshotId", "packageName", "sourcePath");
-- statement
CREATE INDEX "IDX_workflow_catalog_contract_snapshot" ON "workflow_catalog_contracts" ("catalogSnapshotId");
-- statement
CREATE INDEX "IDX_workflow_catalog_contract_digest" ON "workflow_catalog_contracts" ("schemaDigest");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_catalog_contract_effective_schema"
    ON "workflow_catalog_contracts" ("catalogSnapshotId", "effectiveSchemaId");
-- statement
CREATE TABLE "workflow_configs" (
    "id" varchar PRIMARY KEY NOT NULL, "catalogSnapshotId" varchar NOT NULL,
    "packageName" varchar NOT NULL, "packageVersion" varchar NOT NULL, "name" varchar NOT NULL,
    "sourcePath" varchar NOT NULL, "yamlDigest" varchar NOT NULL, "graphDigest" varchar NOT NULL,
    "compiledGraphEncrypted" text NOT NULL, "inputSchemaJson" text NOT NULL, "outputSchemaJson" text NOT NULL,
    "builtAt" datetime NOT NULL, "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY ("catalogSnapshotId") REFERENCES "workflow_catalog_snapshots" ("id")
        ON DELETE CASCADE ON UPDATE NO ACTION,
    FOREIGN KEY ("catalogSnapshotId", "packageName", "packageVersion")
        REFERENCES "workflow_catalog_packages" ("catalogSnapshotId", "name", "version")
        ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE INDEX "IDX_workflow_configs_catalog_snapshot" ON "workflow_configs" ("catalogSnapshotId");
-- statement
CREATE INDEX "IDX_workflow_configs_snapshot_package"
    ON "workflow_configs" ("catalogSnapshotId", "packageName");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_configs_id_snapshot"
    ON "workflow_configs" ("id", "catalogSnapshotId");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_configs_snapshot_name"
    ON "workflow_configs" ("catalogSnapshotId", "name");
-- statement
CREATE TABLE "dynamic_workflow_definitions" (
    "id" varchar PRIMARY KEY NOT NULL, "conversationBindingId" varchar NOT NULL,
    "ownerUserId" varchar NOT NULL, "ownerTeamId" varchar,
    "workflowName" varchar NOT NULL, "description" text,
    "sourceDigest" varchar NOT NULL, "definitionDigest" varchar NOT NULL,
    "graphDigest" varchar NOT NULL, "catalogSnapshotId" varchar NOT NULL,
    "catalogSnapshotHash" varchar NOT NULL, "packageActivationDigest" varchar NOT NULL,
    "capabilityDigest" varchar NOT NULL, "inputSchemaJson" text NOT NULL,
    "outputSchemaJson" text NOT NULL, "encryptedDefinition" text NOT NULL,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "FK_dynamic_workflow_conversation_binding"
        FOREIGN KEY ("conversationBindingId") REFERENCES "agent_conversation_bindings" ("id")
        ON DELETE CASCADE ON UPDATE NO ACTION,
    FOREIGN KEY ("catalogSnapshotId") REFERENCES "workflow_catalog_snapshots" ("id")
        ON DELETE RESTRICT ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_dynamic_workflow_binding_definition"
    ON "dynamic_workflow_definitions" ("conversationBindingId", "definitionDigest");
-- statement
CREATE INDEX "IDX_dynamic_workflow_owner_binding_created"
    ON "dynamic_workflow_definitions" (
        "ownerUserId", "ownerTeamId", "conversationBindingId", "createdAt"
    );
-- statement
CREATE TRIGGER "TRG_dynamic_workflow_definition_quota"
BEFORE INSERT ON "dynamic_workflow_definitions"
WHEN (
    SELECT COUNT(*) FROM "dynamic_workflow_definitions"
    WHERE "conversationBindingId" = NEW."conversationBindingId"
) >= 128
BEGIN SELECT RAISE(ABORT, 'dynamic_workflow_definition_quota_exceeded'); END;
-- statement
CREATE TABLE "workflow_runs" (
    "id" varchar PRIMARY KEY NOT NULL, "workflowName" varchar NOT NULL, "scope" varchar NOT NULL,
    "ownerUserId" varchar, "direction" varchar, "createdByUserId" varchar NOT NULL,
    "workflowConfigId" varchar, "dynamicWorkflowDefinitionId" varchar,
    "dynamicWorkflowDefinitionDigest" varchar,
    "idempotencyScope" varchar, "idempotencyKey" varchar,
    "idempotencyRequestHash" varchar, "catalogSnapshotId" varchar NOT NULL,
    "workflowSource" varchar NOT NULL DEFAULT ('catalog'),
    "launchChannel" varchar, "launchChannelId" varchar, "launchThreadId" varchar,
    "launchExternalUserId" varchar, "launchTenantId" varchar,
    "launchIsDirectMessage" boolean NOT NULL DEFAULT (0),
    "leaseOwnerId" varchar NOT NULL, "executionEpoch" integer NOT NULL DEFAULT (0),
    "leaseToken" varchar NOT NULL DEFAULT (''), "executionPhase" varchar NOT NULL DEFAULT ('source'),
    "resumeRequestedAt" datetime, "completionMode" varchar, "executableSnapshotJson" text NOT NULL,
    "launchExecutableDigest" varchar NOT NULL, "launchInputDigest" varchar NOT NULL,
    "launchCapabilityDigest" varchar NOT NULL, "launchPolicyDigest" varchar NOT NULL,
    "dynamicLaunchApprovalAttestationJson" text,
    "heartbeatAt" datetime NOT NULL, "lockExpiresAt" datetime NOT NULL, "status" varchar NOT NULL,
    "workflowConfigJson" text NOT NULL, "inputsJson" text NOT NULL, "callerContextJson" text NOT NULL,
    "triggerAncestryJson" text NOT NULL DEFAULT ('[]'), "connectionBindingsJson" text NOT NULL,
    "runtimePolicyJson" text NOT NULL, "outputsJson" text, "pendingPromptJson" text, "error" text,
    "cancellationRequestedAt" datetime, "resultEnvelopeJson" text NOT NULL,
    "completionSequence" integer NOT NULL DEFAULT (0), "recoveryJson" text,
    "startedAt" datetime, "finishedAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_runs_source" CHECK ("workflowSource" IN ('catalog', 'dynamic')),
    CONSTRAINT "CHK_workflow_runs_definition_source" CHECK (
        ("workflowSource" = 'catalog' AND "workflowConfigId" IS NOT NULL
            AND "dynamicWorkflowDefinitionId" IS NULL
            AND "dynamicWorkflowDefinitionDigest" IS NULL
            AND "dynamicLaunchApprovalAttestationJson" IS NULL)
        OR ("workflowSource" = 'dynamic' AND "workflowConfigId" IS NULL
            AND "dynamicWorkflowDefinitionId" IS NOT NULL
            AND "dynamicWorkflowDefinitionDigest" IS NOT NULL
            AND "dynamicLaunchApprovalAttestationJson" IS NOT NULL
            AND json_valid("dynamicLaunchApprovalAttestationJson")
            AND json_type("dynamicLaunchApprovalAttestationJson") = 'object')
    ),
    CONSTRAINT "CHK_workflow_runs_scope" CHECK (
        ("scope" = 'personal' AND "ownerUserId" IS NOT NULL AND "direction" IS NULL)
        OR ("scope" = 'team' AND "ownerUserId" IS NULL AND "direction" IS NOT NULL)
    ),
    CONSTRAINT "CHK_workflow_runs_idempotency_binding" CHECK (
        ("idempotencyScope" IS NULL AND "idempotencyKey" IS NULL AND "idempotencyRequestHash" IS NULL)
        OR ("idempotencyScope" IS NOT NULL AND "idempotencyKey" IS NOT NULL
            AND "idempotencyRequestHash" IS NOT NULL)
    ),
    CONSTRAINT "CHK_workflow_runs_status" CHECK (
        "status" IN ('queued', 'running', 'waiting', 'cancelling', 'completed', 'failed', 'cancelled', 'recovery_required')
    ),
    CONSTRAINT "CHK_workflow_runs_execution_phase" CHECK (
        "executionPhase" IN ('source', 'recovery_supervisor', 'recovery_replay',
            'recovery_continuation', 'recovery_verification')
    ),
    CONSTRAINT "CHK_workflow_runs_completion_mode" CHECK (
        "completionMode" IS NULL OR "completionMode" IN ('original', 'recovered_resumed', 'recovered_replaced_tail')
    ),
    CONSTRAINT "CHK_workflow_runs_counters" CHECK ("executionEpoch" >= 0 AND "completionSequence" >= 0),
    CONSTRAINT "CHK_workflow_runs_cancellation" CHECK (
        "status" <> 'cancelling' OR "cancellationRequestedAt" IS NOT NULL
    ),
    CONSTRAINT "CHK_workflow_runs_trigger_ancestry"
        CHECK (json_valid("triggerAncestryJson") AND json_type("triggerAncestryJson") = 'array'),
    CONSTRAINT "CHK_workflow_runs_lifecycle" CHECK (
        ("status" IN ('queued', 'running', 'waiting', 'cancelling')
            AND "completionSequence" = 0 AND "finishedAt" IS NULL)
        OR ("status" IN ('queued', 'running', 'waiting', 'cancelling')
            AND "completionSequence" > 0 AND "completionMode" = 'recovered_resumed'
            AND "finishedAt" IS NULL AND "outputsJson" IS NULL AND "error" IS NULL
            AND "recoveryJson" IS NULL AND (
                ("status" = 'queued' AND "startedAt" IS NULL AND "pendingPromptJson" IS NULL
                    AND "resumeRequestedAt" IS NULL AND "cancellationRequestedAt" IS NULL)
                OR ("status" = 'running' AND "startedAt" IS NOT NULL AND "pendingPromptJson" IS NULL
                    AND "resumeRequestedAt" IS NULL AND "cancellationRequestedAt" IS NULL)
                OR ("status" = 'waiting' AND "startedAt" IS NOT NULL AND "cancellationRequestedAt" IS NULL)
                OR ("status" = 'cancelling' AND "pendingPromptJson" IS NULL
                    AND "resumeRequestedAt" IS NULL AND "cancellationRequestedAt" IS NOT NULL)
            ))
        OR ("status" IN ('completed', 'failed', 'cancelled', 'recovery_required')
            AND "completionSequence" > 0 AND "finishedAt" IS NOT NULL)
    ),
    CONSTRAINT "CHK_workflow_runs_started_state"
        CHECK (("status" = 'queued' AND "startedAt" IS NULL) OR "status" <> 'queued'),
    CONSTRAINT "CHK_workflow_runs_terminal_payload" CHECK (
        ("status" = 'completed' AND "outputsJson" IS NOT NULL AND "error" IS NULL AND "recoveryJson" IS NULL)
        OR ("status" IN ('failed', 'cancelled') AND "outputsJson" IS NULL
            AND "error" IS NOT NULL AND "recoveryJson" IS NULL)
        OR ("status" = 'recovery_required' AND "outputsJson" IS NULL
            AND "error" IS NOT NULL AND "recoveryJson" IS NOT NULL)
        OR "status" IN ('queued', 'running', 'waiting', 'cancelling')
    ),
    FOREIGN KEY ("catalogSnapshotId") REFERENCES "workflow_catalog_snapshots" ("id")
        ON DELETE RESTRICT ON UPDATE NO ACTION,
    FOREIGN KEY ("workflowConfigId", "catalogSnapshotId")
        REFERENCES "workflow_configs" ("id", "catalogSnapshotId")
        ON DELETE RESTRICT ON UPDATE NO ACTION
);
-- statement
CREATE INDEX "IDX_workflow_runs_status" ON "workflow_runs" ("status");
-- statement
CREATE INDEX "IDX_workflow_runs_lease" ON "workflow_runs" ("status", "lockExpiresAt");
-- statement
CREATE INDEX "IDX_workflow_runs_workflow" ON "workflow_runs" ("workflowName");
-- statement
CREATE INDEX "IDX_workflow_runs_owner" ON "workflow_runs" ("scope", "ownerUserId");
-- statement
CREATE INDEX "IDX_workflow_runs_direction" ON "workflow_runs" ("scope", "direction");
-- statement
CREATE INDEX "IDX_workflow_runs_catalog_snapshot" ON "workflow_runs" ("catalogSnapshotId");
-- statement
CREATE INDEX "IDX_workflow_runs_catalog_definition"
    ON "workflow_runs" ("workflowConfigId", "catalogSnapshotId");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_runs_idempotency_scope_key"
    ON "workflow_runs" ("idempotencyScope", "idempotencyKey") WHERE "idempotencyKey" IS NOT NULL;
-- statement
CREATE TABLE "workflow_step_states" (
    "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "workflowRunId" varchar NOT NULL,
    "workflowName" varchar NOT NULL, "stepId" varchar NOT NULL, "stepType" varchar NOT NULL,
    "attempt" integer NOT NULL, "status" varchar NOT NULL, "executionEpoch" integer NOT NULL,
    "leaseToken" varchar NOT NULL, "waitRequestId" varchar, "subjectDigest" varchar,
    "executionPhase" varchar NOT NULL DEFAULT ('source'), "idempotencyKey" varchar NOT NULL,
    "outputJson" text, "metadataJson" text NOT NULL, "error" text, "durationMs" integer,
    "startedAt" datetime NOT NULL, "finishedAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_step_states_status" CHECK ("status" IN ('started', 'waiting', 'completed', 'failed')),
    CONSTRAINT "CHK_workflow_step_states_counters"
        CHECK ("attempt" > 0 AND "executionEpoch" > 0 AND ("durationMs" IS NULL OR "durationMs" >= 0)),
    CONSTRAINT "CHK_workflow_step_states_execution_phase" CHECK (
        "executionPhase" IN ('source', 'recovery_supervisor', 'recovery_replay',
            'recovery_continuation', 'recovery_verification')
    ),
    CONSTRAINT "CHK_workflow_step_states_lifecycle" CHECK (
        ("status" = 'started' AND "outputJson" IS NULL AND "error" IS NULL
            AND "durationMs" IS NULL AND "finishedAt" IS NULL)
        OR ("status" = 'waiting' AND "outputJson" IS NULL AND "error" IS NULL
            AND "durationMs" IS NOT NULL AND "finishedAt" IS NOT NULL)
        OR ("status" = 'completed' AND "outputJson" IS NOT NULL AND "error" IS NULL
            AND "durationMs" IS NOT NULL AND "finishedAt" IS NOT NULL)
        OR ("status" = 'failed' AND "outputJson" IS NULL AND "error" IS NOT NULL
            AND "durationMs" IS NOT NULL AND "finishedAt" IS NOT NULL)
    ),
    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE INDEX "IDX_workflow_step_states_run" ON "workflow_step_states" ("workflowRunId");
-- statement
CREATE INDEX "IDX_workflow_step_states_step" ON "workflow_step_states" ("stepId");
-- statement
CREATE INDEX "IDX_workflow_step_states_status" ON "workflow_step_states" ("status");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_step_states_run_step_attempt"
    ON "workflow_step_states" ("workflowRunId", "workflowName", "stepId", "attempt");
-- statement
CREATE TABLE "workflow_budget_accounts" (
    "id" varchar PRIMARY KEY NOT NULL, "workflowRunId" varchar NOT NULL, "maxTokens" integer NOT NULL,
    "usedTokens" integer NOT NULL DEFAULT (0), "reservedTokens" integer NOT NULL DEFAULT (0),
    "maxCostNanoUsd" integer NOT NULL, "usedCostNanoUsd" integer NOT NULL DEFAULT (0),
    "reservedCostNanoUsd" integer NOT NULL DEFAULT (0), "maxActiveWallClockMs" integer NOT NULL,
    "activeWallClockMs" integer NOT NULL DEFAULT (0), "activeSessionStartedAt" datetime,
    "activeSessionToken" varchar, "maxCalendarAgeMs" integer NOT NULL, "maxLlmTurns" integer NOT NULL,
    "llmTurns" integer NOT NULL DEFAULT (0), "maxToolCalls" integer NOT NULL, "toolCalls" integer NOT NULL DEFAULT (0),
    "maxAgentCalls" integer NOT NULL, "agentCalls" integer NOT NULL DEFAULT (0),
    "maxSelectedItems" integer NOT NULL DEFAULT (2147483647), "selectedItems" integer NOT NULL DEFAULT (0),
    "maxLoopIterations" integer NOT NULL DEFAULT (2147483647), "loopIterations" integer NOT NULL DEFAULT (0),
    "maxInputBytes" integer NOT NULL DEFAULT (2147483647), "inputBytes" integer NOT NULL DEFAULT (0),
    "maxOutputBytes" integer NOT NULL DEFAULT (2147483647), "outputBytes" integer NOT NULL DEFAULT (0),
    "exhaustedDimension" varchar, "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_budget_account_counters" CHECK (
        "maxTokens" >= 0 AND "usedTokens" >= 0 AND "reservedTokens" >= 0
        AND ("maxTokens" = 0 OR "usedTokens" + "reservedTokens" <= "maxTokens")
        AND "maxCostNanoUsd" >= 0 AND "usedCostNanoUsd" >= 0 AND "reservedCostNanoUsd" >= 0
        AND ("maxCostNanoUsd" = 0 OR "usedCostNanoUsd" + "reservedCostNanoUsd" <= "maxCostNanoUsd")
        AND "maxActiveWallClockMs" >= 0 AND "activeWallClockMs" >= 0 AND "maxCalendarAgeMs" >= 0
        AND "maxLlmTurns" >= 0 AND "llmTurns" >= 0 AND ("maxLlmTurns" = 0 OR "llmTurns" <= "maxLlmTurns")
        AND "maxToolCalls" >= 0 AND "toolCalls" >= 0
        AND ("maxToolCalls" = 0 OR "toolCalls" <= "maxToolCalls")
        AND "maxAgentCalls" >= 0 AND "agentCalls" >= 0 AND ("maxAgentCalls" = 0 OR "agentCalls" <= "maxAgentCalls")
        AND "maxSelectedItems" >= 0 AND "selectedItems" >= 0
        AND ("maxSelectedItems" = 0 OR "selectedItems" <= "maxSelectedItems")
        AND "maxLoopIterations" >= 0 AND "loopIterations" >= 0
        AND ("maxLoopIterations" = 0 OR "loopIterations" <= "maxLoopIterations")
        AND "maxInputBytes" >= 0 AND "inputBytes" >= 0
        AND ("maxInputBytes" = 0 OR "inputBytes" <= "maxInputBytes")
        AND "maxOutputBytes" >= 0 AND "outputBytes" >= 0
        AND ("maxOutputBytes" = 0 OR "outputBytes" <= "maxOutputBytes")
    ),
    CONSTRAINT "CHK_workflow_budget_account_active_session" CHECK (
        ("activeSessionStartedAt" IS NULL AND "activeSessionToken" IS NULL)
        OR ("activeSessionStartedAt" IS NOT NULL AND "activeSessionToken" IS NOT NULL)
    ),
    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_budget_account_run" ON "workflow_budget_accounts" ("workflowRunId");
-- statement
CREATE INDEX "IDX_workflow_budget_account_trace"
    ON "workflow_budget_accounts" ("workflowRunId", "createdAt" DESC);
-- statement
CREATE TABLE "workflow_provider_attempts" (
    "id" varchar PRIMARY KEY NOT NULL, "workflowRunId" varchar NOT NULL, "executionEpoch" integer NOT NULL,
    "leaseToken" varchar NOT NULL, "stepId" varchar NOT NULL, "stepAttempt" integer NOT NULL,
    "agentRunId" integer, "budgetAccountId" varchar NOT NULL, "executionPhase" varchar NOT NULL,
    "turn" integer NOT NULL, "retry" integer NOT NULL, "provider" varchar NOT NULL, "model" varchar NOT NULL,
    "pricingStatus" varchar NOT NULL, "reservedTokens" integer NOT NULL, "reservedCostNanoUsd" integer NOT NULL,
    "actualTokens" integer, "actualInputTokens" integer, "actualCachedInputTokens" integer,
    "actualOutputTokens" integer, "actualCostNanoUsd" integer, "status" varchar NOT NULL,
    "denialReason" varchar, "quotaReservationsJson" text,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')), "settledAt" datetime,
    CONSTRAINT "CHK_workflow_provider_attempt_execution" CHECK (
        "executionEpoch" > 0 AND "stepAttempt" > 0 AND "turn" >= 0 AND "retry" >= 0
        AND length("leaseToken") > 0 AND length("stepId") > 0
    ),
    CONSTRAINT "CHK_workflow_provider_attempt_phase" CHECK (
        "executionPhase" IN ('source', 'recovery_supervisor', 'recovery_replay',
            'recovery_continuation', 'recovery_verification')
    ),
    CONSTRAINT "CHK_workflow_provider_attempt_pricing" CHECK ("pricingStatus" IN ('priced', 'unpriced')),
    CONSTRAINT "CHK_workflow_provider_attempt_status"
        CHECK ("status" IN ('reserved', 'settled', 'released', 'charged_unknown', 'denied')),
    CONSTRAINT "CHK_workflow_provider_attempt_usage" CHECK (
        "reservedTokens" >= 0 AND "reservedCostNanoUsd" >= 0
        AND ("actualTokens" IS NULL OR "actualTokens" >= 0)
        AND ("actualInputTokens" IS NULL OR "actualInputTokens" >= 0)
        AND ("actualCachedInputTokens" IS NULL OR "actualCachedInputTokens" >= 0)
        AND ("actualOutputTokens" IS NULL OR "actualOutputTokens" >= 0)
        AND ("actualCostNanoUsd" IS NULL OR "actualCostNanoUsd" >= 0)
    ),
    CONSTRAINT "CHK_workflow_provider_attempt_lifecycle" CHECK (
        ("status" = 'reserved' AND "settledAt" IS NULL AND "denialReason" IS NULL)
        OR ("status" = 'denied' AND "settledAt" IS NOT NULL AND "denialReason" IS NOT NULL)
        OR ("status" IN ('settled', 'released', 'charged_unknown')
            AND "settledAt" IS NOT NULL AND "denialReason" IS NULL)
    ),
    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
    FOREIGN KEY ("budgetAccountId") REFERENCES "workflow_budget_accounts" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE INDEX "IDX_workflow_provider_attempt_run_phase"
    ON "workflow_provider_attempts" ("workflowRunId", "executionPhase");
-- statement
CREATE INDEX "IDX_workflow_provider_attempt_agent_run" ON "workflow_provider_attempts" ("agentRunId");
-- statement
CREATE INDEX "IDX_workflow_provider_attempt_execution_fence"
    ON "workflow_provider_attempts" ("workflowRunId", "executionEpoch", "leaseToken", "stepId", "stepAttempt", "status");
-- statement
CREATE INDEX "IDX_workflow_provider_attempt_trace"
    ON "workflow_provider_attempts" ("workflowRunId", "createdAt" DESC);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_provider_attempt_execution"
    ON "workflow_provider_attempts" ("workflowRunId", "executionEpoch", "leaseToken", "stepId", "stepAttempt", "turn", "retry");
-- statement
CREATE TABLE "workflow_action_journal" (
    "id" varchar PRIMARY KEY NOT NULL, "workflowRunId" varchar NOT NULL, "executionEpoch" integer NOT NULL,
    "leaseToken" varchar, "stepPathJson" text NOT NULL, "actionName" varchar NOT NULL,
    "subjectDigest" varchar NOT NULL, "risk" varchar NOT NULL, "status" varchar NOT NULL,
    "resultJson" text, "preconditionDigest" varchar, "reconciliationJson" text,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_action_subject"
    ON "workflow_action_journal" ("workflowRunId", "subjectDigest");
-- statement
CREATE INDEX "IDX_workflow_action_journal_trace"
    ON "workflow_action_journal" ("workflowRunId", "createdAt" DESC);
-- statement
CREATE TABLE "workflow_result_outbox" (
    "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "workflowRunId" varchar NOT NULL,
    "completionSequence" integer NOT NULL, "destinationJson" text NOT NULL, "envelopeJson" text NOT NULL,
    "status" varchar NOT NULL, "attempts" integer NOT NULL DEFAULT (0),
    "availableAt" datetime NOT NULL DEFAULT (datetime('now')),
    "claimToken" varchar, "claimOwnerId" varchar, "claimedAt" datetime, "claimExpiresAt" datetime,
    "claimRenewedAt" datetime, "lastError" text, "publishedAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_result_outbox_status" CHECK ("status" IN ('pending', 'dispatching', 'published', 'failed')),
    CONSTRAINT "CHK_workflow_result_outbox_attempts" CHECK ("attempts" >= 0 AND "completionSequence" > 0),
    CONSTRAINT "CHK_workflow_result_outbox_lease_state" CHECK (
        ("status" = 'dispatching' AND "claimToken" IS NOT NULL AND "claimOwnerId" IS NOT NULL
            AND "claimedAt" IS NOT NULL AND "claimExpiresAt" IS NOT NULL)
        OR ("status" <> 'dispatching' AND "claimToken" IS NULL AND "claimOwnerId" IS NULL
            AND "claimedAt" IS NULL AND "claimExpiresAt" IS NULL AND "claimRenewedAt" IS NULL)
    ),
    CONSTRAINT "CHK_workflow_result_outbox_publication_state"
        CHECK (("status" = 'published' AND "publishedAt" IS NOT NULL)
            OR ("status" <> 'published' AND "publishedAt" IS NULL)),
    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_result_outbox_completion"
    ON "workflow_result_outbox" ("workflowRunId", "completionSequence");
-- statement
CREATE INDEX "IDX_workflow_result_outbox_pending" ON "workflow_result_outbox" ("status", "createdAt");
-- statement
CREATE INDEX "IDX_workflow_result_outbox_claimable"
    ON "workflow_result_outbox" ("status", "claimExpiresAt", "availableAt", "createdAt");
-- statement
CREATE INDEX "IDX_workflow_result_outbox_lease"
    ON "workflow_result_outbox" ("status", "claimToken", "claimExpiresAt");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_result_outbox_claim_token"
    ON "workflow_result_outbox" ("claimToken") WHERE "claimToken" IS NOT NULL;
-- statement
CREATE TABLE "workflow_action_sets" (
    "id" varchar PRIMARY KEY NOT NULL, "workflowRunId" varchar NOT NULL, "stepId" varchar NOT NULL,
    "ownerKey" varchar NOT NULL, "actionDigest" varchar NOT NULL, "approvalLevel" varchar NOT NULL,
    "requestBytesJson" text NOT NULL, "guardsJson" text NOT NULL, "status" varchar NOT NULL,
    "executionEpoch" integer NOT NULL, "leaseToken" varchar,
    "maxApprovalSetStages" integer NOT NULL DEFAULT (1),
    "maxKnownContinuationAttemptsPerStage" integer NOT NULL DEFAULT (1),
    "approvalStage" integer NOT NULL DEFAULT (1), "knownContinuationAttempts" integer NOT NULL DEFAULT (0),
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_action_set_approval_level" CHECK ("approvalLevel" IN ('none', 'normal', 'critical')),
    CONSTRAINT "CHK_workflow_action_set_status" CHECK (
        "status" IN ('prepared', 'waiting', 'approved', 'consumed', 'executing',
            'pending', 'completed', 'ambiguous', 'cancelled')
    ),
    CONSTRAINT "CHK_workflow_action_set_epoch" CHECK ("executionEpoch" >= 0),
    CONSTRAINT "CHK_workflow_action_set_reconciliation_bounds" CHECK (
        "maxApprovalSetStages" >= 1 AND "maxKnownContinuationAttemptsPerStage" >= 1
        AND "approvalStage" >= 1 AND "approvalStage" <= "maxApprovalSetStages"
        AND "knownContinuationAttempts" >= 0
        AND "knownContinuationAttempts" <= "maxKnownContinuationAttemptsPerStage"
    ),
    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_action_set_digest" ON "workflow_action_sets" ("workflowRunId", "actionDigest");
-- statement
CREATE INDEX "IDX_workflow_action_set_status" ON "workflow_action_sets" ("workflowRunId", "status");
-- statement
CREATE TABLE "workflow_approval_uses" (
    "id" varchar PRIMARY KEY NOT NULL, "actionSetId" varchar NOT NULL, "approvalId" varchar NOT NULL,
    "actionDigest" varchar NOT NULL, "useToken" varchar NOT NULL, "usedAt" datetime NOT NULL,
    FOREIGN KEY ("actionSetId") REFERENCES "workflow_action_sets" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_approval_use_approval" ON "workflow_approval_uses" ("approvalId");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_approval_use_action_set" ON "workflow_approval_uses" ("actionSetId");
-- statement
CREATE TABLE "workflow_session_checkpoints" (
    "id" varchar PRIMARY KEY NOT NULL, "workflowRunId" varchar NOT NULL, "stepId" varchar NOT NULL,
    "ownerUserId" varchar NOT NULL, "teamId" varchar, "catalogSnapshotId" varchar NOT NULL,
    "executableDigest" varchar NOT NULL, "subjectDigest" varchar NOT NULL,
    "bindingDigest" varchar NOT NULL, "strategy" varchar NOT NULL, "provider" varchar NOT NULL,
    "model" varchar NOT NULL, "parentCheckpointId" varchar, "continuationId" varchar NOT NULL,
    "descriptorJson" text NOT NULL,
    "expiresAt" datetime, "revokedAt" datetime, "lastUsedAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_session_checkpoint_strategy"
        CHECK (("strategy" = 'fresh' AND "parentCheckpointId" IS NULL)
            OR ("strategy" = 'fork' AND "parentCheckpointId" IS NOT NULL)),
    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
    FOREIGN KEY ("catalogSnapshotId") REFERENCES "workflow_catalog_snapshots" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
    FOREIGN KEY ("parentCheckpointId") REFERENCES "workflow_session_checkpoints" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
    FOREIGN KEY ("continuationId") REFERENCES "llm_continuations" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);
-- statement
CREATE INDEX "IDX_workflow_session_checkpoint_run" ON "workflow_session_checkpoints" ("workflowRunId", "stepId");
-- statement
CREATE INDEX "IDX_workflow_session_checkpoint_snapshot" ON "workflow_session_checkpoints" ("catalogSnapshotId");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_session_checkpoint_continuation"
    ON "workflow_session_checkpoints" ("continuationId");
-- statement
CREATE INDEX "IDX_workflow_session_checkpoint_binding"
    ON "workflow_session_checkpoints" ("ownerUserId", "teamId", "catalogSnapshotId", "bindingDigest", "expiresAt", "revokedAt");
-- statement
CREATE TRIGGER "TRG_workflow_session_checkpoint_immutable"
BEFORE UPDATE OF
    "id", "workflowRunId", "stepId", "ownerUserId", "teamId", "catalogSnapshotId",
    "executableDigest", "subjectDigest", "bindingDigest", "strategy", "provider", "model",
    "parentCheckpointId", "continuationId", "descriptorJson", "expiresAt", "createdAt"
ON "workflow_session_checkpoints"
BEGIN SELECT RAISE(ABORT, 'workflow session checkpoint identity is immutable'); END;
-- statement
CREATE TABLE "workflow_run_relations" (
    "id" varchar PRIMARY KEY NOT NULL, "parentWorkflowRunId" varchar NOT NULL,
    "childWorkflowRunId" varchar NOT NULL, "catalogSnapshotId" varchar NOT NULL,
    "stepId" varchar NOT NULL, "itemKey" varchar, "parentExecutionEpoch" integer NOT NULL,
    "childExecutionEpoch" integer NOT NULL, "status" varchar NOT NULL,
    "cancellationRequestedAt" datetime, "cancellationRequestDigest" varchar,
    "terminalStatus" varchar, "terminalCompletionSequence" integer, "terminalResultDigest" varchar,
    "terminalAt" datetime, "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_run_relation_distinct_runs" CHECK ("parentWorkflowRunId" <> "childWorkflowRunId"),
    CONSTRAINT "CHK_workflow_run_relation_status"
        CHECK ("status" IN ('active', 'cancelling', 'completed', 'failed', 'cancelled', 'recovery_required')),
    CONSTRAINT "CHK_workflow_run_relation_epochs" CHECK ("parentExecutionEpoch" >= 0 AND "childExecutionEpoch" >= 0),
    CONSTRAINT "CHK_workflow_run_relation_cancellation_state" CHECK (
        ("cancellationRequestedAt" IS NULL AND "cancellationRequestDigest" IS NULL)
        OR ("cancellationRequestedAt" IS NOT NULL AND "cancellationRequestDigest" IS NOT NULL)
    ),
    CONSTRAINT "CHK_workflow_run_relation_terminal_state" CHECK (
        ("status" IN ('active', 'cancelling') AND "terminalStatus" IS NULL
            AND "terminalCompletionSequence" IS NULL AND "terminalResultDigest" IS NULL AND "terminalAt" IS NULL)
        OR ("status" IN ('completed', 'failed', 'cancelled', 'recovery_required')
            AND "terminalStatus" = "status" AND "terminalCompletionSequence" > 0
            AND "terminalResultDigest" IS NOT NULL AND "terminalAt" IS NOT NULL)
    ),
    FOREIGN KEY ("parentWorkflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
    FOREIGN KEY ("childWorkflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
    FOREIGN KEY ("catalogSnapshotId") REFERENCES "workflow_catalog_snapshots" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_run_relation_child" ON "workflow_run_relations" ("childWorkflowRunId");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_run_relation_step_item"
    ON "workflow_run_relations" ("parentWorkflowRunId", "stepId", COALESCE("itemKey", ''));
-- statement
CREATE INDEX "IDX_workflow_run_relation_parent" ON "workflow_run_relations" ("parentWorkflowRunId", "status");
-- statement
CREATE INDEX "IDX_workflow_run_relation_cancellation"
    ON "workflow_run_relations" ("parentWorkflowRunId", "status", "cancellationRequestedAt");
-- statement
CREATE TABLE "workflow_run_reports" (
    "workflowRunId" varchar PRIMARY KEY NOT NULL,
    "state" varchar NOT NULL DEFAULT ('active'),
    "transportMode" varchar NOT NULL DEFAULT ('legacy_message'),
    "messageId" varchar, "renderDigest" varchar,
    "revision" integer NOT NULL DEFAULT (0),
    "observedStatus" varchar, "observedCompletionSequence" integer NOT NULL DEFAULT (0),
    "renderedAt" datetime, "availableAt" datetime NOT NULL,
    "attempts" integer NOT NULL DEFAULT (0),
    "claimToken" varchar, "claimExpiresAt" datetime,
    "lastError" text, "settledAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_run_reports_state"
        CHECK ("state" IN ('active', 'settled', 'failed', 'unsupported')),
    CONSTRAINT "CHK_workflow_run_reports_transport_mode"
        CHECK ("transportMode" IN ('legacy_message', 'slack_stream')),
    CONSTRAINT "CHK_workflow_run_reports_settled_at" CHECK (
        ("state" = 'active' AND "settledAt" IS NULL)
        OR ("state" <> 'active' AND "settledAt" IS NOT NULL)
    ),
    CONSTRAINT "CHK_workflow_run_reports_render_digest"
        CHECK ("renderDigest" IS NULL OR "messageId" IS NOT NULL),
    CONSTRAINT "CHK_workflow_run_reports_counters"
        CHECK ("attempts" >= 0 AND "revision" >= 0 AND "observedCompletionSequence" >= 0),
    CONSTRAINT "CHK_workflow_run_reports_claim" CHECK (
        ("claimToken" IS NULL AND "claimExpiresAt" IS NULL)
        OR ("claimToken" IS NOT NULL AND "claimExpiresAt" IS NOT NULL)
    ),
    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE INDEX "IDX_workflow_run_reports_pending" ON "workflow_run_reports" ("state", "availableAt");
-- statement
CREATE TABLE "workflow_question_sets" (
    "id" varchar PRIMARY KEY NOT NULL, "workflowRunId" varchar NOT NULL, "stepId" varchar NOT NULL,
    "revision" integer NOT NULL DEFAULT (1), "casVersion" integer NOT NULL DEFAULT (0),
    "policy" varchar NOT NULL, "expectedWaiterCount" integer NOT NULL, "quorumThreshold" integer NOT NULL,
    "questionsJson" text NOT NULL, "canonicalAnswerSetJson" text, "canonicalAnswerDigest" varchar,
    "status" varchar NOT NULL, "expiresAt" datetime, "answeredAt" datetime, "terminalSequence" integer,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_question_set_policy" CHECK (
        "policy" IN ('first', 'all', 'quorum') AND "expectedWaiterCount" > 0
        AND "quorumThreshold" > 0 AND "quorumThreshold" <= "expectedWaiterCount"
        AND (("policy" = 'first' AND "quorumThreshold" = 1)
            OR ("policy" = 'all' AND "quorumThreshold" = "expectedWaiterCount")
            OR "policy" = 'quorum')
    ),
    CONSTRAINT "CHK_workflow_question_set_lifecycle" CHECK (
        ("status" = 'open' AND "canonicalAnswerSetJson" IS NULL AND "canonicalAnswerDigest" IS NULL
            AND "answeredAt" IS NULL AND "terminalSequence" IS NULL)
        OR ("status" = 'answered' AND "canonicalAnswerSetJson" IS NOT NULL
            AND "canonicalAnswerDigest" IS NOT NULL AND "answeredAt" IS NOT NULL AND "terminalSequence" > 0)
        OR ("status" IN ('expired', 'cancelled', 'superseded')
            AND "canonicalAnswerSetJson" IS NULL AND "canonicalAnswerDigest" IS NULL
            AND "answeredAt" IS NULL AND "terminalSequence" > 0)
    ),
    CONSTRAINT "CHK_workflow_question_set_revision_values" CHECK ("revision" > 0 AND "casVersion" >= 0),
    UNIQUE ("id", "revision"),
    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_question_set_revision"
    ON "workflow_question_sets" ("workflowRunId", "stepId", "revision");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_question_set_id_revision"
    ON "workflow_question_sets" ("id", "revision");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_question_set_open"
    ON "workflow_question_sets" ("workflowRunId", "stepId") WHERE "status" = 'open';
-- statement
CREATE INDEX "IDX_workflow_question_set_status" ON "workflow_question_sets" ("status", "expiresAt");
-- statement
CREATE TABLE "workflow_question_answers" (
    "id" varchar PRIMARY KEY NOT NULL, "workflowRunId" varchar NOT NULL,
    "questionSetId" varchar NOT NULL, "questionSetRevision" integer NOT NULL,
    "waitRequestId" varchar NOT NULL, "answerOrdinal" integer NOT NULL, "responderUserId" varchar,
    "responseJson" text NOT NULL, "canonicalAnswerJson" text, "canonicalAnswerDigest" varchar,
    "disposition" varchar NOT NULL, "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_question_answer_ordinal" CHECK ("answerOrdinal" > 0 AND "questionSetRevision" > 0),
    CONSTRAINT "CHK_workflow_question_answer_disposition" CHECK (
        "disposition" IN ('accepted', 'rejected_wrong_waiter', 'rejected_stale_revision',
            'rejected_terminal', 'rejected_superseded', 'rejected_malformed', 'rejected_duplicate')
    ),
    CONSTRAINT "CHK_workflow_question_answer_canonical" CHECK (
        ("disposition" = 'accepted' AND "canonicalAnswerJson" IS NOT NULL AND "canonicalAnswerDigest" IS NOT NULL)
        OR ("disposition" <> 'accepted' AND "canonicalAnswerJson" IS NULL AND "canonicalAnswerDigest" IS NULL)
    ),
    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
    FOREIGN KEY ("questionSetId", "questionSetRevision")
        REFERENCES "workflow_question_sets" ("id", "revision") ON DELETE CASCADE ON UPDATE NO ACTION,
    FOREIGN KEY ("waitRequestId") REFERENCES "wait_requests" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_question_answer_ordinal"
    ON "workflow_question_answers" ("questionSetId", "answerOrdinal");
-- statement
CREATE INDEX "IDX_workflow_question_answer_run" ON "workflow_question_answers" ("workflowRunId", "questionSetId");
-- statement
CREATE INDEX "IDX_workflow_question_answer_wait" ON "workflow_question_answers" ("waitRequestId", "disposition");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_question_answer_wait_accepted"
    ON "workflow_question_answers" ("questionSetId", "waitRequestId") WHERE "disposition" = 'accepted';
-- statement
CREATE UNIQUE INDEX "UQ_workflow_question_answer_responder"
    ON "workflow_question_answers" ("questionSetId", "responderUserId")
    WHERE "disposition" = 'accepted' AND "responderUserId" IS NOT NULL;
-- statement
CREATE TABLE "workflow_external_evaluations" (
    "id" varchar PRIMARY KEY NOT NULL, "workflowRunId" varchar NOT NULL, "submissionKey" varchar NOT NULL,
    "requestHash" varchar NOT NULL, "evaluatorExecutionId" varchar, "manifestId" varchar,
    "manifestDigest" varchar, "requestJson" text NOT NULL, "responseJson" text,
    "responseSignature" varchar, "costNanoUsd" integer, "status" varchar NOT NULL,
    "attempts" integer NOT NULL DEFAULT (0), "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT "CHK_workflow_external_evaluation_status"
        CHECK ("status" IN ('pending', 'submitted', 'completed', 'ambiguous', 'failed')),
    CONSTRAINT "CHK_workflow_external_evaluation_attempts" CHECK ("attempts" >= 0),
    CONSTRAINT "CHK_workflow_external_evaluation_manifest" CHECK (
        ("manifestId" IS NULL AND "manifestDigest" IS NULL)
        OR ("manifestId" IS NOT NULL AND "manifestDigest" IS NOT NULL)
    ),
    CONSTRAINT "CHK_workflow_external_evaluation_completed" CHECK (
        "status" <> 'completed' OR ("evaluatorExecutionId" IS NOT NULL AND "manifestId" IS NOT NULL
            AND "manifestDigest" IS NOT NULL AND "responseJson" IS NOT NULL AND "responseSignature" IS NOT NULL)
    ),
    FOREIGN KEY ("workflowRunId") REFERENCES "workflow_runs" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
-- statement
CREATE UNIQUE INDEX "UQ_workflow_external_evaluation_submission"
    ON "workflow_external_evaluations" ("submissionKey");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_external_evaluation_request"
    ON "workflow_external_evaluations" ("submissionKey", "requestHash");
-- statement
CREATE UNIQUE INDEX "UQ_workflow_external_evaluation_execution"
    ON "workflow_external_evaluations" ("submissionKey", "evaluatorExecutionId")
    WHERE "evaluatorExecutionId" IS NOT NULL;
-- statement
CREATE UNIQUE INDEX "UQ_workflow_external_evaluation_manifest"
    ON "workflow_external_evaluations" ("manifestId") WHERE "manifestId" IS NOT NULL;
-- statement
CREATE INDEX "IDX_workflow_external_evaluation_run" ON "workflow_external_evaluations" ("workflowRunId");
-- statement
CREATE TRIGGER "TRG_workflow_step_states_fence_insert"
BEFORE INSERT ON "workflow_step_states"
WHEN NOT EXISTS (
    SELECT 1 FROM "workflow_runs" AS "run"
    WHERE "run"."id" = NEW."workflowRunId"
        AND "run"."workflowSource" IN ('catalog', 'dynamic')
        AND "run"."status" IN ('running', 'waiting', 'cancelling', 'recovery_required')
        AND "run"."executionEpoch" = NEW."executionEpoch" AND "run"."leaseToken" = NEW."leaseToken"
)
BEGIN SELECT RAISE(ABORT, 'workflow step attempt lost its execution fence'); END;
-- statement
CREATE TRIGGER "TRG_workflow_step_states_fence_update"
BEFORE UPDATE ON "workflow_step_states"
WHEN NOT EXISTS (
    SELECT 1 FROM "workflow_runs" AS "run"
    WHERE "run"."id" = NEW."workflowRunId"
        AND "run"."workflowSource" IN ('catalog', 'dynamic')
        AND "run"."status" IN ('running', 'waiting', 'cancelling', 'recovery_required')
        AND "run"."executionEpoch" = NEW."executionEpoch" AND "run"."leaseToken" = NEW."leaseToken"
)
BEGIN SELECT RAISE(ABORT, 'workflow step attempt lost its execution fence'); END;
-- statement
CREATE TRIGGER "TRG_workflow_provider_attempt_fence_insert"
BEFORE INSERT ON "workflow_provider_attempts"
WHEN NOT EXISTS (
    SELECT 1 FROM "workflow_runs" AS "run"
    WHERE "run"."id" = NEW."workflowRunId"
        AND "run"."workflowSource" IN ('catalog', 'dynamic')
        AND "run"."status" IN ('running', 'cancelling', 'recovery_required')
        AND "run"."executionEpoch" = NEW."executionEpoch" AND "run"."leaseToken" = NEW."leaseToken"
)
BEGIN SELECT RAISE(ABORT, 'workflow provider attempt lost its execution fence'); END;
-- statement
CREATE TRIGGER "TRG_workflow_provider_attempt_fence_update"
BEFORE UPDATE ON "workflow_provider_attempts"
WHEN NOT EXISTS (
    SELECT 1 FROM "workflow_runs" AS "run"
    WHERE "run"."id" = NEW."workflowRunId"
        AND "run"."workflowSource" IN ('catalog', 'dynamic')
        AND "run"."status" IN ('running', 'cancelling', 'recovery_required')
        AND "run"."executionEpoch" = NEW."executionEpoch" AND "run"."leaseToken" = NEW."leaseToken"
)
BEGIN SELECT RAISE(ABORT, 'workflow provider attempt lost its execution fence'); END;
-- statement
CREATE TRIGGER "TRG_workflow_run_relation_fence_insert"
BEFORE INSERT ON "workflow_run_relations"
WHEN NOT EXISTS (
    SELECT 1 FROM "workflow_runs" AS "parent"
    INNER JOIN "workflow_runs" AS "child" ON "child"."id" = NEW."childWorkflowRunId"
    WHERE "parent"."id" = NEW."parentWorkflowRunId" AND NEW."status" = 'active'
        AND (
            ("parent"."workflowSource" = 'catalog' AND "child"."workflowSource" = 'catalog')
            OR (
                "parent"."workflowSource" = 'dynamic' AND "child"."workflowSource" = 'dynamic'
                AND "parent"."dynamicWorkflowDefinitionId" = "child"."dynamicWorkflowDefinitionId"
                AND "parent"."dynamicWorkflowDefinitionDigest" = "child"."dynamicWorkflowDefinitionDigest"
            )
        )
        AND "parent"."status" IN ('running', 'waiting') AND "child"."status" IN ('queued', 'running', 'waiting')
        AND "parent"."cancellationRequestedAt" IS NULL AND "child"."cancellationRequestedAt" IS NULL
        AND "parent"."catalogSnapshotId" = NEW."catalogSnapshotId"
        AND "child"."catalogSnapshotId" = NEW."catalogSnapshotId"
        AND "parent"."executionEpoch" = NEW."parentExecutionEpoch"
        AND "child"."executionEpoch" = NEW."childExecutionEpoch"
        AND length("parent"."leaseToken") > 0 AND datetime("parent"."lockExpiresAt") > datetime('now')
        AND "parent"."scope" = "child"."scope" AND "parent"."ownerUserId" IS "child"."ownerUserId"
        AND "parent"."direction" IS "child"."direction"
        AND "parent"."createdByUserId" = "child"."createdByUserId"
)
BEGIN SELECT RAISE(ABORT, 'workflow run relation lost its creation execution fence'); END;
-- statement
CREATE TRIGGER "TRG_workflow_run_relation_immutable_update"
BEFORE UPDATE ON "workflow_run_relations"
WHEN NEW."parentWorkflowRunId" IS NOT OLD."parentWorkflowRunId"
    OR NEW."childWorkflowRunId" IS NOT OLD."childWorkflowRunId"
    OR NEW."catalogSnapshotId" IS NOT OLD."catalogSnapshotId"
    OR NEW."stepId" IS NOT OLD."stepId" OR NEW."itemKey" IS NOT OLD."itemKey"
    OR NEW."parentExecutionEpoch" IS NOT OLD."parentExecutionEpoch"
BEGIN SELECT RAISE(ABORT, 'workflow run relation identity is immutable'); END;
-- statement
CREATE TRIGGER "TRG_workflow_run_relation_epoch_update"
BEFORE UPDATE OF "childExecutionEpoch" ON "workflow_run_relations"
WHEN NEW."childExecutionEpoch" <> OLD."childExecutionEpoch"
    AND NOT (
        NEW."childExecutionEpoch" = OLD."childExecutionEpoch" + 1
        AND NEW."status" = OLD."status" AND OLD."status" IN ('active', 'cancelling')
        AND EXISTS (
            SELECT 1 FROM "workflow_runs" AS "child"
            WHERE "child"."id" = NEW."childWorkflowRunId"
                AND "child"."catalogSnapshotId" = NEW."catalogSnapshotId"
                AND "child"."executionEpoch" = NEW."childExecutionEpoch"
                AND length("child"."leaseToken") > 0 AND datetime("child"."lockExpiresAt") > datetime('now')
                AND ((NEW."status" = 'active' AND "child"."status" = 'running'
                        AND "child"."cancellationRequestedAt" IS NULL)
                    OR (NEW."status" = 'cancelling' AND "child"."status" = 'cancelling'
                        AND "child"."cancellationRequestedAt" IS NOT NULL))
        )
    )
BEGIN SELECT RAISE(ABORT, 'workflow run relation lost its child execution fence'); END;
-- statement
CREATE TRIGGER "TRG_workflow_run_relation_terminal_update"
BEFORE UPDATE OF "status", "terminalStatus", "terminalCompletionSequence", "terminalResultDigest", "terminalAt"
ON "workflow_run_relations"
WHEN NEW."status" IN ('completed', 'failed', 'cancelled', 'recovery_required')
    AND NOT (
        OLD."status" IN ('active', 'cancelling') AND NEW."terminalStatus" = NEW."status"
        AND EXISTS (
            SELECT 1 FROM "workflow_runs" AS "child"
            WHERE "child"."id" = NEW."childWorkflowRunId"
                AND "child"."catalogSnapshotId" = NEW."catalogSnapshotId"
                AND "child"."status" = NEW."status"
                AND "child"."executionEpoch" = NEW."childExecutionEpoch"
                AND "child"."completionSequence" = NEW."terminalCompletionSequence"
                AND "child"."resultEnvelopeJson" IS NOT NULL AND "child"."finishedAt" = NEW."terminalAt"
        )
    )
BEGIN SELECT RAISE(ABORT, 'workflow run relation terminal attestation does not match child run'); END;
-- statement
CREATE TRIGGER "TRG_integration_connections_immutable_ref"
BEFORE UPDATE OF "connectionRef" ON "integration_connections"
WHEN NEW."connectionRef" <> OLD."connectionRef"
BEGIN SELECT RAISE(ABORT, 'integration connection ref is immutable'); END;
-- statement
CREATE TRIGGER "TRG_integration_connections_immutable_package_binding"
BEFORE UPDATE OF "packageName", "packageVersion", "credentialSchemaVersion", "configRevision"
ON "integration_connections"
WHEN NEW."packageName" <> OLD."packageName" OR NEW."packageVersion" <> OLD."packageVersion"
    OR NEW."credentialSchemaVersion" <> OLD."credentialSchemaVersion"
    OR NEW."configRevision" <> OLD."configRevision"
BEGIN SELECT RAISE(ABORT, 'integration connection package binding is immutable'); END;
-- statement
CREATE TRIGGER "TRG_integration_connections_no_hard_delete"
BEFORE DELETE ON "integration_connections"
BEGIN SELECT RAISE(ABORT, 'integration connections cannot be hard-deleted'); END;
-- statement
CREATE TRIGGER "TRG_integration_connections_tombstone_permanent"
BEFORE UPDATE ON "integration_connections"
WHEN OLD."tombstonedAt" IS NOT NULL
    AND (NEW."tombstonedAt" IS NULL OR NEW."state" <> 'tombstoned'
        OR NEW."normalizedAlias" <> OLD."normalizedAlias" OR NEW."ownerKind" <> OLD."ownerKind"
        OR NEW."ownerId" <> OLD."ownerId" OR NEW."provider" <> OLD."provider")
BEGIN SELECT RAISE(ABORT, 'integration connection tombstone is permanent'); END;
`.trim().split('\n-- statement\n').map((statement) => statement.trim());
