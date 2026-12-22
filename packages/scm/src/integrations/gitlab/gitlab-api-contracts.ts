import {z} from '@sprout/sdk/package';
import {
    CommitShaSchema,
    RepositorySchema,
} from '../../contracts/schemas';
export const GetRepositoryInfoInputSchema = z.object({
    repository: RepositorySchema,
}).strict();

export const RepositoryInfoOutputSchema = z.object({
    name: z.string().trim().min(1).max(1000),
    fullName: RepositorySchema,
    description: z.string().max(100_000).nullable(),
    webUrl: z.string().max(4096),
    defaultBranch: z.string().trim().min(1).max(512),
    language: z.string().trim().min(1).max(256).nullable(),
}).strict();

export const ListBranchesInputSchema = z.object({
    repository: RepositorySchema,
    search: z.string().max(512).optional(),
    perPage: z.number().int().min(1).max(100).optional(),
}).strict();

export const ScmBranchSchema = z.object({
    name: z.string().trim().min(1).max(512),
    isDefault: z.boolean(),
    isProtected: z.boolean(),
    webUrl: z.string().max(4096).nullable(),
    headSha: CommitShaSchema.nullable(),
}).strict();

export const ListBranchesOutputSchema = z.object({
    branches: z.array(ScmBranchSchema).max(100),
}).strict();

export const SearchPullRequestsInputSchema = z.object({
    repository: RepositorySchema.describe(
        'GitLab repository path or URL whose merge requests should be searched.',
    ),
    sourceBranch: z.string().trim().min(1).max(512).optional().describe(
        'Exact source branch. Omit unless the branch is known.',
    ),
    baseBranch: z.string().trim().min(1).max(512).optional().describe(
        'Exact target branch. Omit unless the branch is known.',
    ),
    state: z.enum(['open', 'closed', 'merged', 'all']).optional().describe(
        'Merge request state. Omit to search open merge requests.',
    ),
    perPage: z.number().int().min(1).max(100).optional().describe(
        'Maximum merge requests to return. Defaults to 20.',
    ),
}).strict();

export const PullRequestSearchResultSchema = z.object({
    number: z.number().int().positive(),
    title: z.string().trim().min(1).max(1000),
    description: z.string().max(100_000).optional(),
    state: z.string().trim().min(1).max(64),
    draft: z.boolean(),
    updatedAt: z.iso.datetime({offset: true}),
    webUrl: z.string().max(4096),
    author: z.string().trim().min(1).max(512).nullable(),
    sourceBranch: z.string().trim().min(1).max(512),
    targetBranch: z.string().trim().min(1).max(512),
}).strict();

export const SearchPullRequestsOutputSchema = z.object({
    pullRequests: z.array(PullRequestSearchResultSchema).max(100),
}).strict();

export const GitLabPullRequestApprovalStateOutputSchema = z.object({
    repository: RepositorySchema,
    pullRequestNumber: z.number().int().positive(),
    approved: z.boolean().nullable(),
    approvalsRequired: z.number().int().nonnegative().nullable(),
    approvalsLeft: z.number().int().nonnegative().nullable(),
    approvedByCurrentUser: z.boolean(),
    currentUsername: z.string().trim().min(1).max(512),
    approvedBy: z.array(z.object({
        id: z.string().trim().min(1).max(512),
        username: z.string().trim().min(1).max(512).nullable(),
        name: z.string().trim().min(1).max(1000).nullable(),
    }).strict()).max(1000),
}).strict();

const GitLabBoundedReadFields = {
    perPage: z.number().int().min(1).max(100).optional()
        .describe('Provider page size. Defaults to 50.'),
    maxPages: z.number().int().min(1).max(10).optional()
        .describe('Maximum provider pages to inspect. Defaults to 4.'),
    responseLimit: z.number().int().min(1).max(500).optional()
        .describe('Maximum typed results to return. Defaults to 100.'),
} as const;

