import {Injectable} from '@nestjs/common';
import {
    Tool,
    type SproutMutationToolContext,
} from '@sprout/sdk';
import {
    InvocationContext,
    PullRequestDetailsOutputSchema,
    CiWaitStateSchema,
} from '../../contracts/schemas';
import {GITLAB_DESCRIPTOR_BINDING} from './binding';
import {
    EmptyInputSchema,
    GitLabCiLintInputSchema,
    GitLabCiLintOutputSchema,
    GitLabCommitDiffNotesInputSchema,
    GitLabCommitMergeRequestsOutputSchema,
    GitLabCommitNotesOutputSchema,
    GitLabCommitReadInputSchema,
    GitLabCreateBranchInputSchema,
    GitLabCreateTagInputSchema,
    GitLabCurrentUserOutputSchema,
    GitLabDeleteBranchInputSchema,
    GitLabDeploymentsInputSchema,
    GitLabDeploymentsOutputSchema,
    GitLabEditPullRequestInputSchema,
    GitLabEditPullRequestOutputSchema,
    GitLabEnvironmentsOutputSchema,
    GitLabFileContentInputSchema,
    GitLabFileContentOutputSchema,
    GitLabJobLogOutputSchema,
    GitLabJobRefSchema,
    GitLabLabelsOutputSchema,
    GitLabListBranchesInputSchema,
    GitLabListCommitsInputSchema,
    GitLabListCommitsOutputSchema,
    GitLabListPipelinesInputSchema,
    GitLabListPipelinesOutputSchema,
    GitLabMembersOutputSchema,
    GitLabMergePullRequestInputSchema,
    GitLabMergePullRequestOutputSchema,
    GitLabMutationMessageOutputSchema,
    GitLabMutationOkOutputSchema,
    GitLabPipelineDetailsOutputSchema,
    GitLabPipelineMutationOutputSchema,
    GitLabPipelineRefSchema,
    GitLabPlayJobOutputSchema,
    GitLabPostCommentInputSchema,
    GitLabPostReviewCommentsInputSchema,
    GitLabPostReviewCommentsOutputSchema,
    GitLabProjectActivityInputSchema,
    GitLabProjectActivityOutputSchema,
    GitLabProjectNotesInputSchema,
    GitLabProjectNotesOutputSchema,
    GitLabPullRequestCommentsOutputSchema,
    GitLabPullRequestRefSchema,
    GitLabWaitChecksInputSchema,
    GitLabPullRequestUpsertInputSchema,
    GitLabReleasesOutputSchema,
    GitLabListTagsInputSchema,
    GitLabListTagsOutputSchema,
    GitLabRepositoryPageSchema,
    GitLabRepositorySearchOutputSchema,
    GitLabResolveThreadInputSchema,
    GitLabResolveThreadOutputSchema,
    GitLabReplyDiscussionsInputSchema,
    GitLabReviewMutationOutputSchema,
    GitLabApproveMergeRequestInputSchema,
    GitLabSearchPullRequestsInputSchema,
    GitLabSearchRepositoriesInputSchema,
    GitLabSearchUsersInputSchema,
    GitLabSearchUsersOutputSchema,
    GitLabTriggerPipelineInputSchema,
    GitLabUpsertPullRequestOutputSchema,
    GitLabApiService,
} from './gitlab-api.service';
import {
    GetRepositoryInfoInputSchema,
    GitLabPullRequestApprovalStateOutputSchema,
    ListBranchesOutputSchema,
    PullRequestDiffOutputSchema,
    RepositoryInfoOutputSchema,
    SearchPullRequestsOutputSchema,
} from './gitlab-api-contracts';

@Injectable()
export class GitLabToolGroup {
    constructor(private readonly api: GitLabApiService) {}

    @Tool({
        name: 'search_repositories',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Search accessible GitLab repositories by name or namespace. Omit query to list all repositories visible to the current integration user. Do not invent filters.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabSearchRepositoriesInputSchema,
        output: GitLabRepositorySearchOutputSchema,
    })
    searchRepositories(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.searchRepositories(input, context);
    }

    @Tool({
        name: 'get_repository_info',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Get GitLab repository metadata.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GetRepositoryInfoInputSchema,
        output: RepositoryInfoOutputSchema,
    })
    getRepositoryInfo(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getRepositoryInfo(input, context);
    }

    @Tool({
        name: 'search_pull_requests',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Search GitLab merge requests with filters.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabSearchPullRequestsInputSchema,
        output: SearchPullRequestsOutputSchema,
    })
    searchPullRequests(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.searchPullRequests(input, context);
    }

