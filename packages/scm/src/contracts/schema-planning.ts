import {defineContract, z} from '@sprout/sdk/package';
import {
    MAX_PLAN_REVIEW_FINDINGS,
    PlanReviewFindingDraftSchema,
    PlanReviewNextActionSchema,
    PlanReviewReasonSchema,
    PlanReviewStatusSchema,
    TaskSchema,
    TechnicalPlanDraftSchema,
    TechnicalPlanSchema,
} from '@sprout/core/contracts';
import {RepositorySchema, UuidSchema} from './schema-primitives';
import {ReviewRfc3339Schema} from './schema-review-common';
import {ResearchAliasSchema, RepositoryOrientationSchema} from './schema-orientation';
export {RepositoryOrientationSchema} from './schema-orientation';
import {
    DevelopmentCheckoutSchema,
} from './schema-develop';

export const PlanningRepositoryEvidenceSchema = z.object({
    source: z.enum(['jira', 'confluence', 'gitlab']),
    reference: z.string().trim().min(1).max(4_096),
    reason: z.string().trim().min(1).max(2_000),
}).strict();

export const PlanningRelatedRepositorySchema = z.object({
    alias: ResearchAliasSchema,
    repository: RepositorySchema,
    baseRef: z.string().trim().min(1).max(512).nullable(),
    purpose: z.string().trim().min(1).max(4_000),
    evidence: z.array(PlanningRepositoryEvidenceSchema).min(1).max(16),
}).strict();

/**
 * A dependency the discovery pass could not place in any repository. It is a
 * registered contract because both planning and the review that judges the
 * plan have to accept the exact same shape.
 */
export const PlanningRepositoryGapSchema = defineContract(
    'sprout://contracts/scm-planning-repository-gap',
    z.object({
        dependency: z.string().trim().min(1).max(1_024)
            .describe('The dependency nobody could place, as the task or the code names it.'),
        context: z.string().trim().min(1).max(4_000)
            .describe('What is known about it and what the plan cannot decide without it.'),
        searchSummary: z.string().trim().min(1).max(8_000)
            .describe('What discovery actually tried, so the answer is not re-searched.'),
    }).strict(),
);

export const PlanningRepositoryContextSchema = defineContract(
    'sprout://contracts/scm-planning-repository-context',
    z.object({
        related: z.array(PlanningRelatedRepositorySchema).max(16),
        gaps: z.array(PlanningRepositoryGapSchema).max(32),
    }).strict(),
);

export const PlanningDocumentSchema = z.object({
    title: z.string().trim().min(1).max(1_024),
    url: z.string().trim().min(1).max(4_096).nullable(),
    content: z.string().max(200_000),
}).strict();

export const ResearchDepthSchema = z.enum(['minimal', 'standard', 'thorough']);

export const RequestedResearchDepthSchema = z.enum([
    'auto',
    'minimal',
    'standard',
    'thorough',
]);

export const ResearchDepthReasonSchema = z.enum([
    'caller_requested',
    'low_classification_confidence',
    'high_criticality',
    'wide_scope',
    'local_low_risk',
    'default',
]);

/**
 * How much research one task is worth. A trivial local change does not deserve
 * three probes and a cross-repository checkout, and a wide or critical one is
 * not made cheaper by pretending otherwise. The decision is deterministic so it
 * can be explained and tested, and it never downgrades on a guess: an uncertain
 * classification is treated as the expensive case.
 */
export const ResearchDepthDecisionSchema = defineContract(
    'sprout://contracts/scm-research-depth',
    z.object({
        depth: ResearchDepthSchema
            .describe('How much research this task is worth.'),
        reason: ResearchDepthReasonSchema
            .describe('Stable code naming the rule that decided the depth.'),
        runImplementationProbe: z.boolean()
            .describe('Derived: true at every depth above minimal.'),
        runTestsProbe: z.boolean()
            .describe('Derived: true at every depth above minimal.'),
        runIntegrationProbe: z.boolean()
            .describe('Derived: true only at thorough depth.'),
    }).strict(),
);

export const RequestedPlanReviewSchema = z.enum(['always', 'auto', 'never']);

/**
 * Whether this plan has to be reviewed by a second, independent pass before it
 * may be implemented. The gate is decided inside planning because that is where
 * the classification and the finished plan are both available; who acts on it is
 * the caller's business.
 */
