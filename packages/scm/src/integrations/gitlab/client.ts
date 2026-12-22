import {Injectable} from '@nestjs/common';
import {Gitlab} from '@gitbeaker/rest';
import {z} from '@sprout/sdk/package';
import {
    InvocationContext,
    RepositoryCheckoutSpecSchema,
    RepositorySchema,
} from '../../contracts/schemas';
import {
    GitLabBranchSchema,
    GitLabCredentialSchema,
    GitLabDiscussionSchema,
    GitLabIntegrationConfigSchema,
    GitLabMergeRequestSchema,
    GitLabMergeRequestSummarySchema,
    GitLabPipelineSchema,
    GitLabRepositorySchema,
    GitLabReviewObservationSchema,
    IntegrationConnectionSchema,
} from './schema-gitlab';
import {GitLabApiError, GitLabSdkTransport} from './gitlab-sdk-transport';
import {isCompleteUnifiedDiff} from './gitlab-diff';

export {GitLabApiError} from './gitlab-sdk-transport';

type Tail<T extends readonly unknown[]> = T extends readonly [unknown, ...infer Rest]
    ? Rest
    : never;

export class GitLabClient {
    private readonly baseUrl: string;
    private readonly transport: GitLabSdkTransport;
    private readonly sdk: InstanceType<typeof Gitlab>;
    private readonly projectIds = new Map<string, Promise<number>>();

    constructor(
        config: z.infer<typeof GitLabIntegrationConfigSchema>,
        credential: z.infer<typeof GitLabCredentialSchema>,
        host: InvocationContext['host'],
        signal: AbortSignal,
    ) {
        this.baseUrl = config.baseUrl.replace(/\/+$/u, '');
        this.transport = new GitLabSdkTransport(host, signal, config.requestTimeoutMs);
        this.sdk = new Gitlab({
            host: this.baseUrl,
            ...(credential.authType === 'oauth'
                ? {oauthToken: credential.accessToken}
                : {token: credential.accessToken}),
            requesterFn: this.transport.requesterFn,
            queryTimeout: config.requestTimeoutMs,
        });
    }

    repositoryUrl(repository: string): string {
        const normalized = normalizeRepository(repository, this.baseUrl);
        return `${this.baseUrl}/${normalized.replace(/\.git$/iu, '')}.git`;
    }

    repositoryPath(repository: string): string {
        return normalizeRepository(repository, this.baseUrl);
    }

    withIdempotencyKey<T>(key: string, operation: () => Promise<T>): Promise<T> {
        return this.transport.withIdempotencyKey(key, operation);
    }

    searchRepositories(
        options: Parameters<InstanceType<typeof Gitlab>['Projects']['all']>[0],
    ) {
        return this.sdk.Projects.all(options);
    }

    findMergeRequests(
        options: Parameters<InstanceType<typeof Gitlab>['MergeRequests']['all']>[0],
    ) {
        return this.sdk.MergeRequests.all(options);
    }

    async listDiscussions(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['MergeRequestDiscussions']['all']>>
    ) {
        return this.sdk.MergeRequestDiscussions.all(
            await this.resolveProjectId(repository),
            ...args,
        );
    }

    async listBranches(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Branches']['all']>>
    ) {
        return this.sdk.Branches.all(await this.resolveProjectId(repository), ...args);
    }

    async listCommits(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Commits']['all']>>
    ) {
        return this.sdk.Commits.all(await this.resolveProjectId(repository), ...args);
    }

    async listCommitMergeRequests(
        repository: string,
        commitSha: string,
        options: {page: number; perPage: number},
    ) {
        return this.sdk.Commits.allMergeRequests(
            await this.resolveProjectId(repository),
            commitSha,
            options,
        );
    }

    async listCommitNotes(
        repository: string,
        commitSha: string,
        options: {page: number; perPage: number},
    ) {
        const commits = this.sdk.Commits as unknown as Readonly<{
            allComments(
                projectId: number,
                sha: string,
                request: {page: number; perPage: number},
            ): Promise<unknown>;
        }>;
        return commits.allComments(
            await this.resolveProjectId(repository),
            commitSha,
            options,
        );
    }

