import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {
    LlmContinuationEntity,
    LlmContinuationRevocationEntity,
} from '../../src/platform/persistence/entities/llm-continuation.entity';
import {
    FreshBaseline1786300000000,
} from '../../src/platform/persistence/migrations/1786300000000-fresh-baseline';
import {DatabaseResetRequiredError} from '../../src/platform/persistence/database-reset-required.error';
import {LlmContinuationRepository} from '../../src/platform/persistence/repositories/llm-continuation.repository';

const QueryPlanRowSchema = z.object({detail: z.string()}).passthrough();
const SqliteNameRowSchema = z.object({name: z.string()}).passthrough();

const APPLICATION_TABLES = [
    'agent_action_events',
    'agent_conversation_bindings',
    'approval_delivery_outbox',
    'dynamic_workflow_definitions',
    'integration_connections',
    'integration_oauth_states',
    'llm_continuation_revocations',
    'llm_continuations',
    'memory_formation_jobs',
    'oauth_credentials',
    'resume_events',
    'runs',
    'scheduled_workflow_runs',
    'scheduled_workflows',
    'storage_lifecycle_pins',
    'storages',
    'teams',
    'tool_call_logs',
    'trigger_audit_records',
    'trigger_idempotency_keys',
    'user_identities',
    'users',
    'wait_requests',
    'workflow_action_journal',
    'workflow_action_sets',
    'workflow_approval_uses',
    'workflow_budget_accounts',
    'workflow_catalog_contracts',
    'workflow_catalog_package_modules',
    'workflow_catalog_packages',
    'workflow_catalog_snapshots',
    'workflow_communication_messages',
    'workflow_configs',
    'workflow_external_evaluations',
    'workflow_provider_attempts',
    'workflow_question_answers',
    'workflow_question_sets',
    'workflow_result_outbox',
    'workflow_run_relations',
    'workflow_run_reports',
    'workflow_runs',
    'workflow_session_checkpoints',
    'workflow_step_states',
];

const TRIGGERS = [
    'TRG_dynamic_workflow_definition_quota',
    'TRG_integration_connections_immutable_package_binding',
    'TRG_integration_connections_immutable_ref',
    'TRG_integration_connections_no_hard_delete',
    'TRG_integration_connections_tombstone_permanent',
    'TRG_llm_continuations_immutable',
    'TRG_workflow_provider_attempt_fence_insert',
    'TRG_workflow_provider_attempt_fence_update',
    'TRG_workflow_run_relation_epoch_update',
    'TRG_workflow_run_relation_fence_insert',
    'TRG_workflow_run_relation_immutable_update',
    'TRG_workflow_run_relation_terminal_update',
    'TRG_workflow_session_checkpoint_immutable',
    'TRG_workflow_step_states_fence_insert',
    'TRG_workflow_step_states_fence_update',
];

void test('fresh baseline creates only the final manifest and schema invariants', async (t) => {
    const {databasePath, cleanup} = temporaryDatabase();
    t.after(cleanup);
    const dataSource = await createBaselineDataSource(databasePath);
    t.after(async () => dataSource.destroy());

    const tables = await sqliteNames(dataSource, 'table', ['migrations', 'sqlite_sequence']);
    assert.deepEqual(tables, APPLICATION_TABLES);
    assert.deepEqual(await sqliteNames(dataSource, 'trigger'), TRIGGERS);
    assert.deepEqual(await dataSource.query('PRAGMA foreign_key_check'), []);
    assert.deepEqual(
        await dataSource.query('SELECT COUNT(*) AS "count" FROM "workflow_catalog_snapshots"'),
        [{count: 0}],
    );

    for (const [table, missingColumns] of [
        ['workflow_budget_accounts', [
            'maxRetries',
            'retries',
            'maxActions',
            'actions',
            'maxFunctionCalls',
            'functionCalls',
        ]],
        ['workflow_runs', [
            'sourceType',
            'sourceId',
            'sourceRevision',
            'sourceIntegrity',
            'packageSnapshotDigest',
            'signatureVerificationJson',
            'conversationTraceId',
            'workflowDisplayName',
            'workflowDescription',
        ]],
        ['runs', ['errorCode', 'errorMessage', 'errorAt', 'workflowStepAttemptId']],
        ['tool_call_logs', ['errorCode', 'errorMessage', 'errorAt']],
        ['workflow_step_states', ['inputJson']],
        ['wait_requests', ['legacyApprovalId', 'grantScope', 'grantExpiresAt']],
        ['llm_continuations', ['historyJson', 'revision', 'updatedAt']],
        ['workflow_catalog_packages', ['sourceType', 'sourceId', 'sourceRevision', 'sourceIntegrity']],
    ] as const) {
        const columns = await tableColumns(dataSource, table);
        for (const column of missingColumns) assert.equal(columns.has(column), false, `${table}.${column}`);
    }
    assert.deepEqual(await tableColumns(dataSource, 'oauth_credentials'), new Set([
        'provider', 'userId', 'accessToken', 'refreshToken', 'idToken', 'expiresAt', 'createdAt', 'updatedAt',
    ]));
    assert.ok((await tableColumns(dataSource, 'users')).has('onboardingCompletedAt'));
    assert.ok((await tableColumns(dataSource, 'users')).has('timezone'));
    assert.ok((await tableColumns(dataSource, 'workflow_runs')).has('triggerAncestryJson'));
    assert.ok((await tableColumns(dataSource, 'workflow_runs')).has('dynamicWorkflowDefinitionId'));
    assert.ok((await tableColumns(dataSource, 'workflow_runs')).has('dynamicWorkflowDefinitionDigest'));
    assert.ok((await tableColumns(dataSource, 'workflow_runs')).has('dynamicLaunchApprovalAttestationJson'));
    assert.ok((await tableColumns(dataSource, 'workflow_budget_accounts')).has('maxToolCalls'));
    assert.ok((await tableColumns(dataSource, 'workflow_budget_accounts')).has('toolCalls'));
    assert.deepEqual(await tableColumns(dataSource, 'agent_conversation_bindings'), new Set([
        'id',
        'callerAgent',
        'principalUserId',
        'teamKey',
        'targetAgent',
        'headContinuationId',
        'revision',
        'leaseToken',
        'leaseExpiresAt',
        'expiresAt',
        'createdAt',
        'updatedAt',
    ]));
    assert.deepEqual(await tableColumns(dataSource, 'dynamic_workflow_definitions'), new Set([
        'id',
        'conversationBindingId',
        'ownerUserId',
        'ownerTeamId',
        'workflowName',
        'description',
        'sourceDigest',
        'definitionDigest',
        'graphDigest',
        'catalogSnapshotId',
        'catalogSnapshotHash',
        'packageActivationDigest',
        'capabilityDigest',
        'inputSchemaJson',
        'outputSchemaJson',
        'encryptedDefinition',
        'createdAt',
    ]));
    assert.ok((await tableColumns(dataSource, 'scheduled_workflows')).has('definitionJson'));
    assert.ok((await tableColumns(dataSource, 'scheduled_workflows')).has('failureCount'));
    assert.deepEqual(await tableColumns(dataSource, 'llm_continuation_revocations'), new Set([
        'continuationId', 'revokedAt',
    ]));
    assert.deepEqual(await tableColumns(dataSource, 'memory_formation_jobs'), new Set([
        'id',
        'observationKey',
        'curatorVersion',
        'reconcileModel',
        'sourceRunId',
        'sourceAgentName',
        'teamId',
        'sourceContinuationId',
        'sourceContinuationStateDigest',
        'evidenceRegistryJson',
        'sourceProvider',
        'sourceModel',
        'sourceReasoningEffort',
        'sourceLlmParametersJson',
        'requestingUserId',
        'credentialOwnerUserId',
        'credentialSource',
        'memoryDefinitionDigest',
        'seedContinuationId',
        'seedContinuationStateDigest',
        'attemptContinuationId',
        'attemptContinuationStateDigest',
        'status',
        'availableAt',
        'attempts',
        'leaseEpoch',
        'leaseOwnerId',
        'leaseToken',
        'leaseExpiresAt',
        'candidatesJson',
        'decisionsJson',
        'publishedEntryCount',
        'publicationPlanJson',
        'publicationReceiptJson',
        'phaseTelemetryJson',
        'errorCode',
        'errorMessage',
        'errorAt',
        'startedAt',
        'finishedAt',
        'expiresAt',
        'createdAt',
        'updatedAt',
    ]));
    assert.equal(tables.includes('tasks'), false);
    assert.equal(tables.includes('storage_workflow_bindings'), false);
    assert.equal(tables.includes('workflow_metric_name_allocations'), false);
});

