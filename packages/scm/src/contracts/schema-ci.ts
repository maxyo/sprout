import {defineContract, z} from '@sprout/sdk/package';
import {TaskSchema, TechnicalPlanSchema} from '@sprout/core/contracts';
import {PatchOutputSchema, RepairFailureSchema} from './patch-contracts';
import {GitLabReviewChangeRefSchema} from './review-contracts';
import {PullRequestDetailsOutputSchema} from './schema-review';
import {ReviewResultSchema} from './schema-review-audit';
import {CommitShaSchema} from './schema-primitives';

export const CiDiagnosisSchema = defineContract('sprout://contracts/scm-ci-diagnosis', z.object({
    classification: z.enum(['code', 'infrastructure', 'unknown'])
        .describe('Code requires direct compiler/test evidence; infrastructure requires a concrete runner or dependency failure.'),
    summary: z.string().trim().min(1).max(4_000),
    repairInstructions: z.string().max(12_000)
        .describe('Specific evidenced code corrections, empty unless classification is code. Never weaken tests or CI.'),
}).strict());

export const CiCycleInputSchema = defineContract('sprout://contracts/scm-ci-cycle-input', z.object({
    change: GitLabReviewChangeRefSchema,
    expectedHeadSha: CommitShaSchema,
    task: TaskSchema,
    review: ReviewResultSchema,
    plan: TechnicalPlanSchema,
    protectedPaths: z.array(z.string().trim().min(1).max(1_024)).max(64),
    allowRepair: z.boolean(),
    allowInfrastructureRetry: z.boolean(),
}).strict());

export const CiCycleOutputSchema = defineContract('sprout://contracts/scm-ci-cycle-output', z.object({
    repairFailure: RepairFailureSchema,
    status: z.enum(['passed', 'patched', 'retried', 'blocked']),
    summary: z.string().trim().min(1).max(8_000),
    headSha: CommitShaSchema,
    patch: PatchOutputSchema.nullable(),
}).strict());

export const CiWaitStateSchema = defineContract('sprout://contracts/scm-ci-wait-state',
    PullRequestDetailsOutputSchema.extend({waitDeadlineReached: z.boolean()}).strict());
export const CiWaitWindowInputSchema = defineContract('sprout://contracts/scm-ci-wait-window-input', z.object({
    previous: CiWaitStateSchema,
    expectedHeadSha: CommitShaSchema,
    startedAt: z.iso.datetime({offset: true}),
}).strict());
