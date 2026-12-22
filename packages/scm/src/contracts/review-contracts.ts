import {SkipLocalChecksSchema} from './schema-local-checks';
import {defineContract, z} from '@sprout/sdk/package';
import {MutationReportSchema, MutationReportStatusSchema} from '@sprout/sdk';
import {
    CommitShaSchema,
    RepositorySchema,
} from './schema-primitives';
import {DiscussionAssessmentSchema, DiscussionAssessmentDraftSchema} from './schema-review';
import {ReviewResultSchema} from './schema-review-audit';
import {AuditPlanRequestSchema} from './schema-review-authority';

export const DiscussionAssessmentOutputSchema = defineContract(
    'sprout://contracts/scm-discussion-assessment-output',
    z.object({
        assessment: DiscussionAssessmentSchema.describe(
            'The merged triage of every open discussion of the change.',
        ),
        resolve: z.boolean().describe('True when at least one thread is to be resolved.'),
        resolveRequest: z.object({
            repository: RepositorySchema.describe('Repository of the change.'),
            pullRequestNumber: z.number().int().positive().describe(
                'Merge request number of the change.',
            ),
            expectedHeadSha: CommitShaSchema.describe(
                'Head the decisions were made against; a moved head refuses the write.',
            ),
            threads: z.array(z.object({
                discussionId: z.string().trim().min(1).max(512).describe(
                    'Thread to resolve.',
                ),
                resolved: z.literal(true).describe('Always true: this request resolves.'),
            }).strict()).max(20).describe(
                'Threads to resolve, capped by what the GitLab Tool accepts in one call.',
            ),
        }).strict().describe('Ready-to-dispatch thread resolution request.'),
        reply: z.boolean().describe('True when at least one thread gets a reply.'),
        replyRequest: z.object({
            repository: RepositorySchema.describe('Repository of the change.'),
            pullRequestNumber: z.number().int().positive().describe(
                'Merge request number of the change.',
            ),
            expectedHeadSha: CommitShaSchema.describe(
                'Head the decisions were made against; a moved head refuses the write.',
            ),
            replies: z.array(z.object({
                discussionId: z.string().trim().min(1).max(512).describe(
                    'Thread to reply in.',
                ),
                body: z.string().trim().min(1).max(8000).describe('Reply text to post.'),
            }).strict()).max(20).describe(
                'Replies to post, capped by what the GitLab Tool accepts in one call.',
            ),
        }).strict().describe('Ready-to-dispatch discussion reply request.'),
    }).strict(),
);

/**
 * The effective baseline of a delta review.
 *
 * Only an approved ScmReviewRecord for this change and audit context establishes
 * a baseline. A comment marker does not prove that the review was approved or
 * that its context still matches. The marker source remains for old snapshots.
 */
export const ReviewBaselineOutputSchema = defineContract(
    'sprout://contracts/scm-review-baseline',
    z.object({
        lastReviewedHeadSha: z.string().nullable().describe(
            'Head this change was last reviewed at, or null when it was never reviewed. '
            + 'Unconstrained on purpose: a remembered sha is data read back from the '
            + 'memory graph, not a value the compiler can prove is a commit sha.',
        ),
        source: z.enum(['observation_marker', 'remembered', 'none']).describe(
            'The current workflow returns remembered for a matching approved review record, '
            + 'or none. observation_marker is retained for historical workflow snapshots.',
        ),
    }).strict(),
);

export const RememberedReviewHeadsOutputSchema = defineContract(
    'sprout://contracts/scm-remembered-review-heads',
    z.object({
        heads: z.array(z.string()).max(200).describe(
            'Remembered reviewed heads of this exact change, oldest review first.',
        ),
    }).strict(),
);

export const PublicationPlanOutputSchema = defineContract(
    'sprout://contracts/scm-publication-plan',
    z.object({
        publish: z.boolean().describe(
            'False when no review ran; the request is then a never-dispatched placeholder.',
        ),
        request: z.object({
            repository: RepositorySchema,
            pullRequestNumber: z.number().int().positive(),
            expectedHeadSha: CommitShaSchema,
            comments: z.array(z.object({
                body: z.string().trim().min(1).max(8000),
                path: z.string().trim().min(1).max(1024).optional(),
                line: z.number().int().positive().optional(),
                severity: z.string().trim().min(1).optional(),
                category: z.string().trim().min(1).optional(),
                findingIdentity: z.string().regex(/^sha256:[0-9a-f]{64}$/u).optional()
                    .describe('Stable identity for matching a published finding to later discussion state.'),
            }).strict()).max(200),
        }).strict(),
    }).strict(),
);