export const PlanReviewGateSchema = defineContract(
    'sprout://contracts/scm-plan-review-gate',
    z.object({
        required: z.boolean()
            .describe('True when an independent plan review must run before implementation.'),
        reason: z.string().trim().min(1).max(500)
            .describe('Stable code naming the rule that decided it, for the run report and tests.'),
    }).strict(),
);

export const PlanningAmendmentsSchema = defineContract('sprout://contracts/scm-planning-amendments', z.object({
    requirements: z.array(z.string().min(1).max(4_000)).max(32),
    constraints: z.array(z.string().min(1).max(4_000)).max(32),
    removedIntent: z.array(z.string().min(1).max(4_000)).max(32),
}).strict().describe('Human amendments shared by the planner and reviewer without prose truncation.'));

export const PlanTaskInputSchema = defineContract('sprout://contracts/plan-task-input', z.object({
    task: TaskSchema,
    repository: RepositorySchema,
    baseRef: z.string().trim().min(1).max(512).nullable(),
    documents: z.array(PlanningDocumentSchema).max(32),
    notes: z.string().max(16_000),
    amendments: PlanningAmendmentsSchema.default({requirements: [], constraints: [], removedIntent: []})
        .describe('Human amendments that must survive planning without prose truncation.'),
    repositoryContext: PlanningRepositoryContextSchema,
    /**
     * How much research to spend. `auto` derives it from the classification;
     * an explicit depth overrides that, in either direction.
     */
    researchDepth: RequestedResearchDepthSchema,
    /**
     * Whether the plan needs an independent review. `auto` decides from the
     * classification and the finished plan; `always` and `never` are the
     * caller overriding that in either direction. Optional so callers written
     * before the gate existed keep working.
     */
    review: RequestedPlanReviewSchema.default('auto')
        .describe('Whether the finished plan must be reviewed independently: always, never, or auto.'),
}).strict().superRefine((input, context) => {
    assertUniquePlanningRepositories(input.repository, input.repositoryContext.related, context);
}));

export const PlanningWorkspaceMountSchema = z.object({
    id: z.string().uuid(),
    name: z.string().trim().min(1).max(128),
    owner: z.object({
        kind: z.literal('workflow'),
        id: z.string().trim().min(1).max(255),
    }).strict(),
    target: z.string().regex(/^\/workspace\/repositories\/[a-z][a-z0-9-]*$/u),
    access: z.literal('readOnly'),
}).strict();

export const PlanningWorkspacePreparationInputSchema = defineContract(
    'sprout://contracts/scm-planning-workspace-preparation-input',
    z.object({
        alias: ResearchAliasSchema,
        role: z.enum(['primary', 'related']),
        repository: RepositorySchema,
        baseRef: z.string().trim().min(1).max(512).nullable(),
        purpose: z.string().trim().min(1).max(4_000),
        evidence: z.array(PlanningRepositoryEvidenceSchema).max(16),
    }).strict().superRefine((input, context) => {
        if ((input.alias === 'primary') !== (input.role === 'primary')) {
            context.addIssue({
                code: 'custom',
                message: 'only the primary repository may use the "primary" alias and role',
                path: ['role'],
            });
        }
    }),
);

export const PlanningWorkspaceEntrySchema = defineContract(
    'sprout://contracts/scm-planning-workspace-entry',
    PlanningWorkspacePreparationInputSchema.safeExtend({
        evidence: z.array(PlanningRepositoryEvidenceSchema).max(16),
        checkout: DevelopmentCheckoutSchema,
        mount: PlanningWorkspaceMountSchema,
    }).strict(),
);

export const PlanningWorkspaceSetSchema = z.object({
    primaryAlias: z.literal('primary'),
    entries: z.array(PlanningWorkspaceEntrySchema).min(1).max(17),
    mounts: z.array(PlanningWorkspaceMountSchema).min(1).max(17),
    gaps: z.array(PlanningRepositoryGapSchema).max(32),
}).strict();

/**
 * What planning hands back: the exact task it planned, the plan it settled on —
 * which carries its own approval decision, the classification behind it and the
 * verdict that admitted it — and the checkouts it prepared. A consumer reads one
 * plan instead of reassembling a decision from sibling fields, and it cannot
 * hold the plan while losing the verdict on it.
 */