void test('fresh baseline repeats normally but rejects every legacy application database', async (t) => {
    const fresh = temporaryDatabase();
    t.after(fresh.cleanup);
    const first = await createBaselineDataSource(fresh.databasePath);
    await first.query(`INSERT INTO "teams" ("teamId", "name") VALUES ('team-1', 'Team 1')`);
    await first.query(`INSERT INTO "users" ("userId", "teamId") VALUES ('user-1', 'team-1')`);
    await first.destroy();

    const restarted = await createBaselineDataSource(fresh.databasePath);
    assert.deepEqual(await restarted.query('SELECT "userId" FROM "users"'), [{userId: 'user-1'}]);
    assert.deepEqual(await restarted.query('SELECT "name" FROM "migrations"'), [{name: 'FreshBaseline1786300000000'}]);
    await restarted.destroy();

    const legacy = temporaryDatabase();
    t.after(legacy.cleanup);
    const legacySource = new DataSource({type: 'better-sqlite3', database: legacy.databasePath});
    await legacySource.initialize();
    await legacySource.query('CREATE TABLE "tasks" ("id" varchar PRIMARY KEY NOT NULL)');
    await legacySource.destroy();

    const rejected = new DataSource({
        type: 'better-sqlite3',
        database: legacy.databasePath,
        migrations: [FreshBaseline1786300000000],
        migrationsRun: true,
        synchronize: false,
    });
    await assert.rejects(
        () => rejected.initialize(),
        (error: unknown) => error instanceof DatabaseResetRequiredError
            && error.code === 'database_reset_required'
            && error.message.includes('tasks'),
    );
    if (rejected.isInitialized) await rejected.destroy();
});

