import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {DataSource, type Repository} from 'typeorm';
import {WorkflowStepStateEntity} from '../../../src/features/workflows/entities/workflow-step-state.entity';
import {
    WorkflowStepStateService,
    readStepStateOutcome,
} from '../../../src/features/workflows/runtime/workflow-step-state.service';

void test('WorkflowStepStateService redacts persisted payloads on read-only inspection', async () => {
    const rows = [
        Object.assign(new WorkflowStepStateEntity(), {
            id: 1,
            workflowRunId: 'run-1',
            workflowName: 'redaction',
            stepId: 'fetch',
            stepType: 'tool',
            attempt: 1,
            status: 'completed',
            executionEpoch: 1,
            leaseToken: 'lease-1',
            waitRequestId: null,
            subjectDigest: null,
            executionPhase: 'source',
            idempotencyKey: 'fetch:1',
            inputJson: JSON.stringify({password: 'raw-input-password'}),
            outputJson: JSON.stringify({
                accessToken: 'raw-access-token',
                nested: {clientSecret: 'raw-client-secret'},
                message: 'Authorization: Bearer raw-header-token token=raw-query-token',
            }),
            metadataJson: JSON.stringify({credentials: {token: 'raw-metadata-token'}}),
            error: null,
            durationMs: 2,
            startedAt: new Date(0),
            finishedAt: new Date(0),
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
        }),
    ];
    const repository = {
        async find() {
            return rows;
        },
        async findOne() {
            return rows[0] ?? null;
        },
    } as unknown as Repository<WorkflowStepStateEntity>;
    const service = new WorkflowStepStateService(repository);

    const listedWithoutOutput = await service.listLatestForRun(
        'run-1',
        'redaction',
        {includeOutput: false},
    );
    assert.equal(listedWithoutOutput[0]?.output, undefined);

    const selected = await service.getLatestForStep(
        'run-1',
        'redaction',
        'fetch',
        {includeOutput: true},
    );
    const serialized = JSON.stringify(selected);

    assert.equal(serialized.includes('raw-access-token'), false);
    assert.equal(serialized.includes('raw-input-password'), false);
    assert.equal(serialized.includes('raw-client-secret'), false);
    assert.equal(serialized.includes('raw-header-token'), false);
    assert.equal(serialized.includes('raw-query-token'), false);
    assert.equal(serialized.includes('raw-metadata-token'), false);
    assert.equal(serialized.includes('[REDACTED]'), true);
    assert.equal(selected?.stepAttemptId, 1);
    assert.deepEqual(selected?.startedAt, new Date(0));
    assert.deepEqual(selected?.completedAt, new Date(0));
    assert.equal(selected?.outcome, null);
});

void test('step outcome is read from stored metadata and degrades instead of throwing', () => {
    const withExecution = (state: string): string => JSON.stringify({
        skipped: false,
        toolExecution: {state, actionRef: {actionId: 'invoke'}, recovery: null},
    });

    assert.equal(readStepStateOutcome(withExecution('applied')), 'applied');
    assert.equal(readStepStateOutcome(withExecution('not_applied')), 'not_applied');
    assert.equal(readStepStateOutcome(withExecution('recovery_required')), 'recovery_required');
    assert.equal(readStepStateOutcome(JSON.stringify({skipped: true})), 'skipped');
    // A tool execution always wins: a skipped step never dispatches an action.
    assert.equal(
        readStepStateOutcome(JSON.stringify({
            skipped: true,
            toolExecution: {state: 'not_applied'},
        })),
        'not_applied',
    );

    assert.equal(readStepStateOutcome(null), null);
    assert.equal(readStepStateOutcome('{not json'), null);
    assert.equal(readStepStateOutcome(JSON.stringify({skipped: false})), null);
    assert.equal(readStepStateOutcome(withExecution('some_future_state')), null);
});