export const GitLabCommitReadInputSchema = z.object({
    repository: RepositorySchema.describe('Repository path (for example "org/repo").'),
    commitSha: z.string().trim().regex(/^[a-f0-9]{7,64}$/iu)
        .describe('Full or unambiguous abbreviated commit SHA.'),
    ...GitLabBoundedReadFields,
}).strict();

export const GitLabCommitDiffNotesInputSchema =
    GitLabCommitReadInputSchema.extend({
        includeSystem: z.boolean().optional()
            .describe('Include GitLab system notes. Defaults to false.'),
    }).strict();

const GitLabActivityFilterFields = {
    author: z.string().trim().min(1).optional()
        .describe('Exact GitLab author username.'),
    currentUser: z.boolean().optional()
        .describe('Filter to the caller-authenticated GitLab user.'),
    createdAfter: z.string().datetime({offset: true}).optional()
        .describe('Inclusive ISO-8601 created-at lower bound.'),
    createdBefore: z.string().datetime({offset: true}).optional()
        .describe('Inclusive ISO-8601 created-at upper bound.'),
    includeSystem: z.boolean().optional()
        .describe('Include system records. Defaults to false.'),
    ...GitLabBoundedReadFields,
} as const;

function validateActivityFilters(
    value: {
        author?: string;
        currentUser?: boolean;
        createdAfter?: string;
        createdBefore?: string;
    },
    context: z.RefinementCtx,
): void {
    if (value.author !== undefined && value.currentUser === true) {
        context.addIssue({
            code: 'custom',
            path: ['currentUser'],
            message: 'author and currentUser are mutually exclusive.',
        });
    }
    if (
        value.createdAfter !== undefined
        && value.createdBefore !== undefined
        && Date.parse(value.createdAfter) > Date.parse(value.createdBefore)
    ) {
        context.addIssue({
            code: 'custom',
            path: ['createdBefore'],
            message: 'createdAfter must not be later than createdBefore.',
        });
    }
}

export const GitLabProjectActivityInputSchema = z.object({
    repository: RepositorySchema.describe('Repository path (for example "org/repo").'),
    ...GitLabActivityFilterFields,
}).strict().superRefine(validateActivityFilters);

export const GitLabProjectNotesInputSchema = z.object({
    repository: RepositorySchema.describe('Repository path (for example "org/repo").'),
    query: z.string().trim().min(1).max(200)
        .describe('Text query matched against project notes.'),
    ...GitLabActivityFilterFields,
}).strict().superRefine(validateActivityFilters);

export const GitLabCommitMergeRequestsOutputSchema = z.object({
    pullRequests: z.array(z.object({
        iid: z.number().int().positive(),
        state: z.enum(['opened', 'closed', 'merged']),
        sourceBranch: z.string().trim().min(1),
        targetBranch: z.string().trim().min(1),
        headSha: z.string().trim().min(1),
        webUrl: z.string().url(),
    }).strict()).max(500),
}).strict();

export const GitLabCommitNotesOutputSchema = z.object({
    notes: z.array(z.object({
        id: z.union([z.number().int().positive(), z.string().trim().min(1)]).nullable(),
        discussionId: z.string().trim().min(1).nullable(),
        type: z.enum(['commit', 'diff']),
        author: z.string().trim().min(1),
        body: z.string().trim().min(1),
        createdAt: z.string().datetime({offset: true}).nullable(),
        path: z.string().trim().min(1).nullable(),
        line: z.number().int().positive().nullable(),
        headSha: z.string().trim().min(1).nullable(),
    }).strict()).max(500),
}).strict();

export const GitLabProjectActivityOutputSchema = z.object({
    activity: z.array(z.object({
        id: z.number().int().positive(),
        action: z.string().trim().min(1),
        targetType: z.literal('note'),
        targetTitle: z.string(),
        author: z.string().trim().min(1),
        createdAt: z.string().datetime({offset: true}),
    }).strict()).max(500),
}).strict();

