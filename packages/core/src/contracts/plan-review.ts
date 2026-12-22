import {defineContract, z} from '@sprout/sdk/package';
import {UuidSchema} from './core-values';
import {TaskRfc3339Schema} from './task-contract-shared';
import {AuditDomainRefSchema} from './task-taxonomy';
import {
    MAX_PLAN_AUDIT_FOCUS,
    MAX_PLAN_STEPS,
    PlanLevelSchema,
} from './plan-levels';
import {assertUnique} from './schema-refinements';
import {MAX_TASK_COLLECTION_ITEMS} from './schema-constraints';

export const MAX_PLAN_REVIEW_FINDINGS = 64;

export const PlanReviewStatusSchema = z.enum(['approved', 'changes_requested', 'blocked']);

export const PlanReviewReasonSchema = z.enum([
    'plan_approved',
    'plan_changes_required',
    'required_audit_domain_missing',
    'acceptance_criteria_uncovered',
    'complexity_understated',
    'awaiting_answers',
    'plan_or_source_stale',
]);

export const PlanReviewNextActionSchema = z.enum([
    'none',
    'revise_plan',
    'resolve_questions',
    'refresh_context',
    'decompose',
    'retry_review',
]);

export const PlanReviewFindingCategorySchema = z.enum([
    'approach',
    'scope',
    'steps',
    'complexity',
    'risks',
    'testing',
    'rollout',
    'audit_focus',
    'questions',
]);

export const PlanReviewFindingSeveritySchema = z.enum(['blocking', 'major', 'minor']);

/**
 * One defect the reviewer found, addressed by draft step indices rather than
 * plan step ids. Exported because a flow that reviews a plan *draft* — before
 * the deterministic finalizer assigns ids — has to carry these findings across
 * its own loop and map the indices afterwards.
 */
export const PlanReviewFindingDraftSchema = z.object({
    category: PlanReviewFindingCategorySchema
        .describe('Which part of the plan is defective.'),
    severity: PlanReviewFindingSeveritySchema
        .describe('"blocking" forbids approval; "major" and "minor" are recorded but do not block on their own.'),
    summary: z.string().trim().min(1).max(2_000)
        .describe('The defect in one sentence.'),
    detail: z.string().trim().min(1).max(8_000)
        .describe('What exactly is wrong or missing, citing the plan text or repository facts it contradicts.'),
    remediation: z.string().trim().min(1).max(4_000)
        .describe('The concrete change to the plan that resolves this finding.'),
    stepIndices: z.array(z.number().int().min(0).max(99)).max(100)
        .describe('Zero-based indices of plan steps this finding concerns. Use [] for a plan-wide defect.'),
}).strict();

/**
 * The plan reviewer's semantic verdict. It states findings and coverage claims
 * only: `status`, `reasonCode`, `nextAction` and every identifier are derived
 * deterministically afterwards. Every property is required because this
 * contract becomes the provider's strict structured-output schema.
 */
export const PlanReviewDraftSchema = defineContract(
    'sprout://contracts/plan-review-draft',
    z.object({
        summary: z.string().trim().min(1).max(8_000)
            .describe('Your verdict on the plan and the reasoning behind it.'),
        approvable: z.boolean()
            .describe('True only when the plan can be implemented as written. Must be false whenever any finding is blocking.'),
        findings: z.array(PlanReviewFindingDraftSchema).max(MAX_PLAN_REVIEW_FINDINGS)
            .describe('Defects in the plan. Use [] when you found none.'),
        uncoveredAcceptanceCriterionIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS)
            .describe('Task acceptance criterion ids that no plan step and no test case covers. Use [] when all are covered.'),
        missingAuditDomainRefs: z.array(AuditDomainRefSchema).max(MAX_PLAN_AUDIT_FOCUS)
            .describe('Audit domains the plan should have requested given its risks but did not. Use [] when the audit focus is sufficient.'),
        assessedComplexityLevel: PlanLevelSchema
            .describe('Your own complexity judgement. Stating a level above the plan\'s is how you flag an understated estimate.'),
        coverageComplete: z.boolean()
            .describe('False when you could not inspect enough of the plan or repository to judge it. Answer false rather than guessing.'),
    }).strict().superRefine((draft, context) => {
        if (draft.approvable && draft.findings.some(({severity}) => severity === 'blocking')) {
            context.addIssue({
                code: 'custom',
                message: 'an approvable plan must have no blocking finding',
                path: ['approvable'],
            });
        }
        assertUnique(
            draft.missingAuditDomainRefs.map(({domain}) => domain),
            context,
            ['missingAuditDomainRefs'],
        );
    }),
);

