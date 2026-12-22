import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {initDataSource} from '../../../src/platform/persistence/data-source';
import {
    WorkflowActionJournalEntity,
    WorkflowBudgetAccountEntity,
    WorkflowProviderAttemptEntity,
} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {
    WorkflowTraceIntegrityError,
    WorkflowTraceStateService,
} from '../../../src/features/mcp/tools/workflow-trace-state.service';
import {catalogWorkflowRunFixture} from '../../helpers/workflow-run.fixture';

void test('WorkflowTraceStateService returns bounded samples and exact charged provider totals', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-workflow-trace-'));
    const dataSource = await initDataSource(path.join(temporaryDirectory, 'trace.sqlite'));
    const now = new Date('2026-07-22T00:00:00.000Z');
    try {
        const catalogSnapshotHash = `sha256:${'f'.repeat(64)}`;
        const workflowGraphHash = `sha256:${'a'.repeat(64)}`;
        const runningEnvelope = {
            runId: 'wf-trace',
            status: 'running',
            output: null,
            error: null,
            recovery: null,
            runtimeMetadata: {
                catalogSnapshotHash,
                workflowGraphHash,
                executionEpoch: 2,
                createdAt: now.toISOString(),
                startedAt: now.toISOString(),
                finishedAt: null,
                durationMs: null,
            },
        };
        await dataSource.getRepository(WorkflowRunEntity).save(catalogWorkflowRunFixture({
            id: 'wf-trace',
            workflowName: 'delivery',
            scope: 'personal',
            ownerUserId: 'U1',
            direction: null,
            createdByUserId: 'U1',
            workflowSource: 'catalog',
            leaseOwnerId: 'worker',
            executionEpoch: 2,
            leaseToken: 'lease',
            executionPhase: 'source',
            executableSnapshotJson: 'encrypted-executable-snapshot',
            launchExecutableDigest: workflowGraphHash,
            launchInputDigest: `sha256:${'c'.repeat(64)}`,
            launchCapabilityDigest: `sha256:${'d'.repeat(64)}`,
            launchPolicyDigest: `sha256:${'e'.repeat(64)}`,
            heartbeatAt: now,
            lockExpiresAt: now,
            status: 'running',
            workflowConfigJson: '{}',
            inputsJson: '{}',
            callerContextJson: '{}',
            connectionBindingsJson: 'encrypted-bindings',
            runtimePolicyJson: '{}',
            outputsJson: null,
            pendingPromptJson: null,
            error: null,
            resultEnvelopeJson: JSON.stringify(runningEnvelope),
            completionSequence: 0,
            recoveryJson: null,
            startedAt: now, finishedAt: null,
        }));
        await dataSource.getRepository(WorkflowBudgetAccountEntity).save({
            id: 'budget', workflowRunId: 'wf-trace', maxTokens: 1_000, usedTokens: 150,
            reservedTokens: 0, maxCostNanoUsd: 1_000_000_000, usedCostNanoUsd: 500_000_000,
            reservedCostNanoUsd: 0, maxActiveWallClockMs: 1_000, activeWallClockMs: 100,
            maxCalendarAgeMs: 10_000, maxLlmTurns: 8, llmTurns: 2,
            maxToolCalls: 5, toolCalls: 1,
            maxAgentCalls: 8, agentCalls: 3,
            exhaustedDimension: 'tokens',
        });
        await dataSource.query(
            `INSERT INTO "runs" (
                "id",
                "agent",
                "status",
                "mode",
                "workflowRunId",
                "workflowName",
                "workflowNodeId",
                "executionPhase",
                "createdAt",
                "updatedAt"
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                101,
                'reviewer',
                'completed',
                'agent',
                'wf-trace',
                'delivery',
                'review',
                'recovery_replay',
                now.toISOString(),
                now.toISOString(),
            ],
        );
        await dataSource.getRepository(WorkflowProviderAttemptEntity).save([
            {
                id: 'attempt-settled', workflowRunId: 'wf-trace', budgetAccountId: 'budget',
                executionEpoch: 2, leaseToken: 'lease', stepId: 'review', stepAttempt: 1, agentRunId: 101,
                executionPhase: 'recovery_replay', turn: 1, retry: 0, provider: 'codex', model: 'gpt-x',
                pricingStatus: 'priced', reservedTokens: 100, reservedCostNanoUsd: 200_000_000,
                actualTokens: 100, actualCostNanoUsd: 200_000_000, status: 'settled', denialReason: null,
                actualInputTokens: 80, actualCachedInputTokens: 20, actualOutputTokens: 20,
                settledAt: now,
            },
            {
                id: 'attempt-lost', workflowRunId: 'wf-trace', budgetAccountId: 'budget',
                executionEpoch: 2, leaseToken: 'lease', stepId: 'review', stepAttempt: 1,
                executionPhase: 'recovery_replay', turn: 2, retry: 1, provider: 'codex', model: 'gpt-x',
                pricingStatus: 'priced', reservedTokens: 50, reservedCostNanoUsd: 300_000_000,
                actualTokens: null, actualCostNanoUsd: null, status: 'charged_unknown', denialReason: null,
                settledAt: now,
            },
        ]);
        await dataSource.getRepository(WorkflowActionJournalEntity).save({
            id: 'journal', workflowRunId: 'wf-trace', executionEpoch: 2, stepPathJson: '["publish"]',
            actionName: 'publish', subjectDigest: 'digest', risk: 'mutating', status: 'reconciled',
            resultJson: '{"ok":true}', preconditionDigest: 'before', reconciliationJson: '{"matched":true}',
        });
        const completedEnvelope = {
            ...runningEnvelope,
            status: 'completed',
            output: {},
            runtimeMetadata: {
                ...runningEnvelope.runtimeMetadata,
                finishedAt: now.toISOString(),
                durationMs: 0,
            },
        };
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'wf-trace', status: 'running', executionEpoch: 2, leaseToken: 'lease'},
            {
                status: 'completed',
                completionMode: 'original',
                outputsJson: '{}',
                resultEnvelopeJson: JSON.stringify(completedEnvelope),
                completionSequence: 1,
                finishedAt: now,
            },
        );

        const service = new WorkflowTraceStateService(dataSource);
        const snapshot = await service.load('wf-trace', 1);
        assert.deepEqual(snapshot.runtime, {executionEpoch: 2, executionPhase: 'source', completionMode: 'original'});
        assert.equal(snapshot.providerAttempts.totalCount, 2);
        assert.equal(snapshot.providerAttempts.sampleCount, 1);
        assert.equal(snapshot.providerAttempts.truncated, true);
        assert.equal(snapshot.providerAttempts.items[0]?.executionEpoch, 2);
        assert.equal(snapshot.providerAttempts.items[0]?.stepId, 'review');
        assert.equal(snapshot.providerAttempts.items[0]?.stepAttempt, 1);
        assert.deepEqual(snapshot.providerAttemptTotals.inclusive, {
            attemptCount: 2,
            settledCount: 1,
            linkedSettledCount: 1,
            chargedUnknownCount: 1,
            releasedCount: 0,
            reservedCount: 0,
            deniedCount: 0,
            pricedChargedUnknownCount: 1,
            unpricedChargedUnknownCount: 0,
            settledTokens: 100,
            settledCostUsd: 0.2,
            chargedUnknownTokens: 50,
            chargedUnknownCostUsd: 0.3,
            chargedTokens: 150,
            chargedCostUsd: 0.5,
        });
        assert.equal(snapshot.budgetAccounts.items[0]?.exhausted, true);
        assert.equal(snapshot.budgetAccounts.items[0]?.maxAgentCalls, 8);
        assert.equal(snapshot.budgetAccounts.items[0]?.agentCalls, 3);
        assert.equal(snapshot.budgetAccounts.items[0]?.maxToolCalls, 5);
        assert.equal(snapshot.budgetAccounts.items[0]?.toolCalls, 1);
        assert.equal(snapshot.actionJournal.items[0]?.cachedResult, true);
        assert.deepEqual(snapshot.actionJournal.items[0]?.reconciliation, {matched: true});

        await dataSource.query(
            `UPDATE "workflow_action_journal" SET "reconciliationJson" = '{not-json' WHERE "id" = 'journal'`,
        );
        await assert.rejects(
            service.load('wf-trace', 1),
            (error: unknown) => error instanceof WorkflowTraceIntegrityError
                && error.code === 'workflow_trace_integrity_failure'
                && /corrupted persisted JSON/u.test(error.message),
        );
        await dataSource.query(
            `UPDATE "workflow_action_journal" SET "reconciliationJson" = '{"matched":true}' WHERE "id" = 'journal'`,
        );

        await dataSource.query('DROP TRIGGER IF EXISTS "TRG_workflow_provider_attempt_fence_update"');
        await dataSource.query(
            `UPDATE "workflow_provider_attempts" SET "agentRunId" = NULL WHERE "id" = 'attempt-settled'`,
        );
        await assert.rejects(service.load('wf-trace', 1), /settled provider attempts without agent-run links/);
        await dataSource.query(
            `UPDATE "workflow_provider_attempts" SET "agentRunId" = 101 WHERE "id" = 'attempt-settled'`,
        );

        await dataSource.query(
            `UPDATE "workflow_provider_attempts" SET "agentRunId" = 999999 WHERE "id" = 'attempt-settled'`,
        );
        await assert.rejects(service.load('wf-trace', 1), /missing or unrelated agent runs/);
        await dataSource.query(
            `UPDATE "workflow_provider_attempts" SET "agentRunId" = 101 WHERE "id" = 'attempt-settled'`,
        );

        await dataSource.query(`UPDATE "runs" SET "executionPhase" = 'source' WHERE "id" = 101`);
        await assert.rejects(service.load('wf-trace', 1), /execution phases differ/);
        await dataSource.query(`UPDATE "runs" SET "executionPhase" = 'recovery_replay' WHERE "id" = 101`);

        await dataSource.query(
            `UPDATE "workflow_provider_attempts" SET "executionEpoch" = 3 WHERE "id" = 'attempt-settled'`,
        );
        await assert.rejects(service.load('wf-trace', 1), /invalid execution epochs/);
        await dataSource.query(
            `UPDATE "workflow_provider_attempts" SET "executionEpoch" = 2 WHERE "id" = 'attempt-settled'`,
        );

        await dataSource.query('PRAGMA ignore_check_constraints = ON');
        try {
            await dataSource.query(
                `UPDATE "workflow_provider_attempts" SET "executionPhase" = 'invalid' WHERE "id" = 'attempt-settled'`,
            );
            await assert.rejects(service.load('wf-trace', 1), /invalid execution phases/);
            await dataSource.query(
                `UPDATE "workflow_provider_attempts" SET "executionPhase" = 'recovery_replay' WHERE "id" = 'attempt-settled'`,
            );
        } finally {
            await dataSource.query('PRAGMA ignore_check_constraints = OFF');
        }

        await dataSource.query(
            `INSERT INTO "runs" (
                "id",
                "agent",
                "status",
                "mode",
                "workflowRunId",
                "workflowName",
                "workflowNodeId",
                "executionPhase",
                "createdAt",
                "updatedAt"
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                102,
                'unlinked-reviewer',
                'completed',
                'agent',
                'wf-trace',
                'delivery',
                'unlinked-review',
                'source',
                now.toISOString(),
                now.toISOString(),
            ],
        );
        const traceWithPreProviderFailure = await service.load('wf-trace', 1);
        assert.equal(traceWithPreProviderFailure.providerAttempts.totalCount, 2);
    } finally {
        await dataSource.destroy();
        fs.rmSync(temporaryDirectory, {recursive: true, force: true});
    }
});

void test('WorkflowTraceStateService fails closed when the provider-attempt table is missing', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-workflow-trace-table-'));
    const dataSource = await initDataSource(path.join(temporaryDirectory, 'trace.sqlite'));
    try {
        await dataSource.query('DROP TABLE "workflow_provider_attempts"');
        await assert.rejects(
            new WorkflowTraceStateService(dataSource).load('wf-trace', 1),
            /provider-attempt table is missing/,
        );
    } finally {
        await dataSource.destroy();
        fs.rmSync(temporaryDirectory, {recursive: true, force: true});
    }
});