export const ApprovalPlanOutputSchema = defineContract(
    'sprout://contracts/scm-approval-plan',
    z.object({
        approve: z.boolean(),
        reasonCode: z.string().trim().min(1).max(128),
        request: z.object({
            mode: z.literal('reviewed'),
            repository: RepositorySchema,
            pullRequestNumber: z.number().int().positive(),
            expectedHeadSha: CommitShaSchema,
        }).strict(),
    }).strict(),
);

export const GitLabReviewChangeRefSchema = z.object({
    provider: z.literal('gitlab'),
    repository: RepositorySchema,
    changeNumber: z.number().int().positive(),
}).strict();

/**
 * The engine-owned `sprout://contracts/mutation-report` — the exact shape of
 * `steps.<id>.report` — plus the two things the engine cannot know: the review
 * domain reason code, and the GitLab Tool's own `already_applied` status, which
 * distinguishes a fresh write from a no-op replay.
 */
export const ReviewMutationReportSchema = defineContract(
    'sprout://contracts/review-mutation-report',
    MutationReportSchema.extend({
        status: z.enum([
            ...MutationReportStatusSchema.options,
            'already_applied',
        ]).describe(
            'The engine mutation status, widened with already_applied: the '
            + 'GitLab Tool reports it when the comments, thread state, or '
            + 'approval it was asked for were already present.',
        ),
        reasonCode: z.string().trim().min(1).max(128).describe(
            'Review-domain reason for this outcome — why the mutation was '
            + 'skipped, what it completed, or which failure code stopped it. '
            + 'Drives the workflow reason code the requester finally sees.',
        ),
    }).strict(),
);

export const ReviewInputSchema = defineContract('sprout://contracts/review-input', z.object({
    skipLocalChecks: SkipLocalChecksSchema.default([]),
    actions: z.enum(['apply', 'report_only']).default('apply')
        .describe('Report-only returns an independent audit without changing the merge request.'),
    change: GitLabReviewChangeRefSchema,
    mode: z.enum(['delta', 'diff']).default('delta').describe(
        'delta audits only the commits pushed since the last review of this '
        + 'change and triages its open discussions; with nothing new pushed it '
        + 'is a discussion triage alone. diff audits the whole branch against '
        + 'its target every time.',
    ),
    publication: z.object({
        maxAdvisoryComments: z.number().int().min(0).max(100).default(20),
    }).strict().default({maxAdvisoryComments: 20}).describe(
        'Publication bounds. Blocking findings are always published in full.',
    ),
    plan: AuditPlanRequestSchema.default({domains: 'auto', domainDepths: {}}).describe(
        'Audit scope selection and optional planning context. Omit domains or '
        + 'set it to auto so the workflow selects domains from the merge request '
        + 'and checked-out diff; omit the whole plan for the same default, or '
        + 'use a non-empty domain list for manual selection.',
    ),
}).strict());

const ReviewStatusSchema = z.enum(['blocked', 'partial', 'published', 'reviewed']);
const ReviewReasonCodeSchema = z.enum([
    'head_changed',
    'publication_not_applied',
    'publication_recovery_required',
    'discussion_resolution_not_applied',
    'discussion_resolution_recovery_required',
    'discussion_reply_not_applied',
    'discussion_reply_recovery_required',
    'approval_not_applied',
    'approval_recovery_required',
    'completed',
    'discussions_triaged',
]);

export const ReviewOutputSchema = defineContract('sprout://contracts/review-output', z.object({
    status: ReviewStatusSchema,
    reasonCode: ReviewReasonCodeSchema,
    review: ReviewResultSchema.nullable(),
    publication: ReviewMutationReportSchema,
    discussionResolution: ReviewMutationReportSchema,
    discussionReplies: ReviewMutationReportSchema,
    approval: ReviewMutationReportSchema,
}).strict());

export type ReviewInput = z.infer<typeof ReviewInputSchema>;
export type ReviewOutput = z.infer<typeof ReviewOutputSchema>;

export const DiscussionBatchApplyInputSchema = defineContract('sprout://contracts/scm-discussion-batch-apply-input', z.object({
    repository: RepositorySchema,
    pullRequestNumber: z.number().int().positive(),
    expectedHeadSha: CommitShaSchema,
    decisions: DiscussionAssessmentDraftSchema.shape.decisions,
}).strict());

export const DiscussionBatchApplyOutputSchema = defineContract('sprout://contracts/scm-discussion-batch-apply-output', z.object({
    resolution: MutationReportSchema,
    replies: MutationReportSchema,
}).strict());