void test('conversation bindings own dynamic definitions while launched runs retain independent snapshots', async (t) => {
    const {databasePath, cleanup} = temporaryDatabase();
    t.after(cleanup);
    const dataSource = await createBaselineDataSource(databasePath);
    t.after(async () => dataSource.destroy());

    const digest = `sha256:${'d'.repeat(64)}`;
    await insertCatalog(dataSource, 'dynamic-snapshot', digest);
    await insertContinuation(dataSource, {
        id: 'workflow-master-head',
        parentId: null,
        usage: 'interactive',
        agentName: 'workflow-master',
        digest,
    });

    await assert.rejects(
        () => dataSource.query(`
            INSERT INTO "agent_conversation_bindings" (
                "id", "callerAgent", "principalUserId", "teamKey", "targetAgent",
                "leaseToken", "expiresAt"
            ) VALUES (
                'invalid-binding', 'assistant', 'user-1', 'team-1', 'workflow-master',
                'lease-without-expiry', datetime('now', '+90 days')
            )
        `),
        /CHECK constraint failed/u,
    );
    await assert.rejects(
        () => dataSource.query(`
            INSERT INTO "agent_conversation_bindings" (
                "id", "callerAgent", "principalUserId", "teamKey", "targetAgent",
                "revision", "expiresAt"
            ) VALUES (
                'negative-revision-binding', 'assistant', 'user-2', 'team-1', 'workflow-master',
                -1, datetime('now', '+90 days')
            )
        `),
        /CHECK constraint failed/u,
    );
    await dataSource.query(`
        INSERT INTO "agent_conversation_bindings" (
            "id", "callerAgent", "principalUserId", "teamKey", "targetAgent",
            "headContinuationId", "expiresAt"
        ) VALUES (
            'binding-1', 'assistant', 'user-1', 'team-1', 'workflow-master',
            'workflow-master-head', datetime('now', '+90 days')
        )
    `);
    await assert.rejects(
        () => dataSource.query(`
            INSERT INTO "agent_conversation_bindings" (
                "id", "callerAgent", "principalUserId", "teamKey", "targetAgent", "expiresAt"
            ) VALUES (
                'binding-duplicate', 'assistant', 'user-1', 'team-1', 'workflow-master',
                datetime('now', '+90 days')
            )
        `),
        /UNIQUE constraint failed/u,
    );
    await assert.rejects(
        () => dataSource.query(
            'DELETE FROM "llm_continuations" WHERE "id" = ?',
            ['workflow-master-head'],
        ),
        /FOREIGN KEY constraint failed/u,
    );

    await dataSource.query(`
        INSERT INTO "dynamic_workflow_definitions" (
            "id", "conversationBindingId", "ownerUserId", "ownerTeamId", "workflowName",
            "description", "sourceDigest", "definitionDigest", "graphDigest", "catalogSnapshotId",
            "catalogSnapshotHash", "packageActivationDigest", "capabilityDigest",
            "inputSchemaJson", "outputSchemaJson", "encryptedDefinition"
        ) VALUES (
            'dynamic-definition-1', 'binding-1', 'user-1', 'team-1', 'create-task',
            'Create a task', ?, ?, ?, 'dynamic-snapshot', 'dynamic-snapshot-hash', ?, ?,
            '{"type":"object"}', '{"type":"object"}', 'cipher'
        )
    `, [digest, digest, digest, digest, digest]);
    await assert.rejects(
        () => dataSource.query(`
            INSERT INTO "dynamic_workflow_definitions" (
                "id", "conversationBindingId", "ownerUserId", "workflowName",
                "sourceDigest", "definitionDigest", "graphDigest", "catalogSnapshotId",
                "catalogSnapshotHash", "packageActivationDigest", "capabilityDigest",
                "inputSchemaJson", "outputSchemaJson", "encryptedDefinition"
            ) VALUES (
                'dynamic-definition-duplicate', 'binding-1', 'user-1', 'another-name',
                ?, ?, ?, 'dynamic-snapshot', 'dynamic-snapshot-hash', ?, ?, '{}', '{}', 'cipher'
            )
        `, [digest, digest, digest, digest, digest]),
        /UNIQUE constraint failed/u,
    );
    await dataSource.query(`
        WITH RECURSIVE "sequence"("value") AS (
            SELECT 2
            UNION ALL
            SELECT "value" + 1 FROM "sequence" WHERE "value" < 128
        )
        INSERT INTO "dynamic_workflow_definitions" (
            "id", "conversationBindingId", "ownerUserId", "ownerTeamId", "workflowName",
            "sourceDigest", "definitionDigest", "graphDigest", "catalogSnapshotId",
            "catalogSnapshotHash", "packageActivationDigest", "capabilityDigest",
            "inputSchemaJson", "outputSchemaJson", "encryptedDefinition"
        )
        SELECT
            'dynamic-definition-' || "value", 'binding-1', 'user-1', 'team-1',
            'workflow-' || "value", ?, 'definition-' || "value", ?, 'dynamic-snapshot',
            'dynamic-snapshot-hash', ?, ?, '{}', '{}', 'cipher'
        FROM "sequence"
    `, [digest, digest, digest, digest]);
    assert.deepEqual(
        await dataSource.query(`
            SELECT COUNT(*) AS "count" FROM "dynamic_workflow_definitions"
            WHERE "conversationBindingId" = 'binding-1'
        `),
        [{count: 128}],
    );
    await assert.rejects(
        () => dataSource.query(`
            INSERT INTO "dynamic_workflow_definitions" (
                "id", "conversationBindingId", "ownerUserId", "workflowName",
                "sourceDigest", "definitionDigest", "graphDigest", "catalogSnapshotId",
                "catalogSnapshotHash", "packageActivationDigest", "capabilityDigest",
                "inputSchemaJson", "outputSchemaJson", "encryptedDefinition"
            ) VALUES (
                'dynamic-definition-over-quota', 'binding-1', 'user-1', 'over-quota',
                ?, 'definition-over-quota', ?, 'dynamic-snapshot', 'dynamic-snapshot-hash',
                ?, ?, '{}', '{}', 'cipher'
            )
        `, [digest, digest, digest, digest]),
        /dynamic_workflow_definition_quota_exceeded/u,
    );
    await assert.rejects(
        () => dataSource.query(
            'DELETE FROM "workflow_catalog_snapshots" WHERE "id" = ?',
            ['dynamic-snapshot'],
        ),
        /FOREIGN KEY constraint failed/u,
    );

    await assert.rejects(
        () => insertQueuedWorkflowRun(dataSource, {
            id: 'invalid-catalog-run',
            source: 'catalog',
            workflowConfigId: null,
            dynamicDefinitionId: null,
            dynamicDefinitionDigest: null,
            approvalAttestationJson: null,
            snapshotId: 'dynamic-snapshot',
            digest,
        }),
        /CHECK constraint failed/u,
    );
    await assert.rejects(
        () => insertQueuedWorkflowRun(dataSource, {
            id: 'invalid-dynamic-run',
            source: 'dynamic',
            workflowConfigId: 'dynamic-snapshot-config',
            dynamicDefinitionId: 'dynamic-definition-1',
            dynamicDefinitionDigest: digest,
            approvalAttestationJson: '{}',
            snapshotId: 'dynamic-snapshot',
            digest,
        }),
        /CHECK constraint failed/u,
    );
    await assert.rejects(
        () => insertQueuedWorkflowRun(dataSource, {
            id: 'dynamic-run-without-attestation',
            source: 'dynamic',
            workflowConfigId: null,
            dynamicDefinitionId: 'dynamic-definition-1',
            dynamicDefinitionDigest: digest,
            approvalAttestationJson: null,
            snapshotId: 'dynamic-snapshot',
            digest,
        }),
        /CHECK constraint failed/u,
    );
    await assert.rejects(
        () => insertQueuedWorkflowRun(dataSource, {
            id: 'dynamic-run-with-non-object-attestation',
            source: 'dynamic',
            workflowConfigId: null,
            dynamicDefinitionId: 'dynamic-definition-1',
            dynamicDefinitionDigest: digest,
            approvalAttestationJson: '[]',
            snapshotId: 'dynamic-snapshot',
            digest,
        }),
        /CHECK constraint failed/u,
    );
    await insertQueuedWorkflowRun(dataSource, {
        id: 'dynamic-run',
        source: 'dynamic',
        workflowConfigId: null,
        dynamicDefinitionId: 'dynamic-definition-1',
        dynamicDefinitionDigest: digest,
        approvalAttestationJson: '{}',
        snapshotId: 'dynamic-snapshot',
        digest,
    });

    await dataSource.query(
        'DELETE FROM "agent_conversation_bindings" WHERE "id" = ?',
        ['binding-1'],
    );
    assert.deepEqual(await dataSource.query('SELECT "id" FROM "dynamic_workflow_definitions"'), []);
    assert.deepEqual(
        await dataSource.query('SELECT "id", "workflowSource" FROM "workflow_runs" WHERE "id" = ?', ['dynamic-run']),
        [{id: 'dynamic-run', workflowSource: 'dynamic'}],
    );
    await dataSource.query(
        'DELETE FROM "llm_continuations" WHERE "id" = ?',
        ['workflow-master-head'],
    );
    await assert.rejects(
        () => dataSource.query(
            'DELETE FROM "workflow_catalog_snapshots" WHERE "id" = ?',
            ['dynamic-snapshot'],
        ),
        /FOREIGN KEY constraint failed/u,
    );
    await dataSource.query('DELETE FROM "workflow_runs" WHERE "id" = ?', ['dynamic-run']);
    await dataSource.query(
        'DELETE FROM "workflow_catalog_snapshots" WHERE "id" = ?',
        ['dynamic-snapshot'],
    );
});

