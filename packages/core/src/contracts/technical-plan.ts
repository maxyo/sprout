import {defineContract, z} from '@sprout/sdk/package';
import {
    AuditDomainRefSchema,
    RiskFlagSchema,
    TaskProfileSchema,
} from './task-taxonomy';
import {
    MAX_PLAN_AUDIT_FOCUS,
    MAX_PLAN_RISKS,
    MAX_PLAN_STEPS,
    MAX_PLAN_TEST_CASES,
    PlanLevelSchema,
    riskExposure,
} from './plan-levels';
import {PlanReviewSchema} from './plan-review';
import {
    HashValueSchema,
    TaskKeySchema,
    UuidSchema,
} from './core-values';
import {QuestionSchema} from './core-task-context';
import {
    ProjectExecutionProfileSchema,
    StandardTestLevelSchema,
    TestLevelRefSchema,
} from './project-execution-profile';
import {TaskRfc3339Schema} from './task-contract-shared';
import {assertUnique} from './schema-refinements';
import {MAX_TASK_COLLECTION_ITEMS} from './schema-constraints';

export const ComplexityDimensionSchema = z.enum([
    'change_surface',
    'coupling',
    'reasoning',
    'uncertainty',
    'migration',
    'concurrency',
    'security',
    'operations',
    'testing',
]);

export const TestAutomationSchema = z.enum(['required', 'preferred', 'manual_only']);

export const RolloutStrategySchema = z.enum(['none', 'direct', 'staged', 'feature_flag']);

export const ReadinessDepthSchema = z.enum(['standard', 'thorough', 'exhaustive']);

export const AuditFocusDepthSchema = z.enum(['standard', 'deep']);

const RepositoryPathSchema = z.string()
    .trim()
    .min(1)
    .max(1_024)
    .superRefine((value, context) => {
        const invalid = value.startsWith('/')
            || value.includes('\\')
            || value.includes('\0')
            || value.split('/').some((segment) =>
                segment.length === 0 || segment === '.' || segment === '..');
        if (invalid) {
            context.addIssue({
                code: 'custom',
                message: 'must be a repository-relative POSIX path without empty or dot segments',
            });
        }
    });

const DraftIndexSchema = z.number().int().min(0).max(MAX_PLAN_STEPS - 1);

const ComplexityFactorDraftSchema = z.object({
    dimension: ComplexityDimensionSchema
        .describe('Which aspect of the work this factor scores. Each dimension appears at most once.'),
    level: PlanLevelSchema.describe('How much this single dimension contributes to overall difficulty.'),
    rationale: z.string().trim().min(1).max(4_000)
        .describe('Why this dimension has this level, grounded in the repository or the task.'),
    stepIndices: z.array(DraftIndexSchema).max(MAX_PLAN_STEPS)
        .describe('Zero-based indices into steps that carry this factor. Use [] when it applies to the plan as a whole.'),
}).strict();

const PlanStepDraftSchema = z.object({
    title: z.string().trim().min(1).max(300).describe('Short imperative name of the step.'),
    description: z.string().trim().min(1).max(8_000)
        .describe('The exact change to make, specific enough that another engineer could implement it without guessing.'),
    dependsOnIndices: z.array(DraftIndexSchema).max(MAX_PLAN_STEPS)
        .describe('Zero-based indices of steps that must complete first. Must stay acyclic; use [] for an independent step.'),
    affectedPaths: z.array(RepositoryPathSchema).max(MAX_TASK_COLLECTION_ITEMS)
        .describe('Repository-relative paths this step is expected to change. Implementation is confined to the union of these paths, so omitting one blocks the change.'),
    acceptanceCriterionIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS)
        .describe('Acceptance criterion ids from the task that this step satisfies. Use [] for preparatory work.'),
}).strict();

