import {ScmLocalCheckReportSchema} from './schema-local-checks';
import {defineContract, z} from '@sprout/sdk/package';
import {TaskSchema, TechnicalPlanSchema} from '@sprout/core/contracts';
import {CiCycleOutputSchema} from './schema-ci';
import {PatchOutputSchema, RepairFailureSchema} from './patch-contracts';
import {GitLabReviewChangeRefSchema} from './review-contracts';
import {ReviewResultSchema} from './schema-review-audit';
import {AuditPlanRequestSchema} from './schema-review-authority';

export const ReviewRoundStateSchema = defineContract('sprout://contracts/scm-review-round-state', z.object({
    review: ReviewResultSchema.nullable(),
    patch: PatchOutputSchema.nullable(),
    repairFailure: RepairFailureSchema,
    checks: ScmLocalCheckReportSchema.nullable(),
    ci: CiCycleOutputSchema.nullable().default(null),
    infrastructureRetryUsed: z.boolean().default(false),
    attempt: z.number().int().min(0).max(3),
    accepted: z.boolean(),
    stop: z.boolean(),
}).strict());

export const ReviewRoundInputSchema = defineContract('sprout://contracts/scm-review-round-input', z.object({
    change: GitLabReviewChangeRefSchema,
    task: TaskSchema,
    plan: TechnicalPlanSchema,
    auditPlan: AuditPlanRequestSchema,
    protectedPaths: z.array(z.string().trim().min(1).max(1_024)).max(64),
    reviewMode: z.enum(['automated', 'minimal', 'focused', 'full']).default('full')
        .describe('Full is an explicit floor. Other values allow deterministic actual-diff escalation; automated requires complete small low-risk local scope and applicable checks. Minimal is the legacy spelling of automatic routing.'),
    previous: ReviewRoundStateSchema,
}).strict());
