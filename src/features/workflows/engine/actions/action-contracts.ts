import {z} from 'zod';
import {
    WorkflowActionApprovalLevelSchema,
    WorkflowActionHostToolBindingSchema,
    WorkflowActionPackageRuntimeBindingSchema,
    WorkflowEngineBuiltinActionDescriptorSchema,
    WorkflowEngineBindingRefSchema,
} from '../action-admission';
import {
    Sha256DigestSchema,
    WorkflowLiteralNameSchema,
    WorkflowStepIdSchema,
    WorkflowValueSchema,
} from '../common';
import {
    DynamicWorkflowActionSetLaunchAuthorizationSchema,
} from '../dynamic-action-approval';

const MAX_ACTION_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_ACTION_SET_REQUEST_BYTES = 16 * 1024 * 1024;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const WorkflowActionLeaseSchema = z.object({
    workflowRunId: z.string().min(1).max(128),
    executionEpoch: z.number().int().nonnegative(),
    leaseToken: z.string().min(1).max(256),
}).strict();

export const WorkflowResolvedActionGuardSchema = z.union([
    z.object({
        kind: z.literal('provider_version'),
        expectedVersion: z.string().min(1).max(512),
    }).strict(),
    z.object({
        kind: z.literal('resource_digest'),
        expectedDigest: Sha256DigestSchema,
    }).strict(),
    z.object({
        kind: z.literal('resource_exists'),
        expected: z.boolean(),
    }).strict(),
]);

export const WorkflowPreparedExternalActionSchema = z.object({
    id: WorkflowLiteralNameSchema,
    operation: WorkflowLiteralNameSchema,
    capabilityDigest: Sha256DigestSchema,
    bindingRefs: z.array(WorkflowEngineBindingRefSchema).max(32)
        .refine((refs) => new Set(refs).size === refs.length, 'bindingRefs must be unique'),
    selectedBindingRef: WorkflowEngineBindingRefSchema.nullable().default(null),
    engineDescriptor: WorkflowEngineBuiltinActionDescriptorSchema.optional(),
    hostToolBinding: WorkflowActionHostToolBindingSchema.optional(),
    packageRuntimeBinding: WorkflowActionPackageRuntimeBindingSchema.optional(),
    requestBytes: z.instanceof(Uint8Array)
        .refine(
            (value) => value.byteLength <= MAX_ACTION_REQUEST_BYTES,
            `request bytes must not exceed ${MAX_ACTION_REQUEST_BYTES} bytes`,
        ),
    guards: z.array(WorkflowResolvedActionGuardSchema).max(32).default([]),
}).strict().superRefine((value, ctx) => {
    if (
        value.selectedBindingRef !== null
        && !value.bindingRefs.includes(value.selectedBindingRef)
    ) {
        ctx.addIssue({
            code: 'custom',
            path: ['selectedBindingRef'],
            message: 'selectedBindingRef must be one of bindingRefs',
        });
    }
});

export const WorkflowActionSetAuthorizationSchema = z.discriminatedUnion('kind', [
    z.object({kind: z.literal('exact_action')}).strict(),
    DynamicWorkflowActionSetLaunchAuthorizationSchema,
]);