const TechnicalRiskDraftSchema = z.object({
    flag: RiskFlagSchema.nullable()
        .describe('Standard risk category, or null when using customFlag. Exactly one of flag and customFlag is non-null.'),
    customFlag: z.string().trim().min(1).max(200).nullable()
        .describe('Namespaced "<owner>:<risk>" label when no standard category fits, otherwise null.'),
    description: z.string().trim().min(1).max(4_000)
        .describe('The concrete failure mode this approach can produce, not a generic concern.'),
    likelihood: PlanLevelSchema.describe('How likely the failure is under the chosen approach.'),
    impact: PlanLevelSchema.describe('How damaging the failure is if it happens.'),
    mitigation: z.string().trim().min(1).max(4_000)
        .describe('The action inside this plan that reduces the risk.'),
    stepIndices: z.array(DraftIndexSchema).max(MAX_PLAN_STEPS)
        .describe('Zero-based indices of steps that carry this risk. Use [] when it spans the whole change.'),
    auditDomainRefs: z.array(AuditDomainRefSchema).max(MAX_PLAN_AUDIT_FOCUS)
        .describe('Audit domains that should examine this risk during code review.'),
}).strict().superRefine((risk, context) => {
    if ((risk.flag === null) === (risk.customFlag === null)) {
        context.addIssue({
            code: 'custom',
            message: 'exactly one of flag and customFlag must be non-null',
            path: ['flag'],
        });
    }
});

const TestPlanCaseDraftSharedShape = {
    title: z.string().trim().min(1).max(300).describe('Short name of the behaviour under test.'),
    level: StandardTestLevelSchema
        .describe('Test level this case belongs to. Prefer the cheapest level that can actually prove the behaviour.'),
    objective: z.string().trim().min(1).max(4_000)
        .describe('Which behaviour or failure mode this case proves.'),
    acceptanceCriterionIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS)
        .describe('Task acceptance criterion ids this case covers. Either this or riskIndices must be non-empty.'),
    riskIndices: z.array(z.number().int().min(0).max(MAX_PLAN_RISKS - 1)).max(MAX_PLAN_RISKS)
        .describe('Zero-based indices into risks this case guards against. Either this or acceptanceCriterionIds must be non-empty.'),
    affectedPaths: z.array(RepositoryPathSchema).max(MAX_TASK_COLLECTION_ITEMS)
        .describe('Repository-relative test files authorized by the planning projection. A required automated case binds its test edit to these paths.'),
    stepIndices: z.array(DraftIndexSchema).max(MAX_PLAN_STEPS)
        .describe('Zero-based indices of steps that implement the tested behaviour. Use [] when it spans the change.'),
    procedure: z.string().trim().min(1).max(8_000)
        .describe('How to implement the test. This describes the test to write; nothing executes it during planning.'),
    expectedResult: z.string().trim().min(1).max(4_000)
        .describe('The unambiguous pass condition.'),
} as const;

const TestPlanCaseDraftSchema = z.discriminatedUnion('automation', [
    z.object({
        ...TestPlanCaseDraftSharedShape,
        automation: z.literal('required')
            .describe('The implementation must add or reuse an automated test.'),
        affectedPaths: z.array(RepositoryPathSchema).min(1).max(MAX_TASK_COLLECTION_ITEMS)
            .describe('At least one repository-relative test file authorized by the planning projection. The required test edit must be bound to these paths.'),
        stepIndices: z.array(DraftIndexSchema).min(1).max(MAX_PLAN_STEPS)
            .describe('At least one implementation step that adds or reuses the required automated test.'),
        manualRationale: z.string().max(4_000)
            .describe('Unused for an automated test; return "".'),
    }).strict(),
    z.object({
        ...TestPlanCaseDraftSharedShape,
        automation: z.literal('preferred')
            .describe('Automation is preferred but is not an implementation gate.'),
        manualRationale: z.string().max(4_000)
            .describe('Unused unless automation is manual_only; return "".'),
    }).strict(),
    z.object({
        ...TestPlanCaseDraftSharedShape,
        automation: z.literal('manual_only')
            .describe('The case cannot be automated and requires a rationale.'),
        manualRationale: z.string().trim().min(1).max(4_000)
            .describe('Why the case cannot be automated.'),
    }).strict(),
]).superRefine((testCase, context) => {
    if (
        testCase.acceptanceCriterionIds.length === 0
        && testCase.riskIndices.length === 0
    ) {
        context.addIssue({
            code: 'custom',
            message: 'a test case must reference an acceptance criterion or a risk',
            path: ['acceptanceCriterionIds'],
        });
    }
});

