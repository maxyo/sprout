import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    WorkflowExternalEvaluationBudgetError,
    WorkflowExternalEvaluationCoordinatorService,
    WorkflowExternalEvaluationProtocolError,
    WorkflowExternalEvaluatorRegistry,
    buildExternalEvaluationSignedBytes,
    type WorkflowExternalEvaluationStatePort,
    type WorkflowExternalEvaluator,
    type WorkflowExternalEvaluatorContext,
    type WorkflowExternalEvaluatorObservation,
    type WorkflowExternalEvaluationExecutionContext,
    type WorkflowExternalEvaluationSignatureContext,
    type WorkflowExternalEvaluationSubmission,
} from '../../../src/features/workflows/engine/project';
import type {
    SettleWorkflowEvaluationInput,
    SubmitOrGetWorkflowEvaluationInput,
    SubmitOrGetWorkflowEvaluationResult,
    WorkflowExternalEvaluation,
} from '../../../src/features/workflows/engine/state/workflow-external-evaluation.service';
import {
    WorkflowValueSchema,
    stableJson,
    stableSha256,
} from '../../../src/features/workflows/engine/common';

void test('external evaluation verifies request identity, signature, and cost before completion', async () => {
    const state = new TestEvaluationState();
    const evaluator = new TestEvaluator();
    const service = createService(state, evaluator);
    const input = createSubmission();
    const execution = createExecutionContext();
    evaluator.submitObservations.push(completedObservation(input, {score: 0.98}, 500));

    const first = await service.submitOrGet(input, execution);
    assert.equal(first.status, 'completed');
    assert.deepEqual(first.response, {score: 0.98});
    assert.equal(first.costNanoUsd, 500);
    assert.equal(evaluator.submitCalls, 1);
    assert.equal(evaluator.signatureCalls, 1);

    const repeated = await service.submitOrGet(input, execution);
    assert.equal(repeated.status, 'completed');
    assert.equal(evaluator.submitCalls, 1);
    assert.equal(evaluator.signatureCalls, 2);
    assert.equal(state.submitOrGetCalls, 2);
    assert.deepEqual(evaluator.evaluationSignals, [
        execution.signal,
        execution.signal,
    ]);
    assert.deepEqual(evaluator.signatureSignals, [
        execution.signal,
        execution.signal,
    ]);
    assert.equal(
        Object.prototype.hasOwnProperty.call(state.evaluation ?? {}, 'signal'),
        false,
    );
    assert.equal(
        Object.prototype.hasOwnProperty.call(state.evaluation?.request ?? {}, 'signal'),
        false,
    );

    await assert.rejects(
        service.submitOrGet({
            ...input,
            requestHash: `sha256:${'f'.repeat(64)}`,
        }, execution),
        WorkflowExternalEvaluationProtocolError,
    );
});

void test('unknown submit outcome is reconciled by lookup without re-submission', async () => {
    const state = new TestEvaluationState();
    const evaluator = new TestEvaluator();
    const service = createService(state, evaluator);
    const input = createSubmission();
    const execution = createExecutionContext();
    evaluator.submitErrors.push(new Error('connection reset after request'));
    evaluator.observeObservations.push(completedObservation(input, {score: 0.9}, 600));

    const result = await service.submitOrGet(input, execution);
    assert.equal(result.status, 'completed');
    assert.equal(result.attempts, 2);
    assert.equal(evaluator.submitCalls, 1);
    assert.equal(evaluator.observeCalls, 1);

    evaluator.observeObservations.push(completedObservation(input, {score: 0.9}, 600));
    const reconciled = await service.reconcile(input, execution);
    assert.equal(reconciled.status, 'completed');
    assert.equal(evaluator.submitCalls, 1);
    assert.equal(evaluator.observeCalls, 1);
    assert.deepEqual(evaluator.evaluationSignals, [
        execution.signal,
        execution.signal,
        execution.signal,
    ]);
    assert.deepEqual(evaluator.signatureSignals, [
        execution.signal,
        execution.signal,
    ]);
});

void test('ambiguous reconciliation is bounded and never silently redispatches', async () => {
    const state = new TestEvaluationState();
    const evaluator = new TestEvaluator();
    const service = createService(state, evaluator);
    const input = createSubmission({maxRequests: 1});
    const execution = createExecutionContext();
    evaluator.submitErrors.push(new Error('timeout'));

    const ambiguous = await service.submitOrGet(input, execution);
    assert.equal(ambiguous.status, 'ambiguous');
    assert.equal(evaluator.submitCalls, 1);
    assert.equal(evaluator.observeCalls, 0);
    await assert.rejects(
        service.reconcile(input, execution),
        WorkflowExternalEvaluationBudgetError,
    );
    assert.equal(evaluator.submitCalls, 1);
});