void test('fresh baseline admits dynamic execution fences and rejects mixed child origins', async (t) => {
    const {databasePath, cleanup} = temporaryDatabase();
    t.after(cleanup);
    const dataSource = await createBaselineDataSource(databasePath);
    t.after(async () => dataSource.destroy());

    const definitionDigest = `sha256:${'e'.repeat(64)}`;
    const otherDefinitionDigest = `sha256:${'f'.repeat(64)}`;
    await insertCatalog(dataSource, 'dynamic-execution-snapshot', definitionDigest);
    for (const input of [
        {id: 'dynamic-parent', definitionId: 'dynamic-definition', digest: definitionDigest},
        {id: 'dynamic-child', definitionId: 'dynamic-definition', digest: definitionDigest},
        {id: 'different-id-child', definitionId: 'other-definition', digest: definitionDigest},
        {id: 'different-digest-child', definitionId: 'dynamic-definition', digest: otherDefinitionDigest},
    ] as const) {
        await insertQueuedWorkflowRun(dataSource, {
            id: input.id,
            source: 'dynamic',
            workflowConfigId: null,
            dynamicDefinitionId: input.definitionId,
            dynamicDefinitionDigest: input.digest,
            approvalAttestationJson: '{}',
            snapshotId: 'dynamic-execution-snapshot',
            digest: definitionDigest,
        });
    }
    await insertQueuedWorkflowRun(dataSource, {
        id: 'catalog-child',
        source: 'catalog',
        workflowConfigId: 'dynamic-execution-snapshot-config',
        dynamicDefinitionId: null,
        dynamicDefinitionDigest: null,
        approvalAttestationJson: null,
        snapshotId: 'dynamic-execution-snapshot',
        digest: definitionDigest,
    });
    await dataSource.query(`
        UPDATE "workflow_runs"
        SET "status" = 'running', "executionEpoch" = 1, "leaseToken" = 'dynamic-lease',
            "lockExpiresAt" = datetime('now', '+1 hour'), "startedAt" = CURRENT_TIMESTAMP
        WHERE "id" = 'dynamic-parent'
    `);

    await dataSource.query(`
        INSERT INTO "workflow_step_states" (
            "workflowRunId", "workflowName", "stepId", "stepType", "attempt", "status",
            "executionEpoch", "leaseToken", "idempotencyKey", "metadataJson", "startedAt"
        ) VALUES (
            'dynamic-parent', 'workflow', 'dynamic-step', 'value', 1, 'started',
            1, 'dynamic-lease', 'dynamic-step-key', '{}', CURRENT_TIMESTAMP
        )
    `);
    await dataSource.query(`
        UPDATE "workflow_step_states" SET "metadataJson" = '{"dynamic":true}'
        WHERE "workflowRunId" = 'dynamic-parent' AND "stepId" = 'dynamic-step'
    `);
    await assert.rejects(
        () => dataSource.query(`
            INSERT INTO "workflow_step_states" (
                "workflowRunId", "workflowName", "stepId", "stepType", "attempt", "status",
                "executionEpoch", "leaseToken", "idempotencyKey", "metadataJson", "startedAt"
            ) VALUES (
                'dynamic-parent', 'workflow', 'stale-step', 'value', 1, 'started',
                1, 'stale-lease', 'stale-step-key', '{}', CURRENT_TIMESTAMP
            )
        `),
        /workflow step attempt lost its execution fence/u,
    );

    await dataSource.query(`
        INSERT INTO "workflow_budget_accounts" (
            "id", "workflowRunId", "maxTokens", "maxCostNanoUsd", "maxActiveWallClockMs",
            "maxCalendarAgeMs", "maxLlmTurns", "maxToolCalls", "maxAgentCalls"
        ) VALUES ('dynamic-budget', 'dynamic-parent', 100, 1000, 1000, 1000, 10, 10, 10)
    `);
    await dataSource.query(`
        INSERT INTO "workflow_provider_attempts" (
            "id", "workflowRunId", "executionEpoch", "leaseToken", "stepId", "stepAttempt",
            "budgetAccountId", "executionPhase", "turn", "retry", "provider", "model",
            "pricingStatus", "reservedTokens", "reservedCostNanoUsd", "status"
        ) VALUES (
            'dynamic-attempt', 'dynamic-parent', 1, 'dynamic-lease', 'dynamic-step', 1,
            'dynamic-budget', 'source', 0, 0, 'provider', 'model', 'unpriced', 0, 0, 'reserved'
        )
    `);
    await dataSource.query(`
        UPDATE "workflow_provider_attempts" SET "model" = 'model-2'
        WHERE "id" = 'dynamic-attempt'
    `);

    for (const [relationId, childRunId, stepId] of [
        ['mixed-source-relation', 'catalog-child', 'mixed-source-child'],
        ['different-id-relation', 'different-id-child', 'different-id-child'],
        ['different-digest-relation', 'different-digest-child', 'different-digest-child'],
    ] as const) {
        await assert.rejects(
            () => insertActiveWorkflowRelation(dataSource, {
                id: relationId,
                parentRunId: 'dynamic-parent',
                childRunId,
                snapshotId: 'dynamic-execution-snapshot',
                stepId,
                parentEpoch: 1,
                childEpoch: 0,
            }),
            /workflow run relation lost its creation execution fence/u,
        );
    }
    await insertActiveWorkflowRelation(dataSource, {
        id: 'dynamic-relation',
        parentRunId: 'dynamic-parent',
        childRunId: 'dynamic-child',
        snapshotId: 'dynamic-execution-snapshot',
        stepId: 'dynamic-child',
        parentEpoch: 1,
        childEpoch: 0,
    });

    assert.deepEqual(
        await dataSource.query(`
            SELECT "workflowRunId", "metadataJson" FROM "workflow_step_states"
            WHERE "workflowRunId" = 'dynamic-parent'
        `),
        [{workflowRunId: 'dynamic-parent', metadataJson: '{"dynamic":true}'}],
    );
    assert.deepEqual(
        await dataSource.query(`
            SELECT "workflowRunId", "model" FROM "workflow_provider_attempts"
            WHERE "id" = 'dynamic-attempt'
        `),
        [{workflowRunId: 'dynamic-parent', model: 'model-2'}],
    );
    assert.deepEqual(
        await dataSource.query(`
            SELECT "parentWorkflowRunId", "childWorkflowRunId" FROM "workflow_run_relations"
            WHERE "id" = 'dynamic-relation'
        `),
        [{parentWorkflowRunId: 'dynamic-parent', childWorkflowRunId: 'dynamic-child'}],
    );
});