void test('scope step states carry the outcome without exposing the metadata it came from', async (t) => {
    const rows = [
        Object.assign(new WorkflowStepStateEntity(), {
            id: 7,
            workflowRunId: 'run-2',
            workflowName: 'review',
            stepId: 'publication',
            stepType: 'tool',
            attempt: 1,
            status: 'completed',
            executionEpoch: 1,
            leaseToken: 'lease-2',
            executionPhase: 'source',
            idempotencyKey: 'publication:1',
            inputJson: null,
            outputJson: 'null',
            metadataJson: JSON.stringify({
                skipped: false,
                sessionRefEncrypted: 'raw-session-pointer',
                toolExecution: {
                    state: 'recovery_required',
                    actionRef: {
                        actionSetId: 'set-1',
                        actionId: 'invoke',
                        toolId: 'publish_review_comment',
                        requestDigest: `sha256:${'a'.repeat(64)}`,
                    },
                    recovery: {authoritativeLookup: 'raw-lookup-url'},
                },
            }),
            error: null,
            durationMs: 5,
            startedAt: new Date(0),
            finishedAt: new Date(0),
        }),
    ];
    const repository = await persistedRows(rows, t);

    const scopes = await new WorkflowStepStateService(repository)
        .listExecutionsForRunScopes('run-2');

    assert.equal(scopes[0]?.steps[0]?.outcome, 'recovery_required');
    const serialized = JSON.stringify(scopes);
    assert.equal(serialized.includes('raw-session-pointer'), false);
    assert.equal(serialized.includes('raw-lookup-url'), false);
    assert.equal(serialized.includes('publish_review_comment'), false);
});

void test('report execution summaries coalesce wait resumptions and retain genuine retries', async (t) => {
    const row = (
        id: number,
        stepId: string,
        attempt: number,
        status: WorkflowStepStateEntity['status'],
        startedAt: string,
        finishedAt: string,
    ): WorkflowStepStateEntity => Object.assign(new WorkflowStepStateEntity(), {
        id,
        workflowRunId: 'run-3',
        workflowName: 'review',
        stepId,
        stepType: 'workflow',
        attempt,
        status,
        executionEpoch: attempt,
        leaseToken: `lease-${attempt}`,
        waitRequestId: status === 'waiting' ? `wait-${attempt}` : null,
        subjectDigest: null,
        executionPhase: 'source',
        idempotencyKey: `${stepId}:${attempt}`,
        inputJson: null,
        outputJson: status === 'completed' ? '{}' : null,
        metadataJson: '{}',
        error: status === 'failed' ? 'failed' : null,
        durationMs: 1_000,
        startedAt: new Date(startedAt),
        finishedAt: new Date(finishedAt),
    });
    const rows = [
        row(1, 'checkout', 1, 'waiting', '2026-08-11T10:00:00.000Z', '2026-08-11T10:00:01.000Z'),
        row(2, 'checkout', 2, 'failed', '2026-08-11T10:00:10.000Z', '2026-08-11T10:00:11.000Z'),
        row(3, 'audit', 1, 'failed', '2026-08-11T10:00:00.000Z', '2026-08-11T10:00:01.000Z'),
        row(4, 'audit', 2, 'completed', '2026-08-11T10:00:03.000Z', '2026-08-11T10:00:05.000Z'),
        row(5, 'approval', 1, 'waiting', '2026-08-11T10:00:00.000Z', '2026-08-11T10:00:01.000Z'),
    ];
    const repository = await persistedRows(rows, t);
    const service = new WorkflowStepStateService(repository);

    const scopes = await service.listExecutionsForRunScopes('run-3', {
        elapsedAt: new Date('2026-08-11T10:00:20.000Z'),
    });
    const checkout = scopes[0]?.steps.find(({stepId}) => stepId === 'checkout');
    const audit = scopes[0]?.steps.find(({stepId}) => stepId === 'audit');
    const approval = scopes[0]?.steps.find(({stepId}) => stepId === 'approval');
    assert.deepEqual(
        checkout && {
            attempt: checkout.attempt,
            durationMs: checkout.durationMs,
            startedAt: checkout.startedAt,
            finishedAt: checkout.finishedAt,
        },
        {
            attempt: 1,
            durationMs: 11_000,
            startedAt: new Date('2026-08-11T10:00:00.000Z'),
            finishedAt: new Date('2026-08-11T10:00:11.000Z'),
        },
    );
    assert.equal(audit?.attempt, 2);
    assert.equal(audit?.durationMs, 5_000);
    assert.equal(approval?.attempt, 1);
    assert.equal(approval?.durationMs, 20_000);
    assert.equal(approval?.finishedAt, null);

    const details = await service.getExecutionForStep(
        'run-3',
        'review',
        'checkout',
        {includeInput: true, includeOutput: true},
    );
    assert.equal(details?.stepAttemptId, 2);
    assert.deepEqual(details?.stepAttemptIds, [1, 2]);
    assert.equal(details?.attempt, 1);
    assert.equal(details?.durationMs, 11_000);
});

async function persistedRows(rows: WorkflowStepStateEntity[], t: TestContext) {
    const db = new DataSource({type: 'better-sqlite3', database: ':memory:', synchronize: true, entities: [WorkflowStepStateEntity]});
    await db.initialize();
    t.after(() => db.destroy());
    const repository = db.getRepository(WorkflowStepStateEntity);
    await repository.insert(rows);
    return repository;
}