void test('external evaluation fails closed for invalid signatures and excessive costs', async () => {
    const invalidSignatureState = new TestEvaluationState();
    const invalidSignatureEvaluator = new TestEvaluator();
    invalidSignatureEvaluator.signatureValid = false;
    const invalidSignatureService = createService(
        invalidSignatureState,
        invalidSignatureEvaluator,
    );
    const input = createSubmission();
    const execution = createExecutionContext();
    invalidSignatureEvaluator.submitObservations.push(
        completedObservation(input, {score: 0.8}, 500),
    );
    const invalidSignature = await invalidSignatureService.submitOrGet(input, execution);
    assert.equal(invalidSignature.status, 'failed');
    assert.equal(invalidSignature.errorCode, 'external_evaluation_signature_invalid');
    assert.equal(invalidSignature.response, null);

    const excessiveCostState = new TestEvaluationState();
    const excessiveCostEvaluator = new TestEvaluator();
    const excessiveCostService = createService(excessiveCostState, excessiveCostEvaluator);
    excessiveCostEvaluator.submitObservations.push(
        completedObservation(input, {score: 0.8}, 1_001),
    );
    const excessiveCost = await excessiveCostService.submitOrGet(input, execution);
    assert.equal(excessiveCost.status, 'failed');
    assert.equal(excessiveCost.errorCode, 'external_evaluation_cost_exceeded');

    const estimatedCostState = new TestEvaluationState();
    const estimatedCostEvaluator = new TestEvaluator();
    estimatedCostEvaluator.estimatedMaximumCostNanoUsd = 1_001;
    const estimatedCostService = createService(estimatedCostState, estimatedCostEvaluator);
    await assert.rejects(
        estimatedCostService.submitOrGet(input, execution),
        WorkflowExternalEvaluationBudgetError,
    );
    assert.equal(estimatedCostEvaluator.submitCalls, 0);
});

void test('signed response bytes are canonical and cover request, response, and cost', () => {
    const left = buildExternalEvaluationSignedBytes({
        submissionKey: 'submission-1',
        requestHash: `sha256:${'a'.repeat(64)}`,
        response: {b: 2, a: 1},
        costNanoUsd: 500,
    });
    const right = buildExternalEvaluationSignedBytes({
        submissionKey: 'submission-1',
        requestHash: `sha256:${'a'.repeat(64)}`,
        response: {a: 1, b: 2},
        costNanoUsd: 500,
    });
    assert.deepEqual(left, right);
});

class TestEvaluator implements WorkflowExternalEvaluator {
    readonly evaluatorId = 'quality.external';
    estimatedMaximumCostNanoUsd = 1_000;
    signatureValid = true;
    submitCalls = 0;
    observeCalls = 0;
    signatureCalls = 0;
    readonly submitObservations: WorkflowExternalEvaluatorObservation[] = [];
    readonly observeObservations: WorkflowExternalEvaluatorObservation[] = [];
    readonly submitErrors: Error[] = [];
    readonly evaluationSignals: AbortSignal[] = [];
    readonly signatureSignals: AbortSignal[] = [];

    async estimateMaximumCostNanoUsd(
        context: WorkflowExternalEvaluatorContext,
    ): Promise<number> {
        this.evaluationSignals.push(context.signal);
        return this.estimatedMaximumCostNanoUsd;
    }

    async submitOrGet(
        context: WorkflowExternalEvaluatorContext,
    ): Promise<WorkflowExternalEvaluatorObservation> {
        this.evaluationSignals.push(context.signal);
        this.submitCalls += 1;
        const error = this.submitErrors.shift();
        if (error !== undefined) throw error;
        const observation = this.submitObservations.shift();
        if (observation === undefined) throw new Error('Missing submit observation.');
        return observation;
    }

    async observe(
        context: WorkflowExternalEvaluatorContext,
    ): Promise<WorkflowExternalEvaluatorObservation> {
        this.evaluationSignals.push(context.signal);
        this.observeCalls += 1;
        const observation = this.observeObservations.shift();
        if (observation === undefined) throw new Error('Missing observe observation.');
        return observation;
    }

