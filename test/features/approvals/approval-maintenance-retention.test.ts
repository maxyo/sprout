import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {DataSource} from 'typeorm';
import {ApprovalMaintenanceService} from '../../../src/features/approvals/approval-maintenance.service';
import {ApprovalService} from '../../../src/features/approvals/approval.service';
import {ResumeEventEntity} from '../../../src/features/workflows/entities/resume-event.entity';
import {WaitRequestEntity} from '../../../src/features/workflows/entities/wait-request.entity';
import {
    ApprovalDeliveryOutboxEntity,
    WorkflowActionJournalEntity,
    WorkflowProviderAttemptEntity,
} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {createApprovalTestMetrics} from './approval-test-metrics';
import {catalogWorkflowRunFixture} from '../../helpers/workflow-run.fixture';

let source: DataSource | null = null;

afterEach(async () => {
    if (source?.isInitialized) await source.destroy();
    source = null;
});

void test('approval maintenance preserves terminal run detail and applies bounded detail retention', async () => {
    source = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [
            ApprovalDeliveryOutboxEntity,
            WorkflowActionJournalEntity,
            WorkflowProviderAttemptEntity,
            WorkflowRunEntity,
            WaitRequestEntity,
            ResumeEventEntity,
        ],
    });
    await source.initialize();
    const now = new Date('2026-07-22T12:00:00.000Z');
    const eightDaysAgo = new Date(now.getTime() - 8 * 86_400_000);
    const sixDaysAgo = new Date(now.getTime() - 6 * 86_400_000);
    const ninetyOneDaysAgo = new Date(now.getTime() - 91 * 86_400_000);
    const runs = source.getRepository(WorkflowRunEntity);
    await runs.save([
        runs.create(runRow('terminal-old', 'completed', eightDaysAgo)),
        runs.create(runRow('terminal-recent', 'completed', sixDaysAgo)),
        runs.create(runRow('running-old-finished-at', 'running', eightDaysAgo)),
    ]);
    const actions = source.getRepository(WorkflowActionJournalEntity);
    await actions.save([
        actions.create(actionRow('terminal-old-action', 'terminal-old', 'terminal-result')),
        actions.create(actionRow('terminal-recent-action', 'terminal-recent', 'recent-result')),
        actions.create(actionRow('running-old-action', 'running-old-finished-at', 'running-result')),
    ]);
    await source.query('UPDATE workflow_action_journal SET updatedAt = ? WHERE id IN (?, ?)', [
        eightDaysAgo.toISOString(),
        'terminal-old-action',
        'running-old-action',
    ]);
    await source.query('UPDATE workflow_action_journal SET updatedAt = ? WHERE id = ?', [sixDaysAgo.toISOString(), 'terminal-recent-action']);

    const waits = source.getRepository(WaitRequestEntity);
    await waits.save([
        waits.create(waitRow('terminal-wait', 'resumed')),
        waits.create(waitRow('active-wait', 'active')),
    ]);
    await source.query('UPDATE wait_requests SET updatedAt = ?, createdAt = ? WHERE id IN (?, ?)', [
        ninetyOneDaysAgo.toISOString(),
        ninetyOneDaysAgo.toISOString(),
        'terminal-wait',
        'active-wait',
    ]);
    const resumeEvents = source.getRepository(ResumeEventEntity);
    await resumeEvents.save(resumeEvents.create({
        id: 'terminal-event',
        waitRequestId: 'terminal-wait',
        sequence: 1,
        type: 'wait_request.resumed',
        actorUserId: 'approver',
        actorJson: '{"userId":"approver","roles":[]}',
        action: 'approve',
        idempotencyKey: 'decision-key',
        payloadJson: '{"comment":"approved"}',
        createdAt: ninetyOneDaysAgo,
    }));
    const attempts = source.getRepository(WorkflowProviderAttemptEntity);
    await attempts.save(attempts.create({
        id: 'old-provider-attempt',
        workflowRunId: 'terminal-old',
        executionEpoch: 1,
        leaseToken: 'lease',
        stepId: 'approval',
        stepAttempt: 1,
        agentRunId: null,
        budgetAccountId: 'recovery-budget',
        executionPhase: 'recovery_replay',
        turn: 1,
        retry: 0,
        provider: 'provider',
        model: 'model',
        pricingStatus: 'priced',
        reservedTokens: 1,
        reservedCostNanoUsd: 1,
        actualTokens: 1,
        actualCostNanoUsd: 1,
        status: 'settled',
        denialReason: null,
        quotaReservationsJson: null,
        createdAt: ninetyOneDaysAgo,
        settledAt: ninetyOneDaysAgo,
    }));
    const outbox = source.getRepository(ApprovalDeliveryOutboxEntity);
    const delivery = await outbox.save(outbox.create({
        waitRequestId: 'terminal-wait',
        destinationJson: '{"channel":"slack"}',
        payloadJson: '{"secret":"redacted"}',
        attempts: 1,
        deliveredAt: ninetyOneDaysAgo,
        lastError: null,
        claimToken: null,
        claimExpiresAt: null,
        createdAt: ninetyOneDaysAgo,
    }));

    const maintenance = new ApprovalMaintenanceService(
        new ApprovalService(source, createApprovalTestMetrics()),
        outbox,
        waits,
        actions,
        attempts,
        resumeEvents,
    );
    await maintenance.tick(now);

    assert.equal((await runs.findOneByOrFail({id: 'terminal-old'})).resultEnvelopeJson, '{"run":"terminal-old"}');
    assert.equal((await runs.findOneByOrFail({id: 'terminal-recent'})).resultEnvelopeJson, '{"run":"terminal-recent"}');
    assert.equal((await runs.findOneByOrFail({id: 'running-old-finished-at'})).resultEnvelopeJson, '{"run":"running-old-finished-at"}');
    assert.equal((await actions.findOneByOrFail({id: 'terminal-old-action'})).resultJson, null);
    assert.equal((await actions.findOneByOrFail({id: 'terminal-recent-action'})).resultJson, 'recent-result');
    assert.equal((await actions.findOneByOrFail({id: 'running-old-action'})).resultJson, 'running-result');
    assert.equal(await attempts.existsBy({id: 'old-provider-attempt'}), false);
    assert.equal(await outbox.existsBy({id: delivery.id}), false);
    const retainedTerminalWait = await waits.findOneByOrFail({id: 'terminal-wait'});
    assert.equal(retainedTerminalWait.promptJson, '{"retained":false}');
    assert.equal(retainedTerminalWait.requesterConstraintsJson, null);
    assert.equal(retainedTerminalWait.approverConstraintsJson, null);
    assert.equal(retainedTerminalWait.deliveryReferenceJson, null);
    assert.equal((await waits.findOneByOrFail({id: 'active-wait'})).promptJson, '{"title":"keep active"}');
    const retainedEvent = await resumeEvents.findOneByOrFail({id: 'terminal-event'});
    assert.equal(retainedEvent.actorJson, null);
    assert.equal(retainedEvent.payloadJson, null);

    await attempts.save(attempts.create({
        id: 'retention-interval-attempt',
        workflowRunId: 'terminal-old',
        executionEpoch: 1,
        leaseToken: 'lease',
        stepId: 'approval',
        stepAttempt: 2,
        agentRunId: null,
        budgetAccountId: 'recovery-budget',
        executionPhase: 'recovery_replay',
        turn: 2,
        retry: 0,
        provider: 'provider',
        model: 'model',
        pricingStatus: 'priced',
        reservedTokens: 1,
        reservedCostNanoUsd: 1,
        actualTokens: 1,
        actualCostNanoUsd: 1,
        status: 'settled',
        denialReason: null,
        quotaReservationsJson: null,
        createdAt: ninetyOneDaysAgo,
        settledAt: ninetyOneDaysAgo,
    }));
    await maintenance.tick(new Date(now.getTime() + 5_000));
    assert.equal(await attempts.existsBy({id: 'retention-interval-attempt'}), true);
    await maintenance.tick(new Date(now.getTime() + 24 * 60 * 60 * 1000));
    assert.equal(await attempts.existsBy({id: 'retention-interval-attempt'}), false);
});