export const PrepareWorkflowActionSetSchema = z.object({
    ...WorkflowActionLeaseSchema.shape,
    stepId: WorkflowStepIdSchema,
    stepAttemptId: z.number().int().positive(),
    ownerKey: z.string().min(1).max(512),
    approvalLevel: WorkflowActionApprovalLevelSchema,
    authorization: WorkflowActionSetAuthorizationSchema.optional(),
    workflowDigest: Sha256DigestSchema,
    capabilityDigest: Sha256DigestSchema,
    policyDigest: Sha256DigestSchema,
    maxApprovalSetStages: z.number().int().min(1).max(16).default(1),
    maxKnownContinuationAttemptsPerStage: z.number().int().min(1).max(16).default(1),
    mutationRetries: z.literal(0).default(0),
    actions: z.array(WorkflowPreparedExternalActionSchema).min(1).max(64),
}).strict().superRefine((value, ctx) => {
    const ids = new Set<string>();
    for (const [index, action] of value.actions.entries()) {
        if (ids.has(action.id)) {
            ctx.addIssue({
                code: 'custom',
                message: `duplicate action id "${action.id}"`,
                path: ['actions', index, 'id'],
            });
        }
        ids.add(action.id);
    }
    const totalRequestBytes = value.actions.reduce(
        (total, action) => total + action.requestBytes.byteLength,
        0,
    );
    if (totalRequestBytes > MAX_ACTION_SET_REQUEST_BYTES) {
        ctx.addIssue({
            code: 'custom',
            message: `total request bytes must not exceed ${MAX_ACTION_SET_REQUEST_BYTES} bytes`,
            path: ['actions'],
        });
    }
});

export const WorkflowPersistedExternalActionSchema = z.object({
    order: z.number().int().nonnegative(),
    id: WorkflowLiteralNameSchema,
    operation: WorkflowLiteralNameSchema,
    requestBase64: z.string().regex(BASE64_PATTERN),
    requestByteLength: z.number().int().nonnegative().max(MAX_ACTION_REQUEST_BYTES),
    requestDigest: Sha256DigestSchema,
    guardDigest: Sha256DigestSchema,
    guards: z.array(WorkflowResolvedActionGuardSchema).max(32),
    capabilityDigest: Sha256DigestSchema,
    bindingRefs: z.array(WorkflowEngineBindingRefSchema).max(32)
        .refine((refs) => new Set(refs).size === refs.length, 'bindingRefs must be unique'),
    selectedBindingRef: WorkflowEngineBindingRefSchema.nullable(),
    engineDescriptor: WorkflowEngineBuiltinActionDescriptorSchema.optional(),
    hostToolBinding: WorkflowActionHostToolBindingSchema.optional(),
    packageRuntimeBinding: WorkflowActionPackageRuntimeBindingSchema.optional(),
    journalSubjectDigest: Sha256DigestSchema,
}).strict().superRefine((value, ctx) => {
    if (
        value.selectedBindingRef !== null
        && !value.bindingRefs.includes(value.selectedBindingRef)
    ) {
        ctx.addIssue({
            code: 'custom',
            path: ['selectedBindingRef'],
            message: 'selectedBindingRef must be one of bindingRefs',
        });
    }
});

export const WorkflowPersistedActionSetSchema = z.object({
    workflowRunId: z.string().min(1).max(128),
    stepId: WorkflowStepIdSchema,
    stepAttemptId: z.number().int().positive().optional(),
    ownerKey: z.string().min(1).max(512),
    approvalLevel: WorkflowActionApprovalLevelSchema,
    authorization: WorkflowActionSetAuthorizationSchema,
    workflowDigest: Sha256DigestSchema,
    capabilityDigest: Sha256DigestSchema,
    policyDigest: Sha256DigestSchema,
    maxApprovalSetStages: z.number().int().min(1).max(16),
    maxKnownContinuationAttemptsPerStage: z.number().int().min(1).max(16),
    mutationRetries: z.literal(0),
    actions: z.array(WorkflowPersistedExternalActionSchema).min(1).max(64),
}).strict();

export const AcquireWorkflowActionReconciliationSchema = z.object({
    workflowRunId: z.string().min(1).max(128),
    actionSetId: z.uuid(),
    actionDigest: Sha256DigestSchema,
    expectedExecutionEpoch: z.number().int().nonnegative(),
    expectedCompletionSequence: z.number().int().positive(),
    workerId: z.string().trim().min(1).max(256),
    idempotencyKey: z.string().trim().min(1).max(256),
    leaseTtlMs: z.number().int().min(30_000).max(600_000).default(120_000),
}).strict();