    async verifyResponseSignature(
        context: WorkflowExternalEvaluationSignatureContext,
    ): Promise<boolean> {
        this.signatureSignals.push(context.signal);
        this.signatureCalls += 1;
        assert.equal(context.signature, 'valid-signature');
        assert.equal(Buffer.from(context.signedBytes).toString('utf8'), stableJson({
            submissionKey: context.submissionKey,
            requestHash: context.requestHash,
            response: context.response,
            costNanoUsd: context.costNanoUsd,
        }));
        return this.signatureValid;
    }
}

class TestEvaluationState implements WorkflowExternalEvaluationStatePort {
    evaluation: WorkflowExternalEvaluation | null = null;
    submitOrGetCalls = 0;

    async submitOrGet(
        input: SubmitOrGetWorkflowEvaluationInput,
    ): Promise<SubmitOrGetWorkflowEvaluationResult> {
        this.submitOrGetCalls += 1;
        if (this.evaluation !== null) {
            if (
                this.evaluation.workflowRunId !== input.workflowRunId
                || this.evaluation.requestHash !== input.requestHash
                || stableJson(this.evaluation.request) !== stableJson(input.request)
            ) {
                throw new Error('Conflicting state request.');
            }
            return {created: false, evaluation: this.evaluation};
        }
        const now = new Date('2026-07-28T12:00:00.000Z');
        const created: WorkflowExternalEvaluation = {
            id: 'evaluation-1',
            workflowRunId: input.workflowRunId,
            submissionKey: input.submissionKey,
            requestHash: input.requestHash,
            evaluatorExecutionId: null,
            manifestId: null,
            manifestDigest: null,
            request: WorkflowValueSchema.parse(input.request),
            response: null,
            responseSignature: null,
            costNanoUsd: null,
            status: 'pending',
            attempts: 0,
            createdAt: now,
            updatedAt: now,
        };
        this.evaluation = created;
        return {created: true, evaluation: created};
    }

    async get(input: {
        submissionKey: string;
        requestHash: string;
    }): Promise<WorkflowExternalEvaluation | null> {
        if (this.evaluation === null) return null;
        if (
            this.evaluation.submissionKey !== input.submissionKey
            || this.evaluation.requestHash !== input.requestHash
        ) {
            throw new Error('Conflicting state lookup.');
        }
        return this.evaluation;
    }

    async settle(input: SettleWorkflowEvaluationInput): Promise<WorkflowExternalEvaluation> {
        if (this.evaluation === null) throw new Error('Missing evaluation.');
        if (
            this.evaluation.submissionKey !== input.submissionKey
            || this.evaluation.requestHash !== input.requestHash
        ) {
            throw new Error('Conflicting settlement.');
        }
        const settled: WorkflowExternalEvaluation = {
            ...this.evaluation,
            status: input.status,
            response: input.response === undefined
                ? null
                : WorkflowValueSchema.parse(input.response),
            responseSignature: input.responseSignature ?? null,
            costNanoUsd: input.costNanoUsd ?? null,
            attempts: this.evaluation.attempts + 1,
            updatedAt: new Date('2026-07-28T12:01:00.000Z'),
        };
        this.evaluation = settled;
        return settled;
    }
}

function createService(
    state: WorkflowExternalEvaluationStatePort,
    evaluator: WorkflowExternalEvaluator,
): WorkflowExternalEvaluationCoordinatorService {
    const registry = new WorkflowExternalEvaluatorRegistry();
    registry.register(evaluator);
    return new WorkflowExternalEvaluationCoordinatorService(state, registry);
}

function createExecutionContext(): WorkflowExternalEvaluationExecutionContext {
    return {
        signal: new AbortController().signal,
    };
}

function createSubmission(
    policy: {maxRequests: number; maxCostNanoUsd?: number} = {maxRequests: 4},
): WorkflowExternalEvaluationSubmission {
    const request = {
        evaluatorId: 'quality.external',
        payload: {
            candidateDigest: `sha256:${'b'.repeat(64)}`,
            suiteId: 'suite-1',
        },
    } as const;
    return {
        workflowRunId: 'run-1',
        executionEpoch: 2,
        leaseToken: 'lease-2',
        submissionKey: 'submission-1',
        requestHash: stableSha256(request),
        request,
        policy: {
            maxRequests: policy.maxRequests,
            maxCostNanoUsd: policy.maxCostNanoUsd ?? 1_000,
        },
    };
}

function completedObservation(
    input: WorkflowExternalEvaluationSubmission,
    response: Record<string, number>,
    costNanoUsd: number,
): WorkflowExternalEvaluatorObservation {
    return {
        submissionKey: input.submissionKey,
        requestHash: input.requestHash,
        status: 'completed',
        response,
        responseSignature: 'valid-signature',
        costNanoUsd,
    };
}