const AuditFocusDraftSchema = z.object({
    domainRef: AuditDomainRefSchema
        .describe('Audit domain the code review must run. An approved plan always includes correctness and tests.'),
    depth: AuditFocusDepthSchema.describe('How deeply this domain must be audited.'),
    reason: z.string().trim().min(1).max(4_000)
        .describe('What in the approach, steps or risks makes this domain necessary.'),
}).strict();

export const QuestionDraftSchema = z.object({
    text: z.string().trim().min(1).max(2_000)
        .describe('The open question, answerable as asked.'),
    context: z.string().trim().min(1).max(8_000)
        .describe('What is already known and what the answer changes in the plan.'),
    blocking: z.boolean()
        .describe('True when implementation cannot responsibly start until this is answered.'),
}).strict();

/**
 * The planner's semantic output. It carries no UUID, hash, timestamp or derived
 * value: cross-references use stable draft indices that the finalizer maps to
 * generated IDs. Every property is required because this contract becomes the
 * provider's strict structured-output schema.
 */
export const TechnicalPlanDraftSchema = defineContract(
    'sprout://contracts/technical-plan-draft',
    z.object({
        summary: z.string().trim().min(1).max(4_000)
            .describe('What this change does, in a few sentences a reviewer can read first.'),
        approach: z.string().trim().min(1).max(16_000)
            .describe('The architectural decision and why it beats the alternatives you considered, grounded in the code you inspected.'),
        complexityLevel: PlanLevelSchema
            .describe('Overall implementation difficulty, consistent with the factors below.'),
        complexityFactors: z.array(ComplexityFactorDraftSchema).min(1).max(16)
            .describe('Per-dimension difficulty scores. Each dimension appears at most once.'),
        steps: z.array(PlanStepDraftSchema).min(1).max(MAX_PLAN_STEPS)
            .describe('Ordered implementation steps. Their affectedPaths bound what the implementation is allowed to touch.'),
        riskAssessment: z.string().trim().min(1).max(8_000)
            .describe('Which failure modes apply to this approach and which you ruled out, with the reason.'),
        risks: z.array(TechnicalRiskDraftSchema).max(MAX_PLAN_RISKS)
            .describe('Specific risks of the chosen approach. [] is valid only when the risk assessment justifies it.'),
        testStrategy: z.string().trim().min(1).max(8_000)
            .describe('Which test levels prove this change and where the boundaries of testing lie.'),
        testCases: z.array(TestPlanCaseDraftSchema).max(MAX_PLAN_TEST_CASES)
            .describe('Test cases to implement. A case with automation "required" forces the implementation to add or reuse an automated test.'),
        rolloutStrategy: RolloutStrategySchema
            .describe('How the change reaches production. Use "none" only when rollout does not apply.'),
        rolloutSteps: z.array(z.string().trim().min(1).max(2_000)).max(MAX_TASK_COLLECTION_ITEMS)
            .describe('Ordered rollout actions. Required for staged and feature_flag; use [] otherwise.'),
        rollback: z.string().trim().min(1).max(4_000).nullable()
            .describe('How to undo the change once released, or null when rollback does not apply.'),
        readinessDepth: ReadinessDepthSchema
            .describe('How far the implementation must go before the change is considered ready.'),
        auditFocus: z.array(AuditFocusDraftSchema).max(MAX_PLAN_AUDIT_FOCUS)
            .describe('Audit domains the code review must cover. Include correctness and tests; add others the risks demand.'),
        questions: z.array(QuestionDraftSchema).max(64)
            .describe('Open questions the plan could not resolve. Use [] when nothing is unresolved; a blocking question does not prevent review.'),
    }).strict().superRefine((draft, context) => {
        assertUnique(
            draft.complexityFactors.map(({dimension}) => dimension),
            context,
            ['complexityFactors'],
        );
        assertUnique(
            draft.auditFocus.map(({domainRef}) => domainRef.domain),
            context,
            ['auditFocus'],
        );
        assertDraftIndicesResolve(draft, context);
        assertDraftStepsAreAcyclic(draft.steps, context);
        if (
            (draft.rolloutStrategy === 'staged' || draft.rolloutStrategy === 'feature_flag')
            && draft.rolloutSteps.length === 0
        ) {
            context.addIssue({
                code: 'custom',
                message: 'staged and feature_flag rollouts require rolloutSteps',
                path: ['rolloutSteps'],
            });
        }
    }),
);

