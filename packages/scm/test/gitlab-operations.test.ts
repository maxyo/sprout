import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SproutWorkflowFailureError} from '@sprout/sdk';
import {z} from '@sprout/sdk/package';
import type {
    GitLabClientFactory,
    GitLabClient,
} from '../src/integrations/gitlab/client';
import {GitLabApiError} from '../src/integrations/gitlab/client';
import {
    GitLabListCommitsInputSchema,
    GitLabSearchPullRequestsInputSchema,
    GitLabSearchRepositoriesInputSchema,
    GitLabRepositorySearchOutputSchema,
    GitLabApiService,
} from '../src/integrations/gitlab/gitlab-api.service';
import {GitLabToolGroup} from '../src/integrations/gitlab/gitlab-tool.group';
import {mutationToolContext, workflowToolContext} from './support/tool-context';

const CONTEXT = workflowToolContext();

void test('review publication binds stable finding identity to its head and retains legacy content digests', async () => {
    let headSha = 'b'.repeat(40);
    const bodies: string[] = [];
    const client = {
        async observe() { return {baseSha: 'a'.repeat(40), startSha: 'a'.repeat(40), headSha,
            discussions: bodies.map((body) => ({bodies: [body]}))}; },
        async createGeneralComment(_repository: string, _number: number, body: string) { bodies.push(body); },
    } as unknown as GitLabClient;
    const api = new GitLabApiService({forInvocation: () => ({client})} as unknown as GitLabClientFactory);
    const identity = `sha256:${'c'.repeat(64)}`;
    const publish = (body: string, findingIdentity?: string) => api.postPullRequestReviewComments({
        repository: 'group/repository', pullRequestNumber: 7,
        comments: [{body, ...(findingIdentity === undefined ? {} : {findingIdentity})}],
    }, CONTEXT, 'review-key');
    await publish('First wording.', identity);
    await publish('Same finding after surrounding lines moved.', identity);
    assert.equal(bodies.length, 1);
    assert.ok(bodies[0]?.startsWith(`<!-- sprout-review-finding:${headSha}:${identity} -->`));
    headSha = 'd'.repeat(40);
    await publish('Same finding on the next head.', identity);
    assert.equal(bodies.length, 2);
    assert.ok(bodies[1]?.startsWith(`<!-- sprout-review-finding:${headSha}:${identity} -->`));
    await publish('Legacy one.');
    await publish('Legacy two.');
    assert.equal(bodies.length, 4);
    assert.notEqual(bodies[2]?.split('\n')[0], bodies[3]?.split('\n')[0]);
    await assert.rejects(publish('Invalid marker.', 'sha256:invalid'));
    assert.equal(bodies.length, 4);
});

void test('review publication classifies a first-request GitLab rejection as not applied', async () => {
    const rejection = new GitLabApiError(
        415,
        'POST',
        '/projects/42/merge_requests/7/discussions',
        'request-1',
        'unsupported content type',
        2,
        '{}',
        'GitLab rejected the review comment.',
    );
    const client = {
        async observe() {
            return {
                baseSha: 'a'.repeat(40),
                startSha: 'a'.repeat(40),
                headSha: 'b'.repeat(40),
                discussions: [],
            };
        },
        async createGeneralComment() {
            throw rejection;
        },
    } as unknown as GitLabClient;
    const api = new GitLabApiService({
        forInvocation() { return {client}; },
    } as unknown as GitLabClientFactory);

    await assert.rejects(
        api.postPullRequestReviewComments({
            repository: 'group/repository',
            pullRequestNumber: 7,
            summary: 'Review summary.',
        }, CONTEXT, 'review-key'),
        (error: unknown) => error instanceof SproutWorkflowFailureError
            && error.workflowFailure.code === 'gitlab_review_publication_rejected'
            && error.workflowFailure.sideEffectState === 'none',
    );
});

