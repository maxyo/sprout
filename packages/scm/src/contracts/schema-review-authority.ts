import {
    HashValueSchema,
    PreparedTaskContextSchema,
    ProjectExecutionProfileSchema,
    RepositoryRefSchema,
    RevisionRefSchema,
    TaskKeySchema,
    TaskProfileSchema,
    TaskSchema,
    UuidSchema as CoreUuidSchema,
} from '@sprout/core/contracts';
import {defineContract, z} from '@sprout/sdk/package';
import {
    ReviewDepthSchema,
    ReviewDomainsSchema,
} from './schema-review-common';
import {ReviewRoutingFactsSchema} from './schema-review-routing';

export const AuditDomainDepthsSchema = z.object({
    correctness: ReviewDepthSchema.optional(),
    tests: ReviewDepthSchema.optional(),
    security: ReviewDepthSchema.optional(),
    performance: ReviewDepthSchema.optional(),
    reliability: ReviewDepthSchema.optional(),
    maintainability: ReviewDepthSchema.optional(),
    architecture: ReviewDepthSchema.optional(),
    observability: ReviewDepthSchema.optional(),
    dependencies: ReviewDepthSchema.optional(),
    documentation: ReviewDepthSchema.optional(),
    operations: ReviewDepthSchema.optional(),
    accessibility: ReviewDepthSchema.optional(),
}).strict().default({});

const AuditPlanContextShape = {
    routing: ReviewRoutingFactsSchema.optional().describe('Deterministic review policy facts projected from the accepted technical plan; the observed diff may only increase review depth.'),
    followUp: z.object({
        previousHeadSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
        findings: z.array(z.object({title: z.string().max(1_000), description: z.string().max(8_000)}).strict()).max(144),
    }).strict().optional().describe('Previous independent findings for a targeted recheck; verify fixes and the new diff without trusting old verdicts for changed code.'),
    executionMode: z.enum(['full', 'compact', 'focused']).optional()
        .describe('Full uses a scout and independent domain auditors. Compact uses explicit domains without a scout. Focused uses one independent correctness/tests reviewer. Auto domain selection always uses the scout.'),
    domainDepths: AuditDomainDepthsSchema.describe(
        'Requested depth overrides for selected review domains.',
    ),
    key: TaskKeySchema.optional().describe(
        'Stable key of the work under review. Derived from the scope when absent.',
    ),
    title: z.string().trim().min(1).max(1_000).optional().describe(
        'Short title of the work under review, when one is known.',
    ),
    description: z.string().max(100_000).optional().describe(
        'Prose describing the work under review, treated as untrusted context.',
    ),
    task: TaskSchema.optional().describe(
        'Agreed task with its acceptance criteria, when planning produced one.',
    ),
    repository: RepositoryRefSchema.optional().describe(
        'Repository the plan was written against; checked when present.',
    ),
    baseRevision: RevisionRefSchema.optional().describe(
        'Base revision the plan was written against; checked when present.',
    ),
    requiredTestCaseIds: z.array(CoreUuidSchema).max(256).optional().describe(
        'Planned test case ids whose implementation the audit must prove.',
    ),
    taskProfile: TaskProfileSchema.optional().describe(
        'Agreed kind, scope and criticality used to calibrate finding severity.',
    ),
    projectProfile: ProjectExecutionProfileSchema.optional().describe(
        'Project languages, toolchains and constraints recorded during planning.',
    ),
    context: PreparedTaskContextSchema.optional().describe(
        'Facts, sources and contradictions the planner collected.',
    ),
};

export const AuditPlanSchema = z.object({
    domains: ReviewDomainsSchema.describe(
        'Non-empty standard review domains selected for this audit.',
    ),
    ...AuditPlanContextShape,
}).strict();

export const AuditPlanRequestSchema = defineContract(
    'sprout://contracts/audit-plan-request',
    z.object({
        domains: z.union([
            ReviewDomainsSchema,
            z.literal('auto'),
        ]).default('auto').describe(
            'Explicit non-empty review domains or auto. When omitted, auto asks the '
            + 'read-only audit scout to select domains and depths from the exact '
            + 'change and repository context.',
        ),
        ...AuditPlanContextShape,
        domainDepths: AuditDomainDepthsSchema.describe(
            'Manual depth overrides for selected review domains. Must stay empty '
            + 'when domains is auto because the scout chooses both domain and depth.',
        ),
    }).strict().superRefine((plan, context) => {
        if (plan.domains === 'auto') {
            if (Object.keys(plan.domainDepths).length > 0) {
                context.addIssue({
                    code: 'custom',
                    path: ['domainDepths'],
                    message: 'domain depth overrides are unavailable when domains is auto',
                });
            }
            return;
        }
        for (const domain of Object.keys(plan.domainDepths)) {
            if (!plan.domains.includes(domain as (typeof plan.domains)[number])) {
                context.addIssue({
                    code: 'custom',
                    path: ['domainDepths', domain],
                    message: 'domain depth may only be set for a selected review domain',
                });
            }
        }
    }),
);

export const ReviewAuthoritySchema = defineContract(
    'sprout://contracts/review-authority',
    z.object({
        source: z.enum(['planned', 'ad_hoc']),
        task: TaskSchema.nullable(),
        taskKey: TaskKeySchema,
        taskSnapshotHash: HashValueSchema,
        plan: AuditPlanSchema,
    }).strict(),
);

export type AuditPlan = z.infer<typeof AuditPlanSchema>;
export type ReviewAuthority = z.infer<typeof ReviewAuthoritySchema>;