const PlanStepSchema = z.object({
    id: UuidSchema,
    title: z.string().trim().min(1).max(300),
    description: z.string().trim().min(1).max(8_000),
    dependsOn: z.array(UuidSchema).max(MAX_PLAN_STEPS),
    affectedPaths: z.array(RepositoryPathSchema).max(MAX_TASK_COLLECTION_ITEMS),
    acceptanceCriterionIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS),
}).strict();

const ComplexityFactorSchema = z.object({
    dimension: ComplexityDimensionSchema,
    level: PlanLevelSchema,
    rationale: z.string().trim().min(1).max(4_000),
    stepIds: z.array(UuidSchema).max(MAX_PLAN_STEPS),
}).strict();

const TechnicalRiskSchema = z.object({
    id: UuidSchema,
    flag: RiskFlagSchema.nullable(),
    customFlag: z.string().trim().min(1).max(200).nullable(),
    description: z.string().trim().min(1).max(4_000),
    likelihood: PlanLevelSchema,
    impact: PlanLevelSchema,
    exposure: PlanLevelSchema,
    mitigation: z.string().trim().min(1).max(4_000),
    stepIds: z.array(UuidSchema).max(MAX_PLAN_STEPS),
    auditDomainRefs: z.array(AuditDomainRefSchema).max(MAX_PLAN_AUDIT_FOCUS),
}).strict().superRefine((risk, context) => {
    if ((risk.flag === null) === (risk.customFlag === null)) {
        context.addIssue({
            code: 'custom',
            message: 'exactly one of flag and customFlag must be non-null',
            path: ['flag'],
        });
    }
    if (risk.exposure !== riskExposure(risk.likelihood, risk.impact)) {
        context.addIssue({
            code: 'custom',
            message: 'exposure must be derived from likelihood and impact',
            path: ['exposure'],
        });
    }
});

const TestPlanCaseSchema = z.object({
    id: UuidSchema,
    title: z.string().trim().min(1).max(300),
    level: TestLevelRefSchema,
    objective: z.string().trim().min(1).max(4_000),
    acceptanceCriterionIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS),
    riskIds: z.array(UuidSchema).max(MAX_PLAN_RISKS),
    stepIds: z.array(UuidSchema).max(MAX_PLAN_STEPS),
    procedure: z.string().trim().min(1).max(8_000),
    expectedResult: z.string().trim().min(1).max(4_000),
    automation: TestAutomationSchema,
    manualRationale: z.string().trim().min(1).max(4_000).nullable(),
}).strict().superRefine((testCase, context) => {
    if (testCase.acceptanceCriterionIds.length === 0 && testCase.riskIds.length === 0) {
        context.addIssue({
            code: 'custom',
            message: 'a test case must reference an acceptance criterion or a risk',
            path: ['acceptanceCriterionIds'],
        });
    }
    if ((testCase.automation === 'manual_only') !== (testCase.manualRationale !== null)) {
        context.addIssue({
            code: 'custom',
            message: 'manualRationale is required exactly for manual_only test cases',
            path: ['manualRationale'],
        });
    }
});

const TestPlanSchema = z.object({
    strategy: z.string().trim().min(1).max(8_000),
    cases: z.array(TestPlanCaseSchema).max(MAX_PLAN_TEST_CASES),
}).strict().superRefine((plan, context) => {
    assertUnique(plan.cases.map(({id}) => id), context, ['cases']);
});

const RolloutPlanSchema = z.object({
    strategy: RolloutStrategySchema,
    steps: z.array(z.string().trim().min(1).max(2_000)).max(MAX_TASK_COLLECTION_ITEMS),
    rollback: z.string().trim().min(1).max(4_000).nullable(),
}).strict().superRefine((rollout, context) => {
    if (
        (rollout.strategy === 'staged' || rollout.strategy === 'feature_flag')
        && rollout.steps.length === 0
    ) {
        context.addIssue({
            code: 'custom',
            message: 'staged and feature_flag rollouts require steps',
            path: ['steps'],
        });
    }
});