void test('review publication preserves ambiguity after an earlier comment was applied', async () => {
    const rejection = new GitLabApiError(
        415,
        'POST',
        '/projects/42/merge_requests/7/discussions',
        'request-2',
        'unsupported content type',
        2,
        '{}',
        'GitLab rejected the review comment.',
    );
    let publicationCalls = 0;
    const client = {
        async observe() {
            return {
                baseSha: 'a'.repeat(40),
                startSha: 'a'.repeat(40),
                headSha: 'b'.repeat(40),
                discussions: [],
            };
        },
        async createGeneralComment() {
            publicationCalls++;
            if (publicationCalls === 2) throw rejection;
        },
    } as unknown as GitLabClient;
    const api = new GitLabApiService({
        forInvocation() { return {client}; },
    } as unknown as GitLabClientFactory);

    await assert.rejects(
        api.postPullRequestReviewComments({
            repository: 'group/repository',
            pullRequestNumber: 7,
            summary: 'Review summary.',
            comments: [{
                severity: 'medium',
                body: 'Review finding.',
            }],
        }, CONTEXT, 'review-key'),
        (error: unknown) => error === rejection,
    );
    assert.equal(publicationCalls, 2);
});

void test('global repository search rejects model-generated blank filters', async () => {
    const calls: unknown[] = [];
    const client = {
        async searchRepositories(options: unknown) {
            calls.push(options);
            return [];
        },
    } as unknown as GitLabClient;
    const api = new GitLabApiService({
        forInvocation() {
            return {client};
        },
    } as unknown as GitLabClientFactory);
    const noisyAgentInput = {
        query: '',
        page: 1,
        perPage: 100,
        orderBy: 'last_activity_at',
        sort: 'desc',
        visibility: 'private',
        archived: false,
        owned: false,
        membership: true,
        starred: false,
        topic: '',
        withProgrammingLanguage: '',
        searchNamespaces: false,
        minAccessLevel: 10,
        idAfter: 0,
        idBefore: Number.MAX_SAFE_INTEGER,
        lastActivityAfter: '2020-01-01T00:00:00Z',
        lastActivityBefore: '2026-12-31T23:59:59Z',
    };

    assert.throws(
        () => GitLabSearchRepositoriesInputSchema.parse(noisyAgentInput),
        /query/u,
    );
    assert.deepEqual(await api.searchRepositories({
        page: 1,
        perPage: 100,
        orderBy: 'last_activity_at',
        sort: 'desc',
    }, CONTEXT), {
        items: [],
        page: 1,
        perPage: 100,
        hasNextPage: false,
        totalCount: null,
        totalPages: null,
    });
    assert.deepEqual(calls, [{
        pagination: 'offset',
        page: 1,
        perPage: 100,
        maxPages: 1,
        orderBy: 'last_activity_at',
        sort: 'desc',
    }]);
});

void test('search pull requests exposes only the compact repository contract', async () => {
    assert.deepEqual(GitLabSearchPullRequestsInputSchema.parse({
        repository: 'group/repository',
        sourceBranch: ' feature/search ',
        baseBranch: ' main ',
        state: 'all',
        perPage: 100,
    }), {
        repository: 'group/repository',
        sourceBranch: 'feature/search',
        baseBranch: 'main',
        state: 'all',
        perPage: 100,
    });
    for (const invalid of [
        {repository: 'group/repository', sourceBranch: '  '},
        {repository: 'group/repository', baseBranch: ''},
        {repository: 'group/repository', query: 'fixed'},
        {repository: 'group/repository', author: 'alice'},
        {repository: 'group/repository', labels: ['backend']},
    ]) {
        assert.equal(GitLabSearchPullRequestsInputSchema.safeParse(invalid).success, false);
    }
});

void test('search pull requests sends only its compact GitLab query', async () => {
    const calls: unknown[] = [];
    const client = {
        async findMergeRequests(options: unknown) {
            calls.push(options);
            return [];
        },
    } as unknown as GitLabClient;
    const api = new GitLabApiService({
        forInvocation() {
            return {client};
        },
    } as unknown as GitLabClientFactory);

    assert.deepEqual(await api.searchPullRequests({
        repository: 'group/repository',
        sourceBranch: 'feature/search',
        baseBranch: 'main',
    }, CONTEXT), {pullRequests: []});
    assert.deepEqual(calls, [{
        projectId: 'group/repository',
        state: 'opened',
        targetBranch: 'main',
        sourceBranch: 'feature/search',
        perPage: 20,
        maxPages: 1,
    }]);
});

