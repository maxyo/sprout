import {Injectable, type OnModuleInit} from '@nestjs/common';
import {TextDecoder} from 'node:util';
import {z} from 'zod';
import {
    WorkflowActionAdapterAdmissionSchema,
    WorkflowActionAdapterRegistry,
    WorkflowActionInspectionSchema,
    type WorkflowActionAdapter,
    type WorkflowActionAdapterContext,
    type WorkflowActionInspection,
} from '../actions';
import {stableJson, stableSha256} from '../common';
import {
    WorkflowExternalEvaluationCoordinatorService,
    WorkflowExternalEvaluationNotFoundError,
    WorkflowExternalEvaluationSubmissionSchema,
    type WorkflowExternalEvaluationOutcome,
    type WorkflowExternalEvaluationSubmission,
} from './workflow-external-evaluation';

export const WORKFLOW_EXTERNAL_EVALUATION_ACTION_OPERATION = 'evaluator.submitOrGet';
const EXTERNAL_EVALUATION_POLL_AFTER_MS = 30_000;
export const WORKFLOW_EXTERNAL_EVALUATION_ACTION_ADMISSION =
    WorkflowActionAdapterAdmissionSchema.parse({
        capabilityDigest: stableSha256({
            operation: WORKFLOW_EXTERNAL_EVALUATION_ACTION_OPERATION,
            requestContract: 'workflow-external-evaluation-action',
        }),
        requiredIntegrations: [],
    });

export const WorkflowExternalEvaluationActionRequestSchema =
    WorkflowExternalEvaluationSubmissionSchema.omit({
        workflowRunId: true,
        executionEpoch: true,
        leaseToken: true,
    }).strict();

export type WorkflowExternalEvaluationActionRequest = z.infer<
    typeof WorkflowExternalEvaluationActionRequestSchema
>;

const UTF8_DECODER = new TextDecoder('utf-8', {fatal: true});

@Injectable()
export class WorkflowExternalEvaluationActionAdapter
implements WorkflowActionAdapter, OnModuleInit {
    readonly operation = WORKFLOW_EXTERNAL_EVALUATION_ACTION_OPERATION;
    readonly admission = WORKFLOW_EXTERNAL_EVALUATION_ACTION_ADMISSION;

    constructor(
        private readonly coordinator: WorkflowExternalEvaluationCoordinatorService,
        private readonly adapters: WorkflowActionAdapterRegistry,
    ) {}

    onModuleInit(): void {
        this.adapters.register(this);
    }

    async inspect(context: WorkflowActionAdapterContext): Promise<WorkflowActionInspection> {
        const submission = parseSubmission(context);
        let outcome: WorkflowExternalEvaluationOutcome;
        try {
            outcome = await this.coordinator.reconcile(submission, {
                signal: context.signal,
            });
        } catch (error) {
            if (!(error instanceof WorkflowExternalEvaluationNotFoundError)) throw error;
            return WorkflowActionInspectionSchema.parse({
                decision: context.phase === 'before_dispatch' ? 'dispatch' : 'not_applied',
                evidence: {
                    externalEvaluation: {
                        submissionKey: submission.submissionKey,
                        requestHash: submission.requestHash,
                        status: 'not_found',
                    },
                    signedResponseVerified: false,
                },
                authoritativeLookup: authoritativeLookup(submission),
            });
        }
        return inspectionFromOutcome(submission, outcome);
    }

    async dispatch(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
    ): Promise<void> {
        await this.coordinator.submitOrGet(parseSubmission(context), {
            signal: context.signal,
        });
    }
}

function parseSubmission(
    context: Pick<
        WorkflowActionAdapterContext,
        'workflowRunId' | 'executionEpoch' | 'leaseToken' | 'requestBytes'
    >,
): WorkflowExternalEvaluationSubmission {
    let decoded: string;
    try {
        decoded = UTF8_DECODER.decode(context.requestBytes);
    } catch {
        throw new TypeError('External evaluation action request must be valid UTF-8.');
    }
    let raw: unknown;
    try {
        raw = JSON.parse(decoded) as unknown;
    } catch {
        throw new TypeError('External evaluation action request must be valid JSON.');
    }
    const request = WorkflowExternalEvaluationActionRequestSchema.parse(raw);
    if (decoded !== stableJson(request)) {
        throw new TypeError(
            'External evaluation action request bytes must use canonical JSON encoding.',
        );
    }
    return WorkflowExternalEvaluationSubmissionSchema.parse({
        workflowRunId: context.workflowRunId,
        executionEpoch: context.executionEpoch,
        leaseToken: context.leaseToken,
        ...request,
    });
}

function inspectionFromOutcome(
    submission: WorkflowExternalEvaluationSubmission,
    outcome: WorkflowExternalEvaluationOutcome,
): WorkflowActionInspection {
    const decision = outcome.status === 'completed'
        ? 'applied'
        : outcome.status === 'failed'
            ? 'not_applied'
            : outcome.status === 'accepted'
                ? 'pending'
                : 'ambiguous';
    return WorkflowActionInspectionSchema.parse({
        decision,
        evidence: {
            externalEvaluation: outcome,
            signedResponseVerified: outcome.status === 'completed',
        },
        authoritativeLookup: authoritativeLookup(submission),
        pollAfterMs: decision === 'pending'
            ? EXTERNAL_EVALUATION_POLL_AFTER_MS
            : null,
    });
}

function authoritativeLookup(submission: WorkflowExternalEvaluationSubmission): string {
    return `external-evaluation:${submission.submissionKey}:${submission.requestHash}`;
}