export const WorkflowActionReconciliationLeaseSchema = z.object({
    workflowRunId: z.string().min(1).max(128),
    actionSetId: z.uuid(),
    actionDigest: Sha256DigestSchema,
    executionEpoch: z.number().int().positive(),
    leaseToken: z.string().min(1).max(256),
    workerId: z.string().min(1).max(256),
    expiresAt: z.iso.datetime({offset: true}),
    approvalStage: z.number().int().positive(),
    continuationAttempt: z.number().int().positive(),
    maxApprovalSetStages: z.number().int().min(1).max(16),
    maxKnownContinuationAttemptsPerStage: z.number().int().min(1).max(16),
}).strict();

export const ReconcileWorkflowActionSetSchema = z.object({
    ...WorkflowActionLeaseSchema.shape,
    actionSetId: z.uuid(),
    actionDigest: Sha256DigestSchema,
    approvalStage: z.number().int().positive(),
    continuationAttempt: z.number().int().positive(),
    retryAfterMs: z.number().int().min(0).max(300_000).default(0),
}).strict();

export const WorkflowActionInspectionSchema = z.object({
    decision: z.enum(['dispatch', 'pending', 'applied', 'not_applied', 'ambiguous']),
    evidence: WorkflowValueSchema.default(null),
    authoritativeLookup: z.string().min(1).max(512).nullable().default(null),
    pollAfterMs: z.number().int().min(5_000).max(300_000).nullable().default(null),
}).strict().superRefine((value, ctx) => {
    if (value.decision === 'pending') {
        if (value.authoritativeLookup === null) {
            ctx.addIssue({
                code: 'custom',
                message: 'pending action inspections require an authoritative lookup',
                path: ['authoritativeLookup'],
            });
        }
        if (value.pollAfterMs === null) {
            ctx.addIssue({
                code: 'custom',
                message: 'pending action inspections require a bounded pollAfterMs',
                path: ['pollAfterMs'],
            });
        }
    } else if (value.pollAfterMs !== null) {
        ctx.addIssue({
            code: 'custom',
            message: 'pollAfterMs is only valid for pending action inspections',
            path: ['pollAfterMs'],
        });
    }
});

export const WorkflowExternalActionOutcomeSchema = z.enum([
    'applied',
    'not_applied',
    'pending',
    'ambiguous',
]);

export const WorkflowExternalActionResultSchema = z.object({
    actionId: WorkflowLiteralNameSchema,
    operation: WorkflowLiteralNameSchema,
    requestDigest: Sha256DigestSchema,
    outcome: WorkflowExternalActionOutcomeSchema,
    evidence: WorkflowValueSchema,
    authoritativeLookup: z.string().min(1).max(512).nullable(),
    pollAfterMs: z.number().int().min(5_000).max(300_000).nullable().default(null),
}).strict().superRefine((value, ctx) => {
    if (value.outcome === 'pending') {
        if (value.authoritativeLookup === null) {
            ctx.addIssue({
                code: 'custom',
                message: 'pending action results require an authoritative lookup',
                path: ['authoritativeLookup'],
            });
        }
        if (value.pollAfterMs === null) {
            ctx.addIssue({
                code: 'custom',
                message: 'pending action results require a bounded pollAfterMs',
                path: ['pollAfterMs'],
            });
        }
    } else if (value.pollAfterMs !== null) {
        ctx.addIssue({
            code: 'custom',
            message: 'pollAfterMs is only valid for pending action results',
            path: ['pollAfterMs'],
        });
    }
});