void test('search pull requests preserves draft and update metadata from GitLab', async () => {
    const client = {
        async findMergeRequests() {
            return [{
                iid: 81,
                project_id: 42,
                title: 'Move persistence to PostgreSQL',
                description: 'Migration change',
                state: 'opened',
                draft: true,
                source_branch: 'pg-migration',
                target_branch: 'master',
                web_url: 'https://gitlab.example.test/group/repository/-/merge_requests/81',
                updated_at: '2026-08-25T12:30:00.000Z',
                author: {username: 'alice'},
            }];
        },
    } as unknown as GitLabClient;
    const api = new GitLabApiService({
        forInvocation() {
            return {client};
        },
    } as unknown as GitLabClientFactory);

    assert.deepEqual(await api.searchPullRequests({
        repository: 'group/repository',
    }, CONTEXT), {
        pullRequests: [{
            number: 81,
            title: 'Move persistence to PostgreSQL',
            description: 'Migration change',
            state: 'opened',
            draft: true,
            updatedAt: '2026-08-25T12:30:00.000Z',
            webUrl: 'https://gitlab.example.test/group/repository/-/merge_requests/81',
            author: 'alice',
            sourceBranch: 'pg-migration',
            targetBranch: 'master',
        }],
    });
});

void test('pull request approval state exposes counts and approvers through a read operation', async () => {
    const client = {
        async approvalState() {
            return {
                approvedByCurrentUser: false,
                username: 'sprout-bot',
                approvalsRequired: 2,
                approvalsLeft: 1,
                approvedBy: [{id: '7', username: 'alice', name: 'Alice'}],
            };
        },
    } as unknown as GitLabClient;
    const api = new GitLabApiService({
        forInvocation() {
            return {client};
        },
    } as unknown as GitLabClientFactory);

    assert.deepEqual(await api.getPullRequestApprovalState({
        repository: 'group/repository',
        pullRequestNumber: 81,
    }, CONTEXT), {
        repository: 'group/repository',
        pullRequestNumber: 81,
        approved: false,
        approvalsRequired: 2,
        approvalsLeft: 1,
        approvedByCurrentUser: false,
        currentUsername: 'sprout-bot',
        approvedBy: [{id: '7', username: 'alice', name: 'Alice'}],
    });
});

void test('list commits accepts only non-empty optional strings and ISO timestamps', () => {
    const parsed = GitLabListCommitsInputSchema.parse({
        repository: 'group/repository',
        ref: ' main ',
        since: ' 2026-08-01T00:00:00Z ',
        until: ' 2026-08-02T12:30:00+05:00 ',
        filePath: ' src/index.ts ',
        author: ' Alice Example ',
    });
    assert.deepEqual(parsed, {
        repository: 'group/repository',
        ref: 'main',
        since: '2026-08-01T00:00:00Z',
        until: '2026-08-02T12:30:00+05:00',
        filePath: 'src/index.ts',
        author: 'Alice Example',
    });

    for (const field of ['ref', 'since', 'until', 'filePath', 'author'] as const) {
        assert.equal(
            GitLabListCommitsInputSchema.safeParse({
                repository: 'group/repository',
                [field]: '   ',
            }).success,
            false,
            `${field} must reject blank input`,
        );
    }
    assert.equal(GitLabListCommitsInputSchema.safeParse({
        repository: 'group/repository',
        since: '2026-08-01',
    }).success, false);
    assert.equal(GitLabListCommitsInputSchema.safeParse({
        repository: 'group/repository',
        path: 'src/index.ts',
    }).success, false, 'legacy public path must not be accepted');

    const jsonSchema = z.toJSONSchema(GitLabListCommitsInputSchema, {
        target: 'draft-2020-12',
        io: 'input',
    });
    const properties = jsonSchema.properties as
        | Readonly<Record<string, Readonly<Record<string, unknown>>>>
        | undefined;
    assert.ok(properties);
    assert.deepEqual(Object.keys(properties), [
        'repository',
        'ref',
        'since',
        'until',
        'filePath',
        'author',
        'all',
        'withStats',
        'firstParent',
        'order',
        'trailers',
        'page',
        'perPage',
    ]);
    for (const [name, property] of Object.entries(properties)) {
        assert.equal(
            typeof property.description === 'string' && property.description.length > 0,
            true,
            `${name} must expose a model-visible description`,
        );
    }
    assert.equal(properties.since?.format, 'date-time');
    assert.equal(properties.until?.format, 'date-time');
});