export const GitLabProjectNotesOutputSchema = z.object({
    notes: z.array(z.object({
        id: z.number().int().positive(),
        author: z.string().trim().min(1),
        body: z.string().trim().min(1),
        createdAt: z.string().datetime({offset: true}),
        noteableType: z.enum([
            'Issue',
            'Commit',
            'MergeRequest',
            'Snippet',
            'Epic',
        ]),
        noteableIid: z.number().int().positive().nullable(),
    }).strict()).max(500),
}).strict();

export const PullRequestReadInputSchema = z.object({
    repository: RepositorySchema,
    changeNumber: z.number().int().positive(),
}).strict();

export const PullRequestDiffOutputSchema = z.object({
    headSha: CommitShaSchema.nullable(),
    baseSha: CommitShaSchema.nullable(),
    complete: z.boolean().describe('True only when exact provider file count, complete patches and stable before/after revisions prove the diff is complete.'),
    files: z.array(z.object({
        filename: z.string().trim().min(1).max(1024),
        status: z.enum(['added', 'removed', 'renamed', 'modified']),
        additions: z.number().int().nonnegative(),
        deletions: z.number().int().nonnegative(),
        patch: z.string().max(1_000_000).nullable(),
    }).strict()).max(5000),
}).strict();

export function countDiffLines(
    patch: string | null,
): {additions: number; deletions: number} {
    if (patch === null) return {additions: 0, deletions: 0};
    let additions = 0;
    let deletions = 0;
    let inHunk = false;
    for (const line of patch.split('\n')) {
        if (line.startsWith('diff --git ')) inHunk = false;
        if (line.startsWith('@@ ')) { inHunk = true; continue; }
        if (!inHunk) continue;
        if (line.startsWith('+')) additions += 1;
        if (line.startsWith('-')) deletions += 1;
    }
    return {additions, deletions};
}

export const GitLabSearchRepositoriesInputSchema = z.object({
    query: z.string().trim().min(1).max(512).optional()
        .describe('Repository name or namespace search. Omit to list all accessible repositories.'),
    page: z.number().int().min(1).optional()
        .describe('One-based page. Defaults to 1.'),
    perPage: z.number().int().min(1).max(100).optional()
        .describe('Repositories per page. Defaults to 20.'),
    orderBy: z.enum([
        'id',
        'name',
        'path',
        'created_at',
        'updated_at',
        'last_activity_at',
        'similarity',
    ]).optional().describe('Repository ordering field.'),
    sort: z.enum(['asc', 'desc']).optional().describe('Sort direction.'),
});

export const GitLabSearchPullRequestsInputSchema = SearchPullRequestsInputSchema;

export const GitLabListBranchesInputSchema = ListBranchesInputSchema.extend({
    regex: z.string().optional(),
    orderBy: z.enum(['name', 'updated_at']).optional(),
    direction: z.enum(['asc', 'desc']).optional(),
    page: z.number().int().min(1).optional(),
}).strict();

export const GitLabListCommitsInputSchema = z.object({
    repository: RepositorySchema.describe(
        'GitLab repository path or URL whose commits should be listed.',
    ),
    ref: z.string().trim().min(1).optional().describe(
        'Branch, tag, SHA, or revision range. Omit to use the default branch.',
    ),
    since: z.string().trim().min(1).datetime({offset: true}).optional().describe(
        'Inclusive ISO 8601 lower timestamp bound for committed history.',
    ),
    until: z.string().trim().min(1).datetime({offset: true}).optional().describe(
        'Inclusive ISO 8601 upper timestamp bound for committed history.',
    ),
    filePath: z.string().trim().min(1).optional().describe(
        'File path relative to the repository root. This is not a repository or service name.',
    ),
    author: z.string().trim().min(1).optional().describe(
        'Commit author search text.',
    ),
    all: z.boolean().optional().describe(
        'Return commits from every ref. When true, GitLab ignores ref.',
    ),
    withStats: z.boolean().optional().describe(
        'Ask GitLab to calculate statistics for each selected commit.',
    ),
    firstParent: z.boolean().optional().describe(
        'Follow only the first parent when traversing merge commits.',
    ),
    order: z.enum(['default', 'topo']).optional().describe(
        'Commit traversal order. Omit for GitLab reverse-chronological default order.',
    ),
    trailers: z.boolean().optional().describe(
        'Ask GitLab to parse trailers for each selected commit.',
    ),
    page: z.number().int().min(1).optional().describe(
        'One-based result page.',
    ),
    perPage: z.number().int().min(1).max(100).optional().describe(
        'Number of commits per page, from 1 to 100. Defaults to 20.',
    ),
}).strict();