void test('scheduled approval maintenance catches tick failures', async () => {
    const maintenance = new ApprovalMaintenanceService(
        {expire: async () => { throw new Error('expected tick failure'); }} as unknown as ApprovalService,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
    );
    const messages: string[] = [];
    (maintenance as unknown as {logger: {error(message: string): void}}).logger.error = (message) => { messages.push(message); };

    await assert.doesNotReject(
        (maintenance as unknown as {runScheduledTick(): Promise<void>}).runScheduledTick(),
    );
    assert.deepEqual(messages, ['Approval maintenance tick failed: expected tick failure']);
});

function runRow(
    id: string,
    status: WorkflowRunEntity['status'],
    finishedAt: Date,
): Partial<WorkflowRunEntity> {
    return catalogWorkflowRunFixture({
        id,
        workflowName: 'retention-workflow',
        scope: 'personal',
        ownerUserId: 'owner',
        direction: null,
        createdByUserId: 'owner',
        status,
        leaseOwnerId: 'owner',
        executionEpoch: 1,
        leaseToken: 'lease',
        executionPhase: 'source',
        completionMode: status === 'completed' ? 'original' : null,
        heartbeatAt: finishedAt,
        lockExpiresAt: finishedAt,
        outputsJson: status === 'completed' ? '{}' : null,
        resultEnvelopeJson: JSON.stringify({run: id}),
        completionSequence: status === 'completed' ? 1 : 0,
        startedAt: finishedAt,
        finishedAt: status === 'completed' ? finishedAt : null,
    });
}

function actionRow(id: string, workflowRunId: string, resultJson: string): Partial<WorkflowActionJournalEntity> {
    return {
        id,
        workflowRunId,
        executionEpoch: 1,
        stepPathJson: '["step"]',
        actionName: 'tool',
        subjectDigest: `digest:${id}`,
        risk: 'read_only',
        status: 'observed',
        resultJson,
        preconditionDigest: null,
        reconciliationJson: null,
    };
}

function waitRow(id: string, status: WaitRequestEntity['status']): Partial<WaitRequestEntity> {
    return {
        id,
        workflowRunId: 'terminal-old',
        workflowName: 'retention-workflow',
        stepId: 'approval',
        originKind: 'workflow',
        subjectKind: 'workflow_step',
        subjectKey: `subject:${id}`,
        subjectDigest: `digest:${id}`,
        executableDigest: null,
        inputDigest: null,
        capabilityDigest: null,
        rootWorkflowRunId: 'terminal-old',
        executionEpoch: 1,
        stepPathJson: '["approval"]',
        agentRunId: null,
        definitionRevision: null,
        type: 'approval',
        status,
        promptJson: status === 'active' ? '{"title":"keep active"}' : '{"title":"old terminal"}',
        resumeContractJson: '{"allowedActions":["approve","reject"],"actor":{"roles":[]},"payload":{"kind":"approval","requireCommentOnReject":false},"redactionPaths":[]}',
        approvalLevel: 'normal',
        policyDigest: 'policy',
        requesterConstraintsJson: '{"userId":"requester"}',
        approverConstraintsJson: '{"userIds":["approver"]}',
        deliveryReferenceJson: '{"channel":"slack"}',
        expiresAt: null,
        consumedAt: null,
        consumedByIdempotencyKey: null,
    };
}
