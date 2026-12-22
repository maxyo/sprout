import {Inject, Injectable} from '@nestjs/common';
import {z} from 'zod';
import {
    Sha256DigestSchema,
    WorkflowLiteralNameSchema,
    WorkflowValueSchema,
    stableJson,
    stableSha256,
    type WorkflowValue,
} from '../common';
import {
    WorkflowExternalEvaluationService,
    type WorkflowExternalEvaluation,
    type SubmitOrGetWorkflowEvaluationInput,
    type SubmitOrGetWorkflowEvaluationResult,
    type SettleWorkflowEvaluationInput,
} from '../state/workflow-external-evaluation.service';

const ExternalEvaluationIdSchema = z.string()
    .trim()
    .min(1)
    .max(256)
    .refine((value) => !value.includes('${'), 'must be a literal identifier');

export const WorkflowExternalEvaluationRequestSchema = z.object({
    evaluatorId: WorkflowLiteralNameSchema,
    payload: WorkflowValueSchema,
}).strict();

export const WorkflowExternalEvaluationPolicySchema = z.object({
    maxRequests: z.number().int().min(1).max(100),
    maxCostNanoUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict();

export const WorkflowExternalEvaluationSubmissionSchema = z.object({
    workflowRunId: ExternalEvaluationIdSchema,
    executionEpoch: z.number().int().positive(),
    leaseToken: ExternalEvaluationIdSchema,
    submissionKey: ExternalEvaluationIdSchema,
    requestHash: Sha256DigestSchema,
    request: WorkflowExternalEvaluationRequestSchema,
    policy: WorkflowExternalEvaluationPolicySchema,
}).strict();

export const WorkflowExternalEvaluatorObservationSchema = z.object({
    submissionKey: ExternalEvaluationIdSchema,
    requestHash: Sha256DigestSchema,
    status: z.enum(['accepted', 'completed', 'not_found', 'ambiguous', 'failed']),
    response: WorkflowValueSchema.optional(),
    responseSignature: z.string().trim().min(1).max(8_192).optional(),
    costNanoUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    errorCode: z.string().trim().min(1).max(256).optional(),
}).strict().superRefine((observation, context) => {
    if (
        observation.status === 'completed'
        && (
            observation.response === undefined
            || observation.responseSignature === undefined
            || observation.costNanoUsd === undefined
        )
    ) {
        context.addIssue({
            code: 'custom',
            message: 'completed observations require response, responseSignature, and costNanoUsd',
        });
    }
    if (
        observation.status !== 'completed'
        && (
            observation.response !== undefined
            || observation.responseSignature !== undefined
            || observation.costNanoUsd !== undefined
        )
    ) {
        context.addIssue({
            code: 'custom',
            message: 'only completed observations may contain a signed response and cost',
        });
    }
});

export const WorkflowExternalEvaluationOutcomeSchema = z.object({
    submissionKey: ExternalEvaluationIdSchema,
    requestHash: Sha256DigestSchema,
    status: z.enum(['accepted', 'completed', 'ambiguous', 'failed']),
    response: WorkflowValueSchema.nullable(),
    responseSignature: z.string().trim().min(1).max(8_192).nullable(),
    costNanoUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
    attempts: z.number().int().min(0),
    errorCode: z.string().trim().min(1).max(256).nullable(),
}).strict();

export type WorkflowExternalEvaluationRequest = z.infer<
    typeof WorkflowExternalEvaluationRequestSchema
>;
export type WorkflowExternalEvaluationPolicy = z.infer<
    typeof WorkflowExternalEvaluationPolicySchema
>;
export type WorkflowExternalEvaluationSubmission = z.infer<
    typeof WorkflowExternalEvaluationSubmissionSchema
>;
export type WorkflowExternalEvaluatorObservation = z.infer<
    typeof WorkflowExternalEvaluatorObservationSchema
>;
export type WorkflowExternalEvaluationOutcome = z.infer<
    typeof WorkflowExternalEvaluationOutcomeSchema
>;

export type WorkflowExternalEvaluatorContext = {
    workflowRunId: string;
    submissionKey: string;
    requestHash: string;
    request: WorkflowExternalEvaluationRequest;
    signal: AbortSignal;
};

export type WorkflowExternalEvaluationSignatureContext = {
    submissionKey: string;
    requestHash: string;
    response: WorkflowValue;
    costNanoUsd: number;
    signature: string;
    signedBytes: Uint8Array;
    signal: AbortSignal;
};

export type WorkflowExternalEvaluationExecutionContext = {
    signal: AbortSignal;
};

export interface WorkflowExternalEvaluator {
    readonly evaluatorId: string;
    estimateMaximumCostNanoUsd(context: WorkflowExternalEvaluatorContext): Promise<number>;
    submitOrGet(
        context: WorkflowExternalEvaluatorContext,
    ): Promise<WorkflowExternalEvaluatorObservation>;
    observe(
        context: WorkflowExternalEvaluatorContext,
    ): Promise<WorkflowExternalEvaluatorObservation>;
    verifyResponseSignature(
        context: WorkflowExternalEvaluationSignatureContext,
    ): Promise<boolean>;
}

export interface WorkflowExternalEvaluationStatePort {
    submitOrGet(
        input: SubmitOrGetWorkflowEvaluationInput,
    ): Promise<SubmitOrGetWorkflowEvaluationResult>;
    get(input: {submissionKey: string; requestHash: string}): Promise<WorkflowExternalEvaluation | null>;
    settle(input: SettleWorkflowEvaluationInput): Promise<WorkflowExternalEvaluation>;
}

export class WorkflowExternalEvaluationProtocolError extends Error {}
export class WorkflowExternalEvaluationNotFoundError
    extends WorkflowExternalEvaluationProtocolError {}
export class WorkflowExternalEvaluationBudgetError extends Error {}

@Injectable()
export class WorkflowExternalEvaluatorRegistry {
    private readonly evaluators = new Map<string, WorkflowExternalEvaluator>();

    register(evaluator: WorkflowExternalEvaluator): void {
        const evaluatorId = WorkflowLiteralNameSchema.parse(evaluator.evaluatorId);
        if (this.evaluators.has(evaluatorId)) {
            throw new WorkflowExternalEvaluationProtocolError(
                `External evaluator "${evaluatorId}" is already registered.`,
            );
        }
        this.evaluators.set(evaluatorId, evaluator);
    }

    get(evaluatorIdInput: string): WorkflowExternalEvaluator {
        const evaluatorId = WorkflowLiteralNameSchema.parse(evaluatorIdInput);
        const evaluator = this.evaluators.get(evaluatorId);
        if (evaluator === undefined) {
            throw new WorkflowExternalEvaluationProtocolError(
                `External evaluator "${evaluatorId}" is not registered.`,
            );
        }
        return evaluator;
    }

    listEvaluatorIds(): string[] {
        return [...this.evaluators.keys()].sort((left, right) => left.localeCompare(right));
    }
}

@Injectable()
export class WorkflowExternalEvaluationCoordinatorService {
    public constructor(
        @Inject(WorkflowExternalEvaluationService)
        private readonly state: WorkflowExternalEvaluationStatePort,
        private readonly registry: WorkflowExternalEvaluatorRegistry,
    ) {}

    async submitOrGet(
        input: WorkflowExternalEvaluationSubmission,
        execution: WorkflowExternalEvaluationExecutionContext,
    ): Promise<
        WorkflowExternalEvaluationOutcome
    > {
        const parsed = parseSubmission(input);
        const evaluator = this.registry.get(parsed.request.evaluatorId);
        const persisted = await this.state.submitOrGet({
            workflowRunId: parsed.workflowRunId,
            executionEpoch: parsed.executionEpoch,
            leaseToken: parsed.leaseToken,
            submissionKey: parsed.submissionKey,
            requestHash: parsed.requestHash,
            request: parsed.request,
        });
        assertPersistedRequest(persisted.evaluation, parsed);
        if (persisted.evaluation.status === 'completed') {
            return this.verifyPersistedCompletion(
                parsed,
                evaluator,
                persisted.evaluation,
                execution.signal,
            );
        }
        if (persisted.evaluation.status === 'failed') {
            return toOutcome(persisted.evaluation, 'external_evaluation_failed');
        }
        if (
            persisted.evaluation.status === 'submitted'
            || persisted.evaluation.status === 'ambiguous'
        ) {
            return this.reconcileParsed(
                parsed,
                evaluator,
                persisted.evaluation,
                execution.signal,
            );
        }

        assertRequestBudget(persisted.evaluation, parsed.policy);
        const estimatedMaximumCostNanoUsd = await evaluator.estimateMaximumCostNanoUsd(
            toEvaluatorContext(parsed, execution.signal),
        );
        assertSafeCost(estimatedMaximumCostNanoUsd, 'estimatedMaximumCostNanoUsd');
        if (estimatedMaximumCostNanoUsd > parsed.policy.maxCostNanoUsd) {
            throw new WorkflowExternalEvaluationBudgetError(
                `External evaluation cost estimate ${estimatedMaximumCostNanoUsd} exceeds `
                + `the limit ${parsed.policy.maxCostNanoUsd}.`,
            );
        }
        let observation: WorkflowExternalEvaluatorObservation;
        try {
            observation = await evaluator.submitOrGet(
                toEvaluatorContext(parsed, execution.signal),
            );
        } catch (error) {
            const ambiguous = await this.state.settle({
                submissionKey: parsed.submissionKey,
                requestHash: parsed.requestHash,
                status: 'ambiguous',
                response: {
                    errorCode: 'unknown_network_outcome',
                    message: safeErrorMessage(error),
                },
            });
            if (ambiguous.attempts >= parsed.policy.maxRequests) {
                return toOutcome(ambiguous, 'request_limit_exhausted');
            }
            return this.reconcileParsed(parsed, evaluator, ambiguous, execution.signal);
        }
        return this.persistObservation(parsed, evaluator, observation, execution.signal);
    }

    async reconcile(
        input: WorkflowExternalEvaluationSubmission,
        execution: WorkflowExternalEvaluationExecutionContext,
    ): Promise<
        WorkflowExternalEvaluationOutcome
    > {
        const parsed = parseSubmission(input);
        const evaluator = this.registry.get(parsed.request.evaluatorId);
        const persisted = await this.state.get({
            submissionKey: parsed.submissionKey,
            requestHash: parsed.requestHash,
        });
        if (persisted === null) {
            throw new WorkflowExternalEvaluationNotFoundError(
                `External evaluation "${parsed.submissionKey}" does not exist.`,
            );
        }
        assertPersistedRequest(persisted, parsed);
        if (persisted.status === 'completed') {
            return this.verifyPersistedCompletion(
                parsed,
                evaluator,
                persisted,
                execution.signal,
            );
        }
        if (persisted.status === 'failed') {
            return toOutcome(persisted, 'external_evaluation_failed');
        }
        return this.reconcileParsed(parsed, evaluator, persisted, execution.signal);
    }

    private async reconcileParsed(
        input: WorkflowExternalEvaluationSubmission,
        evaluator: WorkflowExternalEvaluator,
        persisted: WorkflowExternalEvaluation,
        signal: AbortSignal,
    ): Promise<WorkflowExternalEvaluationOutcome> {
        assertRequestBudget(persisted, input.policy);
        let observation: WorkflowExternalEvaluatorObservation;
        try {
            observation = await evaluator.observe(toEvaluatorContext(input, signal));
        } catch (error) {
            const ambiguous = await this.state.settle({
                submissionKey: input.submissionKey,
                requestHash: input.requestHash,
                status: 'ambiguous',
                response: {
                    errorCode: 'reconciliation_network_error',
                    message: safeErrorMessage(error),
                },
            });
            return toOutcome(ambiguous, 'reconciliation_network_error');
        }
        return this.persistObservation(input, evaluator, observation, signal);
    }

    private async persistObservation(
        input: WorkflowExternalEvaluationSubmission,
        evaluator: WorkflowExternalEvaluator,
        observationInput: WorkflowExternalEvaluatorObservation,
        signal: AbortSignal,
    ): Promise<WorkflowExternalEvaluationOutcome> {
        const observation = WorkflowExternalEvaluatorObservationSchema.parse(observationInput);
        assertObservationIdentity(observation, input);
        switch (observation.status) {
            case 'accepted': {
                const persisted = await this.state.settle({
                    submissionKey: input.submissionKey,
                    requestHash: input.requestHash,
                    status: 'submitted',
                });
                return toOutcome(persisted, null);
            }
            case 'completed':
                if (
                    observation.response === undefined
                    || observation.responseSignature === undefined
                    || observation.costNanoUsd === undefined
                ) {
                    throw new WorkflowExternalEvaluationProtocolError(
                        'Completed external evaluation is missing its signed response or cost.',
                    );
                }
                return this.persistCompletedObservation(
                    input,
                    evaluator,
                    observation.response,
                    observation.responseSignature,
                    observation.costNanoUsd,
                    signal,
                );
            case 'not_found': {
                const persisted = await this.state.settle({
                    submissionKey: input.submissionKey,
                    requestHash: input.requestHash,
                    status: 'failed',
                    response: {errorCode: 'external_submission_not_found'},
                });
                return toOutcome(persisted, 'external_submission_not_found');
            }
            case 'failed': {
                const errorCode = observation.errorCode ?? 'external_evaluation_failed';
                const persisted = await this.state.settle({
                    submissionKey: input.submissionKey,
                    requestHash: input.requestHash,
                    status: 'failed',
                    response: {errorCode},
                });
                return toOutcome(persisted, errorCode);
            }
            case 'ambiguous': {
                const errorCode = observation.errorCode ?? 'external_evaluation_ambiguous';
                const persisted = await this.state.settle({
                    submissionKey: input.submissionKey,
                    requestHash: input.requestHash,
                    status: 'ambiguous',
                    response: {errorCode},
                });
                return toOutcome(persisted, errorCode);
            }
        }
    }

    private async persistCompletedObservation(
        input: WorkflowExternalEvaluationSubmission,
        evaluator: WorkflowExternalEvaluator,
        response: WorkflowValue,
        responseSignature: string,
        costNanoUsd: number,
        signal: AbortSignal,
    ): Promise<WorkflowExternalEvaluationOutcome> {
        assertSafeCost(costNanoUsd, 'costNanoUsd');
        if (costNanoUsd > input.policy.maxCostNanoUsd) {
            const failed = await this.state.settle({
                submissionKey: input.submissionKey,
                requestHash: input.requestHash,
                status: 'failed',
                response: {errorCode: 'external_evaluation_cost_exceeded'},
                costNanoUsd,
            });
            return toOutcome(failed, 'external_evaluation_cost_exceeded');
        }
        const verified = await evaluator.verifyResponseSignature({
            submissionKey: input.submissionKey,
            requestHash: input.requestHash,
            response,
            costNanoUsd,
            signature: responseSignature,
            signedBytes: buildExternalEvaluationSignedBytes({
                submissionKey: input.submissionKey,
                requestHash: input.requestHash,
                response,
                costNanoUsd,
            }),
            signal,
        });
        if (!verified) {
            const failed = await this.state.settle({
                submissionKey: input.submissionKey,
                requestHash: input.requestHash,
                status: 'failed',
                response: {errorCode: 'external_evaluation_signature_invalid'},
                costNanoUsd,
            });
            return toOutcome(failed, 'external_evaluation_signature_invalid');
        }
        const completed = await this.state.settle({
            submissionKey: input.submissionKey,
            requestHash: input.requestHash,
            status: 'completed',
            response,
            responseSignature,
            costNanoUsd,
        });
        return toOutcome(completed, null);
    }

    private async verifyPersistedCompletion(
        input: WorkflowExternalEvaluationSubmission,
        evaluator: WorkflowExternalEvaluator,
        persisted: WorkflowExternalEvaluation,
        signal: AbortSignal,
    ): Promise<WorkflowExternalEvaluationOutcome> {
        if (
            persisted.responseSignature === null
            || persisted.costNanoUsd === null
            || persisted.costNanoUsd > input.policy.maxCostNanoUsd
        ) {
            throw new WorkflowExternalEvaluationProtocolError(
                `Stored external evaluation "${persisted.submissionKey}" has an invalid completion.`,
            );
        }
        const verified = await evaluator.verifyResponseSignature({
            submissionKey: input.submissionKey,
            requestHash: input.requestHash,
            response: persisted.response,
            costNanoUsd: persisted.costNanoUsd,
            signature: persisted.responseSignature,
            signedBytes: buildExternalEvaluationSignedBytes({
                submissionKey: input.submissionKey,
                requestHash: input.requestHash,
                response: persisted.response,
                costNanoUsd: persisted.costNanoUsd,
            }),
            signal,
        });
        if (!verified) {
            throw new WorkflowExternalEvaluationProtocolError(
                `Stored external evaluation "${persisted.submissionKey}" has an invalid signature.`,
            );
        }
        return toOutcome(persisted, null);
    }
}

export function buildExternalEvaluationSignedBytes(input: {
    submissionKey: string;
    requestHash: string;
    response: WorkflowValue;
    costNanoUsd: number;
}): Uint8Array {
    return Uint8Array.from(Buffer.from(stableJson(input), 'utf8'));
}

function parseSubmission(
    input: WorkflowExternalEvaluationSubmission,
): WorkflowExternalEvaluationSubmission {
    const parsed = WorkflowExternalEvaluationSubmissionSchema.parse(input);
    const calculatedHash = stableSha256(parsed.request);
    if (calculatedHash !== parsed.requestHash) {
        throw new WorkflowExternalEvaluationProtocolError(
            `External evaluation request hash mismatch: expected ${calculatedHash}, `
            + `received ${parsed.requestHash}.`,
        );
    }
    return parsed;
}

function assertPersistedRequest(
    evaluation: WorkflowExternalEvaluation,
    input: WorkflowExternalEvaluationSubmission,
): void {
    const storedRequest = WorkflowExternalEvaluationRequestSchema.safeParse(evaluation.request);
    if (
        evaluation.workflowRunId !== input.workflowRunId
        || evaluation.submissionKey !== input.submissionKey
        || evaluation.requestHash !== input.requestHash
        || !storedRequest.success
        || stableJson(storedRequest.data) !== stableJson(input.request)
    ) {
        throw new WorkflowExternalEvaluationProtocolError(
            `Stored external evaluation "${input.submissionKey}" does not match the request.`,
        );
    }
}

function assertObservationIdentity(
    observation: WorkflowExternalEvaluatorObservation,
    input: WorkflowExternalEvaluationSubmission,
): void {
    if (
        observation.submissionKey !== input.submissionKey
        || observation.requestHash !== input.requestHash
    ) {
        throw new WorkflowExternalEvaluationProtocolError(
            'External evaluator returned an observation for a different request.',
        );
    }
}

function assertRequestBudget(
    evaluation: WorkflowExternalEvaluation,
    policy: WorkflowExternalEvaluationPolicy,
): void {
    if (evaluation.attempts >= policy.maxRequests) {
        throw new WorkflowExternalEvaluationBudgetError(
            `External evaluation request limit ${policy.maxRequests} is exhausted.`,
        );
    }
}

function assertSafeCost(value: number, field: string): void {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new WorkflowExternalEvaluationProtocolError(
            `${field} must be a non-negative safe integer.`,
        );
    }
}

function toEvaluatorContext(
    input: WorkflowExternalEvaluationSubmission,
    signal: AbortSignal,
): WorkflowExternalEvaluatorContext {
    return {
        workflowRunId: input.workflowRunId,
        submissionKey: input.submissionKey,
        requestHash: input.requestHash,
        request: input.request,
        signal,
    };
}

function toOutcome(
    evaluation: WorkflowExternalEvaluation,
    errorCode: string | null,
): WorkflowExternalEvaluationOutcome {
    return WorkflowExternalEvaluationOutcomeSchema.parse({
        submissionKey: evaluation.submissionKey,
        requestHash: evaluation.requestHash,
        status: mapPersistedStatus(evaluation.status),
        response: evaluation.status === 'completed' ? evaluation.response : null,
        responseSignature: evaluation.status === 'completed'
            ? evaluation.responseSignature
            : null,
        costNanoUsd: evaluation.costNanoUsd,
        attempts: evaluation.attempts,
        errorCode,
    });
}

function mapPersistedStatus(
    status: WorkflowExternalEvaluation['status'],
): WorkflowExternalEvaluationOutcome['status'] {
    switch (status) {
        case 'pending':
        case 'submitted':
            return 'accepted';
        case 'completed':
            return 'completed';
        case 'ambiguous':
            return 'ambiguous';
        case 'failed':
            return 'failed';
    }
}

function safeErrorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.slice(0, 1_024);
}