void test('continuation lineage and workflow checkpoints enforce ownership and protect live leaves from GC', async (t) => {
    const {databasePath, cleanup} = temporaryDatabase();
    t.after(cleanup);
    const dataSource = await createBaselineDataSource(databasePath);
    t.after(async () => dataSource.destroy());

    const digest = `sha256:${'c'.repeat(64)}`;
    await insertCatalog(dataSource, 'continuation-snapshot', digest);
    await insertCompletedWorkflowRun(dataSource, 'continuation-snapshot', 'continuation-run', digest);
    await insertContinuation(dataSource, {
        id: 'expired-parent',
        parentId: null,
        usage: 'interactive',
        agentName: 'scout',
        digest,
        expiresAt: '2020-01-01T00:00:00.000Z',
    });
    await insertContinuation(dataSource, {
        id: 'expired-child',
        parentId: 'expired-parent',
        usage: 'interactive',
        agentName: 'probe',
        digest,
        expiresAt: '2020-01-01T00:00:00.000Z',
    });

    await assert.rejects(
        () => dataSource.query('DELETE FROM "llm_continuations" WHERE "id" = ?', ['expired-parent']),
        /FOREIGN KEY constraint failed/u,
    );
    await assert.rejects(
        () => insertWorkflowCheckpoint(dataSource, {
            id: 'missing-continuation-checkpoint',
            continuationId: 'does-not-exist',
            digest,
        }),
        /FOREIGN KEY constraint failed/u,
    );
    await insertWorkflowCheckpoint(dataSource, {
        id: 'live-checkpoint',
        continuationId: 'expired-child',
        digest,
    });
    await assert.rejects(
        () => insertWorkflowCheckpoint(dataSource, {
            id: 'duplicate-continuation-checkpoint',
            continuationId: 'expired-child',
            digest,
        }),
        /UNIQUE constraint failed/u,
    );
    await assert.rejects(
        () => dataSource.query(
            'UPDATE "workflow_session_checkpoints" SET "continuationId" = ? WHERE "id" = ?',
            ['expired-parent', 'live-checkpoint'],
        ),
        /workflow session checkpoint identity is immutable/u,
    );

    const repository = new LlmContinuationRepository(
        dataSource.getRepository(LlmContinuationEntity),
        dataSource.getRepository(LlmContinuationRevocationEntity),
    );
    assert.equal(await repository.cleanupUnavailable({
        now: new Date(),
        limit: 10,
        protectedIds: [],
    }), 0);
    assert.deepEqual(
        await dataSource.query('SELECT "id" FROM "llm_continuations" ORDER BY "id"'),
        [{id: 'expired-child'}, {id: 'expired-parent'}],
    );

    await dataSource.query('DELETE FROM "workflow_session_checkpoints" WHERE "id" = ?', ['live-checkpoint']);
    assert.equal(await repository.cleanupUnavailable({
        now: new Date(),
        limit: 10,
        protectedIds: [],
    }), 1);
    assert.deepEqual(
        await dataSource.query('SELECT "id" FROM "llm_continuations"'),
        [{id: 'expired-parent'}],
    );
    assert.equal(await repository.cleanupUnavailable({
        now: new Date(),
        limit: 10,
        protectedIds: [],
    }), 1);
    assert.deepEqual(await dataSource.query('SELECT "id" FROM "llm_continuations"'), []);
});