void test('list commits sends the exact minimal GitLab query', async () => {
    const {operations, calls} = operationsFixture();

    assert.deepEqual(await operations.listCommits({
        repository: 'group/repository',
    }, CONTEXT), {commits: []});
    assert.deepEqual(calls, [{
        repository: 'group/repository',
        options: {perPage: 20, maxPages: 1},
    }]);
});

void test('list commits maps public filePath to GitLab path', async () => {
    const {operations, calls} = operationsFixture();

    await operations.listCommits({
        repository: 'group/repository',
        filePath: 'src/index.ts',
    }, CONTEXT);
    assert.deepEqual(calls, [{
        repository: 'group/repository',
        options: {path: 'src/index.ts', perPage: 20, maxPages: 1},
    }]);
});

void test('list tags sends the default GitLab tag query', async () => {
    const {operations, calls} = tagsFixture([]);

    assert.deepEqual(await operations.listTags({
        repository: 'group/repository',
    }, CONTEXT), {tags: []});
    assert.deepEqual(calls, [{
        repository: 'group/repository',
        options: {orderBy: 'updated', sort: 'desc', perPage: 50, maxPages: 1},
    }]);
});

void test('list tags forwards search, ordering and page size', async () => {
    const {operations, calls} = tagsFixture([]);

    await operations.listTags({
        repository: 'group/repository',
        search: 'v1.',
        orderBy: 'version',
        sort: 'asc',
        perPage: 5,
    }, CONTEXT);
    assert.deepEqual(calls, [{
        repository: 'group/repository',
        options: {
            search: 'v1.',
            orderBy: 'version',
            sort: 'asc',
            perPage: 5,
            maxPages: 1,
        },
    }]);
});

void test('list tags normalizes lightweight tags and missing commits', async () => {
    const sha = 'c'.repeat(40);
    const {operations} = tagsFixture([
        {
            name: 'v2.0.0',
            message: 'Release 2.0.0',
            protected: true,
            commit: {id: sha, committed_date: '2026-02-01T00:00:00.000Z'},
            release: {tag_name: 'v2.0.0', description: 'Second major release.'},
        },
        {
            name: 'v1.9.0',
            message: '',
            protected: false,
            commit: {id: 'not-a-sha', committed_date: null},
            release: null,
        },
        {name: 'nightly'},
    ]);

    assert.deepEqual(await operations.listTags({
        repository: 'group/repository',
    }, CONTEXT), {
        tags: [
            {
                name: 'v2.0.0',
                commitSha: sha,
                committedAt: '2026-02-01T00:00:00.000Z',
                message: 'Release 2.0.0',
                isProtected: true,
                releaseDescription: 'Second major release.',
            },
            {
                name: 'v1.9.0',
                commitSha: null,
                committedAt: null,
                message: null,
                isProtected: false,
                releaseDescription: null,
            },
            {
                name: 'nightly',
                commitSha: null,
                committedAt: null,
                message: null,
                isProtected: false,
                releaseDescription: null,
            },
        ],
    });
});