export const GitLabListPipelinesInputSchema = z.object({
    repository: RepositorySchema,
    ref: z.string().trim().min(1).optional(),
    status: z.enum([
        'running',
        'pending',
        'success',
        'failed',
        'canceled',
        'skipped',
        'manual',
        'created',
        'waiting_for_resource',
        'preparing',
        'scheduled',
    ]).optional(),
    scope: z.enum([
        'running',
        'pending',
        'finished',
        'branches',
        'tags',
    ]).optional(),
    source: z.string().optional(),
    sha: z.string().optional(),
    name: z.string().optional(),
    username: z.string().optional(),
    updatedAfter: z.string().optional(),
    updatedBefore: z.string().optional(),
    createdAfter: z.string().optional(),
    createdBefore: z.string().optional(),
    orderBy: z.enum([
        'id',
        'status',
        'ref',
        'updated_at',
        'user_id',
    ]).optional(),
    direction: z.enum(['asc', 'desc']).optional(),
    yamlErrors: z.boolean().optional(),
    page: z.number().int().min(1).optional(),
    perPage: z.number().int().min(1).max(100).optional(),
}).strict();

export const GitLabSearchUsersInputSchema = z.object({
    query: z.string().optional(),
    username: z.string().optional(),
    active: z.boolean().optional(),
    blocked: z.boolean().optional(),
    external: z.boolean().optional(),
    excludeExternal: z.boolean().optional(),
    withoutProjectBots: z.boolean().optional(),
    page: z.number().int().min(1).optional(),
    perPage: z.number().int().min(1).max(100).optional(),
}).strict().refine(
    (value) => value.query !== undefined || value.username !== undefined,
    'Provide at least query or username.',
);

export const GitLabPullRequestRefSchema = z.object({
    repository: RepositorySchema,
    pullRequestNumber: z.number().int().positive(),
}).strict();

export const GitLabWaitChecksInputSchema = GitLabPullRequestRefSchema.extend({
    expectedHeadSha: CommitShaSchema,
    waitMs: z.number().int().min(0).max(30_000).default(30_000),
    startedAt: z.iso.datetime({offset: true}).optional(),
    requireMergeable: z.boolean().default(false),
}).strict();


export const GitLabPullRequestUpsertInputSchema = z.object({
    expectedHeadSha: CommitShaSchema.optional()
        .describe("Refuse updating a missing merge request or a head that differs from the reviewed revision."),
    issueKey: z.string().trim().min(1).optional(),
    repository: RepositorySchema,
    title: z.string().trim().min(1),
    description: z.string().trim().min(1).optional(),
    sourceBranch: z.string().trim().min(1),
    targetBranch: z.string().trim().min(1),
    draft: z.boolean().optional(),
    squash: z.boolean().optional(),
    removeSourceBranch: z.boolean().optional(),
    labels: z.array(z.string().trim().min(1)).optional(),
}).strict();

export const GitLabMergePullRequestInputSchema =
    GitLabPullRequestRefSchema.extend({
        method: z.enum(['merge', 'squash', 'rebase']).optional(),
        commitTitle: z.string().trim().min(1).optional(),
        expectedHeadSha: CommitShaSchema.optional(),
    }).strict();