const AuditFocusItemSchema = z.object({
    domainRef: AuditDomainRefSchema,
    depth: AuditFocusDepthSchema,
    reason: z.string().trim().min(1).max(4_000),
    riskIds: z.array(UuidSchema).max(MAX_PLAN_RISKS),
    stepIds: z.array(UuidSchema).max(MAX_PLAN_STEPS),
}).strict();

const ImplementationGuidanceSchema = z.object({
    readinessDepth: ReadinessDepthSchema,
    auditFocus: z.array(AuditFocusItemSchema).max(MAX_PLAN_AUDIT_FOCUS),
}).strict().superRefine((guidance, context) => {
    assertUnique(
        guidance.auditFocus.map(({domainRef}) => domainRef.domain),
        context,
        ['auditFocus'],
    );
});

const ComplexityAssessmentSchema = z.object({
    level: PlanLevelSchema,
    factors: z.array(ComplexityFactorSchema).min(1).max(16),
}).strict().superRefine((complexity, context) => {
    assertUnique(complexity.factors.map(({dimension}) => dimension), context, ['factors']);
});

export const PlanApprovalStatusSchema = z.enum([
    'approved',
    'changes_requested',
    'exempt',
]);

/**
 * Why this plan may — or may not — be implemented. It is part of the plan
 * rather than a wrapper around it because a plan without its decision is not a
 * thing anyone is allowed to act on: a consumer that holds a `technical-plan`
 * holds the verdict on it, and cannot lose one while carrying the other.
 *
 * `exempt` is the deliberate third state: a small local low-risk change does
 * not become safer by paying for a second model pass, and stating the exemption
 * is what keeps the skip auditable instead of implied.
 */
const PlanApprovalSchema = z.object({
    status: PlanApprovalStatusSchema
        .describe('"approved" and "exempt" admit implementation; "changes_requested" forbids it.'),
    review: PlanReviewSchema.nullable()
        .describe('The independent verdict, non-null exactly when the status is not "exempt".'),
    profile: TaskProfileSchema
        .describe('Classification that justified the decision, exemption included.'),
    decidedAt: TaskRfc3339Schema
        .describe('When the decision was taken.'),
}).strict().superRefine((approval, context) => {
    if (approval.status === 'exempt') {
        if (approval.review !== null) {
            context.addIssue({
                code: 'custom',
                message: 'an exempt approval must not embed a review',
                path: ['review'],
            });
        }
        return;
    }
    if (approval.review === null) {
        context.addIssue({
            code: 'custom',
            message: `a ${approval.status} approval must embed the verdict that decided it`,
            path: ['review'],
        });
        return;
    }
    if ((approval.review.status === 'approved') !== (approval.status === 'approved')) {
        context.addIssue({
            code: 'custom',
            message: 'the approval status must agree with the embedded verdict',
            path: ['status'],
        });
    }
});

export const TechnicalPlanSchema = defineContract('sprout://contracts/technical-plan', z.object({
    id: UuidSchema,
    taskKey: TaskKeySchema,
    taskSnapshotHash: HashValueSchema,
    sourceSnapshotHash: HashValueSchema,
    /**
     * The inspected project profile, when a flow produced one. It is nullable
     * because no engine-owned project inspector exists yet: a plan written
     * without one records that honestly instead of carrying a fabricated
     * profile.
     */
    projectProfile: ProjectExecutionProfileSchema.nullable(),
    summary: z.string().trim().min(1).max(4_000),
    approach: z.string().trim().min(1).max(16_000),
    complexity: ComplexityAssessmentSchema,
    steps: z.array(PlanStepSchema).min(1).max(MAX_PLAN_STEPS),
    riskAssessment: z.string().trim().min(1).max(8_000),
    risks: z.array(TechnicalRiskSchema).max(MAX_PLAN_RISKS),
    testing: TestPlanSchema,
    rollout: RolloutPlanSchema,
    implementation: ImplementationGuidanceSchema,
    questions: z.array(QuestionSchema).max(64),
    createdAt: TaskRfc3339Schema,
    approval: PlanApprovalSchema
        .describe('Whether this plan may be implemented, and on what basis.'),
}).strict().superRefine((plan, context) => {
    assertUnique(plan.steps.map(({id}) => id), context, ['steps']);
    assertUnique(plan.risks.map(({id}) => id), context, ['risks']);
    assertUnique(plan.questions.map(({id}) => id), context, ['questions']);
    assertPlanReferencesResolve(plan, context);
    assertPlanStepsAreAcyclic(plan.steps, context);
    assertApprovalConcernsThisPlan(plan, context);
}));