export const PlanTaskOutputSchema = defineContract(
    'sprout://contracts/scm-plan-task-output',
    z.object({
        task: TaskSchema
            .describe('The exact task snapshot the plan was written against.'),
        plan: TechnicalPlanSchema
            .describe('The settled plan, with the approval decision that admits or refuses it.'),
        workspaces: PlanningWorkspaceSetSchema
            .describe('The read-only checkouts planning prepared, the primary one first.'),
        depth: ResearchDepthDecisionSchema
            .describe('How much research this task was judged to be worth, and why.'),
    }).strict().superRefine((output, context) => {
        if (output.plan.taskKey === output.task.key) return;
        context.addIssue({
            code: 'custom',
            message: 'the returned plan must belong to the returned task',
            path: ['plan', 'taskKey'],
        });
    }),
);

export const ProbeFocusSchema = z.enum(['implementation', 'tests', 'integration']);

export const RepositoryProbeInputSchema = defineContract('sprout://contracts/repository-probe-input', z.object({
    task: TaskSchema,
    documents: z.array(PlanningDocumentSchema).max(32),
    notes: z.string().max(16_000),
    orientation: RepositoryOrientationSchema.nullable(),
    focus: ProbeFocusSchema,
}).strict());

/**
 * One probe's read-only findings about its slice of the work. Every property is
 * required because this contract becomes the provider's strict
 * structured-output schema.
 */
export const RepositoryProbeSchema = defineContract(
    'sprout://contracts/repository-probe',
    z.object({
        focus: ProbeFocusSchema
            .describe('Which slice of the work this probe examined.'),
        summary: z.string().trim().min(1).max(8_000)
            .describe('What you found, in plain sentences a planner can act on.'),
        relevantPaths: z.array(z.object({
            repositoryAlias: ResearchAliasSchema,
            path: z.string().trim().min(1).max(1_024),
            why: z.string().trim().min(1).max(2_000)
                .describe('Why this path matters for the task.'),
        }).strict()).max(60)
            .describe('Paths the work will likely touch or must respect. Use [] when you found none.'),
        hazards: z.array(z.string().trim().min(1).max(2_000)).max(30)
            .describe('What could break, what is load-bearing, what has no coverage. Use [] when you found none.'),
        uncertainties: z.array(z.string().trim().min(1).max(2_000)).max(20)
            .describe('What you could not verify from the repository. Use [] when nothing is unresolved.'),
    }).strict(),
);

export const ProbeSetSchema = defineContract('sprout://contracts/scm-probe-set', z.object({
    probes: z.array(RepositoryProbeSchema).max(8),
}).strict());

export const PlanningIdentitySchema = defineContract(
    'sprout://contracts/scm-planning-identity',
    z.object({
        namespace: z.string().trim().min(1).max(1_024),
        planId: UuidSchema,
        stepIds: z.array(UuidSchema).min(1).max(100),
        riskIds: z.array(UuidSchema).max(64),
        caseIds: z.array(UuidSchema).max(128),
    }).strict(),
);

export const PlanningNamespaceSchema = defineContract(
    'sprout://contracts/scm-planning-namespace',
    z.string().trim().min(1).max(1_024),
);

/**
 * The reviewer's verdict on one plan *draft*. It is the review minus everything
 * the deterministic finalizer owns: no review id, no finding ids, and findings
 * that address draft step indices rather than plan step ids. That is what lets
 * the expensive projection of a draft into a `technical-plan` run once, after
 * the revision loop, instead of once per attempt — the indices survive the
 * projection unchanged because it preserves draft order.
 */
