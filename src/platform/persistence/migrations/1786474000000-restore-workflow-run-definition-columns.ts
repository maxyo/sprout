import {type MigrationInterface, type QueryRunner} from 'typeorm';

/**
 * `1786468000000-remove-workflow-catalog-snapshots` originally dropped the four
 * definition columns from `workflow_runs`, and the fresh baseline was later
 * edited in place to stop creating `workflow_budget_accounts` with the old
 * action/function counters. A database created before those edits is therefore
 * short six columns and carries four that no longer exist, and the workflow
 * engine cannot even poll it: `no such column: run.workflowConfigId`.
 *
 * Editing an applied migration does not reach an applied database, so the
 * divergence is repaired here instead.
 *
 * The dropped columns held the run's definition identity and its encrypted
 * executable snapshot. Nothing can reconstruct them, so every run that predates
 * this migration is unresumable in fact, not merely in form. Rather than invent
 * identifiers or an empty JSON object to satisfy the restored NOT NULL and CHECK
 * constraints, the affected rows are deleted and their children go with them
 * through the existing ON DELETE CASCADE. A run still in flight is a different
 * matter: deleting one silently would drop work the operator does not know is
 * gone, so this fails closed and asks them to drain first.
 */
const NON_TERMINAL_RUN_STATES = ['pending', 'running', 'waiting'] as const;

export class RestoreWorkflowRunDefinitionColumns1786474000000 implements MigrationInterface {
    name = 'RestoreWorkflowRunDefinitionColumns1786474000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await this.restoreWorkflowRunDefinitionColumns(queryRunner);
        await this.restoreBudgetToolCallCounters(queryRunner);
    }

    down(): Promise<void> {
        // Re-dropping the columns would reintroduce the state this repairs, and
        // the deleted runs cannot come back either way.
        return Promise.reject(
            new Error('RestoreWorkflowRunDefinitionColumns1786474000000 is irreversible.'),
        );
    }

    private async restoreWorkflowRunDefinitionColumns(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('workflow_runs')) return;
        if (await queryRunner.hasColumn('workflow_runs', 'workflowConfigId')) return;

        const inFlight = await queryRunner.query(
            `SELECT COUNT(*) AS "count" FROM "workflow_runs" WHERE "status" IN (${
                NON_TERMINAL_RUN_STATES.map(() => '?').join(', ')
            })`,
            [...NON_TERMINAL_RUN_STATES],
        ) as readonly {count: number | string}[];
        const pending = Number(inFlight[0]?.count ?? 0);
        if (pending > 0) {
            throw new Error(
                `Cannot restore workflow run definition columns while ${pending} run(s) are `
                + 'still in flight: their executable snapshot was already dropped, so they can '
                + 'neither be migrated nor resumed. Drain or cancel them, then deploy again.',
            );
        }

        // Every remaining row predates the dropped columns, so none of them can
        // satisfy CHK_workflow_runs_definition_source. Children follow by cascade.
        await queryRunner.query('DELETE FROM "workflow_runs"');

        // Rebuilt rather than altered: SQLite demands a default for a NOT NULL
        // column added by ALTER, and that default would stay in the schema
        // forever, leaving this database subtly unlike a freshly created one --
        // which is the exact class of drift being repaired here.
        await queryRunner.query('DROP TABLE "workflow_runs"');
        await queryRunner.query(WORKFLOW_RUNS_TABLE_DDL);

        for (const statement of WORKFLOW_RUNS_INDEX_DDL) {
            await queryRunner.query(statement);
        }
        // Dropping the table took its trigger with it.
        await queryRunner.query(WORKFLOW_RUNS_TRIGGER_DDL);
    }

    private async restoreBudgetToolCallCounters(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('workflow_budget_accounts')) return;
        if (await queryRunner.hasColumn('workflow_budget_accounts', 'maxToolCalls')) return;

        // The accounts belong to runs this migration already deleted, and the
        // table is rebuilt rather than altered because the CHECK constraint
        // names the old counters.
        await queryRunner.query('DELETE FROM "workflow_budget_accounts"');
        await queryRunner.query('DROP TABLE "workflow_budget_accounts"');
        await queryRunner.query(BUDGET_ACCOUNTS_TABLE_DDL);
        await queryRunner.query(
            'CREATE UNIQUE INDEX "UQ_workflow_budget_account_run" '
            + 'ON "workflow_budget_accounts" ("workflowRunId")',
        );
        await queryRunner.query(
            'CREATE INDEX "IDX_workflow_budget_account_trace" '
            + 'ON "workflow_budget_accounts" ("workflowRunId", "createdAt" DESC)',
        );
    }
}