void test('baseline enforces foreign keys, partial indexes, fences, immutable connections, and trace query plans', async (t) => {
    const {databasePath, cleanup} = temporaryDatabase();
    t.after(cleanup);
    const dataSource = await createBaselineDataSource(databasePath);
    t.after(async () => dataSource.destroy());

    const digest = `sha256:${'a'.repeat(64)}`;
    await dataSource.query(`
        INSERT INTO "runs" ("id", "agent", "mode", "status")
        VALUES (100, 'assistant', 'direct', 'completed')
    `);
    await insertContinuation(dataSource, {
        id: 'source-continuation',
        parentId: null,
        usage: 'interactive',
        agentName: 'assistant',
        digest,
    });
    await insertContinuation(dataSource, {
        id: 'seed-continuation',
        parentId: 'source-continuation',
        usage: 'formation_seed',
        agentName: 'memory-curator',
        digest,
    });
    await assert.rejects(
        () => dataSource.query(
            `UPDATE "llm_continuations" SET "expiresAt" = datetime('now', '+8 days') WHERE "id" = ?`,
            ['source-continuation'],
        ),
        /llm continuations are immutable/u,
    );
    await dataSource.query(`
        INSERT INTO "memory_formation_jobs" (
            "id", "observationKey", "curatorVersion", "reconcileModel", "sourceRunId", "sourceAgentName",
            "teamId", "sourceContinuationId", "sourceContinuationStateDigest", "evidenceRegistryJson",
            "sourceProvider", "sourceModel", "requestingUserId", "credentialOwnerUserId",
            "credentialSource", "memoryDefinitionDigest", "seedContinuationId",
            "seedContinuationStateDigest", "status", "availableAt", "expiresAt"
        ) VALUES (
            'formation-job', 'slack:event:1', 'memory-curator-v2', 'gpt-cheap', 100, 'assistant',
            'team-1', 'source-continuation', ?, '{"version":1,"entries":[]}',
            'openai', 'gpt-test', 'user-1', 'user-1',
            'personal', ?, 'seed-continuation', ?, 'queued', CURRENT_TIMESTAMP,
            datetime('now', '+7 days')
        )
    `, [digest, digest, digest]);
    assert.deepEqual(
        await dataSource.query(
            `SELECT "teamId" FROM "memory_formation_jobs" WHERE "id" = 'formation-job'`,
        ),
        [{teamId: 'team-1'}],
    );
    await assert.rejects(
        () => dataSource.query(`
            INSERT INTO "memory_formation_jobs" (
                "id", "observationKey", "curatorVersion", "reconcileModel", "sourceRunId", "sourceAgentName",
                "teamId", "sourceContinuationId", "sourceContinuationStateDigest", "evidenceRegistryJson",
                "sourceProvider", "sourceModel", "requestingUserId", "credentialOwnerUserId",
                "credentialSource", "memoryDefinitionDigest", "seedContinuationId",
                "seedContinuationStateDigest", "status", "availableAt", "expiresAt"
            ) VALUES (
                'invalid-running-job', 'slack:event:2', 'memory-curator-v2', 'gpt-cheap', 100, 'assistant',
                NULL, 'source-continuation', ?, '{"version":1,"entries":[]}',
                'openai', 'gpt-test', 'user-1', 'user-1',
                'personal', ?, 'seed-continuation', ?, 'running', CURRENT_TIMESTAMP,
                datetime('now', '+7 days')
            )
        `, [digest, digest, digest]),
        /NOT NULL constraint failed/u,
    );
    await insertContinuation(dataSource, {
        id: 'attempt-continuation',
        parentId: 'seed-continuation',
        usage: 'formation_attempt',
        agentName: 'memory-curator',
        digest,
    });
    await dataSource.query(`
        UPDATE "memory_formation_jobs"
        SET "status" = 'completed', "candidatesJson" = '{"candidates":[]}',
            "attemptContinuationId" = 'attempt-continuation',
            "attemptContinuationStateDigest" = ?, "finishedAt" = CURRENT_TIMESTAMP
        WHERE "id" = 'formation-job'
    `, [digest]);
    assert.deepEqual(
        await dataSource.query(`
            SELECT "attemptContinuationId", "attemptContinuationStateDigest"
            FROM "memory_formation_jobs" WHERE "id" = 'formation-job'
        `),
        [{attemptContinuationId: 'attempt-continuation', attemptContinuationStateDigest: digest}],
    );
    // The reconciliation record only exists on a completed job, and only as
    // JSON: a half-written decision set would otherwise survive a failed
    // attempt and be read back as if the curator had decided it.
    await dataSource.query(`
        UPDATE "memory_formation_jobs"
        SET "decisionsJson" = '{"decisions":[]}', "publishedEntryCount" = 0
        WHERE "id" = 'formation-job'
    `);
    await assert.rejects(
        () => dataSource.query(`
            UPDATE "memory_formation_jobs" SET "decisionsJson" = 'not json'
            WHERE "id" = 'formation-job'
        `),
        /CHECK constraint failed/u,
    );
    await assert.rejects(
        () => dataSource.query(`
            UPDATE "memory_formation_jobs" SET "publishedEntryCount" = -1
            WHERE "id" = 'formation-job'
        `),
        /CHECK constraint failed/u,
    );
    await assert.rejects(
        () => dataSource.query(
            `DELETE FROM "llm_continuations" WHERE "id" = 'attempt-continuation'`,
        ),
        /FOREIGN KEY constraint failed/u,
    );
    await assert.rejects(
        () => dataSource.query(
            `INSERT INTO "workflow_catalog_packages" (
                "id", "catalogSnapshotId", "name", "version", "manifestDigest", "contentDigest",
                "runtimePolicyJson", "runtimePolicyDigest", "builtAt"
            ) VALUES ('missing-package', 'missing-snapshot', '@sprout/test', '1.0.0', ?, ?, '{}', ?, CURRENT_TIMESTAMP)`,
            [digest, digest, digest],
        ),
        /FOREIGN KEY constraint failed/u,
    );
    await insertCatalog(dataSource, 'cascade-snapshot', digest);
    await dataSource.query('DELETE FROM "workflow_catalog_snapshots" WHERE "id" = ?', ['cascade-snapshot']);
    assert.deepEqual(
        await dataSource.query('SELECT "id" FROM "workflow_catalog_packages" WHERE "id" = ?', ['cascade-snapshot-package']),
        [],
    );

    await insertCatalog(dataSource, 'restricted-snapshot', digest);
    await dataSource.query(`
        INSERT INTO "workflow_runs" (
            "id", "workflowName", "scope", "ownerUserId", "createdByUserId", "workflowConfigId",
            "catalogSnapshotId", "leaseOwnerId", "executionEpoch", "leaseToken", "executionPhase",
            "executableSnapshotJson", "launchExecutableDigest", "launchInputDigest", "launchCapabilityDigest",
            "launchPolicyDigest", "heartbeatAt", "lockExpiresAt", "status", "workflowConfigJson", "inputsJson",
            "callerContextJson", "connectionBindingsJson", "runtimePolicyJson", "outputsJson",
            "resultEnvelopeJson", "completionSequence", "startedAt", "finishedAt"
        ) VALUES (
            'restricted-run', 'workflow', 'personal', 'user-1', 'user-1', 'restricted-snapshot-config',
            'restricted-snapshot', 'worker', 1, 'lease', 'source', 'cipher', ?, ?, ?, ?,
            CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'completed', '{}', '{}', '{}', 'cipher', '{}', '{}', '{}', 1,
            CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        )`,
        [digest, digest, digest, digest],
    );
    await assert.rejects(
        () => dataSource.query('DELETE FROM "workflow_catalog_snapshots" WHERE "id" = ?', ['restricted-snapshot']),
        /FOREIGN KEY constraint failed/u,
    );
    await dataSource.query(`
        INSERT INTO "workflow_external_evaluations" (
            "id", "workflowRunId", "submissionKey", "requestHash", "requestJson", "status"
        ) VALUES ('evaluation-1', 'restricted-run', 'submission-1', 'request-1', '{}', 'pending')
    `);
    await dataSource.query('DELETE FROM "workflow_runs" WHERE "id" = ?', ['restricted-run']);
    assert.deepEqual(await dataSource.query('SELECT "id" FROM "workflow_external_evaluations"'), []);

    await assert.rejects(
        () => dataSource.query(`
            INSERT INTO "workflow_step_states" (
                "workflowRunId", "workflowName", "stepId", "stepType", "attempt", "status", "executionEpoch",
                "leaseToken", "idempotencyKey", "metadataJson", "startedAt"
            ) VALUES ('missing-run', 'workflow', 'step', 'value', 1, 'started', 1, 'lease', 'key', '{}', CURRENT_TIMESTAMP)
        `),
        /workflow step attempt lost its execution fence/u,
    );
    await assert.rejects(
        () => dataSource.query(`
            INSERT INTO "workflow_provider_attempts" (
                "id", "workflowRunId", "executionEpoch", "leaseToken", "stepId", "stepAttempt", "budgetAccountId",
                "executionPhase", "turn", "retry", "provider", "model", "pricingStatus", "reservedTokens",
                "reservedCostNanoUsd", "status"
            ) VALUES ('missing-attempt', 'missing-run', 1, 'lease', 'step', 1, 'missing-budget', 'source', 0, 0,
                'provider', 'model', 'unpriced', 0, 0, 'reserved')
        `),
        /workflow provider attempt lost its execution fence/u,
    );
    await insertIntegrationConnection(dataSource);
    await assert.rejects(
        () => dataSource.query(`UPDATE "integration_connections" SET "connectionRef" = 'another' WHERE "id" = 'connection-1'`),
        /integration connection ref is immutable/u,
    );
    await assert.rejects(
        () => dataSource.query('DELETE FROM "integration_connections" WHERE "id" = ?', ['connection-1']),
        /integration connections cannot be hard-deleted/u,
    );
    // The connection's own config value is editable, while the package binding —
    // including the digest of the config schema it was created against — is not.
    await dataSource.query(`
        UPDATE "integration_connections"
        SET "configCiphertext" = 'config-cipher-2' WHERE "id" = 'connection-1'
    `);
    await assert.rejects(
        () => dataSource.query(
            `UPDATE "integration_connections" SET "configRevision" = 'revision-2' WHERE "id" = 'connection-1'`,
        ),
        /integration connection package binding is immutable/u,
    );

    const indexSql = await dataSource.query(`
        SELECT "name", "sql" FROM "sqlite_master"
        WHERE "type" = 'index' AND "name" IN (
            'UQ_workflow_runs_idempotency_scope_key', 'UQ_wait_requests_active_subject_digest',
            'UQ_workflow_result_outbox_claim_token', 'UQ_workflow_question_set_open',
            'UQ_workflow_external_evaluation_execution', 'UQ_storages_active_owner_name'
        )
    `);
    assert.equal(indexSql.length, 6);
    for (const index of indexSql) assert.match(index.sql, /\bWHERE\b/u, index.name);
    for (const table of [
        'workflow_budget_accounts', 'workflow_provider_attempts', 'workflow_action_journal',
        'agent_action_events', 'tool_call_logs',
    ]) {
        const plan = z.array(QueryPlanRowSchema).parse(await dataSource.query(
            `EXPLAIN QUERY PLAN SELECT * FROM "${table}" WHERE "workflowRunId" = ? ORDER BY "createdAt" DESC LIMIT 20`,
            ['run'],
        ));
        assert.equal(plan.some(({detail}) => /TEMP B-TREE/iu.test(detail)), false, table);
    }
    const formationSourcePlan = z.array(QueryPlanRowSchema).parse(await dataSource.query(
        `EXPLAIN QUERY PLAN SELECT 1 FROM "memory_formation_jobs"
        WHERE "sourceContinuationId" = ? LIMIT 1`,
        ['source-continuation'],
    ));
    assert.equal(
        formationSourcePlan.some(({detail}) => detail.includes(
            'IDX_memory_formation_jobs_source_continuation',
        )),
        true,
    );
    assert.deepEqual(await dataSource.query('PRAGMA foreign_key_check'), []);
});

