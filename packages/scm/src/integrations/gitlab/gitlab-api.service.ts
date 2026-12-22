import {setTimeout as delay} from 'node:timers/promises';
import {Injectable} from '@nestjs/common';
import {SproutWorkflowFailureError} from '@sprout/sdk';
import {z} from '@sprout/sdk/package';
import {isRecord, stableSha256} from '../../domain/review-hashing';
import {lastReviewedHeadSha} from '../../domain/review-snapshot-preparation';
import {
    GitLabApiError,
    GitLabClientFactory,
    type GitLabClient,
    checkoutSpec,
} from './client';
import {
    GetRepositoryInfoInputSchema,
    ListBranchesOutputSchema,
    PullRequestDiffOutputSchema,
    PullRequestSearchResultSchema,
    RepositoryInfoOutputSchema,
    SearchPullRequestsOutputSchema,
    countDiffLines,
    GitLabSearchRepositoriesInputSchema,
    GitLabSearchPullRequestsInputSchema,
    GitLabListBranchesInputSchema,
    GitLabListCommitsInputSchema,
    GitLabListPipelinesInputSchema,
    GitLabSearchUsersInputSchema,
    GitLabPullRequestRefSchema,
    GitLabWaitChecksInputSchema,
    GitLabPullRequestUpsertInputSchema,
    GitLabMergePullRequestInputSchema,
    GitLabResolveThreadInputSchema,
    GitLabReplyDiscussionsInputSchema,
    GitLabReviewCommentSchema,
    GitLabPostReviewCommentsInputSchema,
    GitLabPostCommentInputSchema,
    GitLabEditPullRequestInputSchema,
    GitLabCreateBranchInputSchema,
    GitLabDeleteBranchInputSchema,
    GitLabCreateTagInputSchema,
    GitLabTriggerPipelineInputSchema,
    GitLabPipelineRefSchema,
    GitLabJobRefSchema,
    GitLabUpsertPullRequestOutputSchema,
    GitLabMergePullRequestOutputSchema,
    GitLabResolveThreadOutputSchema,
    GitLabMutationOkOutputSchema,
    GitLabPostReviewCommentsOutputSchema,
    GitLabEditPullRequestOutputSchema,
    GitLabMutationMessageOutputSchema,
    GitLabPipelineMutationOutputSchema,
    GitLabPlayJobOutputSchema,
    GitLabRepositorySearchOutputSchema,
    GitLabPullRequestCommentSchema,
    GitLabPullRequestCommentsOutputSchema,
    GitLabCommitOutputSchema,
    GitLabListCommitsOutputSchema,
    GitLabPipelineOutputSchema,
    GitLabListPipelinesOutputSchema,
    GitLabJobOutputSchema,
    GitLabPipelineDetailsOutputSchema,
    GitLabJobLogOutputSchema,
    GitLabUserOutputSchema,
    GitLabMembersOutputSchema,
    GitLabLabelsOutputSchema,
    GitLabEnvironmentsOutputSchema,
    GitLabReleasesOutputSchema,
    GitLabListTagsInputSchema,
    GitLabListTagsOutputSchema,
    GitLabDeploymentsOutputSchema,
    GitLabFileContentOutputSchema,
    GitLabCiLintOutputSchema,
    GitLabCurrentUserOutputSchema,
    GitLabSearchUsersOutputSchema,
    GitLabRepositoryPageSchema,
    GitLabDeploymentsInputSchema,
    GitLabFileContentInputSchema,
    GitLabCiLintInputSchema,
    EmptyInputSchema,
    GitLabCommitDiffNotesInputSchema,
    GitLabCommitMergeRequestsOutputSchema,
    GitLabCommitNotesOutputSchema,
    GitLabCommitReadInputSchema,
    GitLabProjectActivityInputSchema,
    GitLabProjectActivityOutputSchema,
    GitLabProjectNotesInputSchema,
    GitLabProjectNotesOutputSchema,
    GitLabPullRequestApprovalStateOutputSchema,
    GitLabApproveMergeRequestInputSchema,
    GitLabReviewMutationOutputSchema,
} from './gitlab-api-contracts';
import {
    webhookNumber,
    webhookRecord,
    webhookString,
} from './webhook';
import {
    CommitShaSchema,
    InvocationContext,
    PullRequestDetailsOutputSchema,
} from '../../contracts/schemas';
import {
    GitLabCredentialSchema,
    GitLabIntegrationConfigSchema,
    GitLabBranchSchema,
    GitLabDiscussionSchema,
    GitLabMergeRequestSummarySchema,
    GitLabRepositorySearchItemSchema,
} from './schema-gitlab';

export {
    GitLabSearchRepositoriesInputSchema,
    GitLabSearchPullRequestsInputSchema,
    GitLabListBranchesInputSchema,
    GitLabListCommitsInputSchema,
    GitLabListPipelinesInputSchema,
    GitLabSearchUsersInputSchema,
    GitLabPullRequestRefSchema,
    GitLabWaitChecksInputSchema,
    GitLabPullRequestUpsertInputSchema,
    GitLabMergePullRequestInputSchema,
    GitLabResolveThreadInputSchema,
    GitLabReplyDiscussionsInputSchema,
    GitLabReviewCommentSchema,
    GitLabPostReviewCommentsInputSchema,
    GitLabPostCommentInputSchema,
    GitLabEditPullRequestInputSchema,
    GitLabCreateBranchInputSchema,
    GitLabDeleteBranchInputSchema,
    GitLabCreateTagInputSchema,
    GitLabTriggerPipelineInputSchema,
    GitLabPipelineRefSchema,
    GitLabJobRefSchema,
    GitLabUpsertPullRequestOutputSchema,
    GitLabMergePullRequestOutputSchema,
    GitLabResolveThreadOutputSchema,
    GitLabMutationOkOutputSchema,
    GitLabPostReviewCommentsOutputSchema,
    GitLabEditPullRequestOutputSchema,
    GitLabMutationMessageOutputSchema,
    GitLabPipelineMutationOutputSchema,
    GitLabPlayJobOutputSchema,
    GitLabRepositorySearchOutputSchema,
    GitLabPullRequestCommentSchema,
    GitLabPullRequestCommentsOutputSchema,
    GitLabCommitOutputSchema,
    GitLabListCommitsOutputSchema,
    GitLabPipelineOutputSchema,
    GitLabListPipelinesOutputSchema,
    GitLabJobOutputSchema,
    GitLabPipelineDetailsOutputSchema,
    GitLabJobLogOutputSchema,
    GitLabUserOutputSchema,
    GitLabMembersOutputSchema,
    GitLabLabelsOutputSchema,
    GitLabEnvironmentsOutputSchema,
    GitLabReleasesOutputSchema,
    GitLabListTagsInputSchema,
    GitLabListTagsOutputSchema,
    GitLabDeploymentsOutputSchema,
    GitLabFileContentOutputSchema,
    GitLabCiLintOutputSchema,
    GitLabCurrentUserOutputSchema,
    GitLabSearchUsersOutputSchema,
    GitLabRepositoryPageSchema,
    GitLabDeploymentsInputSchema,
    GitLabFileContentInputSchema,
    GitLabCiLintInputSchema,
    EmptyInputSchema,
    GitLabCommitDiffNotesInputSchema,
    GitLabCommitMergeRequestsOutputSchema,
    GitLabCommitNotesOutputSchema,
    GitLabCommitReadInputSchema,
    GitLabProjectActivityInputSchema,
    GitLabProjectActivityOutputSchema,
    GitLabProjectNotesInputSchema,
    GitLabProjectNotesOutputSchema,
    GitLabApproveMergeRequestInputSchema,
    GitLabReviewMutationOutputSchema,
};

export function mutationKey(
    idempotencyKey: string | undefined,
    operationId: string,
    input: unknown,
): string {
    if (idempotencyKey === undefined) {
        throw new TypeError(
            `Mutating SCM operation "${operationId}" requires an idempotency key.`,
        );
    }
    return stableSha256({idempotencyKey, operationId, input});
}