const WORKFLOW_RUNS_TABLE_DDL = `CREATE TABLE "workflow_runs" ("id" varchar PRIMARY KEY NOT NULL, "workflowName" varchar NOT NULL, "scope" varchar NOT NULL, "ownerUserId" varchar, "direction" varchar, "createdByUserId" varchar NOT NULL, "workflowConfigId" varchar, "dynamicWorkflowDefinitionId" varchar, "dynamicWorkflowDefinitionDigest" varchar, "idempotencyScope" varchar, "idempotencyKey" varchar, "idempotencyRequestHash" varchar, "catalogSnapshotId" varchar NOT NULL, "workflowSource" varchar NOT NULL DEFAULT ('catalog'), "launchChannel" varchar, "launchChannelId" varchar, "launchThreadId" varchar, "launchExternalUserId" varchar, "launchTenantId" varchar, "launchIsDirectMessage" boolean NOT NULL DEFAULT (0), "leaseOwnerId" varchar NOT NULL, "executionEpoch" integer NOT NULL DEFAULT (0), "leaseToken" varchar NOT NULL DEFAULT (''), "executionPhase" varchar NOT NULL DEFAULT ('source'), "resumeRequestedAt" datetime, "completionMode" varchar, "executableSnapshotJson" text NOT NULL, "launchExecutableDigest" varchar NOT NULL, "launchInputDigest" varchar NOT NULL, "launchCapabilityDigest" varchar NOT NULL, "launchPolicyDigest" varchar NOT NULL, "dynamicLaunchApprovalAttestationJson" text, "heartbeatAt" datetime NOT NULL, "lockExpiresAt" datetime NOT NULL, "status" varchar NOT NULL, "workflowConfigJson" text NOT NULL, "inputsJson" text NOT NULL, "callerContextJson" text NOT NULL, "triggerAncestryJson" text NOT NULL DEFAULT ('[]'), "connectionBindingsJson" text NOT NULL, "runtimePolicyJson" text NOT NULL, "outputsJson" text, "pendingPromptJson" text, "error" text, "cancellationRequestedAt" datetime, "resultEnvelopeJson" text NOT NULL, "completionSequence" integer NOT NULL DEFAULT (0), "recoveryJson" text, "startedAt" datetime, "finishedAt" datetime, "createdAt" datetime NOT NULL DEFAULT (datetime('now')), "updatedAt" datetime NOT NULL DEFAULT (datetime('now')), "conversationTraceId" varchar, "workflowDisplayName" varchar, "workflowDescription" text, "catalogLaunchApprovalAttestationJson" text, CONSTRAINT "CHK_workflow_runs_source" CHECK (("workflowSource" IN ('catalog', 'dynamic'))), CONSTRAINT "CHK_workflow_runs_counters" CHECK (("executionEpoch" >= 0 AND "completionSequence" >= 0)), CONSTRAINT "CHK_workflow_runs_definition_source" CHECK ((
                "workflowSource" = 'catalog'
                AND "workflowConfigId" IS NOT NULL
                AND "dynamicWorkflowDefinitionId" IS NULL
                AND "dynamicWorkflowDefinitionDigest" IS NULL
                AND "dynamicLaunchApprovalAttestationJson" IS NULL
            ) OR (
                "workflowSource" = 'dynamic'
                AND "workflowConfigId" IS NULL
                AND "dynamicWorkflowDefinitionId" IS NOT NULL
                AND "dynamicWorkflowDefinitionDigest" IS NOT NULL
                AND "dynamicLaunchApprovalAttestationJson" IS NOT NULL
                AND json_valid("dynamicLaunchApprovalAttestationJson")
                AND json_type("dynamicLaunchApprovalAttestationJson") = 'object'
            )))`;

const WORKFLOW_RUNS_INDEX_DDL = [
    "CREATE INDEX \"IDX_workflow_runs_conversation_trace\" ON \"workflow_runs\" (\"conversationTraceId\", \"createdAt\")",
    "CREATE UNIQUE INDEX \"UQ_workflow_runs_idempotency_scope_key\" ON \"workflow_runs\" (\"idempotencyScope\", \"idempotencyKey\") WHERE \"idempotencyKey\" IS NOT NULL",
    "CREATE INDEX \"IDX_workflow_runs_catalog_definition\" ON \"workflow_runs\" (\"workflowConfigId\", \"catalogSnapshotId\")",
    "CREATE INDEX \"IDX_workflow_runs_catalog_snapshot\" ON \"workflow_runs\" (\"catalogSnapshotId\")",
    "CREATE INDEX \"IDX_workflow_runs_direction\" ON \"workflow_runs\" (\"scope\", \"direction\")",
    "CREATE INDEX \"IDX_workflow_runs_owner\" ON \"workflow_runs\" (\"scope\", \"ownerUserId\")",
    "CREATE INDEX \"IDX_workflow_runs_workflow\" ON \"workflow_runs\" (\"workflowName\")",
    "CREATE INDEX \"IDX_workflow_runs_lease\" ON \"workflow_runs\" (\"status\", \"lockExpiresAt\")",
    "CREATE INDEX \"IDX_workflow_runs_status\" ON \"workflow_runs\" (\"status\")",
] as const;

const WORKFLOW_RUNS_TRIGGER_DDL = `CREATE TRIGGER "TRG_workflow_runs_display_metadata_immutable"
                BEFORE UPDATE OF "workflowDisplayName", "workflowDescription"
                ON "workflow_runs"
                WHEN NEW."workflowDisplayName" IS NOT OLD."workflowDisplayName"
                    OR NEW."workflowDescription" IS NOT OLD."workflowDescription"
                BEGIN
                    SELECT RAISE(ABORT, 'workflow run display metadata is immutable');
                END`;

const BUDGET_ACCOUNTS_TABLE_DDL = `CREATE TABLE "workflow_budget_accounts" (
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
)`;