async function createBaselineDataSource(database: string): Promise<DataSource> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database,
        entities: [LlmContinuationEntity, LlmContinuationRevocationEntity],
        migrations: [FreshBaseline1786300000000],
        migrationsRun: true,
        synchronize: false,
    });
    await dataSource.initialize();
    return dataSource;
}

function temporaryDatabase(): {databasePath: string; cleanup: () => void} {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'sprout-baseline-'));
    return {
        databasePath: path.join(directory, 'tasks.sqlite'),
        cleanup: () => rmSync(directory, {recursive: true, force: true}),
    };
}

async function sqliteNames(
    dataSource: DataSource,
    type: 'table' | 'trigger',
    excludedNames: readonly string[] = [],
): Promise<string[]> {
    const placeholders = excludedNames.map(() => '?').join(', ');
    const excluded = excludedNames.length > 0 ? ` AND "name" NOT IN (${placeholders})` : '';
    const rows = z.array(SqliteNameRowSchema).parse(await dataSource.query(
        `SELECT "name" FROM "sqlite_master" WHERE "type" = ?${excluded} ORDER BY "name"`,
        [type, ...excludedNames],
    ));
    return rows.map(({name}) => name);
}

async function tableColumns(dataSource: DataSource, table: string): Promise<Set<string>> {
    const rows = z.array(SqliteNameRowSchema).parse(
        await dataSource.query(`PRAGMA table_info("${table}")`),
    );
    return new Set(rows.map(({name}) => name));
}

async function insertCatalog(dataSource: DataSource, snapshotId: string, digest: string): Promise<void> {
    await dataSource.query(`
        INSERT INTO "workflow_catalog_snapshots" (
            "id", "catalogSnapshotHash", "status", "engineVersion", "sourceConfigDigest", "builtAt"
        ) VALUES (?, ?, 'staged', 'test', ?, CURRENT_TIMESTAMP)
    `, [snapshotId, `${snapshotId}-hash`, digest]);
    await dataSource.query(`
        INSERT INTO "workflow_catalog_packages" (
            "id", "catalogSnapshotId", "name", "version", "manifestDigest", "contentDigest",
            "runtimePolicyJson", "runtimePolicyDigest", "builtAt"
        ) VALUES (?, ?, '@sprout/test', '1.0.0', ?, ?, '{}', ?, CURRENT_TIMESTAMP)
    `, [`${snapshotId}-package`, snapshotId, digest, digest, digest]);
    await dataSource.query(`
        INSERT INTO "workflow_configs" (
            "id", "catalogSnapshotId", "packageName", "packageVersion", "name", "sourcePath",
            "yamlDigest", "graphDigest", "compiledGraphEncrypted", "inputSchemaJson", "outputSchemaJson", "builtAt"
        ) VALUES (?, ?, '@sprout/test', '1.0.0', 'workflow', 'workflow.yaml', ?, ?, 'cipher', '{}', '{}', CURRENT_TIMESTAMP)
    `, [`${snapshotId}-config`, snapshotId, digest, digest]);
}

