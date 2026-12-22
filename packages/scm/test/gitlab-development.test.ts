import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SproutWorkflowFailureError} from '@sprout/sdk';
import {z} from '@sprout/sdk/package';
import {
    DevelopmentBranchNameSchema,
    DevelopmentObservationOutputSchema,
    RepositoryRevisionObservationOutputSchema,
} from '../src/contracts/schema-develop';
import type {InvocationContext} from '../src/contracts/schema-primitives';
import {GitLabClientFactory} from '../src/integrations/gitlab/client';
import {GitLabDevelopmentService} from '../src/integrations/gitlab/development';
import {GitLabApiService} from '../src/integrations/gitlab/gitlab-api.service';

const BASE_SHA = 'a'.repeat(40);
const CONNECTION_REF = `sha256:${'1'.repeat(64)}`;
const REPOSITORY = 'group/repository';

void test('development branch validation stays provider-schema compatible', () => {
    for (const valid of ['sprout/change', 'feature.customer-block', 'release-1']) {
        assert.equal(DevelopmentBranchNameSchema.safeParse(valid).success, true);
    }
    for (const invalid of [
        '/absolute',
        '.hidden',
        'feature//change',
        'feature/../change',
        'feature.lock',
        'feature change',
        'feature/',
    ]) {
        assert.equal(DevelopmentBranchNameSchema.safeParse(invalid).success, false);
    }
    const jsonSchema = z.toJSONSchema(DevelopmentBranchNameSchema, {
        target: 'draft-2020-12',
        io: 'input',
    });
    assert.doesNotMatch(JSON.stringify(jsonSchema), /\(\?[=!<]/u);
});

void test('development observation rejects the default target branch before resolving checkout refs', async () => {
    const calls: string[] = [];
    const service = developmentService();

    await assertBranchMatchesTargetFailure(service, calls, {
        repository: REPOSITORY,
        baseRef: null,
        branchName: 'main',
    });
});

void test('development observation rejects an explicit target branch before resolving checkout refs', async () => {
    const calls: string[] = [];
    const service = developmentService();

    await assertBranchMatchesTargetFailure(service, calls, {
        repository: REPOSITORY,
        baseRef: 'release',
        branchName: 'release',
    });
});

void test('development observation emits the exact checkout for a distinct feature branch', async () => {
    const calls: string[] = [];
    const service = developmentService();

    const output = await service.observeDevelopmentTarget({
        repository: REPOSITORY,
        baseRef: null,
        branchName: 'sprout/change',
    }, invocationContext(async (request) => {
        const url = requestUrl(request.input);
        calls.push(url);
        return developmentHost(url);
    }));

    assert.equal(output.observation.targetBranch, 'main');
    assert.equal(output.observation.branchName, 'sprout/change');
    assert.equal(output.observation.branchExists, false);
    assert.equal(output.observation.baseSha, BASE_SHA);
    assert.equal(output.observation.headSha, BASE_SHA);
    assert.deepEqual(output.checkoutSpec, {
        repository: {
            provider: 'gitlab',
            externalId: '42',
            path: REPOSITORY,
        },
        repositoryUrl: `https://gitlab.example.test/${REPOSITORY}.git`,
        base: {ref: 'main', sha: BASE_SHA},
        head: {ref: 'sprout/change', sha: BASE_SHA},
        connectionBindingRef: CONNECTION_REF,
    });
    assert.equal(calls.length, 4);
});

void test('development observation contract accepts the integration output', async () => {
    const output = await developmentService().observeDevelopmentTarget({
        repository: REPOSITORY,
        baseRef: null,
        branchName: 'sprout/change',
    }, invocationContext(async (request) => developmentHost(requestUrl(request.input))));

    assert.deepEqual(
        DevelopmentObservationOutputSchema.parse(output),
        output,
    );
});

void test('repository revision observation reads the default branch without inventing a branch', async () => {
    const calls: string[] = [];
    const output = await developmentService().observeRepositoryRevision({
        repository: REPOSITORY,
        baseRef: null,
    }, invocationContext(async (request) => {
        const url = requestUrl(request.input);
        calls.push(url);
        return developmentHost(url);
    }));

    assert.equal(output.observation.targetBranch, 'main');
    assert.equal(output.observation.branchName, 'main');
    assert.equal(output.observation.branchExists, true);
    assert.equal(output.observation.baseSha, BASE_SHA);
    assert.equal(output.observation.headSha, BASE_SHA);
    assert.equal(output.observation.existingPullRequest, null);
    assert.deepEqual(output.checkoutSpec, {
        repository: {
            provider: 'gitlab',
            externalId: '42',
            path: REPOSITORY,
        },
        repositoryUrl: `https://gitlab.example.test/${REPOSITORY}.git`,
        base: {ref: 'main', sha: BASE_SHA},
        head: {ref: 'main', sha: BASE_SHA},
        connectionBindingRef: CONNECTION_REF,
    });
    assert.match(output.revisionKey, /^sha256:[0-9a-f]{64}$/u);
    assert.deepEqual(calls.filter((url) => url.includes('/merge_requests')), []);
    assert.equal(calls.length, 2, 'a read resolves only the repository and its ref');
});

void test('repository revision observation contract accepts the integration output', async () => {
    const output = await developmentService().observeRepositoryRevision({
        repository: REPOSITORY,
        baseRef: 'main',
    }, invocationContext(async (request) => developmentHost(requestUrl(request.input))));

    assert.deepEqual(
        RepositoryRevisionObservationOutputSchema.parse(output),
        output,
    );
});

void test('repository revision observation fails when the read ref does not exist', async () => {
    await assert.rejects(
        developmentService().observeRepositoryRevision({
            repository: REPOSITORY,
            baseRef: 'missing-branch',
        }, invocationContext(async (request) => developmentHost(requestUrl(request.input)))),
        (error: unknown) => {
            assert.ok(error instanceof SproutWorkflowFailureError);
            assert.equal(error.workflowFailure.code, 'repository_read_ref_missing');
            assert.equal(error.workflowFailure.kind, 'assertion');
            assert.equal(error.workflowFailure.retryable, false);
            assert.equal(error.workflowFailure.sideEffectState, 'none');
            return true;
        },
    );
});

async function assertBranchMatchesTargetFailure(
    service: GitLabDevelopmentService,
    calls: string[],
    input: Readonly<{
        repository: string;
        baseRef: string | null;
        branchName: string;
    }>,
): Promise<void> {
    await assert.rejects(
        service.observeDevelopmentTarget(
            input,
            invocationContext(async (request) => {
                const url = requestUrl(request.input);
                calls.push(url);
                return repositoryOnlyHost(url);
            }),
        ),
        (error: unknown) => {
            assert.ok(error instanceof SproutWorkflowFailureError);
            assert.equal(
                error.workflowFailure.code,
                'development_branch_matches_target',
            );
            assert.equal(error.workflowFailure.kind, 'assertion');
            assert.equal(error.workflowFailure.retryable, false);
            assert.equal(error.workflowFailure.sideEffectState, 'none');
            assert.match(error.message, /must differ from target branch/iu);
            return true;
        },
    );
    assert.equal(calls.length, 1, 'only repository metadata may be read');
}

function developmentService(): GitLabDevelopmentService {
    return new GitLabDevelopmentService(
        new GitLabApiService(new GitLabClientFactory()),
    );
}

function invocationContext(
    invoke: InvocationContext['host']['invoke'],
): InvocationContext {
    return {
        signal: new AbortController().signal,
        host: {invoke},
        package: {
            name: '@sprout/scm',
            version: '1.0.0',
            configRevision: 'test',
        },
        integration: {
            provider: 'gitlab',
            config: {
                baseUrl: 'https://gitlab.example.test',
                requestTimeoutMs: 10_000,
            },
            credential: {
                authType: 'pat_bearer',
                accessToken: 'test-token',
                refreshToken: null,
                expiresAt: null,
                scopes: null,
                accountId: 'sprout-bot',
            },
            connection: {
                ref: CONNECTION_REF,
                packageName: '@sprout/scm',
                packageVersion: '1.0.0',
                credentialSchemaVersion: 1,
                configRevision: 'test',
            },
        },
    };
}

function repositoryOnlyHost(url: string): unknown {
    if (new URL(url).pathname.endsWith('/api/v4/projects/group%2Frepository')) {
        return jsonResponse(repositoryPayload());
    }
    throw new Error(`Unexpected GitLab request: ${url}`);
}

function developmentHost(url: string): unknown {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/api/v4/projects/group%2Frepository')) {
        return jsonResponse(repositoryPayload());
    }
    if (parsed.pathname.endsWith('/repository/branches')) {
        return jsonResponse(parsed.searchParams.get('search') === 'main'
            ? [{name: 'main', commit: {id: BASE_SHA}}]
            : []);
    }
    if (parsed.pathname.endsWith('/merge_requests')) {
        assert.equal(parsed.searchParams.get('state'), 'opened');
        return jsonResponse([]);
    }
    throw new Error(`Unexpected GitLab request: ${url}`);
}