void test('mutating GitLab tools delegate to the API facade', async () => {
    const called: string[] = [];
    const operations = new Proxy({}, {
        get(_target, property) {
            return async () => {
                called.push(String(property));
                return {ok: true};
            };
        },
    }) as GitLabApiService;
    const tools = new GitLabToolGroup(operations);
    const context = mutationToolContext({
        workflowName: 'review',
        runId: 'run-1',
        stepId: 'step-1',
        idempotencyKey: 'gitlab-operation-test',
    });
    const methods = [
        'upsertPullRequest',
        'mergePullRequest',
        'resolvePullRequestThread',
        'replyPullRequestDiscussion',
        'postPullRequestComment',
        'postPullRequestReviewComments',
        'editPullRequest',
        'closePullRequest',
        'approveMergeRequest',
        'createBranch',
        'deleteBranch',
        'createTag',
        'triggerPipeline',
        'retryPipeline',
        'cancelPipeline',
        'playJob',
    ] as const;

    for (const method of methods) {
        await tools[method]({}, context);
    }

    assert.deepEqual(called, [...methods]);
});

void test('historical commit and project read tools keep their typed behavior', async () => {
    const client = {
        async repository() {
            return {id: 7, path_with_namespace: 'group/repository'};
        },
        async currentUser() {
            return {id: 11, username: 'sprout-bot'};
        },
        async listCommitMergeRequests(
            _repository: string,
            _sha: string,
            options: {page: number},
        ) {
            return options.page === 1
                ? [{
                    iid: 9,
                    state: 'opened',
                    source_branch: 'feature',
                    target_branch: 'main',
                    project_id: 7,
                    target_project_id: 7,
                    sha: 'a'.repeat(40),
                    web_url: 'https://gitlab.example.test/group/repository/-/merge_requests/9',
                }]
                : [];
        },
        async listCommitNotes() {
            return [{
                id: 3,
                note: 'commit note',
                author: {username: 'alice'},
                created_at: '2026-08-13T10:00:00.000Z',
                system: false,
            }];
        },
        async listCommitDiscussions() {
            return [{
                id: 'discussion-1',
                notes: [{
                    id: 4,
                    type: 'DiffNote',
                    noteable_type: 'Commit',
                    system: false,
                    author: {username: 'alice'},
                    body: 'diff note',
                    created_at: '2026-08-13T10:01:00.000Z',
                    position: {
                        new_path: 'src/index.ts',
                        new_line: 12,
                        head_sha: 'a'.repeat(40),
                    },
                }],
            }];
        },
        async listProjectActivity() {
            return [{
                id: 5,
                project_id: 7,
                action_name: 'commented on',
                target_type: 'note',
                target_title: 'MR !9',
                author_username: 'sprout-bot',
                created_at: '2026-08-13T10:02:00.000Z',
            }];
        },
        async searchProjectNotes() {
            return [{
                id: 6,
                project_id: 7,
                author: {username: 'sprout-bot'},
                body: 'needle in note',
                created_at: '2026-08-13T10:03:00.000Z',
                noteable_type: 'MergeRequest',
                noteable_iid: 9,
                system: false,
            }];
        },
    } as unknown as GitLabClient;
    const api = new GitLabApiService({
        forInvocation() {
            return {client};
        },
    } as unknown as GitLabClientFactory);
    const commit = {repository: 'group/repository', commitSha: 'a'.repeat(40)};

    assert.equal(
        (await api.getCommitMergeRequests(commit, CONTEXT) as {
            pullRequests: readonly unknown[];
        }).pullRequests.length,
        1,
    );
    assert.equal(
        (await api.getCommitNotes(commit, CONTEXT) as {notes: readonly unknown[]})
            .notes.length,
        1,
    );
    assert.equal(
        (await api.getCommitDiffNotes(commit, CONTEXT) as {notes: readonly unknown[]})
            .notes.length,
        1,
    );
    assert.equal(
        (await api.searchProjectActivity({
            repository: 'group/repository',
            currentUser: true,
        }, CONTEXT) as {activity: readonly unknown[]}).activity.length,
        1,
    );
    assert.equal(
        (await api.searchProjectNotes({
            repository: 'group/repository',
            query: 'needle',
            currentUser: true,
        }, CONTEXT) as {notes: readonly unknown[]}).notes.length,
        1,
    );
});