export type TechnicalPlanDraft = z.infer<typeof TechnicalPlanDraftSchema>;
export type TechnicalPlan = z.infer<typeof TechnicalPlanSchema>;
export type PlanApproval = z.infer<typeof PlanApprovalSchema>;
export type PlanApprovalStatus = z.infer<typeof PlanApprovalStatusSchema>;
export type PlanStep = z.infer<typeof PlanStepSchema>;
export type TechnicalRisk = z.infer<typeof TechnicalRiskSchema>;
export type TestPlanCase = z.infer<typeof TestPlanCaseSchema>;

function assertDraftIndicesResolve(
    draft: TechnicalPlanDraft,
    context: z.RefinementCtx,
): void {
    const stepCount = draft.steps.length;
    const riskCount = draft.risks.length;
    const checkSteps = (
        indices: readonly number[],
        path: Array<string | number>,
    ): void => {
        for (const [position, index] of indices.entries()) {
            if (index >= stepCount) {
                context.addIssue({
                    code: 'custom',
                    message: `step index ${index} does not resolve to a plan step`,
                    path: [...path, position],
                });
            }
        }
    };
    for (const [index, factor] of draft.complexityFactors.entries()) {
        checkSteps(factor.stepIndices, ['complexityFactors', index, 'stepIndices']);
    }
    for (const [index, step] of draft.steps.entries()) {
        checkSteps(step.dependsOnIndices, ['steps', index, 'dependsOnIndices']);
        if (step.dependsOnIndices.includes(index)) {
            context.addIssue({
                code: 'custom',
                message: 'a step cannot depend on itself',
                path: ['steps', index, 'dependsOnIndices'],
            });
        }
    }
    for (const [index, risk] of draft.risks.entries()) {
        checkSteps(risk.stepIndices, ['risks', index, 'stepIndices']);
    }
    for (const [index, testCase] of draft.testCases.entries()) {
        checkSteps(testCase.stepIndices, ['testCases', index, 'stepIndices']);
        for (const [position, riskIndex] of testCase.riskIndices.entries()) {
            if (riskIndex >= riskCount) {
                context.addIssue({
                    code: 'custom',
                    message: `risk index ${riskIndex} does not resolve to a plan risk`,
                    path: ['testCases', index, 'riskIndices', position],
                });
            }
        }
    }
}

/**
 * The bindings the old wrapper contract used to assert from outside. They are
 * checked here because the plan is now the only place that holds the decision,
 * the classification and the verdict at once.
 */
function assertApprovalConcernsThisPlan(
    plan: TechnicalPlan,
    context: z.RefinementCtx,
): void {
    const {approval} = plan;
    if (approval.status !== 'changes_requested' && plan.questions.some((question) => question.blocking)) {
        context.addIssue({
            code: 'custom',
            message: 'an implementable plan must not have unresolved blocking questions',
            path: ['approval', 'status'],
        });
    }
    if (approval.profile.taskKey !== plan.taskKey) {
        context.addIssue({
            code: 'custom',
            message: 'the justifying classification must belong to this plan\'s task',
            path: ['approval', 'profile', 'taskKey'],
        });
    }
    if (approval.status === 'approved') {
        const domains = new Set(
            plan.implementation.auditFocus.map(({domainRef}) => domainRef.domain),
        );
        for (const required of ['correctness', 'tests'] as const) {
            if (domains.has(required)) continue;
            context.addIssue({
                code: 'custom',
                message: `an approved plan must audit the standard "${required}" domain`,
                path: ['implementation', 'auditFocus'],
            });
        }
    }
    if (approval.review === null) return;
    const stepIds = new Set(plan.steps.map(({id}) => id));
    for (const [index, finding] of approval.review.findings.entries()) {
        for (const [position, stepId] of finding.stepIds.entries()) {
            if (stepIds.has(stepId)) continue;
            context.addIssue({
                code: 'custom',
                message: `step "${stepId}" is not part of the reviewed plan`,
                path: ['approval', 'review', 'findings', index, 'stepIds', position],
            });
        }
    }
}