function repositoryPayload(): Record<string, unknown> {
    return {
        id: 42,
        name: 'repository',
        path_with_namespace: REPOSITORY,
        description: 'SCM package',
        web_url: `https://gitlab.example.test/${REPOSITORY}`,
        default_branch: 'main',
        visibility: 'private',
    };
}

function jsonResponse(body: unknown): Record<string, unknown> {
    return {
        status: 200,
        headers: {'content-type': 'application/json'},
        body: JSON.stringify(body),
    };
}

function requestUrl(input: unknown): string {
    assert.ok(typeof input === 'object' && input !== null);
    const url = Reflect.get(input, 'url');
    assert.equal(typeof url, 'string');
    return url;
}

void test('merge request CI evidence must identify the current head revision', async () => {
    for (const sha of [undefined, null, 'b'.repeat(40), BASE_SHA]) {
        const context = invocationContext(async (request) => {
            const url = requestUrl(request.input);
            const pathname = new URL(url).pathname;
            if (pathname.endsWith('/pipelines')) return jsonResponse([{id: 12, status: 'success', sha}]);
            if (pathname.endsWith('/discussions')) return jsonResponse([]);
            if (pathname.endsWith('/merge_requests/1')) return jsonResponse({
                project_id: 42, title: 'Compress photos', state: 'opened', source_branch: 'feature',
                target_branch: 'main', diff_refs: {base_sha: BASE_SHA, start_sha: BASE_SHA, head_sha: BASE_SHA},
            });
            return repositoryOnlyHost(url);
        });
        const observation = await new GitLabClientFactory().forInvocation(context).client.observe(REPOSITORY, 1);
        assert.equal(observation.requiredChecksPresent, sha === BASE_SHA);
        assert.equal(observation.checksStatus, sha === BASE_SHA ? 'success' : 'unknown');
    }
});