function assertExpectedReviewHead(
    expectedHeadSha: string | undefined,
    actualHeadSha: string,
): void {
    if (expectedHeadSha === undefined || expectedHeadSha === actualHeadSha) return;
    throw mutationRefused(
        'stale_head',
        'GitLab merge request head changed before the review mutation.',
    );
}

function reviewPublicationBodies(
    headSha: string,
    input: z.infer<typeof GitLabPostReviewCommentsInputSchema>,
): Array<{
    marker: string;
    body: string;
    comment: z.infer<typeof GitLabReviewCommentSchema> | null;
}> {
    const summary = input.summary === undefined
        ? []
        : (() => {
            const marker = `<!-- sprout-review:${headSha}:`
                + `${stableSha256({headSha, summary: input.summary})} -->`;
            return [{marker, body: `${marker}\n${input.summary}`, comment: null}];
        })();
    return [
        ...summary,
        ...input.comments.map((comment) => {
            const marker = `<!-- sprout-review-finding:${headSha}:`
                + `${comment.findingIdentity ?? stableSha256({headSha, comment})} -->`;
            return {marker, body: `${marker}\n${comment.body}`, comment};
        }),
    ];
}

function reviewReplyMarker(
    headSha: string,
    reply: {readonly discussionId: string; readonly body: string},
): string {
    return `<!-- sprout-review-reply:${stableSha256({headSha, reply})} -->`;
}

function approvalUnsafeReason(
    expectedHeadSha: string,
    observation: Readonly<{
        headSha: string;
        state: string;
        merged: boolean;
        draft: boolean;
        hasConflicts: boolean;
        requiredChecksPresent: boolean;
        checksStatus: string;
        detailedMergeStatus: string;
        discussions: readonly Readonly<{resolvable: boolean; resolved: boolean}>[];
    }>,
): string | null {
    if (observation.headSha !== expectedHeadSha) return 'stale_head';
    if (observation.state !== 'opened' || observation.merged) return 'change_not_open';
    if (observation.draft) return 'draft';
    if (observation.hasConflicts) return 'conflicts';
    if (!observation.requiredChecksPresent || observation.checksStatus !== 'success') {
        return 'checks_not_successful';
    }
    if (observation.discussions.some(({resolvable, resolved}) => resolvable && !resolved)) {
        return 'unresolved_discussions';
    }
    if (['checking', 'approvals_syncing'].includes(observation.detailedMergeStatus)) {
        return 'approval_state_not_ready';
    }
    return null;
}

function mutationRefused(code: string, message: string): SproutWorkflowFailureError {
    return new SproutWorkflowFailureError(message, {
        kind: 'assertion',
        code,
        retryable: false,
        sideEffectState: 'none',
    });
}

export function normalizeGitLabProject(raw: unknown): z.infer<
    typeof GitLabRepositorySearchOutputSchema
>['items'][number] {
    const project = GitLabRepositorySearchItemSchema.parse(raw);
    return GitLabRepositorySearchOutputSchema.shape.items.element.parse({
        name: project.name,
        fullName: project.path_with_namespace,
        description: project.description,
        webUrl: project.web_url,
        defaultBranch: project.default_branch,
        language: null,
    });
}

export function gitLabPullRequestSummary(raw: unknown): z.infer<
    typeof PullRequestSearchResultSchema
> {
    const pullRequest = GitLabMergeRequestSummarySchema.parse(raw);
    const author = isRecord(pullRequest.author)
        ? pullRequest.author
        : {};
    return PullRequestSearchResultSchema.parse({
        number: pullRequest.iid,
        title: pullRequest.title,
        ...(pullRequest.description === null
            ? {}
            : {description: pullRequest.description}),
        state: pullRequest.state,
        draft: pullRequest.draft === true
            || pullRequest.work_in_progress === true,
        updatedAt: pullRequest.updated_at,
        webUrl: pullRequest.web_url,
        author: typeof author.username === 'string'
            ? author.username
            : null,
        sourceBranch: pullRequest.source_branch,
        targetBranch: pullRequest.target_branch,
    });
}

export function decodeBase64Utf8(value: string): string {
    const binary = atob(value.replace(/\s+/gu, ''));
    const bytes = Uint8Array.from(binary, (character) =>
        character.charCodeAt(0)
    );
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
}

function providerRecord(value: unknown, label: string): Record<string, unknown> {
    if (!isRecord(value)) {
        throw new TypeError(`GitLab ${label} response must be an object.`);
    }
    return value;
}

function providerRecords(
    value: unknown,
    label: string,
    max: number,
): Record<string, unknown>[] {
    if (!Array.isArray(value) || value.length > max) {
        throw new TypeError(
            `GitLab ${label} response must contain at most ${max} items.`,
        );
    }
    return value.map((item) => providerRecord(item, `${label} item`));
}

function providerString(value: unknown, label: string): string {
    const parsed = webhookString(value);
    if (parsed === null) {
        throw new TypeError(`GitLab ${label} must be a non-empty string.`);
    }
    return parsed;
}

function providerPositiveInteger(value: unknown, label: string): number {
    const parsed = webhookNumber(value);
    if (parsed === null || !Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new TypeError(`GitLab ${label} must be a positive integer.`);
    }
    return parsed;
}