    async listCommitDiscussions(
        repository: string,
        commitSha: string,
        options: {page: number; perPage: number},
    ) {
        return this.sdk.CommitDiscussions.all(
            await this.resolveProjectId(repository),
            commitSha,
            options,
        );
    }

    async listProjectActivity(
        repository: string,
        options: {
            targetType: 'note';
            after?: string;
            before?: string;
            sort: 'desc';
            page: number;
            perPage: number;
        },
    ) {
        return this.sdk.Events.all({
            projectId: await this.resolveProjectId(repository),
            ...options,
        });
    }

    async searchProjectNotes(
        repository: string,
        query: string,
        options: {orderBy: 'created_at'; page: number; perPage: number},
    ) {
        return this.sdk.Search.all('notes', query, {
            projectId: await this.resolveProjectId(repository),
            ...options,
        });
    }

    async listPipelines(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Pipelines']['all']>>
    ) {
        return this.sdk.Pipelines.all(await this.resolveProjectId(repository), ...args);
    }

    async getPipeline(repository: string, pipelineId: number) {
        return this.sdk.Pipelines.show(await this.resolveProjectId(repository), pipelineId);
    }

    async listJobs(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Jobs']['all']>>
    ) {
        return this.sdk.Jobs.all(await this.resolveProjectId(repository), ...args);
    }

    async listProjectMembers(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['ProjectMembers']['all']>>
    ) {
        return this.sdk.ProjectMembers.all(await this.resolveProjectId(repository), ...args);
    }

    async listLabels(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['ProjectLabels']['all']>>
    ) {
        return this.sdk.ProjectLabels.all(await this.resolveProjectId(repository), ...args);
    }

    async listEnvironments(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Environments']['all']>>
    ) {
        return this.sdk.Environments.all(await this.resolveProjectId(repository), ...args);
    }

    async listReleases(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['ProjectReleases']['all']>>
    ) {
        return this.sdk.ProjectReleases.all(await this.resolveProjectId(repository), ...args);
    }

    async listTags(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Tags']['all']>>
    ) {
        return this.sdk.Tags.all(await this.resolveProjectId(repository), ...args);
    }

    async listDeployments(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Deployments']['all']>>
    ) {
        return this.sdk.Deployments.all(await this.resolveProjectId(repository), ...args);
    }

    async getFile(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['RepositoryFiles']['show']>>
    ) {
        return this.sdk.RepositoryFiles.show(await this.resolveProjectId(repository), ...args);
    }

    async lintCi(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Lint']['lint']>>
    ) {
        return this.sdk.Lint.lint(await this.resolveProjectId(repository), ...args);
    }

    searchUsers(...args: Parameters<InstanceType<typeof Gitlab>['Users']['all']>) {
        return this.sdk.Users.all(...args);
    }

    async createMergeRequest(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['MergeRequests']['create']>>
    ) {
        return this.sdk.MergeRequests.create(await this.resolveProjectId(repository), ...args);
    }

    async editMergeRequest(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['MergeRequests']['edit']>>
    ) {
        return this.sdk.MergeRequests.edit(await this.resolveProjectId(repository), ...args);
    }

    async mergeMergeRequest(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['MergeRequests']['merge']>>
    ) {
        return this.sdk.MergeRequests.merge(await this.resolveProjectId(repository), ...args);
    }

    async setDiscussionResolved(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['MergeRequestDiscussions']['resolve']>>
    ) {
        return this.sdk.MergeRequestDiscussions.resolve(
            await this.resolveProjectId(repository),
            ...args,
        );
    }

    async addDiscussionNote(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['MergeRequestDiscussions']['addNote']>>
    ) {
        return this.sdk.MergeRequestDiscussions.addNote(
            await this.resolveProjectId(repository),
            ...args,
        );
    }

    async approveMergeRequest(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['MergeRequestApprovals']['approve']>>
    ) {
        return this.sdk.MergeRequestApprovals.approve(
            await this.resolveProjectId(repository),
            ...args,
        );
    }

