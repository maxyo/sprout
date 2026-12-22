import {defineContract, z} from '@sprout/sdk/package';
import {ScmReviewObservationSchema} from './schema-observation';
import {
    CommitShaSchema,
    RepositoryCheckoutSpecSchema,
    RepositorySchema,
} from './schema-primitives';

export const ReviewDiscussionCandidateSchema = z.object({
    discussionId: z.string().trim().min(1).max(512).describe(
        'Provider identifier of the discussion thread.',
    ),
    bodies: z.array(z.string().max(100_000)).min(1).max(100).describe(
        'Note bodies of the thread, oldest first, as untrusted text.',
    ),
}).strict();

export const PullRequestReviewStateSchema = z.object({
    unresolvedResolvableDiscussionIds: z.array(
        z.string().trim().min(1).max(512),
    ).max(1000),
    unresolvedResolvableDiscussions: z.array(ReviewDiscussionCandidateSchema).max(1000),
    lastReviewedHeadSha: CommitShaSchema.nullable(),
}).strict();

export const PullRequestDetailsOutputSchema = defineContract(
    'sprout://contracts/scm-pull-request-details',
    z.object({
        observation: ScmReviewObservationSchema.extend({
            repository: RepositorySchema,
            changeNumber: z.number().int().positive(),
        }).strict(),
        checkoutSpec: RepositoryCheckoutSpecSchema,
        reviewState: PullRequestReviewStateSchema,
    }).strict(),
);

const ReviewDiscussionDecisionSchema = z.object({
    discussionId: z.string().trim().min(1).max(512).describe(
        'Discussion this decision answers.',
    ),
    decision: z.enum(['resolve', 'reply', 'keep']).describe(
        'resolve when current-head code proves the point is fixed; reply when '
        + 'the point does not need fixing and the author deserves the reason; '
        + 'keep when it still needs fixing.',
    ),
    rationale: z.string().trim().min(1).max(8000).describe(
        'Why this decision is the right one for this discussion.',
    ),
    reply: z.string().trim().min(1).max(8000).nullable().describe(
        'Comment posted to the discussion. Required for reply, null otherwise.',
    ),
    evidence: z.array(z.object({
        path: z.string().trim().min(1).max(1024).describe(
            'Repository-relative path that was read at the reviewed head.',
        ),
        line: z.number().int().positive().nullable().describe(
            'Line at that path, or null when the point is not line-specific.',
        ),
        statement: z.string().trim().min(1).max(8000).describe(
            'What that location shows.',
        ),
    }).strict()).min(1).max(20).describe(
        'At least one location read at the reviewed head that grounds this decision.',
    ),
}).strict().superRefine((decision, context) => {
    if ((decision.decision === 'reply') !== (decision.reply !== null)) {
        context.addIssue({
            code: 'custom',
            path: ['reply'],
            message: 'reply text is required for reply decisions and forbidden otherwise',
        });
    }
});

export const REVIEW_DISCUSSION_TRIAGE_BATCH_SIZE = 20;
export const REVIEW_DISCUSSION_TRIAGE_MAX = 1000;

/**
 * One triage batch. The agent sees at most {@link REVIEW_DISCUSSION_TRIAGE_BATCH_SIZE}
 * discussions per call; the workflow chunks the whole open set and merges the
 * per-batch decisions, so nothing is silently skipped.
 */
export const DiscussionAssessmentRequestSchema = defineContract(
    'sprout://contracts/discussion-assessment-request',
    z.object({
        headSha: CommitShaSchema.describe(
            'Exact commit the read-only repository is checked out at.',
        ),
        discussions: z.array(ReviewDiscussionCandidateSchema)
            .max(REVIEW_DISCUSSION_TRIAGE_BATCH_SIZE)
            .describe('The unresolved, resolvable discussions of this batch.'),
    }).strict(),
);

/** The whole open, resolvable discussion set of one change, deduplicated. */
export const OpenDiscussionsSchema = defineContract(
    'sprout://contracts/scm-open-discussions',
    z.object({
        discussions: z.array(ReviewDiscussionCandidateSchema)
            .max(REVIEW_DISCUSSION_TRIAGE_MAX)
            .describe('Unresolved, resolvable discussions, one entry per discussion.'),
    }).strict(),
);

/** The same set cut into agent-sized batches, in input order. */
export const DiscussionBatchesSchema = defineContract(
    'sprout://contracts/scm-discussion-batches',
    z.object({
        batches: z.array(z.object({
            start: z.number().describe(
                'Index of this batch first discussion in the open set.',
            ),
            discussions: z.array(ReviewDiscussionCandidateSchema)
                .max(REVIEW_DISCUSSION_TRIAGE_BATCH_SIZE)
                .describe('The discussions of this batch.'),
        }).strict()).max(
            REVIEW_DISCUSSION_TRIAGE_MAX / REVIEW_DISCUSSION_TRIAGE_BATCH_SIZE,
        ).describe('One entry per agent call.'),
    }).strict(),
);

export const DiscussionAssessmentDraftSchema = defineContract(
    'sprout://contracts/discussion-assessment-draft',
    z.object({
        decisions: z.array(ReviewDiscussionDecisionSchema)
            .max(REVIEW_DISCUSSION_TRIAGE_BATCH_SIZE)
            .describe('Exactly one decision per supplied discussion.'),
    }).strict(),
);

/** Every batch merged: one decision per open discussion of the change. */
export const DiscussionDecisionsSchema = defineContract(
    'sprout://contracts/discussion-decisions',
    z.object({
        decisions: z.array(ReviewDiscussionDecisionSchema)
            .max(REVIEW_DISCUSSION_TRIAGE_MAX)
            .describe('Merged decisions, one per triaged discussion.'),
    }).strict(),
);

export const DiscussionAssessmentSchema = defineContract(
    'sprout://contracts/discussion-assessment',
    z.object({
        headSha: CommitShaSchema.describe(
            'Head the discussions were triaged against.',
        ),
        complete: z.boolean().describe(
            'True only when every open discussion of the change got a decision.',
        ),
        decisions: DiscussionDecisionsSchema.shape.decisions,
    }).strict(),
);