export const GitLabResolveThreadInputSchema = GitLabPullRequestRefSchema.extend({
    expectedHeadSha: CommitShaSchema.optional(),
    threads: z.array(z.object({
        discussionId: z.string().trim().min(1).max(512),
        resolved: z.boolean().default(true),
    }).strict()).min(1).max(20),
}).strict();

export const GitLabReplyDiscussionsInputSchema = GitLabPullRequestRefSchema.extend({
    expectedHeadSha: CommitShaSchema.optional(),
    replies: z.array(z.object({
        discussionId: z.string().trim().min(1).max(512),
        body: z.string().trim().min(1).max(8000),
    }).strict()).min(1).max(20),
}).strict();

export const GitLabReviewCommentSchema = z.object({
    body: z.string().trim().min(1),
    path: z.string().trim().min(1).optional(),
    line: z.number().int().positive().optional(),
    severity: z.string().trim().min(1).optional(),
    category: z.string().trim().min(1).optional(),
    findingIdentity: z.string().regex(/^sha256:[0-9a-f]{64}$/u).optional()
        .describe('Stable memory finding identity for matching later discussion resolution to remembered findings; excludes line and description.'),
}).strict().superRefine((value, context) => {
    if ((value.path === undefined) !== (value.line === undefined)) {
        context.addIssue({
            code: 'custom',
            message: 'Inline comments require both path and line.',
        });
    }
});

export const GitLabPostReviewCommentsInputSchema = z.object({
    repository: RepositorySchema,
    pullRequestNumber: z.number().int().positive(),
    expectedHeadSha: CommitShaSchema.optional(),
    summary: z.string().trim().min(1).optional(),
    comments: z.array(GitLabReviewCommentSchema).max(200).default([]),
}).strict().refine(
    (value) => value.summary !== undefined || value.comments.length > 0,
    'Provide a summary or at least one review comment.',
);

export const GitLabPostCommentInputSchema =
    GitLabPullRequestRefSchema.extend({
        body: z.string().trim().min(1),
        path: z.string().trim().min(1).optional(),
        line: z.number().int().positive().optional(),
    }).strict().superRefine((value, context) => {
        if ((value.path === undefined) !== (value.line === undefined)) {
            context.addIssue({
                code: 'custom',
                message: 'Inline comments require both path and line.',
            });
        }
    });

export const GitLabEditPullRequestInputSchema =
    GitLabPullRequestRefSchema.extend({
        title: z.string().trim().min(1).optional(),
        description: z.string().optional(),
        targetBranch: z.string().trim().min(1).optional(),
        labels: z.array(z.string().trim().min(1)).optional(),
        draft: z.boolean().optional(),
    }).strict();

export const GitLabCreateBranchInputSchema = z.object({
    repository: RepositorySchema,
    branch: z.string().trim().min(1),
    ref: z.string().trim().min(1),
}).strict();

export const GitLabDeleteBranchInputSchema = z.object({
    repository: RepositorySchema,
    branch: z.string().trim().min(1),
}).strict();

export const GitLabCreateTagInputSchema = z.object({
    repository: RepositorySchema,
    tagName: z.string().trim().min(1),
    ref: z.string().trim().min(1),
    message: z.string().trim().min(1).optional(),
}).strict();

export const GitLabTriggerPipelineInputSchema = z.object({
    repository: RepositorySchema,
    ref: z.string().trim().min(1),
    variables: z.record(z.string(), z.string()).optional(),
}).strict();

export const GitLabPipelineRefSchema = z.object({
    repository: RepositorySchema,
    pipelineId: z.number().int().positive(),
}).strict();

export const GitLabJobRefSchema = z.object({
    repository: RepositorySchema,
    jobId: z.number().int().positive(),
}).strict();