void test('CI wait returns terminal or changed-head evidence immediately and respects cancellation', async () => {
    for (const scenario of [
        {status: 'success', head: BASE_SHA},
        {status: 'failed', head: BASE_SHA},
        {status: 'running', head: 'b'.repeat(40)},
        {status: 'running', head: BASE_SHA},
    ]) {
        let reads = 0;
        const context = invocationContext(async (request) => {
            const url = requestUrl(request.input);
            const pathname = new URL(url).pathname;
            if (pathname.endsWith('/pipelines')) return jsonResponse([{id: 12, status: scenario.status, sha: scenario.head}]);
            if (pathname.endsWith('/discussions')) return jsonResponse([]);
            if (pathname.includes('/repository/branches/')) return jsonResponse({name: 'main', commit: {id: BASE_SHA}});
            if (pathname.endsWith('/merge_requests/1')) {
                reads += 1;
                return jsonResponse({project_id: 42, title: 'Photos', state: 'opened', source_branch: 'feature',
                    target_branch: 'main', diff_refs: {base_sha: BASE_SHA, start_sha: BASE_SHA, head_sha: scenario.head}});
            }
            return repositoryOnlyHost(url);
        });
        const service = new GitLabApiService(new GitLabClientFactory());
        const result = z.object({observation: z.object({headSha: z.string()})}).parse(
            await service.waitForPullRequestChecks({repository: REPOSITORY, pullRequestNumber: 1,
                expectedHeadSha: BASE_SHA, waitMs: scenario.status === 'running' && scenario.head === BASE_SHA ? 0 : 30_000}, context),
        );
        assert.equal(result.observation.headSha, scenario.head);
        assert.equal(reads, 1);
        const expired = z.object({waitDeadlineReached: z.boolean()}).parse(
            await service.waitForPullRequestChecks({repository: REPOSITORY, pullRequestNumber: 1,
                expectedHeadSha: BASE_SHA, startedAt: '2020-01-01T00:00:00.000Z'}, context),
        );
        assert.equal(expired.waitDeadlineReached, true);
        assert.equal(reads, 2);
        const controller = new AbortController(); controller.abort();
        await assert.rejects(service.waitForPullRequestChecks({repository: REPOSITORY,
            pullRequestNumber: 1, expectedHeadSha: BASE_SHA}, {...context, signal: controller.signal}), /abort/iu);
        assert.equal(reads, 2);
    }
});

void test('final readback waits for transient GitLab mergeability checks without treating them as success', async () => {
    let reads = 0;
    const context = invocationContext(async (request) => {
        const url = requestUrl(request.input);
        const pathname = new URL(url).pathname;
        if (pathname.endsWith('/pipelines')) return jsonResponse([{id: 12, status: 'success', sha: BASE_SHA}]);
        if (pathname.endsWith('/discussions')) return jsonResponse([]);
        if (pathname.includes('/repository/branches/')) return jsonResponse({name: 'main', commit: {id: BASE_SHA}});
        if (pathname.endsWith('/merge_requests/1')) {
            reads += 1;
            return jsonResponse({project_id: 42, title: 'Photos', state: 'opened', source_branch: 'feature',
                target_branch: 'main', detailed_merge_status: reads === 1 ? 'checking' : 'mergeable',
                diff_refs: {base_sha: BASE_SHA, start_sha: BASE_SHA, head_sha: BASE_SHA}});
        }
        return repositoryOnlyHost(url);
    });
    const result = z.object({observation: z.object({detailedMergeStatus: z.string()})}).parse(
        await new GitLabApiService(new GitLabClientFactory()).waitForPullRequestChecks({
            repository: REPOSITORY, pullRequestNumber: 1, expectedHeadSha: BASE_SHA,
            requireMergeable: true, waitMs: 50,
        }, context),
    );
    assert.equal(reads, 2);
    assert.equal(result.observation.detailedMergeStatus, 'mergeable');
});
