import {z} from '@sprout/sdk/package';

const StubIdSchema = z.number().int().positive();

export const GitLabStubNoteSchema = z.object({
    body: z.string().min(1).max(100_000),
    author: z.string().trim().min(1).max(256).default('reviewer'),
    resolvable: z.boolean().default(true),
    resolved: z.boolean().default(false),
    system: z.boolean().default(false),
}).strict();

export const GitLabStubDiscussionSchema = z.object({
    id: z.string().trim().min(1).max(512),
    notes: z.array(GitLabStubNoteSchema).min(1).max(100),
}).strict();

export const GitLabStubPipelineSchema = z.object({
    id: StubIdSchema,
    status: z.string().trim().min(1).max(128).default('success'),
    ref: z.string().trim().min(1).max(512).optional(),
}).strict();

export const GitLabStubTagSchema = z.object({
    name: z.string().trim().min(1).max(512),
    /** Revision the tag points at; defaults to the tag name in the served repository. */
    ref: z.string().trim().min(1).max(512).optional(),
    /** Annotated tag message. Omitted for a lightweight tag. */
    message: z.string().max(100_000).optional(),
    protected: z.boolean().default(false),
    releaseDescription: z.string().max(100_000).optional(),
}).strict();

export const GitLabStubMergeRequestSchema = z.object({
    iid: StubIdSchema.default(1),
    title: z.string().trim().min(1).max(1_000),
    description: z.string().max(100_000).default(''),
    state: z.enum(['opened', 'closed', 'merged']).default('opened'),
    draft: z.boolean().default(false),
    hasConflicts: z.boolean().default(false),
    detailedMergeStatus: z.string().trim().min(1).max(128).default('mergeable'),
    sourceBranch: z.string().trim().min(1).max(512),
    targetBranch: z.string().trim().min(1).max(512),
    /**
     * Approval state GitLab reports for this merge request. Left out, the stub
     * keeps the legacy scenario-wide `approvedByCurrentUser` behaviour and
     * reports no approval counts at all; set, it answers
     * `GET merge_requests/:iid/approvals` with the exact counts a flow that
     * gates on approval reads.
     */
    approved: z.boolean().optional(),
}).strict();

// The merge request's diff refs are not part of the scenario: the stub resolves
// them from the repository it serves, so a case can never describe a review of a
// revision that does not exist in the tree the flow checks out.
export const GitLabStubScenarioSchema = z.object({
    projectId: StubIdSchema.default(1),
    projectPath: z.string()
        .trim()
        .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/u)
        .max(1_024),
    defaultBranch: z.string().trim().min(1).max(512).default('main'),
    visibility: z.enum(['private', 'internal', 'public']).default('private'),
    accessToken: z.string().trim().min(1).max(4_096).default('stub-token'),
    currentUser: z.object({
        id: StubIdSchema.default(1_001),
        username: z.string().trim().min(1).max(256).default('sprout-bot'),
        name: z.string().trim().min(1).max(256).default('Sprout Eval'),
        email: z.email().default('sprout-eval@example.test'),
        commit_email: z.email().default('sprout-eval@example.test'),
    }).strict().prefault({id: 1_001, username: 'sprout-bot'}),
    /**
     * The change under review, when the case starts with one. A development
     * case leaves it out: the flow is what creates the merge request, so
     * seeding one would let the case pass without the flow ever creating it.
     */
    mergeRequest: GitLabStubMergeRequestSchema.optional(),
    /**
     * The changes a release-shaped case starts with. Every entry needs its own
     * `iid`, because a release assembles several merge requests of one project
     * and the default would collide. Mutually exclusive with the single
     * `mergeRequest` above, which stays the shape a review case declares.
     */
    mergeRequests: z.array(GitLabStubMergeRequestSchema).max(50).default([]),
    pipelines: z.array(GitLabStubPipelineSchema).max(100).default([]),
    tags: z.array(GitLabStubTagSchema).max(100).default([]),
    discussions: z.array(GitLabStubDiscussionSchema).max(200).default([]),
    approvedByCurrentUser: z.boolean().default(false),
}).strict().superRefine((scenario, ctx) => {
    if (scenario.mergeRequest !== undefined && scenario.mergeRequests.length > 0) {
        ctx.addIssue({
            code: 'custom',
            message: 'mergeRequest and mergeRequests are mutually exclusive',
            path: ['mergeRequests'],
        });
    }
    const iids = scenario.mergeRequests.map(({iid}) => iid);
    if (new Set(iids).size !== iids.length) {
        ctx.addIssue({
            code: 'custom',
            message: 'mergeRequests iids must be unique',
            path: ['mergeRequests'],
        });
    }
    const tagNames = scenario.tags.map(({name}) => name);
    if (new Set(tagNames).size !== tagNames.length) {
        ctx.addIssue({
            code: 'custom',
            message: 'tag names must be unique',
            path: ['tags'],
        });
    }
});