    async createBranch(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Branches']['create']>>
    ) {
        return this.sdk.Branches.create(await this.resolveProjectId(repository), ...args);
    }

    async deleteBranch(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Branches']['remove']>>
    ) {
        return this.sdk.Branches.remove(await this.resolveProjectId(repository), ...args);
    }

    async createTag(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Tags']['create']>>
    ) {
        return this.sdk.Tags.create(await this.resolveProjectId(repository), ...args);
    }

    async createPipeline(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Pipelines']['create']>>
    ) {
        return this.sdk.Pipelines.create(await this.resolveProjectId(repository), ...args);
    }

    async retryPipeline(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Pipelines']['retry']>>
    ) {
        return this.sdk.Pipelines.retry(await this.resolveProjectId(repository), ...args);
    }

    async cancelPipeline(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Pipelines']['cancel']>>
    ) {
        return this.sdk.Pipelines.cancel(await this.resolveProjectId(repository), ...args);
    }

    async playJob(
        repository: string,
        ...args: Tail<Parameters<InstanceType<typeof Gitlab>['Jobs']['play']>>
    ) {
        return this.sdk.Jobs.play(await this.resolveProjectId(repository), ...args);
    }

    async observe(
        repositoryInput: string,
        changeNumber: number,
    ): Promise<z.infer<typeof GitLabReviewObservationSchema>> {
        const projectId = await this.resolveProjectId(repositoryInput);
        const mergeRequest = GitLabMergeRequestSchema.parse(
            await this.sdk.MergeRequests.show(projectId, changeNumber),
        );
        if (mergeRequest.project_id !== projectId) {
            throw new TypeError('GitLab merge request belongs to an unexpected project.');
        }
        const [pipelines, discussions] = await Promise.all([
            this.sdk.MergeRequests.allPipelines(projectId, changeNumber, {
                perPage: 20,
                maxPages: 1,
            }).then((value) => z.array(GitLabPipelineSchema).max(100).parse(value)),
            this.sdk.MergeRequestDiscussions.all(projectId, changeNumber, {
                perPage: 100,
                maxPages: 10,
            }).then((value) => z.array(GitLabDiscussionSchema).max(1000).parse(value)),
        ]);
        if (mergeRequest.diff_refs === null) {
            throw new TypeError('GitLab merge request diff refs are not ready.');
        }
        const headSha = mergeRequest.diff_refs.head_sha;
        const headPipelines = pipelines.filter((pipeline) =>
            pipeline.sha === headSha
        );
        const latest = [...headPipelines].sort((left, right) =>
            (right.updated_at ?? '').localeCompare(left.updated_at ?? '')
            || String(right.id).localeCompare(String(left.id))
        ).at(0);
        const pipelineStatus = latest === undefined
            ? 'unknown' as const
            : classifyCheckStatus(latest.status);
        const requiredChecksPresent = latest !== undefined;
        const normalizedDiscussions = discussions.map((discussion) => {
            const first = discussion.notes.at(0);
            return {
                id: discussion.id,
                resolvable: first?.resolvable === true,
                resolved: first?.resolved === true,
                bodies: discussion.notes.map((note) => note.body),
            };
        });
        return GitLabReviewObservationSchema.parse({
            repositoryExternalId: String(mergeRequest.project_id),
            title: mergeRequest.title,
            description: mergeRequest.description ?? '',
            state: mergeRequest.state,
            draft: mergeRequest.draft === true
                || mergeRequest.work_in_progress === true,
            hasConflicts: mergeRequest.has_conflicts === true
                || mergeRequest.detailed_merge_status === 'conflict',
            merged: mergeRequest.state === 'merged'
                || mergeRequest.merged_at != null,
            detailedMergeStatus:
                mergeRequest.detailed_merge_status ?? 'unknown',
            sourceBranch: mergeRequest.source_branch,
            targetBranch: mergeRequest.target_branch,
            baseSha: mergeRequest.diff_refs.base_sha,
            startSha: mergeRequest.diff_refs.start_sha,
            headSha,
            checksStatus: pipelineStatus,
            requiredChecksPresent,
            discussions: normalizedDiscussions,
            nonResolvableNoteCount: normalizedDiscussions.filter(
                (discussion) => !discussion.resolvable,
            ).length,
        });
    }