const PlanReviewFindingSchema = z.object({
    id: UuidSchema,
    category: PlanReviewFindingCategorySchema,
    severity: PlanReviewFindingSeveritySchema,
    summary: z.string().trim().min(1).max(2_000),
    detail: z.string().trim().min(1).max(8_000),
    remediation: z.string().trim().min(1).max(4_000),
    stepIds: z.array(UuidSchema).max(MAX_PLAN_STEPS),
}).strict();

/**
 * The independent verdict on one technical plan, and nothing else.
 *
 * It does not embed the plan, the task or the prepared context. The finished
 * plan embeds *this* — a plan carries the decision that admitted it — so a
 * review that embedded the plan back would either recurse forever or store a
 * second copy of every plan inside itself. The bindings that copy used to
 * assert (the verdict concerns this plan, its findings name real steps) are
 * checked by `technical-plan` instead, where both halves are present.
 */
export const PlanReviewSchema = defineContract('sprout://contracts/plan-review', z.object({
    id: UuidSchema
        .describe('Identity of this verdict, derived from the plan it judged.'),
    status: PlanReviewStatusSchema
        .describe('Only "approved" admits the plan to implementation.'),
    reasonCode: PlanReviewReasonSchema
        .describe('Stable code naming the defect that decided the status.'),
    nextAction: PlanReviewNextActionSchema
        .describe('What has to happen next. "none" only for an approved plan.'),
    summary: z.string().trim().min(1).max(8_000)
        .describe('The verdict on the plan and the reasoning behind it.'),
    findings: z.array(PlanReviewFindingSchema).max(MAX_PLAN_REVIEW_FINDINGS)
        .describe('Defects in the plan, addressed by plan step id.'),
    uncoveredAcceptanceCriterionIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS)
        .describe('Acceptance criterion ids no plan step and no test case covers.'),
    coverageComplete: z.boolean()
        .describe('False when the reviewer could not inspect enough to judge the plan.'),
    reviewedAt: TaskRfc3339Schema
        .describe('When the verdict was taken.'),
}).strict().superRefine((review, context) => {
    assertUnique(review.findings.map(({id}) => id), context, ['findings']);
    const approved = review.status === 'approved';
    if (approved && review.reasonCode !== 'plan_approved') {
        context.addIssue({
            code: 'custom',
            message: 'an approved review must use the plan_approved reason',
            path: ['reasonCode'],
        });
    }
    if (approved !== (review.nextAction === 'none')) {
        context.addIssue({
            code: 'custom',
            message: 'exactly an approved review requests no follow-up action',
            path: ['nextAction'],
        });
    }
    if (approved && review.findings.some(({severity}) => severity === 'blocking')) {
        context.addIssue({
            code: 'custom',
            message: 'an approved review must have no blocking finding',
            path: ['findings'],
        });
    }
    if (approved && !review.coverageComplete) {
        context.addIssue({
            code: 'custom',
            message: 'an approved review requires complete coverage',
            path: ['coverageComplete'],
        });
    }
}));

export type PlanReviewDraft = z.infer<typeof PlanReviewDraftSchema>;
export type PlanReview = z.infer<typeof PlanReviewSchema>;
export type PlanReviewFinding = z.infer<typeof PlanReviewFindingSchema>;
export type PlanReviewStatus = z.infer<typeof PlanReviewStatusSchema>;
