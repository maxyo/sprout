import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    WorkflowActionAdapterRegistry,
    type WorkflowActionAdapterContext,
} from '../../../src/features/workflows/engine/actions/workflow-action-adapter';
import {stableJson, stableSha256} from '../../../src/features/workflows/engine/common';
import {
    WORKFLOW_EXTERNAL_EVALUATION_ACTION_OPERATION,
    WORKFLOW_EXTERNAL_EVALUATION_ACTION_ADMISSION,
    WorkflowExternalEvaluationActionAdapter,
    type WorkflowExternalEvaluationActionRequest,
} from '../../../src/features/workflows/engine/project/workflow-external-evaluation-action-adapter';
import {
    WorkflowExternalEvaluationNotFoundError,
    type WorkflowExternalEvaluationExecutionContext,
    type WorkflowExternalEvaluationCoordinatorService,
    type WorkflowExternalEvaluationOutcome,
    type WorkflowExternalEvaluationSubmission,
} from '../../../src/features/workflows/engine/project/workflow-external-evaluation';

void test('external evaluation action uses context run identity and exact canonical bytes', async () => {
    const coordinator = new TestCoordinator();
    const {adapter, registry} = createAdapter(coordinator);
    const context = actionContext();

    assert.equal(
        registry.get(WORKFLOW_EXTERNAL_EVALUATION_ACTION_OPERATION),
        adapter,
    );
    await adapter.dispatch(withoutInspection(context));
    assert.equal(coordinator.submissions.length, 1);
    assert.equal(coordinator.submissions[0].workflowRunId, context.workflowRunId);
    assert.notEqual(context.workflowRunId, context.rootWorkflowRunId);
    assert.equal(coordinator.submissions[0].executionEpoch, context.executionEpoch);
    assert.equal(coordinator.submissions[0].leaseToken, context.leaseToken);
    assert.equal(coordinator.submissions[0].submissionKey, 'submission-1');
    assert.equal(coordinator.executions[0]?.signal, context.signal);

    const forbidden = actionContext({
        ...actionRequest(),
        workflowRunId: 'request-controlled-run',
    });
    await assert.rejects(adapter.dispatch(withoutInspection(forbidden)));
    assert.equal(coordinator.submissions.length, 1);

    const nonCanonical = actionContext(
        undefined,
        Buffer.from(JSON.stringify(actionRequest(), null, 2), 'utf8'),
    );
    await assert.rejects(adapter.inspect(nonCanonical));
    assert.equal(coordinator.reconciliations.length, 0);
});

void test('external evaluation inspection requires signed completion and never redispatches', async () => {
    const coordinator = new TestCoordinator();
    const {adapter} = createAdapter(coordinator);
    const context = actionContext();
    coordinator.outcome = outcome('completed');

    const completed = await adapter.inspect(context);
    assert.equal(completed.decision, 'applied');
    assert.deepEqual(completed.evidence, {
        externalEvaluation: coordinator.outcome,
        signedResponseVerified: true,
    });
    assert.equal(coordinator.submissions.length, 0);
    assert.equal(coordinator.reconciliations.length, 1);
    assert.equal(coordinator.reconciliationExecutions[0]?.signal, context.signal);

    coordinator.outcome = outcome('accepted');
    const pending = await adapter.inspect({...context, phase: 'reconcile'});
    assert.equal(pending.decision, 'pending');
    assert.equal(pending.pollAfterMs, 30_000);
    assert.equal(coordinator.submissions.length, 0);
    assert.equal(coordinator.reconciliations.length, 2);

    coordinator.outcome = outcome('ambiguous');
    const ambiguous = await adapter.inspect({...context, phase: 'reconcile'});
    assert.equal(ambiguous.decision, 'ambiguous');
    assert.equal(ambiguous.pollAfterMs, null);
    assert.equal(coordinator.submissions.length, 0);

    coordinator.outcome = outcome('failed');
    const failed = await adapter.inspect({...context, phase: 'reconcile'});
    assert.equal(failed.decision, 'not_applied');
    assert.equal(coordinator.submissions.length, 0);
});

void test('external evaluation missing-state inspection dispatches only before first attempt', async () => {
    const coordinator = new TestCoordinator();
    coordinator.missing = true;
    const {adapter} = createAdapter(coordinator);
    const context = actionContext();

    assert.equal((await adapter.inspect(context)).decision, 'dispatch');
    assert.equal((await adapter.inspect({
        ...context,
        phase: 'after_dispatch',
    })).decision, 'not_applied');
    assert.equal((await adapter.inspect({
        ...context,
        phase: 'reconcile',
    })).decision, 'not_applied');
    assert.equal(coordinator.submissions.length, 0);
});