    async commitIdentity(): Promise<{name: string; email: string}> {
        return gitLabCommitIdentity(await this.sdk.Users.showCurrentUser());
    }

    async currentUser(): Promise<{id: number | string; username: string; email?: string | null; commit_email?: string | null}> {
        return z.object({
            id: z.union([z.number(), z.string()]),
            username: z.string().trim().min(1).max(512),
            email: z.email().nullish(),
            commit_email: z.email().nullish(),
        }).loose().parse(await this.sdk.Users.showCurrentUser());
    }

    async repository(repositoryInput: string) {
        const repository = normalizeRepository(repositoryInput, this.baseUrl);
        const project = GitLabRepositorySchema.parse(
            await this.sdk.Projects.show(repository),
        );
        this.projectIds.set(repository, Promise.resolve(project.id));
        return project;
    }

    async branches(
        repositoryInput: string,
        input: {search?: string; perPage?: number},
    ): Promise<readonly z.infer<typeof GitLabBranchSchema>[]> {
        const projectId = await this.resolveProjectId(repositoryInput);
        return z.array(GitLabBranchSchema).max(100).parse(
            await this.sdk.Branches.all(projectId, {
                perPage: input.perPage ?? 20,
                maxPages: 1,
                ...(input.search === undefined ? {} : {search: input.search}),
            }),
        );
    }

    async branch(
        repositoryInput: string,
        branchName: string,
    ): Promise<z.infer<typeof GitLabBranchSchema>> {
        const projectId = await this.resolveProjectId(repositoryInput);
        return GitLabBranchSchema.parse(
            await this.sdk.Branches.show(projectId, branchName),
        );
    }

    async searchMergeRequests(
        repositoryInput: string,
        input: {
            sourceBranch?: string;
            baseBranch?: string;
            state?: 'open' | 'closed' | 'merged' | 'all';
            perPage?: number;
        },
    ): Promise<readonly z.infer<typeof GitLabMergeRequestSummarySchema>[]> {
        const projectId = await this.resolveProjectId(repositoryInput);
        return z.array(GitLabMergeRequestSummarySchema).max(100).parse(
            await this.sdk.MergeRequests.all({
                projectId,
                perPage: input.perPage ?? 20,
                maxPages: 1,
                ...(input.state === 'all'
                    ? {}
                    : {state: input.state === 'open' ? 'opened' : input.state ?? 'opened'}),
                ...(input.sourceBranch === undefined ? {} : {sourceBranch: input.sourceBranch}),
                ...(input.baseBranch === undefined ? {} : {targetBranch: input.baseBranch}),
            }),
        );
    }

    async mergeRequestDiff(repositoryInput: string, changeNumber: number) {
        const projectId = await this.resolveProjectId(repositoryInput);
        const before = GitLabMergeRequestSchema.parse(await this.sdk.MergeRequests.show(projectId, changeNumber));
        const changes = z.array(z.object({
            old_path: z.string().max(1024),
            new_path: z.string().max(1024),
            new_file: z.boolean().optional(),
            renamed_file: z.boolean().optional(),
            deleted_file: z.boolean().optional(),
            diff: z.string().max(1_000_000).nullable().optional(),
            collapsed: z.boolean().optional(),
            too_large: z.boolean().optional(),
        }).loose()).max(5000).parse(
            await this.sdk.MergeRequests.allDiffs(projectId, changeNumber, {
                perPage: 100,
                maxPages: 50,
            }),
        );
        const after = GitLabMergeRequestSchema.parse(await this.sdk.MergeRequests.show(projectId, changeNumber));
        const complete = before.project_id === projectId && after.project_id === projectId
            && before.diff_refs !== null && after.diff_refs !== null
            && before.diff_refs.head_sha === after.diff_refs.head_sha
            && before.diff_refs.base_sha === after.diff_refs.base_sha
            && before.changes_count !== undefined && /^\d+$/u.test(before.changes_count)
            && before.changes_count === after.changes_count
            && Number(before.changes_count) === changes.length && changes.length < 5_000
            && changes.every((change) => change.collapsed === false && change.too_large === false
                && typeof change.new_file === 'boolean' && typeof change.deleted_file === 'boolean'
                && typeof change.renamed_file === 'boolean'
                && Number(change.new_file) + Number(change.deleted_file) + Number(change.renamed_file) <= 1
                && (change.renamed_file || change.old_path === change.new_path)
                && typeof change.diff === 'string' && isCompleteUnifiedDiff(change.diff));
        return {changes, complete, headSha: before.diff_refs?.head_sha ?? null,
            baseSha: before.diff_refs?.base_sha ?? null};
    }

