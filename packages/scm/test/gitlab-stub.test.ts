import assert from 'node:assert/strict';
import {execFile, execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {promisify} from 'node:util';
import {z} from '@sprout/sdk/package';
import {
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
    SPROUT_INTEGRATION_HTTP_OPERATION,
    type SproutHostCapabilityRequest,
} from '@sprout/sdk';
import {GitLabClient} from '../src/integrations/gitlab/client';
import {
    startGitLabStub,
    type GitLabStubHandle,
    type GitLabStubOptions,
} from '../src/integrations/gitlab/stub';

const PROJECT_PATH = 'sprout/fulfillment';
const ACCESS_TOKEN = 'stub-access-token';
const temporaryRoots: string[] = [];
const openStubs: GitLabStubHandle[] = [];

after(async () => {
    for (const stub of openStubs) await stub.close();
    for (const root of temporaryRoots) rmSync(root, {recursive: true, force: true});
});

const execFileAsync = promisify(execFile);

// The global git config on a developer machine may route HTTP through a proxy,
// and both config files are neutralised so a clone always reaches the stub.
const GIT_ENV = {
    GIT_AUTHOR_NAME: 'Stub',
    GIT_AUTHOR_EMAIL: 'stub@example.test',
    GIT_COMMITTER_NAME: 'Stub',
    GIT_COMMITTER_EMAIL: 'stub@example.test',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    no_proxy: '*',
    NO_PROXY: '*',
} as const;

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {...process.env, ...GIT_ENV},
    }).toString();
}

// Anything that talks to the stub must not block the event loop, or the server
// in this same process can never answer it.
async function gitAsync(cwd: string, ...args: string[]): Promise<string> {
    return gitAsyncWithEnv(cwd, {}, ...args);
}

async function gitAsyncWithEnv(
    cwd: string,
    extraEnv: Readonly<Record<string, string>>,
    ...args: string[]
): Promise<string> {
    const {stdout} = await execFileAsync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {...process.env, ...GIT_ENV, ...extraEnv},
    });
    return stdout;
}

async function gitAuthenticatedAsync(
    cwd: string,
    stub: GitLabStubHandle,
    ...args: string[]
): Promise<string> {
    return gitAuthenticatedWithEnv(cwd, stub, {}, ACCESS_TOKEN, ...args);
}

async function gitAuthenticatedWithEnv(
    cwd: string,
    stub: GitLabStubHandle,
    extraEnv: Readonly<Record<string, string>>,
    accessToken: string,
    ...args: string[]
): Promise<string> {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gitlab-stub-credentials-'));
    temporaryRoots.push(root);
    const credentialFile = path.join(root, 'credentials');
    const credentialUrl = new URL(stub.baseUrl);
    credentialUrl.username = 'oauth2';
    credentialUrl.password = accessToken;
    writeFileSync(credentialFile, `${credentialUrl.toString()}\n`);
    chmodSync(credentialFile, 0o600);
    return gitAsyncWithEnv(
        cwd,
        extraEnv,
        '-c',
        `credential.helper=store --file=${credentialFile}`,
        ...args,
    );
}