export type GitLabStubScenario = z.infer<typeof GitLabStubScenarioSchema>;
export type GitLabStubScenarioInput = z.input<typeof GitLabStubScenarioSchema>;

export const GitLabStubPublishedNoteSchema = z.object({
    id: StubIdSchema,
    body: z.string(),
    discussionId: z.string().nullable(),
    /**
     * Diff position the note was anchored to, or null for a general note.
     * Recorded so a case can prove a review comment landed on the code rather
     * than at the bottom of the merge request.
     */
    position: z.object({
        path: z.string(),
        line: z.number().int().positive(),
    }).strict().nullable(),
}).strict();

export const GitLabStubRecordedMergeRequestSchema = z.object({
    iid: StubIdSchema,
    title: z.string(),
    description: z.string(),
    sourceBranch: z.string(),
    targetBranch: z.string(),
    state: z.string(),
    /** How the flow arrived at this merge request: created it, or updated one. */
    origin: z.enum(['scenario', 'created', 'updated']),
    /** Commit the stub produced when the flow merged it, or null while unmerged. */
    mergeCommitSha: z.string().nullable(),
}).strict();

export const GitLabStubCreatedBranchSchema = z.object({
    name: z.string(),
    ref: z.string(),
    sha: z.string(),
}).strict();

export const GitLabStubCreatedTagSchema = z.object({
    name: z.string(),
    ref: z.string(),
    sha: z.string(),
    message: z.string(),
}).strict();

export const GitLabStubMergeEventSchema = z.object({
    iid: z.number().int().positive(),
    targetBranch: z.string(),
    /** Head of the source branch the merge was fenced to. */
    sha: z.string(),
    mergeCommitSha: z.string(),
}).strict();

export const GitLabStubPushEventSchema = z.object({
    branch: z.string().trim().min(1).max(512),
    sha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
}).strict();

export const GitLabStubStateSchema = z.object({
    publishedNotes: z.array(GitLabStubPublishedNoteSchema),
    resolvedDiscussionIds: z.array(z.string()),
    approvedShas: z.array(z.string()),
    mergeRequests: z.array(GitLabStubRecordedMergeRequestSchema),
    /** Branches the stub accepted a push for, in the order they arrived. */
    pushedBranches: z.array(z.string()),
    /** Every accepted push, including repeated pushes to the same branch. */
    pushEvents: z.array(GitLabStubPushEventSchema),
    /** Branches the flow created through the API, in the order they arrived. */
    createdBranches: z.array(GitLabStubCreatedBranchSchema),
    /** Tags the flow created through the API, in the order they arrived. */
    createdTags: z.array(GitLabStubCreatedTagSchema),
    /** Merges the flow performed through the API, in the order they arrived. */
    merges: z.array(GitLabStubMergeEventSchema),
}).strict();

export type GitLabStubState = z.infer<typeof GitLabStubStateSchema>;

export const GitLabStubDiscussionAppendSchema = z.object({
    mergeRequestIid: StubIdSchema,
    expectedHeadSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
    discussions: z.array(GitLabStubDiscussionSchema.extend({
        notes: z.array(GitLabStubNoteSchema.extend({body: z.string().min(1).max(8_192)})).min(1).max(5),
    })).min(1).max(20),
}).strict().refine(({discussions}) => new Set(discussions.map(({id}) => id)).size === discussions.length,
    'Appended discussion IDs must be unique.');

export const GitLabStubDiscussionAppendReceiptSchema = z.object({
    mergeRequestIid: StubIdSchema,
    headSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
    discussionIds: z.array(z.string().min(1).max(512)).min(1).max(20),
    stateBefore: GitLabStubStateSchema,
}).strict();

export type GitLabStubDiscussionAppend = z.input<typeof GitLabStubDiscussionAppendSchema>;
export type GitLabStubDiscussionAppendReceipt = z.infer<typeof GitLabStubDiscussionAppendReceiptSchema>;