    async jobLog(repositoryInput: string, jobId: number): Promise<string> {
        const projectId = await this.resolveProjectId(repositoryInput);
        const log = await this.sdk.Jobs.showLog(projectId, jobId);
        return log.length > 50_000
            ? `…(truncated ${log.length - 50_000} chars)\n${log.slice(-50_000)}`
            : log;
    }

    async createGeneralComment(
        repositoryInput: string,
        changeNumber: number,
        body: string,
        idempotencyKey: string,
    ): Promise<void> {
        const projectId = await this.resolveProjectId(repositoryInput);
        await this.withIdempotencyKey(
            idempotencyKey,
            () => this.sdk.MergeRequestNotes.create(projectId, changeNumber, body),
        );
    }

    async createDiffComment(
        repositoryInput: string,
        changeNumber: number,
        input: {
            body: string;
            path: string;
            line: number;
            baseSha: string;
            startSha: string;
            headSha: string;
        },
        idempotencyKey: string,
    ): Promise<boolean> {
        const projectId = await this.resolveProjectId(repositoryInput);
        try {
            await this.withIdempotencyKey(
                idempotencyKey,
                () => this.sdk.MergeRequestDiscussions.create(
                    projectId,
                    changeNumber,
                    input.body,
                    {position: {
                        positionType: 'text',
                        baseSha: input.baseSha,
                        startSha: input.startSha,
                        headSha: input.headSha,
                        oldPath: input.path,
                        newPath: input.path,
                        newLine: String(input.line),
                    }},
                ),
            );
            return true;
        } catch (error) {
            if (error instanceof GitLabApiError && isUnsupportedDiffPositionError(error)) {
                return false;
            }
            throw error;
        }
    }

    async resolveDiscussion(
        repositoryInput: string,
        changeNumber: number,
        discussionId: string,
        idempotencyKey: string,
    ): Promise<void> {
        const projectId = await this.resolveProjectId(repositoryInput);
        await this.withIdempotencyKey(
            idempotencyKey,
            () => this.sdk.MergeRequestDiscussions.resolve(
                projectId, changeNumber, discussionId, true,
            ),
        );
    }

    async replyToDiscussion(
        repositoryInput: string,
        changeNumber: number,
        discussionId: string,
        body: string,
        idempotencyKey: string,
    ): Promise<void> {
        const projectId = await this.resolveProjectId(repositoryInput);
        await this.withIdempotencyKey(
            idempotencyKey,
            () => this.sdk.MergeRequestDiscussions.addNote(
                projectId, changeNumber, discussionId, body,
            ),
        );
    }