export const WorkflowActionSetExecutionResultSchema = z.object({
    actionSetId: z.uuid(),
    status: z.enum(['completed', 'waiting', 'recovery_required']),
    outcome: WorkflowExternalActionOutcomeSchema,
    pollAfterMs: z.number().int().min(5_000).max(300_000).nullable().default(null),
    actions: z.array(WorkflowExternalActionResultSchema).min(1).max(64),
}).strict().superRefine((value, ctx) => {
    if (value.status === 'recovery_required' && value.outcome !== 'ambiguous') {
        ctx.addIssue({
            code: 'custom',
            message: 'recovery_required action sets must have an ambiguous outcome',
            path: ['outcome'],
        });
    }
    if (value.status === 'completed' && value.outcome === 'ambiguous') {
        ctx.addIssue({
            code: 'custom',
            message: 'completed action sets must have a known outcome',
            path: ['outcome'],
        });
    }
    if (value.status === 'waiting' && value.outcome !== 'pending') {
        ctx.addIssue({
            code: 'custom',
            message: 'waiting action sets must have a pending outcome',
            path: ['outcome'],
        });
    }
    if (value.status !== 'waiting' && value.outcome === 'pending') {
        ctx.addIssue({
            code: 'custom',
            message: 'pending action sets must have waiting status',
            path: ['status'],
        });
    }
    if (value.status === 'waiting' && value.pollAfterMs === null) {
        ctx.addIssue({
            code: 'custom',
            message: 'waiting action sets require a bounded pollAfterMs',
            path: ['pollAfterMs'],
        });
    }
    if (value.status !== 'waiting' && value.pollAfterMs !== null) {
        ctx.addIssue({
            code: 'custom',
            message: 'pollAfterMs is only valid for waiting action sets',
            path: ['pollAfterMs'],
        });
    }
});

export const WorkflowActionReconciliationResultSchema = z.object({
    actionSet: WorkflowActionSetExecutionResultSchema,
    runStatus: z.enum(['queued', 'recovery_required']),
    approvalStage: z.number().int().positive(),
    continuationAttempt: z.number().int().positive(),
}).strict().superRefine((value, ctx) => {
    if (
        value.actionSet.status === 'completed'
        && value.runStatus !== 'queued'
    ) {
        ctx.addIssue({
            code: 'custom',
            message: 'a completed reconciliation must requeue the workflow run',
            path: ['runStatus'],
        });
    }
    if (
        value.actionSet.status === 'waiting'
        && value.runStatus !== 'queued'
    ) {
        ctx.addIssue({
            code: 'custom',
            message: 'a pending reconciliation must requeue the workflow run',
            path: ['runStatus'],
        });
    }
    if (
        value.actionSet.status === 'recovery_required'
        && value.runStatus !== 'recovery_required'
    ) {
        ctx.addIssue({
            code: 'custom',
            message: 'an ambiguous reconciliation must leave the run recovery_required',
            path: ['runStatus'],
        });
    }
});

export type WorkflowActionLease = z.infer<typeof WorkflowActionLeaseSchema>;
export type WorkflowResolvedActionGuard = z.infer<typeof WorkflowResolvedActionGuardSchema>;
export type WorkflowPreparedExternalAction = z.infer<typeof WorkflowPreparedExternalActionSchema>;
export type WorkflowActionSetAuthorization = z.infer<
    typeof WorkflowActionSetAuthorizationSchema
>;
export type PrepareWorkflowActionSet = z.infer<typeof PrepareWorkflowActionSetSchema>;
export type WorkflowPersistedExternalAction = z.infer<typeof WorkflowPersistedExternalActionSchema>;
export type WorkflowPersistedActionSet = z.infer<typeof WorkflowPersistedActionSetSchema>;
export type AcquireWorkflowActionReconciliation = z.input<
    typeof AcquireWorkflowActionReconciliationSchema
>;
export type WorkflowActionReconciliationLease = z.infer<
    typeof WorkflowActionReconciliationLeaseSchema
>;
export type ReconcileWorkflowActionSet = z.input<typeof ReconcileWorkflowActionSetSchema>;
export type WorkflowActionInspection = z.infer<typeof WorkflowActionInspectionSchema>;
export type WorkflowExternalActionOutcome = z.infer<typeof WorkflowExternalActionOutcomeSchema>;
export type WorkflowExternalActionResult = z.infer<typeof WorkflowExternalActionResultSchema>;
export type WorkflowActionSetExecutionResult = z.infer<typeof WorkflowActionSetExecutionResultSchema>;
export type WorkflowActionReconciliationResult = z.infer<
    typeof WorkflowActionReconciliationResultSchema
>;