    @Tool({
        name: 'get_commit_merge_requests',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'List all-state merge requests associated with a commit SHA in exactly one repository, with bounded pagination and deterministic IID ordering.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabCommitReadInputSchema,
        output: GitLabCommitMergeRequestsOutputSchema,
    })
    getCommitMergeRequests(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getCommitMergeRequests(input, context);
    }

    @Tool({
        name: 'get_commit_notes',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Read typed commit notes directly by repository and commit SHA without a merge request IID.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabCommitReadInputSchema,
        output: GitLabCommitNotesOutputSchema,
    })
    getCommitNotes(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getCommitNotes(input, context);
    }

    @Tool({
        name: 'get_commit_diff_notes',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Read typed DiffNote discussions directly by repository and commit SHA without a merge request IID; system notes are excluded by default.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabCommitDiffNotesInputSchema,
        output: GitLabCommitNotesOutputSchema,
    })
    getCommitDiffNotes(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getCommitDiffNotes(input, context);
    }

    @Tool({
        name: 'search_project_activity',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Search bounded repository-scoped GitLab note activity by exact author or current caller and inclusive created-at range; system activity is excluded by default.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabProjectActivityInputSchema,
        output: GitLabProjectActivityOutputSchema,
    })
    searchProjectActivity(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.searchProjectActivity(input, context);
    }

    @Tool({
        name: 'search_project_notes',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Search bounded repository-scoped GitLab note bodies with exact author or current-caller and inclusive created-at filters; system notes are excluded by default.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabProjectNotesInputSchema,
        output: GitLabProjectNotesOutputSchema,
    })
    searchProjectNotes(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.searchProjectNotes(input, context);
    }

    @Tool({
        name: 'get_pull_request',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Get one normalized GitLab merge request, its credential-free checkout binding, unresolved review discussions, and the last reviewed head.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabPullRequestRefSchema,
        output: PullRequestDetailsOutputSchema,
    })
    getPullRequest(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getPullRequest(input, context);
    }

    @Tool({
        name: 'wait_for_pull_request_checks',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Observe CI for the expected merge-request head for at most 30 seconds. Returns early on success, failure, closure or a changed head; requireMergeable also waits for transient GitLab mergeability checks. Pending results can be retried in a bounded persisted workflow loop.',
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        input: GitLabWaitChecksInputSchema,
        output: CiWaitStateSchema,
    })
    waitForPullRequestChecks(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.waitForPullRequestChecks(input, context);
    }

    @Tool({
        name: 'get_pull_request_approval_state',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Get GitLab merge request approval counts, approvers, and whether the current integration user has approved it.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabPullRequestRefSchema,
        output: GitLabPullRequestApprovalStateOutputSchema,
    })
    getPullRequestApprovalState(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getPullRequestApprovalState(input, context);
    }

    @Tool({
        name: 'get_pull_request_diff',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Get GitLab merge request changed files and patches.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabPullRequestRefSchema,
        output: PullRequestDiffOutputSchema,
    })
    getPullRequestDiff(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getPullRequestDiff(input, context);
    }

    @Tool({
        name: 'get_pull_request_comments',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Get GitLab merge request discussions.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabPullRequestRefSchema,
        output: GitLabPullRequestCommentsOutputSchema,
    })
    getPullRequestComments(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getPullRequestComments(input, context);
    }

    @Tool({
        name: 'list_branches',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'List GitLab repository branches.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabListBranchesInputSchema,
        output: ListBranchesOutputSchema,
    })
    listBranches(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.listBranches(input, context);
    }

    @Tool({
        name: 'list_commits',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'List GitLab repository commits with optional ref, inclusive time window, '
            + 'repository-relative filePath, author, traversal, ordering, and pagination '
            + 'filters. Omit optional filters when they are not needed; filePath is not a '
            + 'project or service name.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabListCommitsInputSchema,
        output: GitLabListCommitsOutputSchema,
    })
    listCommits(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.listCommits(input, context);
    }

    @Tool({
        name: 'list_pipelines',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'List GitLab pipelines.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabListPipelinesInputSchema,
        output: GitLabListPipelinesOutputSchema,
    })
    listPipelines(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.listPipelines(input, context);
    }

    @Tool({
        name: 'get_pipeline',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Get a GitLab pipeline and its jobs.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabPipelineRefSchema,
        output: GitLabPipelineDetailsOutputSchema,
    })
    getPipeline(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getPipeline(input, context);
    }

    @Tool({
        name: 'get_job_log',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Get a bounded GitLab CI job log.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabJobRefSchema,
        output: GitLabJobLogOutputSchema,
    })
    getJobLog(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getJobLog(input, context);
    }