function createTlsMaterial(host: string): {
    tls: NonNullable<GitLabStubOptions['tls']>;
    caFile: string;
} {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gitlab-stub-tls-'));
    temporaryRoots.push(root);
    const caKey = path.join(root, 'ca.key');
    const caCert = path.join(root, 'ca.crt');
    const serverKey = path.join(root, 'server.key');
    const serverRequest = path.join(root, 'server.csr');
    const serverCert = path.join(root, 'server.crt');
    const extensions = path.join(root, 'server.ext');
    execFileSync('openssl', [
        'ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', caKey,
    ], {stdio: 'ignore'});
    execFileSync('openssl', [
        'req', '-x509', '-new', '-sha256', '-days', '2',
        '-key', caKey,
        '-out', caCert,
        '-subj', '/CN=Sprout GitLab Stub Test CA',
        '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
        '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ], {stdio: 'ignore'});
    execFileSync('openssl', [
        'req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
        '-nodes', '-keyout', serverKey, '-out', serverRequest,
        '-subj', '/CN=Sprout GitLab Stub',
    ], {stdio: 'ignore'});
    writeFileSync(extensions, [
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature,keyAgreement',
        'extendedKeyUsage=serverAuth',
        `subjectAltName=IP:${host}`,
        '',
    ].join('\n'));
    execFileSync('openssl', [
        'x509', '-req',
        '-in', serverRequest,
        '-CA', caCert,
        '-CAkey', caKey,
        '-set_serial', `0x${randomBytes(16).toString('hex')}`,
        '-out', serverCert,
        '-days', '2',
        '-sha256',
        '-extfile', extensions,
    ], {stdio: 'ignore'});
    return {
        tls: {key: readFileSync(serverKey), cert: readFileSync(serverCert)},
        caFile: caCert,
    };
}

// Builds the layout GitLab serves: a bare `<root>/<project>.git` with a target
// branch and a source branch that is one commit ahead.
function seedRepository(): {repositoryRoot: string; headMessage: string} {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gitlab-stub-'));
    temporaryRoots.push(root);
    const work = path.join(root, 'work');
    execFileSync('mkdir', ['-p', work]);
    git(work, 'init', '--initial-branch', 'main', '.');
    writeFileSync(path.join(work, 'README.md'), '# fulfillment\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'base commit');
    git(work, 'checkout', '-b', 'feature');
    writeFileSync(path.join(work, 'feature.txt'), 'new behaviour\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'head commit');
    const bare = path.join(root, `${PROJECT_PATH}.git`);
    execFileSync('mkdir', ['-p', path.dirname(bare)]);
    git(root, 'clone', '--bare', work, bare);
    return {repositoryRoot: root, headMessage: 'head commit'};
}

async function startStub(
    repositoryRoot: string,
    overrides: Record<string, unknown> = {},
): Promise<GitLabStubHandle> {
    const stub = await startGitLabStub({
        repositoryRoot,
        host: '127.0.0.1',
        scenario: {
            projectPath: PROJECT_PATH,
            accessToken: ACCESS_TOKEN,
            mergeRequest: {
                title: 'Add fulfillment behaviour',
                sourceBranch: 'feature',
                targetBranch: 'main',
            },
            pipelines: [{id: 1, status: 'success'}],
            discussions: [{
                id: 'discussion-1',
                notes: [{body: 'Please rename this helper.'}],
            }],
            ...overrides,
        },
    });
    openStubs.push(stub);
    return stub;
}

function fetchHost(): (request: SproutHostCapabilityRequest) => Promise<unknown> {
    return async (request) => {
        assert.equal(request.capability, SPROUT_INTEGRATION_HTTP_CAPABILITY);
        assert.equal(request.operation, SPROUT_INTEGRATION_HTTP_OPERATION);
        const input = request.input as {
            url: string;
            method: string;
            headers: Record<string, string>;
            body?: string;
        };
        const response = await fetch(input.url, {
            method: input.method,
            headers: input.headers,
            ...(input.body === undefined ? {} : {body: input.body}),
        });
        return {
            status: response.status,
            headers: {},
            body: await response.text(),
        };
    };
}

function requireMergeRequestIid(stub: GitLabStubHandle): number {
    assert.notEqual(stub.mergeRequestIid, null);
    return stub.mergeRequestIid as number;
}

function client(
    stub: GitLabStubHandle,
    invoke: (request: SproutHostCapabilityRequest) => Promise<unknown> = fetchHost(),
): GitLabClient {
    return new GitLabClient(
        {baseUrl: stub.baseUrl, requestTimeoutMs: 10_000},
        {
            authType: 'pat_bearer',
            accessToken: ACCESS_TOKEN,
            refreshToken: null,
            expiresAt: null,
            scopes: null,
            accountId: 'sprout-bot',
        },
        {invoke},
        new AbortController().signal,
    );
}

void test('GitLab stub answers the real client with diff refs taken from the served repository', async () => {
    const {repositoryRoot} = seedRepository();
    const stub = await startStub(repositoryRoot);

    const observation = await client(stub).observe(PROJECT_PATH, requireMergeRequestIid(stub));

    assert.equal(observation.headSha, stub.headSha);
    assert.equal(observation.baseSha, stub.baseSha);
    assert.notEqual(stub.baseSha, stub.headSha);
    assert.equal(observation.discussions.length, 1);
});

void test('GitLab stub returns one branch as an object', async () => {
    const {repositoryRoot} = seedRepository();
    const stub = await startStub(repositoryRoot);

    const branch = await client(stub).branch(PROJECT_PATH, 'main');

    assert.equal(branch.name, 'main');
    assert.equal(branch.commit.id, stub.baseSha);
});

void test('GitLab diff evidence proves complete patches and exact before/after revisions', async () => {
    const {repositoryRoot} = seedRepository();
    const stub = await startStub(repositoryRoot);
    const evidence = await client(stub).mergeRequestDiff(PROJECT_PATH, requireMergeRequestIid(stub));
    assert.equal(evidence.complete, true);
    assert.equal(evidence.baseSha, stub.baseSha);
    assert.equal(evidence.headSha, stub.headSha);
    assert.ok(evidence.changes.length > 0);
    assert.ok(evidence.changes.every(change => /^@@ /mu.test(change.diff ?? '')));
});

void test('GitLab diff completeness fails closed on provider truncation, missing counts or moving revisions', async () => {
    const {repositoryRoot} = seedRepository();
    const stub = await startStub(repositoryRoot);
    for (const mode of ['missing_count', 'count_mismatch', 'collapsed', 'too_large', 'missing_flags', 'missing_kind',
        'contradictory_kind', 'unmarked_rename', 'truncated_patch', 'head_changed', 'base_changed']) {
        let observations = 0;
        const read = fetchHost();
        const api = client(stub, async (request) => {
            const input = z.object({url: z.string()}).loose().parse(request.input);
            const response = z.object({status: z.number(), headers: z.record(z.string(), z.string()), body: z.string()}).parse(await read(request));
            if (/\/merge_requests\/\d+$/u.test(new URL(input.url).pathname)) {
                observations++;
                const body = z.record(z.string(), z.unknown()).parse(JSON.parse(response.body));
                if (mode === 'missing_count') delete body.changes_count;
                if (mode === 'count_mismatch') body.changes_count = '999';
                if (observations === 2 && (mode === 'head_changed' || mode === 'base_changed')) {
                    const refs = z.record(z.string(), z.string()).parse(body.diff_refs);
                    refs[mode === 'head_changed' ? 'head_sha' : 'base_sha'] = 'f'.repeat(40);
                    body.diff_refs = refs;
                }
                return {...response, body: JSON.stringify(body)};
            }
            if (new URL(input.url).pathname.endsWith('/diffs')) {
                const files = z.array(z.record(z.string(), z.unknown())).parse(JSON.parse(response.body));
                if (mode === 'collapsed' || mode === 'too_large') {
                    return {...response, body: JSON.stringify(files.map(file => ({...file, [mode]: true})))};
                }
                if (mode === 'missing_flags') {
                    for (const file of files) { delete file.collapsed; delete file.too_large; }
                    return {...response, body: JSON.stringify(files)};
                }
                if (mode === 'missing_kind') {
                    for (const file of files) { delete file.new_file; delete file.deleted_file; delete file.renamed_file; }
                    return {...response, body: JSON.stringify(files)};
                }
                if (mode === 'contradictory_kind') {
                    return {...response, body: JSON.stringify(files.map(file => ({...file, new_file: true, renamed_file: true})))};
                }
                if (mode === 'unmarked_rename') {
                    return {...response, body: JSON.stringify(files.map(file => ({...file, renamed_file: false, old_path: 'other.ts'})))};
                }
                if (mode === 'truncated_patch') {
                    return {...response, body: JSON.stringify(files.map(file => ({...file, diff: '@@ -1,2 +1,2 @@\n-one\n+two\n'})))};
                }
            }
            return response;
        });
        assert.equal((await api.mergeRequestDiff(PROJECT_PATH, requireMergeRequestIid(stub))).complete, false, mode);
    }
});

void test('GitLab stub lists scenario tags with commits resolved from the repository', async () => {
    const {repositoryRoot} = seedRepository();
    const stub = await startStub(repositoryRoot, {
        tags: [
            {
                name: 'v1.0.0',
                ref: 'main',
                message: 'Release 1.0.0',
                protected: true,
                releaseDescription: 'First release.',
            },
            {name: 'nightly'},
        ],
    });

    const tags = await client(stub).listTags(
        PROJECT_PATH,
        {perPage: 10, maxPages: 1},
    ) as unknown as readonly Readonly<{
        name: string;
        message: string | null;
        commit: Readonly<{id: string}> | null;
    }>[];

    assert.deepEqual(tags.map((tag) => ({
        name: tag.name,
        message: tag.message,
        commitId: tag.commit?.id ?? null,
    })), [
        {name: 'v1.0.0', message: 'Release 1.0.0', commitId: stub.baseSha},
        {name: 'nightly', message: null, commitId: null},
    ]);
});

void test('GitLab stub rejects a request that carries no valid token', async () => {
    const {repositoryRoot} = seedRepository();
    const stub = await startStub(repositoryRoot);

    const anonymous = await fetch(`${stub.baseUrl}/api/v4/user`);
    const authorized = await fetch(`${stub.baseUrl}/api/v4/user`, {
        headers: {Authorization: `Bearer ${ACCESS_TOKEN}`},
    });

    assert.equal(anonymous.status, 401);
    assert.equal(authorized.status, 200);
    assert.deepEqual(await authorized.json(), {
        id: 1_001,
        username: 'sprout-bot',
        name: 'Sprout Eval',
        email: 'sprout-eval@example.test',
        commit_email: 'sprout-eval@example.test',
    });
});

void test('GitLab stub serves the repository over git smart HTTP', async () => {
    const {repositoryRoot, headMessage} = seedRepository();
    const stub = await startStub(repositoryRoot);
    const destination = mkdtempSync(path.join(os.tmpdir(), 'gitlab-stub-clone-'));
    temporaryRoots.push(destination);

    await gitAuthenticatedAsync(
        destination,
        stub,
        'clone',
        `${stub.baseUrl}/${PROJECT_PATH}.git`,
        'checkout',
    );
    const cloned = path.join(destination, 'checkout');

    assert.equal(git(cloned, 'rev-parse', 'origin/feature').trim(), stub.headSha);
    assert.equal(git(cloned, 'rev-parse', 'origin/main').trim(), stub.baseSha);
    assert.match(git(cloned, 'log', '-1', '--format=%s', 'origin/feature'), new RegExp(headMessage, 'u'));
});

void test('GitLab stub HTTPS smart transport requires its CA and exact Git credentials', async () => {
    const {repositoryRoot} = seedRepository();
    const tls = createTlsMaterial('127.0.0.1');
    const stub = await startGitLabStub({
        repositoryRoot,
        host: '127.0.0.1',
        tls: tls.tls,
        scenario: {
            projectPath: PROJECT_PATH,
            accessToken: ACCESS_TOKEN,
            mergeRequest: {
                title: 'Secure transport',
                sourceBranch: 'feature',
                targetBranch: 'main',
            },
        },
    });
    openStubs.push(stub);
    const remote = `${stub.baseUrl}/${PROJECT_PATH}.git`;
    const destination = mkdtempSync(path.join(os.tmpdir(), 'gitlab-stub-secure-clone-'));
    temporaryRoots.push(destination);

    await assert.rejects(
        gitAuthenticatedWithEnv(destination, stub, {}, ACCESS_TOKEN, 'ls-remote', remote),
        /certificate|SSL/iu,
    );
    await assert.rejects(
        gitAsyncWithEnv(destination, {GIT_SSL_CAINFO: tls.caFile}, 'ls-remote', remote),
        /Authentication failed|could not read Username/iu,
    );
    await assert.rejects(
        gitAuthenticatedWithEnv(
            destination,
            stub,
            {GIT_SSL_CAINFO: tls.caFile},
            'wrong-token',
            'ls-remote',
            remote,
        ),
        /Authentication failed|could not read Username/iu,
    );
    const refs = await gitAuthenticatedWithEnv(
        destination,
        stub,
        {GIT_SSL_CAINFO: tls.caFile},
        ACCESS_TOKEN,
        'ls-remote',
        remote,
    );

    assert.match(stub.baseUrl, /^https:\/\//u);
    assert.match(refs, new RegExp(stub.headSha, 'u'));
});

void test('GitLab stub records publication, resolution and approval as observable state', async () => {
    const {repositoryRoot} = seedRepository();
    const stub = await startStub(repositoryRoot);
    const api = client(stub);

    await api.createGeneralComment(PROJECT_PATH, requireMergeRequestIid(stub), 'Review summary.', 'key-1');
    await api.resolveDiscussion(PROJECT_PATH, requireMergeRequestIid(stub), 'discussion-1', 'key-2');
    await api.approve(PROJECT_PATH, requireMergeRequestIid(stub), stub.headSha, 'key-3');

    const state = stub.state();
    assert.equal(state.publishedNotes.length, 1);
    assert.equal(state.publishedNotes[0]?.body, 'Review summary.');
    assert.deepEqual(state.resolvedDiscussionIds, ['discussion-1']);
    assert.deepEqual(state.approvedShas, [stub.headSha]);
    assert.deepEqual(
        await api.approvalState(PROJECT_PATH, requireMergeRequestIid(stub)),
        {
            approvedByCurrentUser: true,
            username: 'sprout-bot',
            approvalsRequired: null,
            approvalsLeft: null,
            approvedBy: [{id: '1001', username: null, name: null}],
        },
    );
});

void test('GitLab fixture appends new discussions at the same head without resetting mutation history', async () => {
    const {repositoryRoot} = seedRepository();
    const stub = await startStub(repositoryRoot);
    const api = client(stub);
    const iid = requireMergeRequestIid(stub);
    await api.createGeneralComment(PROJECT_PATH, iid, 'Earlier published summary.', 'append-prior-note');
    await api.resolveDiscussion(PROJECT_PATH, iid, 'discussion-1', 'append-prior-resolution');
    await api.approve(PROJECT_PATH, iid, stub.headSha, 'append-prior-approval');
    const before = stub.state();
    const receipt = await stub.appendDiscussions({mergeRequestIid: iid, expectedHeadSha: stub.headSha,
        discussions: [{id: 'discussion-after-review', notes: [{body: 'Please validate the customer ID.'}]}]});
    assert.deepEqual(receipt, {mergeRequestIid: iid, headSha: stub.headSha,
        discussionIds: ['discussion-after-review'], stateBefore: before});
    assert.deepEqual(stub.state(), before);
    const observation = await api.observe(PROJECT_PATH, iid);
    assert.equal(observation.headSha, stub.headSha);
    assert.ok(observation.discussions.some(({id, resolved}) => id === 'discussion-after-review' && !resolved));
    assert.ok(observation.discussions.some(({id, resolved}) => id === 'discussion-1' && resolved));
    assert.equal(await stub.branchSha('feature'), stub.headSha);
});

void test('GitLab discussion fixture rejects stale heads and duplicate IDs without partial changes', async () => {
    const {repositoryRoot} = seedRepository();
    const stub = await startStub(repositoryRoot);
    const api = client(stub);
    const iid = requireMergeRequestIid(stub);
    const before = await api.observe(PROJECT_PATH, iid);
    const valid = {mergeRequestIid: iid, expectedHeadSha: stub.headSha,
        discussions: [{id: 'new-discussion', notes: [{body: 'New request.'}]}]};
    await assert.rejects(stub.appendDiscussions({...valid, expectedHeadSha: 'f'.repeat(40)}), /head changed/u);
    await assert.rejects(stub.appendDiscussions({...valid, mergeRequestIid: 404}), /existing merge request/u);
    await assert.rejects(stub.appendDiscussions({...valid, discussions: [...valid.discussions, ...valid.discussions]}), /unique/u);
    await assert.rejects(stub.appendDiscussions({...valid, discussions: [...valid.discussions,
        {id: 'discussion-1', notes: [{body: 'Replacement must be refused.'}]}]}), /existing ID/u);
    assert.deepEqual(await api.observe(PROJECT_PATH, iid), before);
    await stub.appendDiscussions(valid);
    await assert.rejects(stub.appendDiscussions(valid), /existing ID/u);
    assert.equal((await api.observe(PROJECT_PATH, iid)).discussions.filter(({id}) => id === 'new-discussion').length, 1);
});

void test('GitLab client publishes positioned discussions as JSON', async () => {
    const {repositoryRoot} = seedRepository();
    const stub = await startStub(repositoryRoot);
    const api = client(stub);
    const observation = await api.observe(PROJECT_PATH, requireMergeRequestIid(stub));

    const created = await api.createDiffComment(
        PROJECT_PATH,
        requireMergeRequestIid(stub),
        {
            body: 'Inline review finding.',
            path: 'feature.txt',
            line: 1,
            baseSha: observation.baseSha,
            startSha: observation.startSha,
            headSha: observation.headSha,
        },
        'inline-review-key',
    );

    assert.equal(created, true);
    assert.equal(stub.state().publishedNotes.at(-1)?.body, 'Inline review finding.');
    assert.deepEqual(stub.state().publishedNotes.at(-1)?.position, {
        path: 'feature.txt',
        line: 1,
    });
});

void test('GitLab stub refuses to approve a revision that is not the merge request head', async () => {
    const {repositoryRoot} = seedRepository();
    const stub = await startStub(repositoryRoot);

    await assert.rejects(
        client(stub).approve(PROJECT_PATH, requireMergeRequestIid(stub), 'f'.repeat(40), 'key-1'),
        (error: unknown) => error instanceof Error,
    );
    assert.deepEqual(stub.state().approvedShas, []);
});

// The development flow needs a project that has no change yet: it discovers the
// base branch, pushes a feature branch and opens the merge request itself.

function seedBaseOnlyRepository(): string {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gitlab-stub-dev-'));
    temporaryRoots.push(root);
    const work = path.join(root, 'work');
    execFileSync('mkdir', ['-p', work]);
    git(work, 'init', '--initial-branch', 'main', '.');
    writeFileSync(path.join(work, 'README.md'), '# fulfillment\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'base commit');
    const bare = path.join(root, `${PROJECT_PATH}.git`);
    execFileSync('mkdir', ['-p', path.dirname(bare)]);
    git(root, 'clone', '--bare', work, bare);
    return root;
}

async function startBareStub(repositoryRoot: string): Promise<GitLabStubHandle> {
    const stub = await startGitLabStub({
        repositoryRoot,
        host: '127.0.0.1',
        scenario: {projectPath: PROJECT_PATH, accessToken: ACCESS_TOKEN},
    });
    openStubs.push(stub);
    return stub;
}

void test('GitLab stub serves a project that has no merge request yet', async () => {
    const stub = await startBareStub(seedBaseOnlyRepository());
    assert.equal(stub.mergeRequestIid, null);

    const api = client(stub);
    assert.equal((await api.repository(PROJECT_PATH)).default_branch, 'main');
    assert.deepEqual(
        (await api.branches(PROJECT_PATH, {perPage: 20})).map(({name}) => name),
        ['main'],
    );
    assert.deepEqual(
        await api.searchMergeRequests(PROJECT_PATH, {state: 'open'}),
        [],
    );
    assert.deepEqual(stub.state().mergeRequests, []);
});

void test('GitLab stub records ordered pushes to the same branch with their resulting SHAs', async () => {
    const repositoryRoot = seedBaseOnlyRepository();
    const stub = await startBareStub(repositoryRoot);
    const cloned = path.join(repositoryRoot, 'clone');
    await gitAuthenticatedAsync(
        repositoryRoot,
        stub,
        'clone',
        `${stub.baseUrl}/${PROJECT_PATH}.git`,
        cloned,
    );

    await gitAsync(cloned, 'checkout', '-b', 'sprout/change');
    writeFileSync(path.join(cloned, 'feature.txt'), 'implemented\n');
    await gitAsync(cloned, 'add', '.');
    await gitAsync(cloned, 'commit', '-m', 'implement the change');
    await gitAuthenticatedAsync(cloned, stub, 'push', 'origin', 'sprout/change');

    const firstPushed = (await gitAsync(cloned, 'rev-parse', 'HEAD')).trim();
    writeFileSync(path.join(cloned, 'feature.txt'), 'implemented and repaired\n');
    await gitAsync(cloned, 'add', '.');
    await gitAsync(cloned, 'commit', '-m', 'repair the change');
    await gitAuthenticatedAsync(cloned, stub, 'push', 'origin', 'sprout/change');

    assert.deepEqual(stub.state().pushedBranches, ['sprout/change']);
    const pushed = await gitAsync(cloned, 'rev-parse', 'HEAD');
    assert.equal(await stub.branchSha('sprout/change'), pushed.trim());
    assert.notEqual(firstPushed, pushed.trim());
    assert.deepEqual(stub.state().pushEvents, [
        {branch: 'sprout/change', sha: firstPushed},
        {branch: 'sprout/change', sha: pushed.trim()},
    ]);

    // The branch listing is resolved from the repository, so the flow sees the
    // branch it just pushed rather than a snapshot taken at startup.
    assert.deepEqual(
        (await client(stub).branches(PROJECT_PATH, {search: 'sprout/', perPage: 20}))
            .map(({name}) => name),
        ['sprout/change'],
    );
});

void test('GitLab stub opens a merge request and then updates the same one', async () => {
    const repositoryRoot = seedBaseOnlyRepository();
    const stub = await startBareStub(repositoryRoot);
    const cloned = path.join(repositoryRoot, 'clone');
    await gitAuthenticatedAsync(
        repositoryRoot,
        stub,
        'clone',
        `${stub.baseUrl}/${PROJECT_PATH}.git`,
        cloned,
    );
    await gitAsync(cloned, 'checkout', '-b', 'sprout/change');
    writeFileSync(path.join(cloned, 'feature.txt'), 'implemented\n');
    await gitAsync(cloned, 'add', '.');
    await gitAsync(cloned, 'commit', '-m', 'implement the change');
    await gitAuthenticatedAsync(cloned, stub, 'push', 'origin', 'sprout/change');

    const api = client(stub);
    const created = await api.withIdempotencyKey(
        'create-1',
        () => api.createMergeRequest(
            PROJECT_PATH,
            'sprout/change',
            'main',
            'Implement the change',
            {
            title: 'Implement the change',
            description: 'Body.',
            },
        ),
    ) as unknown as Readonly<{
        iid: number;
        diff_refs: Readonly<{head_sha: string}>;
    }>;

    assert.equal(typeof created.iid, 'number');
    // The diff refs come from the repository, so they describe the commit the
    // flow actually pushed rather than a value the scenario asserted.
    assert.equal(created.diff_refs.head_sha, await stub.branchSha('sprout/change'));

    const found = await api.searchMergeRequests(PROJECT_PATH, {
        sourceBranch: 'sprout/change',
        baseBranch: 'main',
        state: 'open',
    });
    assert.deepEqual(found.map(({iid}) => iid), [created.iid]);

    await api.withIdempotencyKey(
        'update-1',
        () => api.editMergeRequest(PROJECT_PATH, created.iid, {
            title: 'Draft: Implement the change',
            description: 'Revised body.',
        }),
    );

    const state = stub.state();
    assert.equal(state.mergeRequests.length, 1, 'the update must not open a second change');
    assert.deepEqual(state.mergeRequests[0], {
        iid: created.iid,
        title: 'Draft: Implement the change',
        description: 'Revised body.',
        sourceBranch: 'sprout/change',
        targetBranch: 'main',
        state: 'opened',
        origin: 'updated',
        mergeCommitSha: null,
    });
});

// A release-shaped project: one base branch, two feature branches that touch
// different files, and one tag the release must bump away from.
function seedReleaseRepository(): {repositoryRoot: string; baseSha: string} {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gitlab-stub-release-'));
    temporaryRoots.push(root);
    const work = path.join(root, 'work');
    execFileSync('mkdir', ['-p', work]);
    git(work, 'init', '--initial-branch', 'master', '.');
    writeFileSync(path.join(work, 'README.md'), '# fulfillment\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'base commit');
    const baseSha = git(work, 'rev-parse', 'HEAD').trim();
    git(work, 'tag', 'v1.4.0', 'master');
    for (const branch of ['feature/one', 'feature/two']) {
        git(work, 'checkout', '-b', branch, 'master');
        writeFileSync(path.join(work, `${branch.replace('/', '-')}.txt`), `${branch}\n`);
        git(work, 'add', '.');
        git(work, 'commit', '-m', `add ${branch}`);
        git(work, 'checkout', 'master');
    }
    const bare = path.join(root, `${PROJECT_PATH}.git`);
    execFileSync('mkdir', ['-p', path.dirname(bare)]);
    git(root, 'clone', '--bare', work, bare);
    return {repositoryRoot: root, baseSha};
}

async function startReleaseStub(repositoryRoot: string): Promise<GitLabStubHandle> {
    const stub = await startGitLabStub({
        repositoryRoot,
        host: '127.0.0.1',
        scenario: {
            projectPath: PROJECT_PATH,
            accessToken: ACCESS_TOKEN,
            defaultBranch: 'master',
            mergeRequests: [
                {
                    iid: 11,
                    title: 'Add one',
                    sourceBranch: 'feature/one',
                    targetBranch: 'master',
                    approved: true,
                },
                {
                    iid: 12,
                    title: 'Add two',
                    sourceBranch: 'feature/two',
                    targetBranch: 'master',
                    approved: false,
                },
            ],
            pipelines: [{id: 1, status: 'success'}],
            tags: [{name: 'v1.4.0', ref: 'v1.4.0'}],
        },
    });
    openStubs.push(stub);
    return stub;
}

void test('GitLab stub serves several seeded merge requests with their own approval state', async () => {
    const {repositoryRoot} = seedReleaseRepository();
    const stub = await startReleaseStub(repositoryRoot);
    const api = client(stub);

    assert.equal(stub.mergeRequestIid, 11);
    assert.deepEqual(
        (await api.searchMergeRequests(PROJECT_PATH, {state: 'open'})).map(({iid}) => iid),
        [11, 12],
    );
    assert.deepEqual(
        (await api.searchMergeRequests(PROJECT_PATH, {
            sourceBranch: 'feature/two',
            baseBranch: 'master',
            state: 'open',
        })).map(({iid}) => iid),
        [12],
    );
    const approved = await api.approvalState(PROJECT_PATH, 11);
    const unapproved = await api.approvalState(PROJECT_PATH, 12);

    assert.deepEqual(
        {required: approved.approvalsRequired, left: approved.approvalsLeft},
        {required: 1, left: 0},
    );
    assert.deepEqual(
        {required: unapproved.approvalsRequired, left: unapproved.approvalsLeft},
        {required: 1, left: 1},
    );
    assert.equal(approved.approvedByCurrentUser, true);
    assert.equal(unapproved.approvedByCurrentUser, false);
});

void test('GitLab stub refuses a scenario that declares both merge request shapes', async () => {
    const {repositoryRoot} = seedReleaseRepository();
    await assert.rejects(
        startGitLabStub({
            repositoryRoot,
            host: '127.0.0.1',
            scenario: {
                projectPath: PROJECT_PATH,
                accessToken: ACCESS_TOKEN,
                defaultBranch: 'master',
                mergeRequest: {
                    title: 'One',
                    sourceBranch: 'feature/one',
                    targetBranch: 'master',
                },
                mergeRequests: [{
                    iid: 2,
                    title: 'Two',
                    sourceBranch: 'feature/two',
                    targetBranch: 'master',
                }],
            },
        }),
        /mutually exclusive/u,
    );
});

void test('GitLab stub creates a branch from a ref and refuses to create it twice', async () => {
    const {repositoryRoot, baseSha} = seedReleaseRepository();
    const stub = await startReleaseStub(repositoryRoot);
    const api = client(stub);

    await api.createBranch(PROJECT_PATH, 'release/1.5.0', 'master');

    assert.equal(await stub.branchSha('release/1.5.0'), baseSha);
    assert.deepEqual(stub.state().createdBranches, [
        {name: 'release/1.5.0', ref: 'master', sha: baseSha},
    ]);
    await assert.rejects(
        api.createBranch(PROJECT_PATH, 'release/1.5.0', 'master'),
        (error: unknown) => error instanceof Error,
    );
    await assert.rejects(
        api.createBranch(PROJECT_PATH, 'release/1.6.0', 'no-such-ref'),
        (error: unknown) => error instanceof Error,
    );
});

void test('GitLab stub retargets, merges and tags a release in the served repository', async () => {
    const {repositoryRoot, baseSha} = seedReleaseRepository();
    const stub = await startReleaseStub(repositoryRoot);
    const api = client(stub);
    await api.createBranch(PROJECT_PATH, 'release/1.5.0', 'master');

    for (const iid of [11, 12]) {
        await api.withIdempotencyKey(
            `retarget-${iid}`,
            () => api.editMergeRequest(PROJECT_PATH, iid, {targetBranch: 'release/1.5.0'}),
        );
        const retargeted = await api.observe(PROJECT_PATH, iid);
        assert.equal(retargeted.targetBranch, 'release/1.5.0');
        // The diff refs follow the new target rather than a value cached at startup.
        assert.equal(retargeted.baseSha, await stub.branchSha('release/1.5.0'));
        await api.withIdempotencyKey(
            `merge-${iid}`,
            () => api.mergeMergeRequest(PROJECT_PATH, iid, {sha: retargeted.headSha}),
        );
    }

    const releaseSha = await stub.branchSha('release/1.5.0');
    assert.notEqual(releaseSha, baseSha);
    const merged = await api.observe(PROJECT_PATH, 11);
    assert.equal(merged.merged, true);
    assert.equal(merged.state, 'merged');

    const release = await api.withIdempotencyKey(
        'release-mr',
        () => api.createMergeRequest(
            PROJECT_PATH,
            'release/1.5.0',
            'master',
            '1.5.0 [Smoke] release',
            {title: '1.5.0 [Smoke] release', description: 'Release.'},
        ),
    ) as unknown as Readonly<{iid: number; diff_refs: Readonly<{head_sha: string}>}>;
    const releaseMerge = await api.withIdempotencyKey(
        'release-merge',
        () => api.mergeMergeRequest(PROJECT_PATH, release.iid, {
            sha: release.diff_refs.head_sha,
        }),
    ) as unknown as Readonly<{state: string; merge_commit_sha: string; sha: string}>;

    assert.equal(releaseMerge.state, 'merged');
    assert.match(releaseMerge.merge_commit_sha, /^[0-9a-f]{40}$/u);
    assert.equal(await stub.branchSha('master'), releaseMerge.merge_commit_sha);

    await api.createTag(
        PROJECT_PATH,
        'v1.5.0',
        releaseMerge.merge_commit_sha,
        {message: 'Релиз 1.5.0'},
    );

    const tags = await api.listTags(PROJECT_PATH, {
        search: '^v',
        orderBy: 'version',
        sort: 'desc',
        perPage: 100,
        maxPages: 1,
    }) as unknown as readonly Readonly<{name: string; message: string | null}>[];
    // `^v` is a prefix search and `order_by=version` is numeric, so the newest
    // semantic version tag is the first entry.
    assert.deepEqual(tags.map(({name}) => name), ['v1.5.0', 'v1.4.0']);
    assert.equal(tags[0]?.message, 'Релиз 1.5.0');
    assert.deepEqual(stub.state().createdTags, [{
        name: 'v1.5.0',
        ref: releaseMerge.merge_commit_sha,
        sha: releaseMerge.merge_commit_sha,
        message: 'Релиз 1.5.0',
    }]);
    await assert.rejects(
        api.createTag(PROJECT_PATH, 'v1.5.0', 'master', {message: 'again'}),
        (error: unknown) => error instanceof Error,
    );

    const commits = await api.listCommits(PROJECT_PATH, {
        refName: 'v1.4.0..master',
        perPage: 100,
        maxPages: 1,
    }) as unknown as readonly Readonly<{title: string}>[];
    assert.deepEqual(
        commits.map(({title}) => title).sort(),
        [
            'add feature/one',
            'add feature/two',
            "Merge branch 'feature/one' into 'release/1.5.0'",
            "Merge branch 'feature/two' into 'release/1.5.0'",
            "Merge branch 'release/1.5.0' into 'master'",
        ].sort(),
    );

    const state = stub.state();
    assert.deepEqual(
        state.mergeRequests.map(({iid, state: mergeState, targetBranch}) =>
            ({iid, state: mergeState, targetBranch})),
        [
            {iid: 11, state: 'merged', targetBranch: 'release/1.5.0'},
            {iid: 12, state: 'merged', targetBranch: 'release/1.5.0'},
            {iid: release.iid, state: 'merged', targetBranch: 'master'},
        ],
    );
    assert.deepEqual(state.merges.map(({iid}) => iid), [11, 12, release.iid]);
    assert.equal(state.pushEvents.length, 0);
});

void test('GitLab stub refuses a merge fenced to a stale head', async () => {
    const {repositoryRoot} = seedReleaseRepository();
    const stub = await startReleaseStub(repositoryRoot);
    const api = client(stub);

    await assert.rejects(
        api.mergeMergeRequest(PROJECT_PATH, 11, {sha: 'f'.repeat(40)}),
        (error: unknown) => error instanceof Error,
    );
    assert.equal((await api.observe(PROJECT_PATH, 11)).merged, false);
    assert.deepEqual(stub.state().merges, []);
});