async function insertIntegrationConnection(dataSource: DataSource): Promise<void> {
    await dataSource.query(`
        INSERT INTO "integration_connections" (
            "id", "connectionRef", "provider", "packageName", "packageVersion", "credentialSchemaVersion",
            "configRevision", "ownerKind", "ownerId", "normalizedAlias", "state", "stateChangedAt",
            "capabilitiesJson", "grantsJson", "credentialCiphertext", "configCiphertext",
            "idempotencyKey", "requestFingerprint"
        ) VALUES (
            'connection-1', 'connection-ref', 'provider', '@sprout/test', '1.0.0', 1, 'revision', 'user', 'user-1',
            'primary', 'enabled', CURRENT_TIMESTAMP, '[]', '[]', 'cipher', 'config-cipher', 'request', 'fingerprint'
        )
    `);
}

async function insertContinuation(
    dataSource: DataSource,
    input: Readonly<{
        id: string;
        parentId: string | null;
        usage: 'interactive' | 'formation_seed' | 'formation_attempt';
        agentName: string;
        digest: string;
        expiresAt?: string;
    }>,
): Promise<void> {
    await dataSource.query(`
        INSERT INTO "llm_continuations" (
            "id", "parentId", "usage", "provider", "model", "runtimeMode",
            "principalUserId", "credentialOwnerUserId",
            "credentialFingerprint", "bindingDigest", "compatibilityDigest", "agentName",
            "scopeId", "stateKind", "stateJson", "stateDigest", "expiresAt"
        ) VALUES (?, ?, ?, 'codex', 'gpt-test', 'api', 'user-1', 'user-1', ?, NULL, ?, ?,
            'slack:C:T', 'openai_responses_input', 'cipher', ?, ?)
    `, [
        input.id,
        input.parentId,
        input.usage,
        input.digest,
        input.digest,
        input.agentName,
        input.digest,
        input.expiresAt ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000).toISOString(),
    ]);
}

async function insertQueuedWorkflowRun(
    dataSource: DataSource,
    input: Readonly<{
        id: string;
        source: 'catalog' | 'dynamic';
        workflowConfigId: string | null;
        dynamicDefinitionId: string | null;
        dynamicDefinitionDigest: string | null;
        approvalAttestationJson: string | null;
        snapshotId: string;
        digest: string;
    }>,
): Promise<void> {
    await dataSource.query(`
        INSERT INTO "workflow_runs" (
            "id", "workflowName", "scope", "ownerUserId", "createdByUserId",
            "workflowConfigId", "dynamicWorkflowDefinitionId", "dynamicWorkflowDefinitionDigest",
            "catalogSnapshotId", "workflowSource", "leaseOwnerId", "executionEpoch", "leaseToken",
            "executionPhase", "executableSnapshotJson", "launchExecutableDigest",
            "launchInputDigest", "launchCapabilityDigest", "launchPolicyDigest",
            "dynamicLaunchApprovalAttestationJson", "heartbeatAt", "lockExpiresAt", "status",
            "workflowConfigJson", "inputsJson", "callerContextJson", "connectionBindingsJson",
            "runtimePolicyJson", "resultEnvelopeJson"
        ) VALUES (
            ?, 'workflow', 'personal', 'user-1', 'user-1', ?, ?, ?, ?, ?, 'worker', 0, '',
            'source', 'cipher', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'queued', '{}', '{}',
            '{}', 'cipher', '{}', '{}'
        )
    `, [
        input.id,
        input.workflowConfigId,
        input.dynamicDefinitionId,
        input.dynamicDefinitionDigest,
        input.snapshotId,
        input.source,
        input.digest,
        input.digest,
        input.digest,
        input.digest,
        input.approvalAttestationJson,
    ]);
}

async function insertActiveWorkflowRelation(
    dataSource: DataSource,
    input: Readonly<{
        id: string;
        parentRunId: string;
        childRunId: string;
        snapshotId: string;
        stepId: string;
        parentEpoch: number;
        childEpoch: number;
    }>,
): Promise<void> {
    await dataSource.query(`
        INSERT INTO "workflow_run_relations" (
            "id", "parentWorkflowRunId", "childWorkflowRunId", "catalogSnapshotId", "stepId",
            "parentExecutionEpoch", "childExecutionEpoch", "status"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active')
    `, [
        input.id,
        input.parentRunId,
        input.childRunId,
        input.snapshotId,
        input.stepId,
        input.parentEpoch,
        input.childEpoch,
    ]);
}

async function insertCompletedWorkflowRun(
    dataSource: DataSource,
    snapshotId: string,
    runId: string,
    digest: string,
): Promise<void> {
    await dataSource.query(`
        INSERT INTO "workflow_runs" (
            "id", "workflowName", "scope", "ownerUserId", "createdByUserId", "workflowConfigId",
            "catalogSnapshotId", "leaseOwnerId", "executionEpoch", "leaseToken", "executionPhase",
            "executableSnapshotJson", "launchExecutableDigest", "launchInputDigest", "launchCapabilityDigest",
            "launchPolicyDigest", "heartbeatAt", "lockExpiresAt", "status", "workflowConfigJson", "inputsJson",
            "callerContextJson", "connectionBindingsJson", "runtimePolicyJson", "outputsJson",
            "resultEnvelopeJson", "completionSequence", "startedAt", "finishedAt"
        ) VALUES (
            ?, 'workflow', 'personal', 'user-1', 'user-1', ?, ?, 'worker', 1, 'lease', 'source',
            'cipher', ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'completed', '{}', '{}', '{}',
            'cipher', '{}', '{}', '{}', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        )
    `, [runId, `${snapshotId}-config`, snapshotId, digest, digest, digest, digest]);
}

async function insertWorkflowCheckpoint(
    dataSource: DataSource,
    input: Readonly<{id: string; continuationId: string; digest: string}>,
): Promise<void> {
    await dataSource.query(`
        INSERT INTO "workflow_session_checkpoints" (
            "id", "workflowRunId", "stepId", "ownerUserId", "catalogSnapshotId",
            "executableDigest", "subjectDigest", "bindingDigest", "strategy", "provider", "model",
            "continuationId", "descriptorJson"
        ) VALUES (?, 'continuation-run', 'probe', 'user-1', 'continuation-snapshot', ?, ?, ?,
            'fresh', 'codex', 'gpt-test', ?, 'cipher')
    `, [input.id, input.digest, input.digest, input.digest, input.continuationId]);
}