export const GitLabUpsertPullRequestOutputSchema = z.object({
    ok: z.literal(true),
    action: z.enum(['created', 'updated']),
    pullRequestNumber: z.number().int().positive(),
    webUrl: z.string().trim().min(1).max(4_096),
}).strict();

export const GitLabMergePullRequestOutputSchema = z.object({
    ok: z.literal(true),
    action: z.literal('merged'),
    pullRequestNumber: z.number().int().positive(),
    headSha: CommitShaSchema,
    mergeCommitSha: CommitShaSchema.nullable(),
    squashCommitSha: CommitShaSchema.nullable(),
    mergedAt: z.string().trim().min(1).max(128).nullable(),
    webUrl: z.string().trim().min(1).max(4096),
}).strict();

export const GitLabReviewMutationOutputSchema = z.object({
    status: z.enum(['applied', 'already_applied']),
    reasonCode: z.string().trim().min(1).max(128),
    provider: z.literal('gitlab'),
    repository: RepositorySchema,
    changeNumber: z.number().int().positive(),
    headSha: CommitShaSchema,
}).strict();

export const GitLabResolveThreadOutputSchema = GitLabReviewMutationOutputSchema;

export const GitLabMutationOkOutputSchema = z.object({
    ok: z.literal(true),
}).strict();

export const GitLabPostReviewCommentsOutputSchema = GitLabReviewMutationOutputSchema;

export const GitLabEditPullRequestOutputSchema = z.object({
    ok: z.literal(true),
    number: z.number().int().positive(),
    webUrl: z.string(),
    title: z.string(),
}).strict();

export const GitLabMutationMessageOutputSchema = z.object({
    ok: z.literal(true),
    message: z.string().min(1),
}).strict();

export const GitLabApproveMergeRequestInputSchema = z.discriminatedUnion('mode', [
    GitLabPullRequestRefSchema.extend({
        mode: z.literal('direct'),
    }).strict(),
    GitLabPullRequestRefSchema.extend({
        mode: z.literal('reviewed'),
        expectedHeadSha: CommitShaSchema,
    }).strict(),
]);

export const GitLabPipelineMutationOutputSchema = z.object({
    ok: z.literal(true),
    pipelineId: z.number().int().positive(),
    status: z.string().trim().min(1).max(128),
    ref: z.string().trim().min(1).max(512),
    headSha: CommitShaSchema,
    webUrl: z.string().trim().min(1).max(4096),
}).strict();

export const GitLabPlayJobOutputSchema = z.object({
    ok: z.literal(true),
    jobId: z.number().int().positive(),
    name: z.string().trim().min(1).max(512),
    stage: z.string().trim().min(1).max(512),
    status: z.string().trim().min(1).max(128),
    ref: z.string().trim().min(1).max(512),
    commitSha: CommitShaSchema,
    webUrl: z.string().trim().min(1).max(4096),
}).strict();

export const GitLabRepositorySearchOutputSchema = z.object({
    items: z.array(RepositoryInfoOutputSchema.extend({
        defaultBranch: RepositoryInfoOutputSchema.shape.defaultBranch.nullable(),
    })).max(100),
    page: z.number().int().positive(),
    perPage: z.number().int().min(1).max(100),
    hasNextPage: z.boolean(),
    totalCount: z.null(),
    totalPages: z.null(),
}).strict();

export const GitLabPullRequestCommentSchema = z.object({
    id: z.union([z.number(), z.string()]),
    discussionId: z.string().trim().min(1).max(512),
    author: z.string().trim().min(1).max(512).nullable(),
    body: z.string().max(100_000),
    createdAt: z.string().trim().min(1).max(128).nullable(),
    path: z.string().trim().min(1).max(1024).nullable(),
    line: z.number().int().positive().nullable(),
    resolved: z.boolean().nullable(),
    resolvable: z.boolean().nullable(),
}).strict();

export const GitLabPullRequestCommentsOutputSchema = z.object({
    comments: z.array(GitLabPullRequestCommentSchema).max(10_000),
}).strict();