    @Tool({
        name: 'list_project_members',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'List GitLab members.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabRepositoryPageSchema,
        output: GitLabMembersOutputSchema,
    })
    listProjectMembers(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.listProjectMembers(input, context);
    }

    @Tool({
        name: 'list_labels',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'List GitLab labels.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabRepositoryPageSchema,
        output: GitLabLabelsOutputSchema,
    })
    listLabels(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.listLabels(input, context);
    }

    @Tool({
        name: 'list_environments',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'List GitLab environments.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabRepositoryPageSchema,
        output: GitLabEnvironmentsOutputSchema,
    })
    listEnvironments(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.listEnvironments(input, context);
    }

    @Tool({
        name: 'list_releases',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'List GitLab releases.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabRepositoryPageSchema,
        output: GitLabReleasesOutputSchema,
    })
    listReleases(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.listReleases(input, context);
    }

    @Tool({
        name: 'list_tags',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'List GitLab repository tags with optional search, ordering and page size; tag names are exact.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabListTagsInputSchema,
        output: GitLabListTagsOutputSchema,
    })
    listTags(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.listTags(input, context);
    }

    @Tool({
        name: 'list_deployments',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'List GitLab deployments.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabDeploymentsInputSchema,
        output: GitLabDeploymentsOutputSchema,
    })
    listDeployments(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.listDeployments(input, context);
    }

    @Tool({
        name: 'get_file_content',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Read a GitLab repository file without cloning.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabFileContentInputSchema,
        output: GitLabFileContentOutputSchema,
    })
    getFileContent(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getFileContent(input, context);
    }

    @Tool({
        name: 'lint_ci_yaml',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Validate GitLab CI YAML without persisting it.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabCiLintInputSchema,
        output: GitLabCiLintOutputSchema,
    })
    lintCiYaml(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.lintCiYaml(input, context);
    }

    @Tool({
        name: 'get_current_user',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Get the invocation-local authenticated GitLab user.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: EmptyInputSchema,
        output: GitLabCurrentUserOutputSchema,
    })
    getCurrentUser(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.getCurrentUser(input, context);
    }

    @Tool({
        name: 'search_users',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Search GitLab users.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabSearchUsersInputSchema,
        output: GitLabSearchUsersOutputSchema,
    })
    searchUsers(input: unknown, context: InvocationContext): Promise<unknown> {
        return this.api.searchUsers(input, context);
    }

    @Tool({
        name: 'upsert_pull_request',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Create or update a GitLab merge request.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabPullRequestUpsertInputSchema,
        output: GitLabUpsertPullRequestOutputSchema,
        approvalFloor: 'normal',
    })
    upsertPullRequest(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.upsertPullRequest(
            input,
            context,
            toolMutationKey(context, 'upsert_pull_request', input),
        );
    }

    @Tool({
        name: 'merge_pull_request',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Merge a GitLab merge request.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabMergePullRequestInputSchema,
        output: GitLabMergePullRequestOutputSchema,
        approvalFloor: 'critical',
    })
    mergePullRequest(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.mergePullRequest(
            input,
            context,
            toolMutationKey(context, 'merge_pull_request', input),
        );
    }

    @Tool({
        name: 'resolve_pull_request_thread',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Resolve or reopen up to 20 GitLab discussions, skipping states already applied and optionally fencing the request to an exact head.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabResolveThreadInputSchema,
        output: GitLabResolveThreadOutputSchema,
        approvalFloor: 'normal',
    })
    resolvePullRequestThread(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.resolvePullRequestThread(
            input,
            context,
            toolMutationKey(context, 'resolve_pull_request_thread', input),
        );
    }

    @Tool({
        name: 'reply_pull_request_discussion',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Reply to up to 20 GitLab discussions with deterministic duplicate suppression and an optional exact-head fence.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabReplyDiscussionsInputSchema,
        output: GitLabReviewMutationOutputSchema,
        approvalFloor: 'normal',
    })
    replyPullRequestDiscussion(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.replyPullRequestDiscussion(
            input,
            context,
            toolMutationKey(context, 'reply_pull_request_discussion', input),
        );
    }

    @Tool({
        name: 'post_pull_request_comment',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Post a GitLab merge request comment.',
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent', 'workflow'],
        input: GitLabPostCommentInputSchema,
        output: GitLabMutationOkOutputSchema,
        approvalFloor: 'normal',
    })
    postPullRequestComment(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.postPullRequestComment(
            input,
            context,
            toolMutationKey(context, 'post_pull_request_comment', input),
        );
    }