function assertPlanReferencesResolve(
    plan: TechnicalPlan,
    context: z.RefinementCtx,
): void {
    const stepIds = new Set(plan.steps.map(({id}) => id));
    const riskIds = new Set(plan.risks.map(({id}) => id));
    const checkSteps = (ids: readonly string[], path: Array<string | number>): void => {
        for (const [position, id] of ids.entries()) {
            if (!stepIds.has(id)) {
                context.addIssue({
                    code: 'custom',
                    message: `step "${id}" is not part of this plan`,
                    path: [...path, position],
                });
            }
        }
    };
    const checkRisks = (ids: readonly string[], path: Array<string | number>): void => {
        for (const [position, id] of ids.entries()) {
            if (!riskIds.has(id)) {
                context.addIssue({
                    code: 'custom',
                    message: `risk "${id}" is not part of this plan`,
                    path: [...path, position],
                });
            }
        }
    };
    for (const [index, factor] of plan.complexity.factors.entries()) {
        checkSteps(factor.stepIds, ['complexity', 'factors', index, 'stepIds']);
    }
    for (const [index, step] of plan.steps.entries()) {
        checkSteps(step.dependsOn, ['steps', index, 'dependsOn']);
        if (step.dependsOn.includes(step.id)) {
            context.addIssue({
                code: 'custom',
                message: 'a step cannot depend on itself',
                path: ['steps', index, 'dependsOn'],
            });
        }
    }
    for (const [index, risk] of plan.risks.entries()) {
        checkSteps(risk.stepIds, ['risks', index, 'stepIds']);
    }
    for (const [index, testCase] of plan.testing.cases.entries()) {
        checkSteps(testCase.stepIds, ['testing', 'cases', index, 'stepIds']);
        checkRisks(testCase.riskIds, ['testing', 'cases', index, 'riskIds']);
    }
    for (const [index, focus] of plan.implementation.auditFocus.entries()) {
        checkSteps(focus.stepIds, ['implementation', 'auditFocus', index, 'stepIds']);
        checkRisks(focus.riskIds, ['implementation', 'auditFocus', index, 'riskIds']);
    }
}

function assertDraftStepsAreAcyclic(
    steps: TechnicalPlanDraft['steps'],
    context: z.RefinementCtx,
): void {
    const edges = steps.map((step) =>
        step.dependsOnIndices.filter((index) => index < steps.length));
    if (hasCycle(edges)) {
        context.addIssue({
            code: 'custom',
            message: 'plan step dependencies must form a directed acyclic graph',
            path: ['steps'],
        });
    }
}

function assertPlanStepsAreAcyclic(
    steps: readonly PlanStep[],
    context: z.RefinementCtx,
): void {
    const indexById = new Map(steps.map((step, index) => [step.id, index]));
    const edges = steps.map((step) =>
        step.dependsOn
            .map((id) => indexById.get(id))
            .filter((index): index is number => index !== undefined));
    if (hasCycle(edges)) {
        context.addIssue({
            code: 'custom',
            message: 'plan step dependencies must form a directed acyclic graph',
            path: ['steps'],
        });
    }
}

export function hasCycle(edges: readonly (readonly number[])[]): boolean {
    const state = new Array<0 | 1 | 2>(edges.length).fill(0);
    const stack: Array<{node: number; cursor: number}> = [];
    for (let start = 0; start < edges.length; start += 1) {
        if (state[start] !== 0) continue;
        state[start] = 1;
        stack.push({node: start, cursor: 0});
        while (stack.length > 0) {
            const frame = stack[stack.length - 1];
            const next = edges[frame.node][frame.cursor];
            frame.cursor += 1;
            if (next === undefined) {
                state[frame.node] = 2;
                stack.pop();
                continue;
            }
            if (state[next] === 1) return true;
            if (state[next] === 0) {
                state[next] = 1;
                stack.push({node: next, cursor: 0});
            }
        }
    }
    return false;
}