function providerId(value: unknown, label: string): string {
    if (
        (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
        || (typeof value === 'string' && value.trim().length > 0)
    ) {
        return String(value);
    }
    throw new TypeError(`GitLab ${label} must be a stable identifier.`);
}

function nullableProviderString(value: unknown): string | null {
    return webhookString(value);
}

function nullableCommitSha(value: unknown): string | null {
    return CommitShaSchema.safeParse(value).data ?? null;
}

function providerStrings(
    value: unknown,
    label: string,
): string[] {
    if (!Array.isArray(value) || value.length > 1000) {
        throw new TypeError(`GitLab ${label} must be a bounded string array.`);
    }
    return value.map((item) => providerString(item, label));
}

function normalizePipelineOutput(
    value: unknown,
): z.infer<typeof GitLabPipelineOutputSchema> {
    const pipeline = providerRecord(value, 'pipeline');
    return GitLabPipelineOutputSchema.parse({
        id: providerPositiveInteger(pipeline.id, 'pipeline id'),
        status: providerString(pipeline.status, 'pipeline status'),
        ref: nullableProviderString(pipeline.ref),
        headSha: nullableCommitSha(pipeline.sha),
        webUrl: nullableProviderString(pipeline.web_url),
        updatedAt: nullableProviderString(pipeline.updated_at),
    });
}

function normalizeJobOutput(
    value: unknown,
): z.infer<typeof GitLabJobOutputSchema> {
    const job = providerRecord(value, 'job');
    const commit = isRecord(job.commit) ? job.commit : {};
    return GitLabJobOutputSchema.parse({
        id: providerPositiveInteger(job.id, 'job id'),
        name: providerString(job.name, 'job name'),
        stage: nullableProviderString(job.stage),
        status: providerString(job.status, 'job status'),
        ref: nullableProviderString(job.ref),
        commitSha: nullableCommitSha(commit.id),
        webUrl: nullableProviderString(job.web_url),
    });
}

function normalizeUserOutput(
    value: unknown,
): z.infer<typeof GitLabUserOutputSchema> {
    const user = providerRecord(value, 'user');
    return GitLabUserOutputSchema.parse({
        id: providerId(user.id, 'user id'),
        username: providerString(user.username, 'username'),
        name: nullableProviderString(user.name),
        state: nullableProviderString(user.state),
        webUrl: nullableProviderString(user.web_url),
    });
}

function pipelineMutationReceipt(
    value: unknown,
    expectedPipelineId?: number,
): z.infer<typeof GitLabPipelineMutationOutputSchema> {
    const pipeline = providerRecord(value, 'pipeline mutation');
    const pipelineId = providerPositiveInteger(pipeline.id, 'pipeline id');
    if (expectedPipelineId !== undefined && pipelineId !== expectedPipelineId) {
        throw new TypeError('GitLab pipeline mutation returned another pipeline.');
    }
    return GitLabPipelineMutationOutputSchema.parse({
        ok: true,
        pipelineId,
        status: providerString(pipeline.status, 'pipeline status'),
        ref: providerString(pipeline.ref, 'pipeline ref'),
        headSha: CommitShaSchema.parse(pipeline.sha),
        webUrl: providerString(pipeline.web_url, 'pipeline web URL'),
    });
}

function playJobReceipt(
    value: unknown,
    expectedJobId: number,
): z.infer<typeof GitLabPlayJobOutputSchema> {
    const job = providerRecord(value, 'play job');
    const jobId = providerPositiveInteger(job.id, 'job id');
    if (jobId !== expectedJobId) {
        throw new TypeError('GitLab play-job mutation returned another job.');
    }
    const commit = providerRecord(job.commit, 'job commit');
    return GitLabPlayJobOutputSchema.parse({
        ok: true,
        jobId,
        name: providerString(job.name, 'job name'),
        stage: providerString(job.stage, 'job stage'),
        status: providerString(job.status, 'job status'),
        ref: providerString(job.ref, 'job ref'),
        commitSha: CommitShaSchema.parse(commit.id),
        webUrl: providerString(job.web_url, 'job web URL'),
    });
}

type BoundedReadOptions = Readonly<{
    perPage?: number;
    maxPages?: number;
    responseLimit?: number;
}>;

async function collectBoundedGitLabPages<T>(
    fetchPage: (page: number, perPage: number) => Promise<unknown>,
    schema: z.ZodType<readonly T[]>,
    options: BoundedReadOptions,
    operation: string,
): Promise<T[]> {
    const perPage = options.perPage ?? 50;
    const maxPages = options.maxPages ?? 4;
    const responseLimit = options.responseLimit ?? 100;
    const results: T[] = [];
    const pageFingerprints = new Set<string>();
    for (let page = 1; page <= maxPages && results.length < responseLimit; page += 1) {
        const items = [...schema.parse(await fetchPage(page, perPage))];
        const fingerprint = JSON.stringify(items);
        if (items.length > 0 && pageFingerprints.has(fingerprint)) {
            throw new TypeError(
                `GitLab returned an unsupported paginated ${operation} response.`,
            );
        }
        pageFingerprints.add(fingerprint);
        results.push(...items.slice(0, responseLimit - results.length));
        if (items.length < perPage) break;
    }
    return results;
}

async function readGitLab<T>(
    operation: string,
    execute: () => Promise<T>,
): Promise<T> {
    try {
        return await execute();
    } catch (error) {
        throw createTypeErrorWithCause(`GitLab ${operation} failed.`, error);
    }
}

function createTypeErrorWithCause(message: string, cause: unknown): TypeError {
    const error = new TypeError(message);
    Object.defineProperty(error, 'cause', {
        value: cause,
        configurable: true,
        enumerable: false,
        writable: true,
    });
    return error;
}

function withinDateRange(
    value: string,
    after?: string,
    before?: string,
): boolean {
    const timestamp = Date.parse(value);
    return (after === undefined || timestamp >= Date.parse(after))
        && (before === undefined || timestamp <= Date.parse(before));
}

const GitLabCommitMergeRequestProviderSchema = z.object({
    iid: z.number().int().positive(),
    state: z.enum(['opened', 'closed', 'merged']),
    source_branch: z.string().trim().min(1).optional(),
    sourceBranch: z.string().trim().min(1).optional(),
    target_branch: z.string().trim().min(1).optional(),
    targetBranch: z.string().trim().min(1).optional(),
    project_id: z.number().int().positive().optional(),
    projectId: z.number().int().positive().optional(),
    target_project_id: z.number().int().positive().nullable().optional(),
    targetProjectId: z.number().int().positive().nullable().optional(),
    sha: z.string().trim().min(1),
    web_url: z.string().url().optional(),
    webUrl: z.string().url().optional(),
}).loose().transform((value, context) => {
    const sourceBranch = value.source_branch ?? value.sourceBranch;
    const targetBranch = value.target_branch ?? value.targetBranch;
    const projectId = value.project_id ?? value.projectId;
    const targetProjectId = value.target_project_id ?? value.targetProjectId ?? null;
    const webUrl = value.web_url ?? value.webUrl;
    if (
        sourceBranch === undefined
        || targetBranch === undefined
        || projectId === undefined
        || webUrl === undefined
    ) {
        context.addIssue({
            code: 'custom',
            message: 'GitLab merge request response is incomplete.',
        });
        return z.NEVER;
    }
    return {
        iid: value.iid,
        state: value.state,
        sourceBranch,
        targetBranch,
        projectId,
        targetProjectId,
        headSha: value.sha,
        webUrl,
    };
});

const GitLabCommitNoteProviderSchema = z.object({
    id: z.union([z.number().int().positive(), z.string().trim().min(1)]).nullable()
        .optional(),
    note: z.string().trim().min(1),
    author: z.object({username: z.string().trim().min(1)}).loose(),
    created_at: z.string().datetime({offset: true}).nullable().optional(),
    createdAt: z.string().datetime({offset: true}).nullable().optional(),
    path: z.string().trim().min(1).nullable().optional(),
    line: z.number().int().positive().nullable().optional(),
    system: z.boolean().optional(),
}).loose().transform((value) => ({
    id: value.id ?? null,
    discussionId: null,
    type: 'commit' as const,
    author: value.author.username,
    body: value.note,
    createdAt: value.created_at ?? value.createdAt ?? null,
    path: value.path ?? null,
    line: value.line ?? null,
    headSha: null,
    system: value.system === true,
}));

const GitLabCommitDiscussionProviderSchema = z.object({
    id: z.string().trim().min(1),
    notes: z.array(z.object({
        id: z.union([z.number().int().positive(), z.string().trim().min(1)]),
        type: z.string().optional(),
        noteable_type: z.string().optional(),
        noteableType: z.string().optional(),
        system: z.boolean(),
        author: z.object({username: z.string().trim().min(1)}).loose(),
        body: z.string().trim().min(1),
        created_at: z.string().datetime({offset: true}).optional(),
        createdAt: z.string().datetime({offset: true}).optional(),
        position: z.object({
            new_path: z.string().trim().min(1).optional(),
            newPath: z.string().trim().min(1).optional(),
            old_path: z.string().trim().min(1).optional(),
            oldPath: z.string().trim().min(1).optional(),
            new_line: z.number().int().positive().nullable().optional(),
            newLine: z.number().int().positive().nullable().optional(),
            old_line: z.number().int().positive().nullable().optional(),
            oldLine: z.number().int().positive().nullable().optional(),
            head_sha: z.string().trim().min(1).optional(),
            headSha: z.string().trim().min(1).optional(),
        }).loose().nullable().optional(),
    }).loose()).max(100),
}).loose();

const GitLabProjectActivityProviderSchema = z.object({
    id: z.number().int().positive(),
    project_id: z.number().int().positive().optional(),
    projectId: z.number().int().positive().optional(),
    action_name: z.string().trim().min(1).optional(),
    actionName: z.string().trim().min(1).optional(),
    target_type: z.string().optional(),
    targetType: z.string().optional(),
    target_title: z.string().optional(),
    targetTitle: z.string().optional(),
    author_username: z.string().trim().min(1).optional(),
    authorUsername: z.string().trim().min(1).optional(),
    author: z.object({username: z.string().trim().min(1)}).loose().optional(),
    created_at: z.string().datetime({offset: true}).optional(),
    createdAt: z.string().datetime({offset: true}).optional(),
    system: z.boolean().optional(),
}).loose().transform((value, context) => {
    const projectId = value.project_id ?? value.projectId;
    const action = value.action_name ?? value.actionName;
    const targetType = (value.target_type ?? value.targetType)?.toLowerCase();
    const targetTitle = value.target_title ?? value.targetTitle;
    const author = value.author_username ?? value.authorUsername
        ?? value.author?.username;
    const createdAt = value.created_at ?? value.createdAt;
    if (
        projectId === undefined
        || action === undefined
        || targetType !== 'note'
        || targetTitle === undefined
        || author === undefined
        || createdAt === undefined
    ) {
        context.addIssue({code: 'custom', message: 'GitLab activity response is incomplete.'});
        return z.NEVER;
    }
    return {
        id: value.id,
        projectId,
        action,
        targetType: 'note' as const,
        targetTitle,
        author,
        createdAt,
        system: value.system === true,
    };
});

const GitLabProjectNoteProviderSchema = z.object({
    id: z.number().int().positive(),
    project_id: z.number().int().positive().optional(),
    projectId: z.number().int().positive().optional(),
    author: z.object({username: z.string().trim().min(1)}).loose(),
    body: z.string().trim().min(1),
    created_at: z.string().datetime({offset: true}).optional(),
    createdAt: z.string().datetime({offset: true}).optional(),
    noteable_type: z.enum(['Issue', 'Commit', 'MergeRequest', 'Snippet', 'Epic'])
        .optional(),
    noteableType: z.enum(['Issue', 'Commit', 'MergeRequest', 'Snippet', 'Epic'])
        .optional(),
    noteable_iid: z.number().int().positive().nullable().optional(),
    noteableIid: z.number().int().positive().nullable().optional(),
    system: z.boolean(),
}).loose().transform((value, context) => {
    const projectId = value.project_id ?? value.projectId;
    const createdAt = value.created_at ?? value.createdAt;
    const noteableType = value.noteable_type ?? value.noteableType;
    if (projectId === undefined || createdAt === undefined || noteableType === undefined) {
        context.addIssue({code: 'custom', message: 'GitLab note response is incomplete.'});
        return z.NEVER;
    }
    return {
        id: value.id,
        projectId,
        author: value.author.username,
        body: value.body,
        createdAt,
        noteableType,
        noteableIid: value.noteable_iid ?? value.noteableIid ?? null,
        system: value.system,
    };
});

@Injectable()
export class GitLabApiService {
    constructor(private readonly clients: GitLabClientFactory) {}

    create(
        config: z.infer<typeof GitLabIntegrationConfigSchema>,
        credential: z.infer<typeof GitLabCredentialSchema>,
        host: InvocationContext['host'],
        signal: AbortSignal,
    ): GitLabClient {
        return this.clients.create(config, credential, host, signal);
    }

    forInvocation(context: InvocationContext) {
        return this.clients.forInvocation(context);
    }

    async searchRepositories(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabSearchRepositoriesInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const page = input.page ?? 1;
        const perPage = input.perPage ?? 20;
        const raw = await client.searchRepositories({
            pagination: 'offset',
            page,
            perPage,
            maxPages: 1,
            ...(input.query === undefined ? {} : {search: input.query}),
            ...(input.orderBy === undefined ? {} : {orderBy: input.orderBy}),
            ...(input.sort === undefined ? {} : {sort: input.sort}),
        });
        const projects = z.array(GitLabRepositorySearchItemSchema).max(100)
            .parse(raw);
        return GitLabRepositorySearchOutputSchema.parse({
            items: projects.map(normalizeGitLabProject),
            page,
            perPage,
            hasNextPage: projects.length === perPage,
            totalCount: null,
            totalPages: null,
        });
    }

    async getRepositoryInfo(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GetRepositoryInfoInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const repository = await client.repository(input.repository);
        return RepositoryInfoOutputSchema.parse({
            name: repository.name,
            fullName: repository.path_with_namespace,
            description: repository.description,
            webUrl: repository.web_url,
            defaultBranch: repository.default_branch,
            language: null,
        });
    }

    async searchPullRequests(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabSearchPullRequestsInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const {
            repository,
            baseBranch,
            sourceBranch,
            perPage,
            state,
        } = input;
        const raw = await client.findMergeRequests({
                projectId: repository,
                state: state === 'open' || state === undefined
                    ? 'opened'
                    : state === 'all' ? undefined : state,
                targetBranch: baseBranch,
                sourceBranch,
                perPage: perPage ?? 20,
                maxPages: 1,
            });
        return SearchPullRequestsOutputSchema.parse({
            pullRequests: z.array(GitLabMergeRequestSummarySchema)
                .max(100)
                .parse(raw)
                .map(gitLabPullRequestSummary),
        });
    }

    async getCommitMergeRequests(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabCommitReadInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        return readGitLab('commit merge request lookup', async () => {
            const project = await client.repository(input.repository);
            const pullRequests = await collectBoundedGitLabPages(
                (page, perPage) => client.listCommitMergeRequests(
                    input.repository,
                    input.commitSha.toLowerCase(),
                    {page, perPage},
                ),
                z.array(GitLabCommitMergeRequestProviderSchema).max(100),
                input,
                'commit merge request lookup',
            );
            const exact = pullRequests.map((pullRequest) => {
                if (
                    pullRequest.projectId !== project.id
                    || (
                        pullRequest.targetProjectId !== null
                        && pullRequest.targetProjectId !== project.id
                    )
                    || !new URL(pullRequest.webUrl).pathname.includes(
                        `/${project.path_with_namespace}/-/merge_requests/${pullRequest.iid}`,
                    )
                ) {
                    throw new TypeError(
                        'GitLab returned a repository-mismatched commit merge request.',
                    );
                }
                const {projectId: _projectId, targetProjectId: _targetProjectId, ...result} =
                    pullRequest;
                return result;
            });
            exact.sort((left, right) => left.iid - right.iid);
            return GitLabCommitMergeRequestsOutputSchema.parse({
                pullRequests: exact,
            });
        });
    }

    async getCommitNotes(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabCommitReadInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        return readGitLab('commit notes', async () => {
            await client.repository(input.repository);
            const notes = await collectBoundedGitLabPages(
                (page, perPage) => client.listCommitNotes(
                    input.repository,
                    input.commitSha.toLowerCase(),
                    {page, perPage},
                ),
                z.array(GitLabCommitNoteProviderSchema).max(100),
                input,
                'commit notes',
            );
            return GitLabCommitNotesOutputSchema.parse({
                notes: notes
                    .filter((note) => !note.system)
                    .map(({system: _system, ...note}) => note),
            });
        });
    }

    async getCommitDiffNotes(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabCommitDiffNotesInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        return readGitLab('commit diff notes', async () => {
            await client.repository(input.repository);
            const discussions = await collectBoundedGitLabPages(
                (page, perPage) => client.listCommitDiscussions(
                    input.repository,
                    input.commitSha.toLowerCase(),
                    {page, perPage},
                ),
                z.array(GitLabCommitDiscussionProviderSchema).max(100),
                input,
                'commit diff notes',
            );
            const notes = discussions.flatMap((discussion) =>
                discussion.notes.flatMap((note) => {
                    if (note.type !== 'DiffNote') return [];
                    if (
                        (note.noteable_type ?? note.noteableType) !== 'Commit'
                        || (note.system && input.includeSystem !== true)
                    ) return [];
                    const position = note.position;
                    const path = position?.new_path ?? position?.newPath
                        ?? position?.old_path ?? position?.oldPath;
                    const line = position?.new_line ?? position?.newLine
                        ?? position?.old_line ?? position?.oldLine;
                    const headSha = position?.head_sha ?? position?.headSha;
                    const createdAt = note.created_at ?? note.createdAt;
                    return GitLabCommitNotesOutputSchema.shape.notes.element.parse({
                        id: note.id,
                        discussionId: discussion.id,
                        type: 'diff',
                        author: note.author.username,
                        body: note.body,
                        createdAt,
                        path,
                        line,
                        headSha,
                    });
                })
            ).slice(0, input.responseLimit ?? 100);
            return GitLabCommitNotesOutputSchema.parse({notes});
        });
    }

    async searchProjectActivity(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabProjectActivityInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        return readGitLab('project activity search', async () => {
            const project = await client.repository(input.repository);
            const author = input.currentUser === true
                ? (await client.currentUser()).username
                : input.author;
            const scanLimit = Math.min(
                (input.maxPages ?? 4) * (input.perPage ?? 50),
                500,
            );
            const activity = await collectBoundedGitLabPages(
                (page, perPage) => client.listProjectActivity(
                    input.repository,
                    {
                        targetType: 'note',
                        after: input.createdAfter,
                        before: input.createdBefore,
                        sort: 'desc',
                        page,
                        perPage,
                    },
                ),
                z.array(GitLabProjectActivityProviderSchema).max(100),
                {...input, responseLimit: scanLimit},
                'project activity search',
            );
            return GitLabProjectActivityOutputSchema.parse({
                activity: activity
                    .filter((item) => item.projectId === project.id)
                    .filter((item) => input.includeSystem === true || !item.system)
                    .filter((item) => author === undefined || item.author === author)
                    .filter((item) => withinDateRange(
                        item.createdAt,
                        input.createdAfter,
                        input.createdBefore,
                    ))
                    .slice(0, input.responseLimit ?? 100)
                    .map(({projectId: _projectId, system: _system, ...item}) => item),
            });
        });
    }

    async searchProjectNotes(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabProjectNotesInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        return readGitLab('project notes search', async () => {
            const project = await client.repository(input.repository);
            const author = input.currentUser === true
                ? (await client.currentUser()).username
                : input.author;
            const scanLimit = Math.min(
                (input.maxPages ?? 4) * (input.perPage ?? 50),
                500,
            );
            const notes = await collectBoundedGitLabPages(
                (page, perPage) => client.searchProjectNotes(
                    input.repository,
                    input.query,
                    {orderBy: 'created_at', page, perPage},
                ),
                z.array(GitLabProjectNoteProviderSchema).max(100),
                {...input, responseLimit: scanLimit},
                'project notes search',
            );
            return GitLabProjectNotesOutputSchema.parse({
                notes: notes
                    .filter((note) => note.projectId === project.id)
                    .filter((note) => input.includeSystem === true || !note.system)
                    .filter((note) => author === undefined || note.author === author)
                    .filter((note) => withinDateRange(
                        note.createdAt,
                        input.createdAfter,
                        input.createdBefore,
                    ))
                    .slice(0, input.responseLimit ?? 100)
                    .map(({projectId: _projectId, system: _system, ...note}) => note),
            });
        });
    }

    async waitForPullRequestChecks(rawInput: unknown, context: InvocationContext): Promise<unknown> {
        const {expectedHeadSha, waitMs, startedAt, requireMergeable, ...ref} = GitLabWaitChecksInputSchema.parse(rawInput);
        const totalDeadline = startedAt === undefined ? Date.now() + 1_800_000 : Date.parse(startedAt) + 1_800_000;
        const deadline = Math.min(Date.now() + waitMs, totalDeadline);
        for (;;) {
            context.signal.throwIfAborted();
            const result = PullRequestDetailsOutputSchema.parse(await this.getPullRequest(ref, context));
            const observation = result.observation;
            const mergeabilityPending = requireMergeable && ['checking', 'unchecked', 'approvals_syncing', 'ci_still_running']
                .includes(observation.detailedMergeStatus);
            if (observation.headSha !== expectedHeadSha || observation.state !== 'opened'
                || (observation.checksStatus === 'success' && !mergeabilityPending) || observation.checksStatus === 'failure'
                || Date.now() >= deadline) return {...result, waitDeadlineReached: Date.now() >= totalDeadline};
            await delay(Math.min(5_000, deadline - Date.now()), undefined, {signal: context.signal});
        }
    }

    async getPullRequest(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabPullRequestRefSchema.parse(rawInput);
        const {client, connection} = this.clients.forInvocation(context);
        const observation = await client.observe(
            input.repository,
            input.pullRequestNumber,
        );
        const target = await client.branch(input.repository, observation.targetBranch);
        const unresolved = observation.discussions.filter((discussion) =>
            discussion.resolvable && !discussion.resolved
        );
        return PullRequestDetailsOutputSchema.parse({
            observation: {
                ...observation,
                repository: input.repository,
                changeNumber: input.pullRequestNumber,
            },
            checkoutSpec: checkoutSpec(
                input.repository,
                observation,
                target.commit.id,
                client,
                connection,
            ),
            reviewState: {
                unresolvedResolvableDiscussionIds: unresolved.map(({id}) => id),
                unresolvedResolvableDiscussions: unresolved.map(({id, bodies}) => ({
                    discussionId: id,
                    bodies,
                })),
                lastReviewedHeadSha: lastReviewedHeadSha(observation),
            },
        });
    }

    async getPullRequestApprovalState(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabPullRequestRefSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const approval = await client.approvalState(
            input.repository,
            input.pullRequestNumber,
        );
        return GitLabPullRequestApprovalStateOutputSchema.parse({
            repository: input.repository,
            pullRequestNumber: input.pullRequestNumber,
            approved: approval.approvalsLeft === null
                ? null
                : approval.approvalsLeft === 0,
            approvalsRequired: approval.approvalsRequired,
            approvalsLeft: approval.approvalsLeft,
            approvedByCurrentUser: approval.approvedByCurrentUser,
            currentUsername: approval.username,
            approvedBy: approval.approvedBy,
        });
    }

    async getPullRequestDiff(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabPullRequestRefSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const diff = await client.mergeRequestDiff(
            input.repository,
            input.pullRequestNumber,
        );
        return PullRequestDiffOutputSchema.parse({
            headSha: diff.headSha,
            baseSha: diff.baseSha,
            complete: diff.complete,
            files: diff.changes.map((change) => {
                const patch = change.diff ?? null;
                return {
                    filename: change.new_path || change.old_path,
                    status: change.new_file === true
                        ? 'added'
                        : change.deleted_file === true
                            ? 'removed'
                            : change.renamed_file === true
                                ? 'renamed'
                                : 'modified',
                    ...countDiffLines(patch),
                    patch,
                };
            }),
        });
    }

    async getPullRequestComments(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabPullRequestRefSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const raw = await client.listDiscussions(
            input.repository,
            input.pullRequestNumber,
            {perPage: 100, maxPages: 10},
        );
        const discussions = z.array(GitLabDiscussionSchema).max(1000)
            .parse(raw);
        return GitLabPullRequestCommentsOutputSchema.parse({
            comments: discussions.flatMap((discussion) =>
                discussion.notes
                    .filter((note) => note.system !== true)
                    .map((note) => ({
                        id: note.id,
                        discussionId: discussion.id,
                        author: null,
                        body: note.body,
                        createdAt: null,
                        path: null,
                        line: null,
                        resolved: note.resolved ?? null,
                        resolvable: note.resolvable ?? null,
                    }))
            ),
        });
    }

    async listBranches(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabListBranchesInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const raw = await client.listBranches(input.repository, {
                search: input.search,
                regex: input.regex,
                page: input.page,
                perPage: input.perPage ?? 20,
                maxPages: 1,
            });
        return ListBranchesOutputSchema.parse({
            branches: z.array(GitLabBranchSchema).max(100)
                .parse(raw)
                .map((branch) => ({
                    name: branch.name,
                    isDefault: branch.default === true,
                    isProtected: branch.protected === true,
                    webUrl: branch.web_url ?? null,
                    headSha: branch.commit.id,
                })),
        });
    }

    async listCommits(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabListCommitsInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const commits = providerRecords(await client.listCommits(
                input.repository,
                {
                    refName: input.ref,
                    since: input.since,
                    until: input.until,
                    path: input.filePath,
                    author: input.author,
                    all: input.all,
                    withStats: input.withStats,
                    firstParent: input.firstParent,
                    order: input.order,
                    trailers: input.trailers,
                    page: input.page,
                    perPage: input.perPage ?? 20,
                    maxPages: 1,
                },
            ), 'commits', 100);
        return GitLabListCommitsOutputSchema.parse({
            commits: commits.map((commit) => ({
                id: CommitShaSchema.parse(commit.id),
                shortId: nullableProviderString(commit.short_id),
                title: typeof commit.title === 'string' ? commit.title : '',
                message: typeof commit.message === 'string' ? commit.message : '',
                authorName: nullableProviderString(commit.author_name),
                authoredAt: nullableProviderString(commit.authored_date),
                committedAt: nullableProviderString(commit.committed_date),
                webUrl: nullableProviderString(commit.web_url),
            })),
        });
    }

    async listPipelines(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabListPipelinesInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const {repository, ...filters} = input;
        const pipelines = providerRecords(await client.listPipelines(
                repository,
                {
                    ref: filters.ref,
                    status: filters.status,
                    scope: filters.scope,
                    source: filters.source,
                    sha: filters.sha,
                    name: filters.name,
                    username: filters.username,
                    updatedAfter: filters.updatedAfter,
                    updatedBefore: filters.updatedBefore,
                    ...({
                        createdAfter: filters.createdAfter,
                        createdBefore: filters.createdBefore,
                    } as Readonly<Record<string, unknown>>),
                    orderBy: filters.orderBy as 'id' | 'status' | 'updated_at' | 'user_id' | undefined,
                    sort: filters.direction,
                    yamlErrors: filters.yamlErrors,
                    page: filters.page,
                    perPage: filters.perPage ?? 20,
                    maxPages: 1,
                },
            ), 'pipelines', 100);
        return GitLabListPipelinesOutputSchema.parse({
            pipelines: pipelines.map(normalizePipelineOutput),
        });
    }

    async getPipeline(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabPipelineRefSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const [pipeline, jobs] = await Promise.all([
            client.getPipeline(input.repository, input.pipelineId),
            client.listJobs(input.repository, {
                pipelineId: input.pipelineId,
                perPage: 100,
                maxPages: 10,
            }),
        ]);
        return GitLabPipelineDetailsOutputSchema.parse({
            ...normalizePipelineOutput(pipeline),
            jobs: providerRecords(jobs, 'pipeline jobs', 1000)
                .map(normalizeJobOutput),
        });
    }

    async getJobLog(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabJobRefSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        return GitLabJobLogOutputSchema.parse({
            log: await client.jobLog(input.repository, input.jobId),
        });
    }

    async listProjectMembers(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabRepositoryPageSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const members = providerRecords(await client.listProjectMembers(
            input.repository,
            {includeInherited: true, perPage: Math.min(input.perPage ?? 20, 100), maxPages: 1},
        ), 'members', 100);
        return GitLabMembersOutputSchema.parse({
            members: members.map((member) => ({
                ...normalizeUserOutput(member),
                accessLevel: webhookNumber(member.access_level),
            })),
        });
    }

    async listLabels(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabRepositoryPageSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const labels = providerRecords(await client.listLabels(
            input.repository,
            {perPage: Math.min(input.perPage ?? 20, 100), maxPages: 1},
        ), 'labels', 100);
        return GitLabLabelsOutputSchema.parse({
            labels: labels.map((label) => ({
                id: label.id === undefined
                    ? null
                    : providerId(label.id, 'label id'),
                name: providerString(label.name, 'label name'),
                description: typeof label.description === 'string'
                    ? label.description
                    : null,
                color: nullableProviderString(label.color),
            })),
        });
    }

    async listEnvironments(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabRepositoryPageSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const environments = providerRecords(await client.listEnvironments(
            input.repository,
            {perPage: Math.min(input.perPage ?? 20, 100), maxPages: 1},
        ), 'environments', 100);
        return GitLabEnvironmentsOutputSchema.parse({
            environments: environments.map((environment) => ({
                id: providerId(environment.id, 'environment id'),
                name: providerString(environment.name, 'environment name'),
                state: nullableProviderString(environment.state),
                externalUrl: nullableProviderString(environment.external_url),
            })),
        });
    }

    async listReleases(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabRepositoryPageSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const releases = providerRecords(await client.listReleases(
            input.repository,
            {perPage: Math.min(input.perPage ?? 20, 50), maxPages: 1},
        ), 'releases', 50);
        return GitLabReleasesOutputSchema.parse({
            releases: releases.map((release) => ({
                tagName: providerString(release.tag_name, 'release tag'),
                name: nullableProviderString(release.name),
                description: typeof release.description === 'string'
                    ? release.description
                    : null,
                releasedAt: nullableProviderString(release.released_at),
            })),
        });
    }

    async listTags(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabListTagsInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const tags = providerRecords(await client.listTags(
            input.repository,
            {
                search: input.search,
                orderBy: input.orderBy ?? 'updated',
                sort: input.sort ?? 'desc',
                perPage: Math.min(input.perPage ?? 50, 100),
                maxPages: 1,
            },
        ), 'tags', 100);
        return GitLabListTagsOutputSchema.parse({
            tags: tags.map((tag) => {
                const commit = isRecord(tag.commit) ? tag.commit : {};
                const release = isRecord(tag.release) ? tag.release : {};
                return {
                    name: providerString(tag.name, 'tag name'),
                    commitSha: nullableCommitSha(commit.id),
                    committedAt: nullableProviderString(commit.committed_date),
                    message: nullableProviderString(tag.message),
                    isProtected: tag.protected === true,
                    releaseDescription: nullableProviderString(release.description),
                };
            }),
        });
    }

    async listDeployments(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabDeploymentsInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const deployments = providerRecords(await client.listDeployments(
            input.repository,
            {environment: input.environment, perPage: input.perPage ?? 20, maxPages: 1},
        ), 'deployments', 50);
        return GitLabDeploymentsOutputSchema.parse({
            deployments: deployments.map((deployment) => {
                const environment = isRecord(deployment.environment)
                    ? deployment.environment
                    : {};
                return {
                    id: providerId(deployment.id, 'deployment id'),
                    status: providerString(
                        deployment.status,
                        'deployment status',
                    ),
                    ref: nullableProviderString(deployment.ref),
                    headSha: nullableCommitSha(deployment.sha),
                    environment: nullableProviderString(environment.name),
                    createdAt: nullableProviderString(deployment.created_at),
                    updatedAt: nullableProviderString(deployment.updated_at),
                };
            }),
        });
    }

    async getFileContent(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabFileContentInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const ref = input.ref ?? (await client.repository(input.repository)).default_branch;
        const raw = await client.getFile(
            input.repository,
            input.filePath,
            ref,
        );
        const file = z.object({
            file_name: z.string(),
            file_path: z.string(),
            size: z.number().int().nonnegative(),
            encoding: z.literal('base64'),
            content: z.string().max(8_000_000),
            ref: z.string(),
            blob_id: z.string().optional(),
            commit_id: z.string().optional(),
            last_commit_id: z.string().optional(),
        }).loose().parse(raw);
        return GitLabFileContentOutputSchema.parse({
            fileName: file.file_name,
            filePath: file.file_path,
            size: file.size,
            ref: file.ref,
            content: decodeBase64Utf8(file.content),
            blobId: file.blob_id ?? null,
            commitId: file.commit_id ?? null,
            lastCommitId: file.last_commit_id ?? null,
        });
    }

    async lintCiYaml(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabCiLintInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const response = providerRecord(await client.withIdempotencyKey(
            stableSha256({operation: 'lint_ci_yaml', input}),
            () => client.lintCi(input.repository, input.content),
        ), 'CI lint');
        if (typeof response.valid !== 'boolean') {
            throw new TypeError('GitLab CI lint response is missing valid.');
        }
        return GitLabCiLintOutputSchema.parse({
            valid: response.valid,
            errors: providerStrings(response.errors ?? [], 'CI lint errors'),
            warnings: providerStrings(
                response.warnings ?? [],
                'CI lint warnings',
            ),
            mergedYaml: nullableProviderString(response.merged_yaml),
        });
    }

    async getCurrentUser(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        EmptyInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const user = await client.currentUser();
        return GitLabCurrentUserOutputSchema.parse({
            ...normalizeUserOutput(user),
            commitEmail: user.commit_email ?? user.email ?? null,
        });
    }

    async searchUsers(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<unknown> {
        const input = GitLabSearchUsersInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const users = providerRecords(await client.searchUsers({
                search: input.query,
                username: input.username,
                active: input.active,
                blocked: input.blocked,
                external: input.external,
                excludeExternal: input.excludeExternal,
                withoutProjectBots: input.withoutProjectBots,
                page: input.page,
                perPage: input.perPage ?? 10,
                maxPages: 1,
            }), 'users', 100);
        return GitLabSearchUsersOutputSchema.parse({
            users: users.map(normalizeUserOutput),
        });
    }

    async upsertPullRequest(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabPullRequestUpsertInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const title = input.draft === true
            && !/^draft:/iu.test(input.title)
            ? `Draft: ${input.title}`
            : input.draft === false
                ? input.title.replace(/^(?:draft|wip):\s*/iu, "")
                : input.title;
        const existing = await client.searchMergeRequests(
            input.repository,
            {
                sourceBranch: input.sourceBranch,
                baseBranch: input.targetBranch,
                state: 'open',
                perPage: 1,
            },
        );
        const options = {
            title,
            description: input.description,
            removeSourceBranch: input.removeSourceBranch,
            squash: input.squash,
            labels: input.labels,
        };
        const key = mutationKey(
            idempotencyKey,
            'upsert_pull_request',
            input,
        );
        const first = existing.at(0);
        if (input.expectedHeadSha !== undefined) {
            if (first === undefined) {
                throw mutationRefused('scm.change_missing', 'The reviewed merge request no longer exists.');
            }
            const current = await client.observe(input.repository, first.iid);
            if (current.headSha !== input.expectedHeadSha) {
                throw mutationRefused('scm.stale_head', 'The merge request changed after the audit.');
            }
        }
        const response = await client.withIdempotencyKey(key, () => first === undefined
            ? client.createMergeRequest(
                input.repository,
                input.sourceBranch,
                input.targetBranch,
                title,
                options,
            )
            : client.editMergeRequest(input.repository, first.iid, options));
        const result = webhookRecord(response);
        return GitLabUpsertPullRequestOutputSchema.parse({
            ok: true,
            action: first === undefined ? 'created' : 'updated',
            pullRequestNumber: providerPositiveInteger(
                result.iid ?? first?.iid,
                'merge request number',
            ),
            webUrl: providerString(
                result.web_url ?? first?.web_url,
                'merge request web URL',
            ),
        });
    }

    async mergePullRequest(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabMergePullRequestInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const response = providerRecord(await client.withIdempotencyKey(
            mutationKey(idempotencyKey, 'merge_pull_request', input),
            () => client.mergeMergeRequest(
                input.repository,
                input.pullRequestNumber,
                {
                sha: input.expectedHeadSha,
                squash: input.method === 'squash',
                mergeCommitMessage: input.commitTitle,
                squashCommitMessage: input.method === 'squash'
                    ? input.commitTitle
                    : undefined,
                shouldRemoveSourceBranch: false,
                },
            ),
        ), 'merge request mutation');
        const pullRequestNumber = providerPositiveInteger(
            response.iid,
            'merge request number',
        );
        if (pullRequestNumber !== input.pullRequestNumber) {
            throw new TypeError(
                'GitLab merge mutation returned another merge request.',
            );
        }
        if (providerString(response.state, 'merge request state') !== 'merged') {
            throw new TypeError('GitLab merge mutation did not confirm merged state.');
        }
        const headSha = CommitShaSchema.parse(response.sha);
        if (
            input.expectedHeadSha !== undefined
            && headSha !== input.expectedHeadSha
        ) {
            throw new TypeError('GitLab merge mutation returned another head SHA.');
        }
        return GitLabMergePullRequestOutputSchema.parse({
            ok: true,
            action: 'merged',
            pullRequestNumber,
            headSha,
            mergeCommitSha: nullableCommitSha(response.merge_commit_sha),
            squashCommitSha: nullableCommitSha(response.squash_commit_sha),
            mergedAt: nullableProviderString(response.merged_at),
            webUrl: providerString(response.web_url, 'merge request web URL'),
        });
    }

    async resolvePullRequestThread(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabResolveThreadInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const observation = await client.observe(input.repository, input.pullRequestNumber);
        assertExpectedReviewHead(input.expectedHeadSha, observation.headSha);
        const discussions = new Map(observation.discussions.map((item) => [item.id, item]));
        const pending = input.threads.filter((thread) => {
            const current = discussions.get(thread.discussionId);
            if (current === undefined || !current.resolvable) {
                throw mutationRefused(
                    'discussion_not_resolvable',
                    `GitLab discussion "${thread.discussionId}" is absent or not resolvable.`,
                );
            }
            return current.resolved !== thread.resolved;
        });
        for (const thread of pending) {
            await client.withIdempotencyKey(
                mutationKey(idempotencyKey, 'resolve_pull_request_thread', thread),
                () => client.setDiscussionResolved(
                input.repository,
                input.pullRequestNumber,
                    thread.discussionId,
                    thread.resolved,
                ),
            );
        }
        return GitLabResolveThreadOutputSchema.parse({
            status: pending.length === 0 ? 'already_applied' : 'applied',
            reasonCode: pending.length === 0
                ? 'discussion_states_already_applied'
                : 'discussion_states_applied',
            provider: 'gitlab',
            repository: input.repository,
            changeNumber: input.pullRequestNumber,
            headSha: observation.headSha,
        });
    }

    async replyPullRequestDiscussion(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabReplyDiscussionsInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const observation = await client.observe(input.repository, input.pullRequestNumber);
        assertExpectedReviewHead(input.expectedHeadSha, observation.headSha);
        const discussions = new Map(observation.discussions.map((item) => [item.id, item]));
        const missing = input.replies.flatMap((reply) => {
            const discussion = discussions.get(reply.discussionId);
            if (discussion === undefined) {
                throw mutationRefused(
                    'discussion_not_found',
                    `GitLab discussion "${reply.discussionId}" was not found.`,
                );
            }
            const marker = reviewReplyMarker(observation.headSha, reply);
            return discussion.bodies.some((body) => body.includes(marker))
                ? []
                : [{...reply, marker}];
        });
        for (const reply of missing) {
            await client.replyToDiscussion(
                input.repository,
                input.pullRequestNumber,
                reply.discussionId,
                `${reply.marker}\n${reply.body}`,
                mutationKey(idempotencyKey, 'reply_pull_request_discussion', reply),
            );
        }
        return GitLabReviewMutationOutputSchema.parse({
            status: missing.length === 0 ? 'already_applied' : 'applied',
            reasonCode: missing.length === 0
                ? 'discussion_replies_already_posted'
                : 'discussion_replies_posted',
            provider: 'gitlab',
            repository: input.repository,
            changeNumber: input.pullRequestNumber,
            headSha: observation.headSha,
        });
    }

    async postPullRequestComment(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabPostCommentInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const key = mutationKey(
            idempotencyKey,
            'post_pull_request_comment',
            input,
        );
        if (input.path !== undefined && input.line !== undefined) {
            const observation = await client.observe(
                input.repository,
                input.pullRequestNumber,
            );
            const inline = await client.createDiffComment(
                input.repository,
                input.pullRequestNumber,
                {
                    body: input.body,
                    path: input.path,
                    line: input.line,
                    baseSha: observation.baseSha,
                    startSha: observation.startSha,
                    headSha: observation.headSha,
                },
                key,
            );
            if (inline) return GitLabMutationOkOutputSchema.parse({ok: true});
        }
        await client.createGeneralComment(
            input.repository,
            input.pullRequestNumber,
            input.body,
            key,
        );
        return GitLabMutationOkOutputSchema.parse({ok: true});
    }

    async postPullRequestReviewComments(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabPostReviewCommentsInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const observation = await client.observe(
            input.repository,
            input.pullRequestNumber,
        );
        assertExpectedReviewHead(input.expectedHeadSha, observation.headSha);
        const postedBodies = observation.discussions.flatMap(({bodies}) => bodies);
        const bodies = reviewPublicationBodies(observation.headSha, input);
        const missing = bodies.filter(({marker}) =>
            !postedBodies.some((body) => body.includes(marker))
        );
        let applied = 0;
        for (const [index, item] of missing.entries()) {
            try {
                const key = mutationKey(
                    idempotencyKey,
                    `post_pull_request_review_comments.${index}`,
                    item,
                );
                const inline = item.comment !== null
                    && item.comment.path !== undefined
                    && item.comment.line !== undefined
                    && await client.createDiffComment(
                        input.repository,
                        input.pullRequestNumber,
                        {
                            body: item.body,
                            path: item.comment.path,
                            line: item.comment.line,
                            baseSha: observation.baseSha,
                            startSha: observation.startSha,
                            headSha: observation.headSha,
                        },
                        key,
                    );
                if (!inline) {
                    await client.createGeneralComment(
                        input.repository,
                        input.pullRequestNumber,
                        item.body,
                        key,
                    );
                }
                applied++;
            } catch (error) {
                if (
                    applied === 0
                    && error instanceof GitLabApiError
                    && error.status >= 400
                    && error.status < 500
                ) {
                    throw new SproutWorkflowFailureError(error.message, {
                        kind: 'external_terminal',
                        code: 'gitlab_review_publication_rejected',
                        retryable: false,
                        sideEffectState: 'none',
                    });
                }
                throw error;
            }
        }
        return GitLabPostReviewCommentsOutputSchema.parse({
            status: missing.length === 0 ? 'already_applied' : 'applied',
            reasonCode: missing.length === 0
                ? 'review_already_published'
                : 'review_published',
            provider: 'gitlab',
            repository: input.repository,
            changeNumber: input.pullRequestNumber,
            headSha: observation.headSha,
        });
    }

    async editPullRequest(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabEditPullRequestInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const title = input.title === undefined
            ? undefined
            : input.draft === true && !/^draft:/iu.test(input.title)
                ? `Draft: ${input.title}`
                : input.draft === false
                    ? input.title.replace(/^draft:\s*/iu, '')
                    : input.title;
        const response = webhookRecord(await client.withIdempotencyKey(
            mutationKey(idempotencyKey, 'edit_pull_request', input),
            () => client.editMergeRequest(
                input.repository,
                input.pullRequestNumber,
                {
                title,
                description: input.description,
                targetBranch: input.targetBranch,
                labels: input.labels,
                },
            ),
        ));
        return GitLabEditPullRequestOutputSchema.parse({
            ok: true,
            number: input.pullRequestNumber,
            webUrl: webhookString(response.web_url) ?? '',
            title: webhookString(response.title) ?? title ?? '',
        });
    }

    async closePullRequest(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabPullRequestRefSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        await client.withIdempotencyKey(
            mutationKey(idempotencyKey, 'close_pull_request', input),
            () => client.editMergeRequest(
                input.repository,
                input.pullRequestNumber,
                {stateEvent: 'close'},
            ),
        );
        return GitLabMutationMessageOutputSchema.parse({
            ok: true,
            message: `MR !${input.pullRequestNumber} closed.`,
        });
    }

    async approveMergeRequest(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabApproveMergeRequestInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const observation = await client.observe(input.repository, input.pullRequestNumber);
        if (input.mode === 'reviewed') {
            const unsafeReason = approvalUnsafeReason(input.expectedHeadSha, observation);
            if (unsafeReason !== null) {
                throw mutationRefused(
                    unsafeReason,
                    `GitLab approval safety guard failed: ${unsafeReason}.`,
                );
            }
        }
        const approval = await client.approvalState(input.repository, input.pullRequestNumber);
        if (approval.approvedByCurrentUser) {
            return GitLabReviewMutationOutputSchema.parse({
                status: 'already_applied',
                reasonCode: 'change_already_approved',
                provider: 'gitlab',
                repository: input.repository,
                changeNumber: input.pullRequestNumber,
                headSha: observation.headSha,
            });
        }
        if (input.mode === 'reviewed') {
            await client.approve(
                input.repository,
                input.pullRequestNumber,
                input.expectedHeadSha,
                mutationKey(idempotencyKey, 'approve_merge_request', input),
            );
        } else {
            await client.withIdempotencyKey(
                mutationKey(idempotencyKey, 'approve_merge_request', input),
                () => client.approveMergeRequest(input.repository, input.pullRequestNumber),
            );
        }
        return GitLabReviewMutationOutputSchema.parse({
            status: 'applied',
            reasonCode: 'change_approved',
            provider: 'gitlab',
            repository: input.repository,
            changeNumber: input.pullRequestNumber,
            headSha: observation.headSha,
        });
    }

    async createBranch(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabCreateBranchInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        await client.withIdempotencyKey(
            mutationKey(idempotencyKey, 'create_branch', input),
            () => client.createBranch(input.repository, input.branch, input.ref),
        );
        return GitLabMutationMessageOutputSchema.parse({
            ok: true,
            message: `Branch "${input.branch}" created from "${input.ref}".`,
        });
    }

    async deleteBranch(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabDeleteBranchInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        await client.withIdempotencyKey(
            mutationKey(idempotencyKey, 'delete_branch', input),
            () => client.deleteBranch(input.repository, input.branch),
        );
        return GitLabMutationMessageOutputSchema.parse({
            ok: true,
            message: `Branch "${input.branch}" deleted.`,
        });
    }

    async createTag(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabCreateTagInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        await client.withIdempotencyKey(
            mutationKey(idempotencyKey, 'create_tag', input),
            () => client.createTag(
                input.repository,
                input.tagName,
                input.ref,
                {message: input.message},
            ),
        );
        return GitLabMutationMessageOutputSchema.parse({
            ok: true,
            message: `Tag "${input.tagName}" created at "${input.ref}".`,
        });
    }

    async triggerPipeline(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabTriggerPipelineInputSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        const response = await client.withIdempotencyKey(
            mutationKey(idempotencyKey, 'trigger_pipeline', input),
            () => client.createPipeline(input.repository, input.ref, {
                variables: Object.entries(input.variables ?? {}).map(
                    ([key, value]) => ({
                        key,
                        value,
                        variable_type: 'env_var' as const,
                    }),
                ),
            }),
        );
        return pipelineMutationReceipt(response);
    }

    async retryPipeline(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabPipelineRefSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        return pipelineMutationReceipt(await client.withIdempotencyKey(
                mutationKey(idempotencyKey, 'retry_pipeline', input),
                () => client.retryPipeline(input.repository, input.pipelineId),
            ), input.pipelineId);
    }

    async cancelPipeline(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabPipelineRefSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        return pipelineMutationReceipt(await client.withIdempotencyKey(
                mutationKey(idempotencyKey, 'cancel_pipeline', input),
                () => client.cancelPipeline(input.repository, input.pipelineId),
            ), input.pipelineId);
    }

    async playJob(
        rawInput: unknown,
        context: InvocationContext,
        idempotencyKey?: string,
    ): Promise<unknown> {
        const input = GitLabJobRefSchema.parse(rawInput);
        const {client} = this.clients.forInvocation(context);
        return playJobReceipt(await client.withIdempotencyKey(
                mutationKey(idempotencyKey, 'play_job', input),
                () => client.playJob(input.repository, input.jobId),
            ), input.jobId);
    }

}