    async approvalState(
        repositoryInput: string,
        changeNumber: number,
    ): Promise<{
        approvedByCurrentUser: boolean;
        username: string;
        approvalsRequired: number | null;
        approvalsLeft: number | null;
        approvedBy: Array<{
            id: string;
            username: string | null;
            name: string | null;
        }>;
    }> {
        const projectId = await this.resolveProjectId(repositoryInput);
        const [approval, user] = await Promise.all([
            this.sdk.MergeRequestApprovals.showConfiguration(projectId, {
                mergerequestIId: changeNumber,
            }).then((value) => z.object({
                    approvals_required: z.number().int().nonnegative().nullable().default(null),
                    approvals_left: z.number().int().nonnegative().nullable().default(null),
                    approved_by: z.array(z.object({
                        user: z.object({
                            id: z.union([z.number(), z.string()]),
                            username: z.string().trim().min(1).max(512).nullable().default(null),
                            name: z.string().trim().min(1).max(1000).nullable().default(null),
                        }).loose(),
                    }).loose()).max(1000).default([]),
                }).loose().parse(value)),
            this.currentUser(),
        ]);
        return {
            approvedByCurrentUser: approval.approved_by.some((entry) =>
                String(entry.user.id) === String(user.id)
            ),
            username: user.username,
            approvalsRequired: approval.approvals_required,
            approvalsLeft: approval.approvals_left,
            approvedBy: approval.approved_by.map(({user: approver}) => ({
                id: String(approver.id),
                username: approver.username,
                name: approver.name,
            })),
        };
    }

    async approve(
        repositoryInput: string,
        changeNumber: number,
        headSha: string,
        idempotencyKey: string,
    ): Promise<void> {
        const projectId = await this.resolveProjectId(repositoryInput);
        await this.withIdempotencyKey(
            idempotencyKey,
            () => this.sdk.MergeRequestApprovals.approve(
                projectId, changeNumber, {sha: headSha},
            ),
        );
    }

    private resolveProjectId(repositoryInput: string): Promise<number> {
        const repository = normalizeRepository(repositoryInput, this.baseUrl);
        const cached = this.projectIds.get(repository);
        if (cached !== undefined) return cached;
        const request = this.sdk.Projects.show(repository)
            .then((value) => GitLabRepositorySchema.parse(value).id);
        const guarded = request.catch((error: unknown) => {
            if (this.projectIds.get(repository) === guarded) {
                this.projectIds.delete(repository);
            }
            throw error;
        });
        this.projectIds.set(repository, guarded);
        return guarded;
    }
}

function isUnsupportedDiffPositionResponse(
    response: {status: number; body: string},
): boolean {
    if (response.status !== 422 || response.body.length > 100_000) return false;
    let payload: unknown;
    try {
        payload = JSON.parse(response.body) as unknown;
    } catch {
        return false;
    }
    const detail = JSON.stringify(payload);
    const unsupportedReason =
        /(invalid|outdated|out[ -]of[ -]date|unsupported|not supported|does not support|not found|does not exist)/iu;
    return /position/iu.test(detail)
        && unsupportedReason.test(detail);
}

function isUnsupportedDiffPositionError(error: GitLabApiError): boolean {
    return isUnsupportedDiffPositionResponse({
        status: error.status,
        body: error.responseBody(),
    });
}

export function normalizeRepository(repositoryInput: string, baseUrl: string): string {
    const repository = RepositorySchema.parse(repositoryInput);
    if (/^https?:\/\//iu.test(repository)) {
        const parsed = new URL(repository);
        const base = new URL(baseUrl);
        if (
            parsed.username.length > 0
            || parsed.password.length > 0
            || parsed.origin !== base.origin
            || parsed.search.length > 0
            || parsed.hash.length > 0
        ) {
            throw new TypeError(
                'GitLab repository URL must be credential-free and match the configured origin.',
            );
        }
        const basePath = base.pathname.replace(/\/+$/u, '');
        if (
            basePath.length > 0
            && basePath !== '/'
            && parsed.pathname !== basePath
            && !parsed.pathname.startsWith(`${basePath}/`)
        ) {
            throw new TypeError(
                'GitLab repository URL must be under the configured base path.',
            );
        }
        const repositoryPath = basePath.length > 0 && basePath !== '/'
            ? parsed.pathname.slice(basePath.length)
            : parsed.pathname;
        return validateRepositoryPath(
            repositoryPath
                .replace(/^\/+/u, '')
                .replace(/\.git$/iu, ''),
        );
    }
    if (/^[a-z]+:\/\//iu.test(repository) || repository.startsWith('git@')) {
        throw new TypeError('GitLab repository must use a path or HTTP(S) URL.');
    }
    const normalized = repository.replace(/^\/+/u, '').replace(/\.git$/iu, '');
    return validateRepositoryPath(normalized);
}