    @Tool({
        name: 'post_pull_request_review_comments',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Post a GitLab review summary and up to 200 comments with deterministic duplicate suppression and an optional exact-head fence.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabPostReviewCommentsInputSchema,
        output: GitLabPostReviewCommentsOutputSchema,
        approvalFloor: 'normal',
    })
    postPullRequestReviewComments(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.postPullRequestReviewComments(
            input,
            context,
            toolMutationKey(context, 'post_pull_request_review_comments', input),
        );
    }

    @Tool({
        name: 'edit_pull_request',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Edit a GitLab merge request.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabEditPullRequestInputSchema,
        output: GitLabEditPullRequestOutputSchema,
        approvalFloor: 'normal',
    })
    editPullRequest(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.editPullRequest(
            input,
            context,
            toolMutationKey(context, 'edit_pull_request', input),
        );
    }

    @Tool({
        name: 'close_pull_request',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Close a GitLab merge request.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabPullRequestRefSchema,
        output: GitLabMutationMessageOutputSchema,
        approvalFloor: 'critical',
    })
    closePullRequest(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.closePullRequest(
            input,
            context,
            toolMutationKey(context, 'close_pull_request', input),
        );
    }

    @Tool({
        name: 'approve_merge_request',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Approve a GitLab merge request directly or in reviewed mode, which rechecks the head, open/draft/conflict/check/discussion safety conditions.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabApproveMergeRequestInputSchema,
        output: GitLabReviewMutationOutputSchema,
        approvalFloor: 'critical',
    })
    approveMergeRequest(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.approveMergeRequest(
            input,
            context,
            toolMutationKey(context, 'approve_merge_request', input),
        );
    }

    @Tool({
        name: 'create_branch',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Create a GitLab repository branch.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabCreateBranchInputSchema,
        output: GitLabMutationMessageOutputSchema,
        approvalFloor: 'normal',
    })
    createBranch(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.createBranch(
            input,
            context,
            toolMutationKey(context, 'create_branch', input),
        );
    }

    @Tool({
        name: 'delete_branch',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Delete a GitLab repository branch.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabDeleteBranchInputSchema,
        output: GitLabMutationMessageOutputSchema,
        approvalFloor: 'critical',
    })
    deleteBranch(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.deleteBranch(
            input,
            context,
            toolMutationKey(context, 'delete_branch', input),
        );
    }

    @Tool({
        name: 'create_tag',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Create a GitLab repository tag.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabCreateTagInputSchema,
        output: GitLabMutationMessageOutputSchema,
        approvalFloor: 'normal',
    })
    createTag(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.createTag(
            input,
            context,
            toolMutationKey(context, 'create_tag', input),
        );
    }

    @Tool({
        name: 'trigger_pipeline',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Trigger a GitLab pipeline.',
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent', 'workflow'],
        input: GitLabTriggerPipelineInputSchema,
        output: GitLabPipelineMutationOutputSchema,
        approvalFloor: 'critical',
    })
    triggerPipeline(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.triggerPipeline(
            input,
            context,
            toolMutationKey(context, 'trigger_pipeline', input),
        );
    }

    @Tool({
        name: 'retry_pipeline',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'retry a GitLab pipeline.',
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent', 'workflow'],
        input: GitLabPipelineRefSchema,
        output: GitLabPipelineMutationOutputSchema,
        approvalFloor: 'normal',
    })
    retryPipeline(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.retryPipeline(
            input,
            context,
            toolMutationKey(context, 'retry_pipeline', input),
        );
    }

    @Tool({
        name: 'cancel_pipeline',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'cancel a GitLab pipeline.',
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GitLabPipelineRefSchema,
        output: GitLabPipelineMutationOutputSchema,
        approvalFloor: 'normal',
    })
    cancelPipeline(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.cancelPipeline(
            input,
            context,
            toolMutationKey(context, 'cancel_pipeline', input),
        );
    }

    @Tool({
        name: 'play_job',
        ...GITLAB_DESCRIPTOR_BINDING,
        description: 'Play a manual GitLab CI job.',
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent', 'workflow'],
        input: GitLabJobRefSchema,
        output: GitLabPlayJobOutputSchema,
        approvalFloor: 'critical',
    })
    playJob(input: unknown, context: GitLabToolContext): Promise<unknown> {
        return this.api.playJob(
            input,
            context,
            toolMutationKey(context, 'play_job', input),
        );
    }

}

type GitLabToolContext = SproutMutationToolContext;

function toolMutationKey(
    context: GitLabToolContext,
    _operation: string,
    _input: unknown,
): string {
    return context.action.idempotencyKey;
}