export const GitLabCommitOutputSchema = z.object({
    id: CommitShaSchema,
    shortId: z.string().trim().min(1).max(64).nullable(),
    title: z.string().max(1000),
    message: z.string().max(100_000),
    authorName: z.string().trim().min(1).max(512).nullable(),
    authoredAt: z.string().trim().min(1).max(128).nullable(),
    committedAt: z.string().trim().min(1).max(128).nullable(),
    webUrl: z.string().trim().min(1).max(4096).nullable(),
}).strict();

export const GitLabListCommitsOutputSchema = z.object({
    commits: z.array(GitLabCommitOutputSchema).max(100),
}).strict();

export const GitLabPipelineOutputSchema = z.object({
    id: z.number().int().positive(),
    status: z.string().trim().min(1).max(128),
    ref: z.string().trim().min(1).max(512).nullable(),
    headSha: CommitShaSchema.nullable(),
    webUrl: z.string().trim().min(1).max(4096).nullable(),
    updatedAt: z.string().trim().min(1).max(128).nullable(),
}).strict();

export const GitLabListPipelinesOutputSchema = z.object({
    pipelines: z.array(GitLabPipelineOutputSchema).max(100),
}).strict();

export const GitLabJobOutputSchema = z.object({
    id: z.number().int().positive(),
    name: z.string().trim().min(1).max(512),
    stage: z.string().trim().min(1).max(512).nullable(),
    status: z.string().trim().min(1).max(128),
    ref: z.string().trim().min(1).max(512).nullable(),
    commitSha: CommitShaSchema.nullable(),
    webUrl: z.string().trim().min(1).max(4096).nullable(),
}).strict();

export const GitLabPipelineDetailsOutputSchema = GitLabPipelineOutputSchema
    .extend({jobs: z.array(GitLabJobOutputSchema).max(1000)})
    .strict();

export const GitLabJobLogOutputSchema = z.object({
    log: z.string().max(60_000),
}).strict();

export const GitLabUserOutputSchema = z.object({
    id: z.string().trim().min(1).max(128),
    username: z.string().trim().min(1).max(512),
    name: z.string().trim().min(1).max(1000).nullable(),
    state: z.string().trim().min(1).max(128).nullable(),
    webUrl: z.string().trim().min(1).max(4096).nullable(),
}).strict();

export const GitLabMembersOutputSchema = z.object({
    members: z.array(GitLabUserOutputSchema.extend({
        accessLevel: z.number().int().nonnegative().nullable(),
    }).strict()).max(100),
}).strict();

export const GitLabLabelsOutputSchema = z.object({
    labels: z.array(z.object({
        id: z.string().trim().min(1).max(128).nullable(),
        name: z.string().trim().min(1).max(512),
        description: z.string().max(100_000).nullable(),
        color: z.string().trim().min(1).max(128).nullable(),
    }).strict()).max(100),
}).strict();

export const GitLabEnvironmentsOutputSchema = z.object({
    environments: z.array(z.object({
        id: z.string().trim().min(1).max(128),
        name: z.string().trim().min(1).max(512),
        state: z.string().trim().min(1).max(128).nullable(),
        externalUrl: z.string().trim().min(1).max(4096).nullable(),
    }).strict()).max(100),
}).strict();

export const GitLabReleasesOutputSchema = z.object({
    releases: z.array(z.object({
        tagName: z.string().trim().min(1).max(512),
        name: z.string().trim().min(1).max(1000).nullable(),
        description: z.string().max(100_000).nullable(),
        releasedAt: z.string().trim().min(1).max(128).nullable(),
    }).strict()).max(50),
}).strict();