type CommitCall = Readonly<{
    repository: string | number;
    options: Readonly<Record<string, unknown>>;
}>;

function operationsFixture(): {
    operations: GitLabApiService;
    calls: CommitCall[];
} {
    const calls: CommitCall[] = [];
    const client = {
        async listCommits(
            repository: string | number,
            options: Readonly<Record<string, unknown>>,
        ): Promise<readonly unknown[]> {
            calls.push({
                repository,
                options: Object.fromEntries(
                    Object.entries(options).filter(([, value]) => value !== undefined),
                ),
            });
            return [];
        },
    } as unknown as GitLabClient;
    const clients = {
        forInvocation() {
            return {client};
        },
    } as unknown as GitLabClientFactory;
    return {
        operations: new GitLabApiService(clients),
        calls,
    };
}

function tagsFixture(tags: readonly unknown[]): {
    operations: GitLabApiService;
    calls: CommitCall[];
} {
    const calls: CommitCall[] = [];
    const client = {
        async listTags(
            repository: string | number,
            options: Readonly<Record<string, unknown>>,
        ): Promise<readonly unknown[]> {
            calls.push({
                repository,
                options: Object.fromEntries(
                    Object.entries(options).filter(([, value]) => value !== undefined),
                ),
            });
            return tags;
        },
    } as unknown as GitLabClient;
    const clients = {
        forInvocation() {
            return {client};
        },
    } as unknown as GitLabClientFactory;
    return {
        operations: new GitLabApiService(clients),
        calls,
    };
}

void test('finalizing a reviewed draft strips its prefix and refuses a changed head', async () => {
    const reviewedHead = 'a'.repeat(40);
    let currentHead = reviewedHead;
    const editedTitles: string[] = [];
    const client = {
        async searchMergeRequests() { return [{iid: 7, web_url: 'https://gitlab.test/group/repo/-/merge_requests/7'}]; },
        async observe() { return {headSha: currentHead}; },
        async withIdempotencyKey(_key: string, action: () => Promise<unknown>) { return action(); },
        async editMergeRequest(_repository: string, _number: number, options: {title: string}) {
            editedTitles.push(options.title);
            return {iid: 7, web_url: 'https://gitlab.test/group/repo/-/merge_requests/7'};
        },
    } as unknown as GitLabClient;
    const api = new GitLabApiService({forInvocation() { return {client}; }} as unknown as GitLabClientFactory);
    const input = {repository: 'group/repo', title: 'Draft: Implement task', sourceBranch: 'task',
        targetBranch: 'main', draft: false, expectedHeadSha: reviewedHead};
    await api.upsertPullRequest(input, CONTEXT, 'finalize');
    assert.deepEqual(editedTitles, ['Implement task']);
    currentHead = 'b'.repeat(40);
    await assert.rejects(api.upsertPullRequest(input, CONTEXT, 'finalize-stale'),
        (error: unknown) => error instanceof SproutWorkflowFailureError
            && error.workflowFailure.code === 'scm.stale_head'
            && error.workflowFailure.sideEffectState === 'none');
    assert.equal(editedTitles.length, 1);
});

void test('repository search preserves projects with absent or null default branches', async () => {
    const project = {id: 1, name: 'repo', path_with_namespace: 'group/repo',
        description: null, web_url: 'https://gitlab.test/group/repo', visibility: 'private'};
    const client = {async searchRepositories() {
        return [project, {...project, id: 2, default_branch: null}, {...project, id: 3, default_branch: 'main'}];
    }} as unknown as GitLabClient;
    const api = new GitLabApiService({forInvocation() { return {client}; }} as unknown as GitLabClientFactory);
    const result = GitLabRepositorySearchOutputSchema.parse(await api.searchRepositories({perPage: 3}, CONTEXT));
    assert.deepEqual(result.items.map((item) => item.defaultBranch), [null, null, 'main']);
    assert.equal(result.hasNextPage, true);
});