export const PlanReviewVerdictSchema = defineContract(
    'sprout://contracts/scm-plan-review-verdict',
    z.object({
        status: PlanReviewStatusSchema
            .describe('Only "approved" admits the draft to implementation.'),
        reasonCode: PlanReviewReasonSchema
            .describe('Stable code naming what decided the status.'),
        nextAction: PlanReviewNextActionSchema
            .describe('What has to happen next. "none" only for an approved draft.'),
        summary: z.string().trim().min(1).max(8_000)
            .describe('The verdict on the draft and the reasoning behind it.'),
        findings: z.array(PlanReviewFindingDraftSchema).max(MAX_PLAN_REVIEW_FINDINGS)
            .describe('Defects in the draft, addressed by draft step index.'),
        uncoveredAcceptanceCriterionIds: z.array(UuidSchema).max(128)
            .describe('Acceptance criterion ids no draft step and no draft test case covers.'),
        coverageComplete: z.boolean()
            .describe('False when the reviewer could not inspect enough to judge the draft.'),
        reviewedAt: ReviewRfc3339Schema
            .describe('When the verdict was taken.'),
    }).strict().superRefine((verdict, context) => {
        const approved = verdict.status === 'approved';
        if (approved && verdict.reasonCode !== 'plan_approved') {
            context.addIssue({
                code: 'custom',
                message: 'an approved verdict must use the plan_approved reason',
                path: ['reasonCode'],
            });
        }
        if (approved !== (verdict.nextAction === 'none')) {
            context.addIssue({
                code: 'custom',
                message: 'exactly an approved verdict requests no follow-up action',
                path: ['nextAction'],
            });
        }
        if (approved && verdict.findings.some(({severity}) => severity === 'blocking')) {
            context.addIssue({
                code: 'custom',
                message: 'an approved verdict must have no blocking finding',
                path: ['findings'],
            });
        }
        if (approved && !verdict.coverageComplete) {
            context.addIssue({
                code: 'custom',
                message: 'an approved verdict requires complete coverage',
                path: ['coverageComplete'],
            });
        }
    }),
);

/**
 * What one planning attempt achieved: the draft it wrote, the gate that judged
 * whether the draft needed a second opinion, and the verdict when it did.
 *
 * `accepted` is the loop's decision variable and is deliberately not the same
 * question as "is this plan good". A waived gate accepts the first attempt
 * without a reviewer ever seeing it; a demanded gate accepts only an approved
 * verdict. Everything else is a refusal the next attempt has to answer, and an
 * attempt that runs out of budget returns its draft with the refusal still
 * attached rather than dropping it — the approval then denies the plan on that
 * verdict instead of a caller inferring success from a plan that merely exists.
 *
 * `draft` is nullable only because the loop needs a "nothing planned yet" seed
 * to enter its first iteration; no attempt ever returns null.
 */
export const PlanAttemptSchema = defineContract(
    'sprout://contracts/scm-plan-attempt',
    z.object({
        draft: TechnicalPlanDraftSchema.nullable()
            .describe('The plan draft this attempt wrote. Null only in the loop seed.'),
        verdict: PlanReviewVerdictSchema.nullable()
            .describe('The verdict on this attempt, or null when the gate waived the review.'),
        reviewGate: PlanReviewGateSchema
            .describe('Whether this attempt had to be reviewed before it could be accepted.'),
        attempt: z.number().int().min(0).max(9)
            .describe('Zero-based attempt number. Zero is the first draft, not a revision.'),
        accepted: z.boolean()
            .describe('True when this draft may be returned without another attempt.'),
    }).strict().superRefine((attempt, context) => {
        if (attempt.verdict !== null && attempt.draft === null) {
            context.addIssue({
                code: 'custom',
                message: 'a reviewed attempt must carry the draft that was reviewed',
                path: ['draft'],
            });
        }
        if (attempt.reviewGate.required && attempt.accepted && attempt.verdict === null) {
            context.addIssue({
                code: 'custom',
                message: 'a required review cannot be satisfied without a verdict',
                path: ['verdict'],
            });
        }
        if (
            attempt.verdict !== null
            && attempt.draft !== null
            && attempt.verdict.findings.some(({stepIndices}) =>
                stepIndices.some((index) => index >= (attempt.draft?.steps.length ?? 0)))
        ) {
            context.addIssue({
                code: 'custom',
                message: 'the verdict must address steps of the draft this attempt produced',
                path: ['verdict', 'findings'],
            });
        }
    }),
);

function assertUniquePlanningRepositories(
    primaryRepository: string,
    relatedRepositories: readonly z.infer<typeof PlanningRelatedRepositorySchema>[],
    context: z.RefinementCtx,
): void {
    const aliases = new Set<string>(['primary']);
    const repositories = new Set<string>([primaryRepository]);
    for (const [index, related] of relatedRepositories.entries()) {
        if (aliases.has(related.alias)) {
            context.addIssue({
                code: 'custom',
                message: `duplicate planning repository alias "${related.alias}"`,
                path: ['repositoryContext', 'related', index, 'alias'],
            });
        }
        if (repositories.has(related.repository)) {
            context.addIssue({
                code: 'custom',
                message: `planning repository "${related.repository}" was selected more than once`,
                path: ['repositoryContext', 'related', index, 'repository'],
            });
        }
        aliases.add(related.alias);
        repositories.add(related.repository);
    }
}