class TestCoordinator {
    readonly submissions: WorkflowExternalEvaluationSubmission[] = [];
    readonly reconciliations: WorkflowExternalEvaluationSubmission[] = [];
    readonly executions: WorkflowExternalEvaluationExecutionContext[] = [];
    readonly reconciliationExecutions: WorkflowExternalEvaluationExecutionContext[] = [];
    missing = false;
    outcome: WorkflowExternalEvaluationOutcome = outcome('accepted');

    async submitOrGet(
        submission: WorkflowExternalEvaluationSubmission,
        execution: WorkflowExternalEvaluationExecutionContext,
    ): Promise<WorkflowExternalEvaluationOutcome> {
        this.submissions.push(submission);
        this.executions.push(execution);
        return this.outcome;
    }

    async reconcile(
        submission: WorkflowExternalEvaluationSubmission,
        execution: WorkflowExternalEvaluationExecutionContext,
    ): Promise<WorkflowExternalEvaluationOutcome> {
        this.reconciliations.push(submission);
        this.reconciliationExecutions.push(execution);
        if (this.missing) {
            throw new WorkflowExternalEvaluationNotFoundError('missing');
        }
        return this.outcome;
    }
}

function createAdapter(coordinator: TestCoordinator): {
    adapter: WorkflowExternalEvaluationActionAdapter;
    registry: WorkflowActionAdapterRegistry;
} {
    const registry = new WorkflowActionAdapterRegistry();
    const adapter = new WorkflowExternalEvaluationActionAdapter(
        coordinator as unknown as WorkflowExternalEvaluationCoordinatorService,
        registry,
    );
    adapter.onModuleInit();
    return {adapter, registry};
}

function actionRequest(): WorkflowExternalEvaluationActionRequest {
    const request = {
        evaluatorId: 'quality.external',
        payload: {suiteId: 'suite-1'},
    } as const;
    return {
        submissionKey: 'submission-1',
        requestHash: stableSha256(request),
        request,
        policy: {
            maxRequests: 2,
            maxCostNanoUsd: 1_000,
        },
    };
}

function actionContext(
    request: unknown = actionRequest(),
    requestBytes: Uint8Array = Buffer.from(stableJson(request), 'utf8'),
): WorkflowActionAdapterContext {
    return {
        actionSetId: 'action-set-1',
        approvalLevel: 'none',
        workflowRunId: 'run-from-context',
        rootWorkflowRunId: 'root-run-from-context',
        workflowName: 'external-evaluation',
        catalogSnapshotId: 'catalog-1',
        executionEpoch: 3,
        leaseToken: 'lease-from-context',
        stepId: 'evaluate',
        stepAttemptId: 1,
        runStartedAt: null,
        actionId: 'submit-evaluation',
        operation: WORKFLOW_EXTERNAL_EVALUATION_ACTION_OPERATION,
        requestBytes,
        requestDigest: stableSha256({bytes: Buffer.from(requestBytes).toString('base64')}),
        guards: [],
        principal: {
            userId: 'user-1',
            teamId: null,
        },
        bindingAuthority: {
            capabilityDigest:
                WORKFLOW_EXTERNAL_EVALUATION_ACTION_ADMISSION.capabilityDigest,
            bindings: [],
            selectedBinding: null,
            packageRuntimeBinding: null,
        },
        signal: new AbortController().signal,
        phase: 'before_dispatch' as const,
        dispatchError: null,
        originInspection: null,
    };
}

function withoutInspection(
    context: WorkflowActionAdapterContext,
): Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'> {
    const {phase, dispatchError, ...dispatchContext} = context;
    void phase;
    void dispatchError;
    return dispatchContext;
}

function outcome(
    status: WorkflowExternalEvaluationOutcome['status'],
): WorkflowExternalEvaluationOutcome {
    return {
        submissionKey: 'submission-1',
        requestHash: actionRequest().requestHash,
        status,
        response: status === 'completed' ? {score: 0.9} : null,
        responseSignature: status === 'completed' ? 'signature-1' : null,
        costNanoUsd: status === 'completed' ? 500 : null,
        attempts: 1,
        errorCode: status === 'failed' ? 'evaluation_failed' : null,
    };
}