export const GitLabListTagsInputSchema = z.object({
    repository: RepositorySchema.describe(
        'GitLab repository path or URL whose tags should be listed.',
    ),
    search: z.string().max(512).optional().describe(
        'Substring the tag name must contain. Omit to list every tag.',
    ),
    orderBy: z.enum(['name', 'updated', 'version']).optional().describe(
        'Field the tags are ordered by. Defaults to the last update time.',
    ),
    sort: z.enum(['asc', 'desc']).optional().describe(
        'Ordering direction. Defaults to descending.',
    ),
    perPage: z.number().int().min(1).max(100).optional().describe(
        'Maximum tags to return. Defaults to 50.',
    ),
}).strict();

export const GitLabTagSchema = z.object({
    name: z.string().trim().min(1).max(512).describe(
        'Exact tag name, usable as a ref in other SCM tools.',
    ),
    commitSha: CommitShaSchema.nullable().describe(
        'Commit sha the tag points at, or null when GitLab omitted the commit.',
    ),
    committedAt: z.string().trim().min(1).max(128).nullable().describe(
        'ISO timestamp of the tagged commit, or null when GitLab omitted it.',
    ),
    message: z.string().max(100_000).nullable().describe(
        'Annotated tag message, or null for a lightweight tag.',
    ),
    isProtected: z.boolean().describe(
        'True when the tag is protected against deletion and force update.',
    ),
    releaseDescription: z.string().max(100_000).nullable().describe(
        'Release notes attached to the tag, or null when it has no release.',
    ),
}).strict();

export const GitLabListTagsOutputSchema = z.object({
    tags: z.array(GitLabTagSchema).max(100).describe(
        'Tags matching the request, in the requested order.',
    ),
}).strict();

export const GitLabDeploymentsOutputSchema = z.object({
    deployments: z.array(z.object({
        id: z.string().trim().min(1).max(128),
        status: z.string().trim().min(1).max(128),
        ref: z.string().trim().min(1).max(512).nullable(),
        headSha: CommitShaSchema.nullable(),
        environment: z.string().trim().min(1).max(512).nullable(),
        createdAt: z.string().trim().min(1).max(128).nullable(),
        updatedAt: z.string().trim().min(1).max(128).nullable(),
    }).strict()).max(50),
}).strict();

export const GitLabFileContentOutputSchema = z.object({
    fileName: z.string().trim().min(1).max(1024),
    filePath: z.string().trim().min(1).max(4096),
    size: z.number().int().nonnegative(),
    ref: z.string().trim().min(1).max(512),
    content: z.string().max(8_000_000),
    blobId: z.string().trim().min(1).max(512).nullable(),
    commitId: z.string().trim().min(1).max(512).nullable(),
    lastCommitId: z.string().trim().min(1).max(512).nullable(),
}).strict();

export const GitLabCiLintOutputSchema = z.object({
    valid: z.boolean(),
    errors: z.array(z.string().max(8000)).max(1000),
    warnings: z.array(z.string().max(8000)).max(1000),
    mergedYaml: z.string().max(8_000_000).nullable(),
}).strict();

export const GitLabCurrentUserOutputSchema = GitLabUserOutputSchema.extend({
    commitEmail: z.email().max(512).nullable().describe('Commit email of the authenticated account, falling back to its primary email; null when GitLab does not expose it.'),
});

export const GitLabSearchUsersOutputSchema = z.object({
    users: z.array(GitLabUserOutputSchema).max(100),
}).strict();

export const GitLabRepositoryPageSchema = z.object({
    repository: RepositorySchema,
    perPage: z.number().int().min(1).max(100).optional(),
}).strict();

export const GitLabDeploymentsInputSchema = z.object({
    repository: RepositorySchema,
    environment: z.string().optional(),
    perPage: z.number().int().min(1).max(50).optional(),
}).strict();

export const GitLabFileContentInputSchema = z.object({
    repository: RepositorySchema,
    filePath: z.string().trim().min(1),
    ref: z.string().trim().min(1).optional(),
}).strict();

export const GitLabCiLintInputSchema = z.object({
    repository: RepositorySchema,
    content: z.string().trim().min(1),
}).strict();

export const EmptyInputSchema = z.object({}).strict();