export function validateRepositoryPath(normalized: string): string {
    if (
        normalized.length === 0
        || /[?#]/u.test(normalized)
        || normalized.split('/').some((segment) =>
            segment.length === 0 || segment === '.' || segment === '..'
        )
    ) {
        throw new TypeError('GitLab repository path is invalid.');
    }
    return normalized;
}

export function classifyCheckStatus(
    status: string,
): 'unknown' | 'pending' | 'success' | 'failure' {
    if (status === 'success' || status === 'passed') return 'success';
    if ([
        'created',
        'waiting_for_resource',
        'preparing',
        'pending',
        'running',
        'scheduled',
        'manual',
    ].includes(status)) return 'pending';
    if ([
        'failed',
        'failure',
        'canceled',
        'cancelled',
        'skipped',
        'blocked',
    ].includes(status)) return 'failure';
    return 'unknown';
}

export function aggregateCheckStatuses(
    statuses: readonly ('unknown' | 'pending' | 'success' | 'failure')[],
): 'unknown' | 'pending' | 'success' | 'failure' {
    if (statuses.some((status) => status === 'failure')) return 'failure';
    if (statuses.some((status) => status === 'pending')) return 'pending';
    if (statuses.length > 0 && statuses.every((status) => status === 'success')) {
        return 'success';
    }
    return 'unknown';
}

export function gitLabInvocation(context: InvocationContext): {
    config: z.infer<typeof GitLabIntegrationConfigSchema>;
    credential: z.infer<typeof GitLabCredentialSchema>;
    connection: z.infer<typeof IntegrationConnectionSchema>;
} {
    if (context.integration?.provider !== 'gitlab') {
        throw new TypeError('GitLab invocation requires one GitLab binding.');
    }
    return {
        config: GitLabIntegrationConfigSchema.parse(context.integration.config),
        credential: GitLabCredentialSchema.parse(
            context.integration.credential,
        ),
        connection: IntegrationConnectionSchema.parse(
            context.integration.connection,
        ),
    };
}

@Injectable()
export class GitLabClientFactory {
    create(
        config: z.infer<typeof GitLabIntegrationConfigSchema>,
        credential: z.infer<typeof GitLabCredentialSchema>,
        host: InvocationContext['host'],
        signal: AbortSignal,
    ): GitLabClient {
        return new GitLabClient(config, credential, host, signal);
    }

    forInvocation(context: InvocationContext): {
        client: GitLabClient;
        connection: z.infer<typeof IntegrationConnectionSchema>;
    } {
        const bound = gitLabInvocation(context);
        return {
            client: this.create(
                bound.config,
                bound.credential,
                context.host,
                context.signal,
            ),
            connection: bound.connection,
        };
    }
}

export function checkoutSpec(
    repository: string,
    observation: z.infer<typeof GitLabReviewObservationSchema>,
    targetHeadSha: string,
    client: GitLabClient,
    connection: z.infer<typeof IntegrationConnectionSchema>,
): z.infer<typeof RepositoryCheckoutSpecSchema> {
    const path = client.repositoryPath(repository);
    return RepositoryCheckoutSpecSchema.parse({
        repository: {
            provider: 'gitlab',
            externalId: observation.repositoryExternalId,
            path,
        },
        repositoryUrl: client.repositoryUrl(repository),
        base: {
            ref: observation.targetBranch,
            sha: targetHeadSha,
        },
        head: {
            ref: observation.sourceBranch,
            sha: observation.headSha,
        },
        connectionBindingRef: connection.ref,
    });
}

export function gitLabCommitIdentity(value: unknown): {name: string; email: string} {
    const user = z.object({
        username: z.string().trim().min(1),
        name: z.string().trim().min(1).nullish(),
        email: z.email().nullish(),
        commit_email: z.email().nullish(),
    }).parse(value);
    const email = user.commit_email ?? user.email;
    if (!email) throw new Error('GitLab did not provide a commit email for the authenticated account.');
    return {name: user.name ?? user.username, email};
}
