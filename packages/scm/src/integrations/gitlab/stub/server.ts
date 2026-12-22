import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import {
    createServer as createSecureServer,
    type Server as SecureServer,
} from 'node:https';
import type {AddressInfo} from 'node:net';
import { isIP} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
    GitLabStubScenarioSchema,
    GitLabStubDiscussionAppendSchema,
    GitLabStubDiscussionAppendReceiptSchema,
    type GitLabStubScenario,
    type GitLabStubScenarioInput,
    type GitLabStubState,
    type GitLabStubDiscussionAppend,
    type GitLabStubDiscussionAppendReceipt,
} from './scenario';

type StubMergeRequest = {
    iid: number;
    title: string;
    description: string;
    state: 'opened' | 'closed' | 'merged';
    draft: boolean;
    hasConflicts: boolean;
    detailedMergeStatus: string;
    sourceBranch: string;
    targetBranch: string;
    origin: 'scenario' | 'created' | 'updated';
    approved?: boolean;
    mergeCommitSha: string | null;
};

const API_PREFIX = '/api/v4';
const PROJECT_PREFIX = `${API_PREFIX}/projects/`;
const GIT_SERVICES = new Set(['git-upload-pack', 'git-receive-pack']);
// Every commit the stub writes carries the same identity and timestamp, so a
// merge of identical trees produces the same SHA on every run of a case.
const GIT_WRITE_ENV = {
    GIT_AUTHOR_NAME: 'GitLab Stub',
    GIT_AUTHOR_EMAIL: 'stub@sprout.invalid',
    GIT_COMMITTER_NAME: 'GitLab Stub',
    GIT_COMMITTER_EMAIL: 'stub@sprout.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
} as const;
// A revision the flow asked for reaches `git` as an argument, so only the
// characters a branch, tag, SHA or two-dot range needs are accepted.
const SAFE_REVISION = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,510}(?:\.\.[A-Za-z0-9][A-Za-z0-9._/-]{0,510})?$/u;

export type GitLabStubOptions = {
    readonly scenario: GitLabStubScenarioInput;
    /**
     * Directory laid out the way GitLab serves repositories: it must contain
     * `<projectPath>.git`. The stub never creates or mutates it.
     */
    readonly repositoryRoot: string;
    readonly host?: string;
    readonly port?: number;
    /** Host name containers use to reach the stub, when it differs from `host`. */
    readonly advertisedHost?: string;
    /** Opt-in TLS material for evals that exercise production HTTPS repository auth. */
    readonly tls?: {
        readonly key: string | Buffer;
        readonly cert: string | Buffer;
    };
};

export type GitLabStubHandle = {
    readonly baseUrl: string;
    readonly projectPath: string;
    /** Null when the scenario starts without a merge request. */
    readonly mergeRequestIid: number | null;
    readonly baseSha: string;
    readonly headSha: string;
    state(): GitLabStubState;
    appendDiscussions(request: GitLabStubDiscussionAppend): Promise<GitLabStubDiscussionAppendReceipt>;
    /** Current sha of a branch in the served repository, or null if absent. */
    branchSha(branch: string): Promise<string | null>;
    close(): Promise<void>;
};

type MutableState = {
    nextNoteId: number;
    nextMergeRequestIid: number;
    readonly publishedNotes: {
        id: number;
        body: string;
        discussionId: string | null;
        position: {path: string; line: number} | null;
    }[];
    readonly resolvedDiscussionIds: Set<string>;
    readonly approvedShas: Set<string>;
    readonly replies: Map<string, string[]>;
    readonly mergeRequests: Map<number, StubMergeRequest>;
    readonly pushedBranches: string[];
    readonly pushEvents: {branch: string; sha: string}[];
    readonly createdBranches: {name: string; ref: string; sha: string}[];
    readonly createdTags: {name: string; ref: string; sha: string; message: string}[];
    readonly merges: {
        iid: number;
        targetBranch: string;
        sha: string;
        mergeCommitSha: string;
    }[];
};

type StubServer = Server | SecureServer;

export async function startGitLabStub(
    options: GitLabStubOptions,
): Promise<GitLabStubHandle> {
    const scenario = GitLabStubScenarioSchema.parse(options.scenario);
    const gitDir = path.join(options.repositoryRoot, `${scenario.projectPath}.git`);
    const seeded = scenario.mergeRequest ?? scenario.mergeRequests.at(0);
    // A development case has no merge request yet and no feature branch, so
    // neither ref can be resolved up front. The review case still gets its
    // exact shas; the payload resolves them live so a push is reflected.
    const baseSha = seeded === undefined
        ? await revParse(gitDir, scenario.defaultBranch)
        : await revParse(gitDir, seeded.targetBranch);
    const headSha = seeded === undefined
        ? baseSha
        : await revParse(gitDir, seeded.sourceBranch);
    const mergeRequests = new Map<number, StubMergeRequest>();
    for (const declared of scenario.mergeRequest === undefined
        ? scenario.mergeRequests
        : [scenario.mergeRequest]) {
        mergeRequests.set(declared.iid, {
            ...declared,
            origin: 'scenario',
            mergeCommitSha: null,
        });
    }
    const state: MutableState = {
        nextNoteId: 9_000,
        nextMergeRequestIid: Math.max(0, ...[...mergeRequests.keys()]) + 1,
        publishedNotes: [],
        resolvedDiscussionIds: new Set(
            scenario.discussions
                .filter((discussion) => discussion.notes.every((note) => note.resolved))
                .map((discussion) => discussion.id),
        ),
        approvedShas: new Set(scenario.approvedByCurrentUser ? [headSha] : []),
        replies: new Map(),
        mergeRequests,
        pushedBranches: [],
        pushEvents: [],
        createdBranches: [],
        createdTags: [],
        merges: [],
    };

    const requestListener = (request: IncomingMessage, response: ServerResponse): void => {
        void handle(request, response, {
            scenario,
            state,
            repositoryRoot: options.repositoryRoot,
            gitDir,
            baseSha,
            headSha,
        }).catch(() => {
            respondJson(response, 500, {message: 'stub failure'});
        });
    };
    const server: StubServer = options.tls === undefined
        ? createServer(requestListener)
        : createSecureServer(options.tls, requestListener);
    const host = options.host ?? '0.0.0.0';
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port ?? 0, host, () => {
            server.removeListener('error', reject);
            resolve();
        });
    });
    const port = (server.address() as AddressInfo).port;
    const advertised = options.advertisedHost ?? (host === '0.0.0.0' ? '127.0.0.1' : host);
    const advertisedAuthority = isIP(advertised) === 6 ? `[${advertised}]` : advertised;

    return {
        baseUrl: `${options.tls === undefined ? 'http' : 'https'}://${advertisedAuthority}:${port}`,
        projectPath: scenario.projectPath,
        mergeRequestIid: seeded?.iid ?? null,
        baseSha,
        headSha,
        state: () => snapshotState(state),
        appendDiscussions: async (request) => {
            const parsed = GitLabStubDiscussionAppendSchema.parse(request);
            const mergeRequest = state.mergeRequests.get(parsed.mergeRequestIid);
            if (mergeRequest === undefined || state.mergeRequests.size !== 1) {
                throw new Error('Discussion append requires the single existing merge request.');
            }
            const currentHead = await revParse(gitDir, mergeRequest.sourceBranch);
            if (currentHead !== parsed.expectedHeadSha) throw new Error('Discussion append head changed.');
            const knownIds = new Set([...scenario.discussions.map(({id}) => id),
                ...state.publishedNotes.flatMap(({discussionId}) => discussionId === null ? [] : [discussionId])]);
            if (scenario.discussions.length + parsed.discussions.length > 200
                || parsed.discussions.some(({id}) => knownIds.has(id))) {
                throw new Error('Discussion append exceeds the limit or reuses an existing ID.');
            }
            const receipt = GitLabStubDiscussionAppendReceiptSchema.parse({
                mergeRequestIid: parsed.mergeRequestIid, headSha: currentHead,
                discussionIds: parsed.discussions.map(({id}) => id), stateBefore: snapshotState(state),
            });
            scenario.discussions.push(...parsed.discussions);
            return receipt;
        },
        branchSha: (branch: string) => tryRevParse(gitDir, branch),
        close: () => closeServer(server),
    };
}

type RequestContext = {
    readonly scenario: GitLabStubScenario;
    readonly state: MutableState;
    readonly repositoryRoot: string;
    readonly gitDir: string;
    readonly baseSha: string;
    readonly headSha: string;
};

async function handle(
    request: IncomingMessage,
    response: ServerResponse,
    context: RequestContext,
): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://stub.invalid');
    if (url.pathname === '/__stub/state') {
        respondJson(response, 200, snapshotState(context.state));
        return;
    }
    if (!url.pathname.startsWith(API_PREFIX)) {
        if (!hasValidGitCredentials(request, context.scenario.accessToken)) {
            respondGitUnauthorized(response);
            return;
        }
        await serveGit(request, response, url, context);
        return;
    }
    if (!hasValidToken(request, context.scenario.accessToken)) {
        respondJson(response, 401, {message: '401 Unauthorized'});
        return;
    }
    await serveApi(request, response, url, context);
}

async function serveApi(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    context: RequestContext,
): Promise<void> {
    const {scenario, state} = context;
    const method = request.method ?? 'GET';
    if (url.pathname === `${API_PREFIX}/user` && method === 'GET') {
        respondJson(response, 200, scenario.currentUser);
        return;
    }
    const route = parseProjectRoute(
        url.pathname,
        scenario.projectId,
        scenario.projectPath,
    );
    if (route === null) {
        respondJson(response, 404, {message: '404 Not Found'});
        return;
    }
    if (route.suffix === '' && method === 'GET') {
        respondJson(response, 200, projectPayload(scenario));
        return;
    }
    const branchRoute = /^repository\/branches\/(.+)$/u.exec(route.suffix);
    if (branchRoute !== null && method === 'GET') {
        const branchName = decodeURIComponent(branchRoute[1]);
        const branch = (await listBranches(context.gitDir))
            .find(({name}) => name === branchName);
        if (branch === undefined) {
            respondJson(response, 404, {message: '404 Branch Not Found'});
            return;
        }
        respondJson(response, 200, branchPayload(context, branch));
        return;
    }
    if (route.suffix === 'repository/branches' && method === 'GET') {
        respondJson(response, 200, await branchesPayload(context, url));
        return;
    }
    if (route.suffix === 'repository/branches' && method === 'POST') {
        await createBranch(context, response, await readParams(request, url));
        return;
    }
    if (route.suffix.split('?')[0] === 'repository/commits' && method === 'GET') {
        await respondCommits(context, response, url);
        return;
    }
    if (route.suffix === 'repository/tags' && method === 'GET') {
        respondJson(response, 200, await tagsPayload(context, url));
        return;
    }
    if (route.suffix === 'repository/tags' && method === 'POST') {
        await createTag(context, response, await readParams(request, url));
        return;
    }
    if (route.suffix.startsWith('merge_requests?') || route.suffix === 'merge_requests') {
        if (method === 'GET') {
            respondJson(response, 200, await searchMergeRequestsPayload(context, url));
            return;
        }
        if (method === 'POST') {
            const body = await readJsonBody(request);
            const created = createMergeRequest(state, body);
            respondJson(response, 201, await mergeRequestPayload(context, created));
            return;
        }
        respondJson(response, 404, {message: '404 Not Found'});
        return;
    }

    const perMergeRequest = /^merge_requests\/(\d+)(?:\/(.*))?$/u
        .exec(route.suffix.split('?')[0] ?? '');
    if (perMergeRequest === null) {
        respondJson(response, 404, {message: '404 Not Found'});
        return;
    }
    const mergeRequest = state.mergeRequests.get(Number(perMergeRequest[1]));
    if (mergeRequest === undefined) {
        respondJson(response, 404, {message: '404 Merge Request Not Found'});
        return;
    }
    const tail = perMergeRequest[2] ?? '';

    if (tail === '' && method === 'GET') {
        respondJson(response, 200, await mergeRequestPayload(context, mergeRequest));
        return;
    }
    if (tail === 'diffs' && method === 'GET') {
        const diffs = await mergeRequestDiffPayload(context, mergeRequest);
        const perPage = Math.min(100, Math.max(1, Number(url.searchParams.get('per_page') ?? 100)));
        const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
        const next = page * perPage < diffs.length ? String(page + 1) : '';
        response.setHeader('x-next-page', next);
        respondJson(response, 200, diffs.slice((page - 1) * perPage, page * perPage));
        return;
    }
    if (tail === '' && method === 'PUT') {
        const body = await readParams(request, url);
        const updated = updateMergeRequest(state, mergeRequest, body);
        respondJson(response, 200, await mergeRequestPayload(context, updated));
        return;
    }
    if (tail === 'pipelines' && method === 'GET') {
        const pipelineSha = await branchSha(context, mergeRequest.sourceBranch);
        respondJson(response, 200, scenario.pipelines.map((pipeline) => ({
            id: pipeline.id,
            status: pipeline.status,
            sha: pipelineSha,
            ref: pipeline.ref ?? mergeRequest.sourceBranch,
        })));
        return;
    }
    if (tail === 'merge' && method === 'PUT') {
        await mergeMergeRequest(
            context,
            response,
            mergeRequest,
            await readParams(request, url),
        );
        return;
    }
    // A scenario that states a merge request's approval answers with the exact
    // counts GitLab reports, because a release gate reads `approvals_left`. A
    // scenario that does not keeps the legacy scenario-wide approval.
    if (tail === 'approvals' && method === 'GET') {
        if (mergeRequest.approved !== undefined) {
            respondJson(response, 200, {
                approvals_required: 1,
                approvals_left: mergeRequest.approved ? 0 : 1,
                approved_by: mergeRequest.approved
                    ? [{user: {id: scenario.currentUser.id, username: scenario.currentUser.username}}]
                    : [],
            });
            return;
        }
        respondJson(response, 200, {
            approved_by: [...state.approvedShas].length > 0
                ? [{user: {id: scenario.currentUser.id}}]
                : [],
        });
        return;
    }
    if (tail === 'discussions' && method === 'GET') {
        respondJson(response, 200, discussionsPayload(context));
        return;
    }
    if (tail === 'notes' && method === 'POST') {
        const body = await readJsonBody(request);
        const note = recordNote(state, bodyString(body, 'body'), null, null);
        respondJson(response, 201, {id: note.id, body: note.body});
        return;
    }
    if (tail === 'discussions' && method === 'POST') {
        if (!request.headers['content-type']?.includes('application/json')) {
            respondJson(response, 415, {
                message: `The provided content-type '${request.headers['content-type'] ?? ''}' is not supported.`,
            });
            return;
        }
        const body = await readJsonBody(request);
        const discussionId = `stub-discussion-${state.nextNoteId}`;
        const note = recordNote(
            state,
            bodyString(body, 'body'),
            discussionId,
            notePosition(body),
        );
        respondJson(response, 201, {
            id: discussionId,
            notes: [{id: note.id, body: note.body, resolvable: true, resolved: false}],
        });
        return;
    }
    const discussionRoute = /^discussions\/([^/]+)(?:\/(notes))?$/u.exec(tail);
    if (discussionRoute !== null) {
        const discussionId = decodeURIComponent(discussionRoute[1]);
        if (!knownDiscussion(context, discussionId)) {
            respondJson(response, 404, {message: '404 Discussion Not Found'});
            return;
        }
        if (discussionRoute[2] === 'notes' && method === 'POST') {
            const body = await readJsonBody(request);
            const reply = bodyString(body, 'body');
            state.replies.set(discussionId, [
                ...(state.replies.get(discussionId) ?? []),
                reply,
            ]);
            const note = recordNote(state, reply, discussionId, null);
            respondJson(response, 201, {id: note.id, body: note.body});
            return;
        }
        if (discussionRoute[2] === undefined && method === 'PUT') {
            if (url.searchParams.get('resolved') === 'true') {
                state.resolvedDiscussionIds.add(discussionId);
            } else {
                state.resolvedDiscussionIds.delete(discussionId);
            }
            respondJson(response, 200, {id: discussionId});
            return;
        }
    }
    if (tail === 'approve' && method === 'POST') {
        const body = await readJsonBody(request);
        const head = await branchSha(context, mergeRequest.sourceBranch);
        const sha = typeof body.sha === 'string' ? body.sha : head;
        if (sha !== head) {
            respondJson(response, 409, {message: 'SHA does not match HEAD of source branch'});
            return;
        }
        state.approvedShas.add(sha);
        respondJson(response, 201, {id: mergeRequest.iid});
        return;
    }
    respondJson(response, 404, {message: '404 Not Found'});
}

// git http-backend speaks CGI, which is exactly what the smart HTTP protocol
// needs: the real client clones over the same transport it uses in production.
async function serveGit(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    context: RequestContext,
): Promise<void> {
    const service = url.searchParams.get('service');
    if (service !== null && !GIT_SERVICES.has(service)) {
        respondJson(response, 403, {message: 'service not allowed'});
        return;
    }
    const body = await readRawBody(request);
    const pushCommands = service === 'git-receive-pack'
        || url.pathname.endsWith('/git-receive-pack')
        ? parsePushCommands(body)
        : [];
    // `-c` rather than repository config: the stub must not mutate the fixture
    // it serves, and anonymous push is off unless http.receivepack is set.
    const child = spawn('git', ['-c', 'http.receivepack=true', 'http-backend'], {
        env: {
            ...process.env,
            GIT_PROJECT_ROOT: context.repositoryRoot,
            GIT_HTTP_EXPORT_ALL: '1',
            PATH_INFO: url.pathname,
            REQUEST_METHOD: request.method ?? 'GET',
            QUERY_STRING: url.searchParams.toString(),
            CONTENT_TYPE: request.headers['content-type'] ?? '',
            CONTENT_LENGTH: String(body.length),
            REMOTE_USER: 'stub',
            REMOTE_ADDR: '127.0.0.1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.end(body);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    const code = await new Promise<number>((resolve) => {
        child.once('close', (exitCode) => resolve(exitCode ?? 1));
    });
    const output = Buffer.concat(chunks);
    if (code !== 0) {
        respondJson(response, 500, {message: 'git http-backend failed'});
        return;
    }
    const separator = output.indexOf('\r\n\r\n');
    if (separator < 0) {
        respondJson(response, 500, {message: 'git http-backend returned no headers'});
        return;
    }
    let status = 200;
    for (const line of output.subarray(0, separator).toString('utf8').split('\r\n')) {
        const colon = line.indexOf(':');
        if (colon < 0) continue;
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === 'status') {
            status = Number.parseInt(value.slice(0, 3), 10) || 200;
            continue;
        }
        response.setHeader(name, value);
    }
    if (status >= 200 && status < 300) {
        await recordPush(context, pushCommands);
    }
    response.writeHead(status);
    response.end(output.subarray(separator + 4));
}

/**
 * Records which branches a push touched, read straight off the receive-pack
 * command list so the case can assert the flow pushed rather than assert on a
 * side effect that a later step could equally have produced.
 */
type StubPushCommand = {readonly branch: string; readonly newSha: string};

function parsePushCommands(body: Buffer): readonly StubPushCommand[] {
    return [...body.toString('utf8').matchAll(
        /[0-9a-f]{40,64} ([0-9a-f]{40,64}) refs\/heads\/([^\u0000\n ]+)/gu,
    )]
        .map((match) => ({newSha: match[1], branch: match[2]}))
        .filter((command): command is StubPushCommand =>
            command.branch !== undefined && command.newSha !== undefined);
}

async function recordPush(
    context: RequestContext,
    commands: readonly StubPushCommand[],
): Promise<void> {
    for (const {branch, newSha} of commands) {
        if (/^0+$/u.test(newSha)) continue;
        const sha = await tryRevParse(context.gitDir, branch);
        if (sha !== newSha) continue;
        context.state.pushEvents.push({branch, sha});
        if (!context.state.pushedBranches.includes(branch)) {
            context.state.pushedBranches.push(branch);
        }
    }
}

function projectPayload(scenario: GitLabStubScenario): Record<string, unknown> {
    return {
        id: scenario.projectId,
        name: scenario.projectPath.split('/').at(-1),
        path_with_namespace: scenario.projectPath,
        description: null,
        web_url: `http://stub.invalid/${scenario.projectPath}`,
        default_branch: scenario.defaultBranch,
        visibility: scenario.visibility,
    };
}

async function mergeRequestPayload(
    context: RequestContext,
    mergeRequest: StubMergeRequest,
): Promise<Record<string, unknown>> {
    const {scenario, state} = context;
    // Resolved per request rather than at startup: a development flow pushes
    // the source branch, and stale refs would describe a diff that no longer
    // matches the tree the auditor reads.
    const [base, head] = await Promise.all([
        branchSha(context, mergeRequest.targetBranch),
        branchSha(context, mergeRequest.sourceBranch),
    ]);
    return {
        iid: mergeRequest.iid,
        project_id: scenario.projectId,
        title: mergeRequest.title,
        description: mergeRequest.description,
        state: mergeRequest.state,
        draft: mergeRequest.draft,
        work_in_progress: mergeRequest.draft,
        has_conflicts: mergeRequest.hasConflicts,
        detailed_merge_status: mergeRequest.detailedMergeStatus,
        merged_at: mergeRequest.state === 'merged' ? '2026-01-01T00:00:00.000Z' : null,
        // The merge mutation is fenced to the head it was asked for, so the
        // payload states the head it actually merged next to the commit it made.
        sha: head,
        merge_commit_sha: mergeRequest.mergeCommitSha,
        squash_commit_sha: null,
        source_branch: mergeRequest.sourceBranch,
        target_branch: mergeRequest.targetBranch,
        web_url: `http://stub.invalid/${scenario.projectPath}/-/merge_requests/${mergeRequest.iid}`,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        changes_count: String((await mergeRequestDiffPayload(context, mergeRequest)).length),
        diff_refs: {
            base_sha: base,
            start_sha: base,
            head_sha: head,
        },
        approvals_before_merge: state.approvedShas.size,
    };
}

async function mergeRequestDiffPayload(
    context: RequestContext,
    mergeRequest: StubMergeRequest,
): Promise<Record<string, unknown>[]> {
    const [base, head] = await Promise.all([
        branchSha(context, mergeRequest.targetBranch), branchSha(context, mergeRequest.sourceBranch),
    ]);
    const names = await git(context.gitDir, ['diff', '--name-status', '-z', '--find-renames', base, head, '--']);
    if (names === null) throw new Error('Stub could not inspect the merge request diff.');
    const fields = names.split('\0');
    const result: Record<string, unknown>[] = [];
    for (let index = 0; index < fields.length - 1;) {
        const status = fields[index++] ?? '';
        const oldPath = fields[index++] ?? '';
        const renamed = status.startsWith('R');
        const newPath = renamed ? fields[index++] ?? '' : oldPath;
        const patch = await git(context.gitDir, ['diff', '--no-ext-diff', '--no-color', '--find-renames', base, head, '--', oldPath, newPath]);
        result.push({old_path: oldPath, new_path: newPath, new_file: status === 'A',
            deleted_file: status === 'D', renamed_file: renamed, diff: patch, collapsed: false, too_large: false});
    }
    return result;
}

async function branchesPayload(
    context: RequestContext,
    url: URL,
): Promise<Record<string, unknown>[]> {
    const search = url.searchParams.get('search');
    const perPage = Number(url.searchParams.get('per_page') ?? '20') || 20;
    const branches = await listBranches(context.gitDir);
    return branches
        .filter(({name}) => search === null || name.includes(search))
        .slice(0, perPage)
        .map((branch) => branchPayload(context, branch));
}

async function tagsPayload(
    context: RequestContext,
    url: URL,
): Promise<Record<string, unknown>[]> {
    const search = url.searchParams.get('search');
    const perPage = Number(url.searchParams.get('per_page') ?? '20') || 20;
    const declared = context.scenario.tags.map((tag) => ({
        name: tag.name,
        ref: tag.ref,
        message: tag.message,
        protected: tag.protected,
        releaseDescription: tag.releaseDescription,
    }));
    // A tag the flow created is listed exactly like a seeded one, so a release
    // case can read its own tag back through the ordinary listing.
    const created = context.state.createdTags.map((tag) => ({
        name: tag.name,
        ref: tag.sha,
        message: tag.message === '' ? undefined : tag.message,
        protected: false,
        releaseDescription: undefined,
    }));
    const matches = [...declared, ...created]
        .filter(({name}) => matchesTagSearch(name, search))
        .sort(compareTagsByVersionDescending(url))
        .slice(0, perPage);
    return Promise.all(matches.map(async (tag) => {
        // A real tag ref wins over the revision the scenario named it for: once
        // the flow has created the tag, the listing must report the commit the
        // tag actually points at rather than wherever that branch has moved.
        const sha = await tryRevParse(context.gitDir, `refs/tags/${tag.name}`)
            ?? await tryRevParse(context.gitDir, tag.ref ?? tag.name);
        return {
            name: tag.name,
            message: tag.message ?? null,
            target: sha,
            protected: tag.protected,
            commit: sha === null ? null : {
                id: sha,
                short_id: sha.slice(0, 8),
                committed_date: '2026-01-01T00:00:00.000Z',
            },
            release: tag.releaseDescription === undefined ? null : {
                tag_name: tag.name,
                description: tag.releaseDescription,
            },
        };
    }));
}

/** GitLab reads a leading `^` as a prefix match; everything else is a substring. */
function matchesTagSearch(name: string, search: string | null): boolean {
    if (search === null || search === '') return true;
    return search.startsWith('^')
        ? name.startsWith(search.slice(1))
        : name.includes(search);
}

/**
 * `order_by=version` sorts semantic version tags numerically, which is the
 * ordering a release flow reads the newest tag from. Anything else keeps the
 * declared order.
 */
function compareTagsByVersionDescending(
    url: URL,
): (left: {name: string}, right: {name: string}) => number {
    if (url.searchParams.get('order_by') !== 'version') return () => 0;
    const descending = (url.searchParams.get('sort') ?? 'desc') !== 'asc';
    return (left, right) => {
        const delta = versionWeight(left.name) - versionWeight(right.name);
        return descending ? -delta : delta;
    };
}

function versionWeight(name: string): number {
    const match = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/u.exec(name);
    if (match === null) return -1;
    return Number(match[1]) * 10_000_000_000
        + Number(match[2]) * 100_000
        + Number(match[3]);
}

function branchPayload(
    context: RequestContext,
    branch: Readonly<{name: string; sha: string}>,
): Record<string, unknown> {
    return {
        name: branch.name,
        merged: false,
        protected: branch.name === context.scenario.defaultBranch,
        default: branch.name === context.scenario.defaultBranch,
        web_url: `http://stub.invalid/${context.scenario.projectPath}/-/tree/${branch.name}`,
        commit: {
            id: branch.sha,
            short_id: branch.sha.slice(0, 8),
            title: branch.name,
        },
    };
}

async function searchMergeRequestsPayload(
    context: RequestContext,
    url: URL,
): Promise<Record<string, unknown>[]> {
    const sourceBranch = url.searchParams.get('source_branch');
    const targetBranch = url.searchParams.get('target_branch');
    const requestedState = url.searchParams.get('state') ?? 'open';
    const matches = [...context.state.mergeRequests.values()].filter((mergeRequest) =>
        (sourceBranch === null || mergeRequest.sourceBranch === sourceBranch)
        && (targetBranch === null || mergeRequest.targetBranch === targetBranch)
        && (requestedState === 'all' || matchesState(mergeRequest.state, requestedState)));
    return Promise.all(matches.map((mergeRequest) =>
        mergeRequestPayload(context, mergeRequest)));
}

function matchesState(actual: string, requested: string): boolean {
    return requested === 'open' ? actual === 'opened' : actual === requested;
}

function createMergeRequest(
    state: MutableState,
    body: Record<string, unknown>,
): StubMergeRequest {
    const iid = state.nextMergeRequestIid;
    state.nextMergeRequestIid += 1;
    const title = bodyString(body, 'title');
    const created: StubMergeRequest = {
        iid,
        title,
        description: bodyString(body, 'description'),
        state: 'opened',
        draft: /^draft:/iu.test(title),
        hasConflicts: false,
        detailedMergeStatus: 'mergeable',
        sourceBranch: bodyString(body, 'source_branch'),
        targetBranch: bodyString(body, 'target_branch'),
        origin: 'created',
        mergeCommitSha: null,
    };
    state.mergeRequests.set(iid, created);
    return created;
}

function bodyString(body: Readonly<Record<string, unknown>>, key: string): string {
    const value = body[key];
    return typeof value === 'string' ? value : '';
}

function updateMergeRequest(
    state: MutableState,
    mergeRequest: StubMergeRequest,
    body: Record<string, unknown>,
): StubMergeRequest {
    const title = typeof body.title === 'string' ? body.title : mergeRequest.title;
    const updated: StubMergeRequest = {
        ...mergeRequest,
        title,
        draft: /^draft:/iu.test(title),
        description: typeof body.description === 'string'
            ? body.description
            : mergeRequest.description,
        // A retarget is the mutation a release flow performs before merging, and
        // GitLab recomputes the change against the new target: the payload
        // resolves both diff refs per request, so nothing is cached here.
        targetBranch: typeof body.target_branch === 'string' && body.target_branch !== ''
            ? body.target_branch
            : mergeRequest.targetBranch,
        state: body.state_event === 'close'
            ? 'closed'
            : body.state_event === 'reopen'
                ? 'opened'
                : mergeRequest.state,
        origin: 'updated',
    };
    state.mergeRequests.set(mergeRequest.iid, updated);
    return updated;
}

/**
 * `POST repository/branches`. GitLab refuses a branch that already exists, and
 * the release flow depends on that refusal: it reads the branch first and only
 * creates the ones that are missing.
 */
async function createBranch(
    context: RequestContext,
    response: ServerResponse,
    body: Record<string, unknown>,
): Promise<void> {
    const branch = bodyString(body, 'branch');
    const ref = bodyString(body, 'ref');
    if (!SAFE_REVISION.test(branch) || !SAFE_REVISION.test(ref)) {
        respondJson(response, 400, {message: 'Branch name or ref is invalid'});
        return;
    }
    if (await tryRevParse(context.gitDir, `refs/heads/${branch}`) !== null) {
        respondJson(response, 400, {message: 'Branch already exists'});
        return;
    }
    const sha = await tryRevParse(context.gitDir, ref);
    if (sha === null) {
        respondJson(response, 400, {message: 'Invalid reference name'});
        return;
    }
    if (await git(context.gitDir, ['update-ref', `refs/heads/${branch}`, sha]) === null) {
        respondJson(response, 400, {message: 'Branch could not be created'});
        return;
    }
    context.state.createdBranches.push({name: branch, ref, sha});
    respondJson(response, 201, branchPayload(context, {name: branch, sha}));
}

/**
 * `POST repository/tags`. The tag is written as a real ref so a later commit
 * listing can be asked for `<tag>..<branch>`; its message is kept in the stub
 * state, because a lightweight ref needs no committer identity.
 */
async function createTag(
    context: RequestContext,
    response: ServerResponse,
    body: Record<string, unknown>,
): Promise<void> {
    const name = bodyString(body, 'tag_name');
    const ref = bodyString(body, 'ref');
    const message = bodyString(body, 'message');
    if (!SAFE_REVISION.test(name) || !SAFE_REVISION.test(ref)) {
        respondJson(response, 400, {message: 'Tag name or ref is invalid'});
        return;
    }
    const known = context.scenario.tags.some((tag) => tag.name === name)
        || context.state.createdTags.some((tag) => tag.name === name);
    if (known || await tryRevParse(context.gitDir, `refs/tags/${name}`) !== null) {
        respondJson(response, 400, {message: 'Tag already exists'});
        return;
    }
    const sha = await tryRevParse(context.gitDir, ref);
    if (sha === null) {
        respondJson(response, 400, {message: 'Target Invalid'});
        return;
    }
    if (await git(context.gitDir, ['update-ref', `refs/tags/${name}`, sha]) === null) {
        respondJson(response, 400, {message: 'Tag could not be created'});
        return;
    }
    context.state.createdTags.push({name, ref, sha, message});
    respondJson(response, 201, {
        name,
        message: message === '' ? null : message,
        target: sha,
        commit: {id: sha, short_id: sha.slice(0, 8), committed_date: '2026-01-01T00:00:00.000Z'},
    });
}

/**
 * `GET repository/commits`. `ref_name` is passed to `git log` unchanged, so a
 * two-dot range — the shape a release flow asks for between its last tag and
 * the base branch — resolves exactly as it does against GitLab.
 */
async function respondCommits(
    context: RequestContext,
    response: ServerResponse,
    url: URL,
): Promise<void> {
    const ref = url.searchParams.get('ref_name') ?? context.scenario.defaultBranch;
    const perPage = Number(url.searchParams.get('per_page') ?? '20') || 20;
    if (!SAFE_REVISION.test(ref)) {
        respondJson(response, 400, {message: 'Invalid reference name'});
        return;
    }
    const output = await git(context.gitDir, [
        'log',
        `--max-count=${Math.max(1, Math.min(perPage, 100))}`,
        '--format=%H%x1f%s%x1f%B%x1e',
        ref,
        '--',
    ]);
    if (output === null) {
        respondJson(response, 404, {message: '404 Reference Not Found'});
        return;
    }
    respondJson(response, 200, output.split('\u001e')
        .map((record) => record.trim())
        .filter((record) => record !== '')
        .map((record) => record.split('\u001f'))
        .filter((fields): fields is string[] => fields.length === 3)
        .map(([id, title, message]) => ({
            id,
            short_id: (id ?? '').slice(0, 8),
            title,
            message,
            author_name: 'GitLab Stub',
            authored_date: '2026-01-01T00:00:00.000Z',
            committed_date: '2026-01-01T00:00:00.000Z',
            web_url: `http://stub.invalid/${context.scenario.projectPath}/-/commit/${id ?? ''}`,
        })));
}

/**
 * `PUT merge_requests/:iid/merge`. The merge is performed in the served
 * repository, so what a later read, commit listing or tag sees is the tree the
 * merge actually produced. `sha` is a fence: GitLab refuses the merge when the
 * source branch moved, and so does this.
 */
async function mergeMergeRequest(
    context: RequestContext,
    response: ServerResponse,
    mergeRequest: StubMergeRequest,
    body: Record<string, unknown>,
): Promise<void> {
    const head = await tryRevParse(context.gitDir, `refs/heads/${mergeRequest.sourceBranch}`);
    if (head === null) {
        respondJson(response, 400, {message: 'Source branch does not exist'});
        return;
    }
    const expected = bodyString(body, 'sha');
    if (expected !== '' && expected !== head) {
        respondJson(response, 409, {message: 'SHA does not match HEAD of source branch'});
        return;
    }
    if (mergeRequest.state !== 'opened') {
        respondJson(response, 405, {message: 'Method Not Allowed'});
        return;
    }
    if (mergeRequest.draft || mergeRequest.hasConflicts) {
        respondJson(response, 405, {message: 'Method Not Allowed'});
        return;
    }
    const merged = await mergeIntoBranch(
        context.gitDir,
        mergeRequest.targetBranch,
        head,
        bodyString(body, 'merge_commit_message')
            || `Merge branch '${mergeRequest.sourceBranch}' into '${mergeRequest.targetBranch}'`,
    );
    if (merged === null) {
        respondJson(response, 409, {message: 'Branch cannot be merged'});
        return;
    }
    const updated: StubMergeRequest = {
        ...mergeRequest,
        state: 'merged',
        detailedMergeStatus: 'mergeable',
        mergeCommitSha: merged,
        origin: mergeRequest.origin,
    };
    context.state.mergeRequests.set(mergeRequest.iid, updated);
    context.state.merges.push({
        iid: mergeRequest.iid,
        targetBranch: mergeRequest.targetBranch,
        sha: head,
        mergeCommitSha: merged,
    });
    respondJson(response, 200, await mergeRequestPayload(context, updated));
}

/**
 * Merges `sourceSha` into `branch` and returns the resulting commit, or null
 * when the merge does not resolve. A merge commit is always written, which is
 * GitLab's default merge method, so the merge has one identity a tag can point
 * at even when a fast-forward would have been possible.
 */
async function mergeIntoBranch(
    gitDir: string,
    branch: string,
    sourceSha: string,
    message: string,
): Promise<string | null> {
    const targetSha = await tryRevParse(gitDir, `refs/heads/${branch}`);
    if (targetSha === null) return null;
    if (await git(gitDir, ['merge-base', '--is-ancestor', sourceSha, targetSha]) !== null) {
        // Already contained: GitLab reports the target head as the merge commit.
        return targetSha;
    }
    const base = (await git(gitDir, ['merge-base', targetSha, sourceSha]))?.trim() ?? '';
    if (!/^[0-9a-f]{40}$/u.test(base)) return null;
    // `read-tree -m` refuses to run without a work tree even though it only
    // writes the index, so the three-way merge gets a scratch one it never
    // touches: nothing is checked out, and the resulting tree is written from
    // the index alone.
    const scratch = mkdtempSync(path.join(os.tmpdir(), 'gitlab-stub-merge-'));
    const env = {
        GIT_INDEX_FILE: path.join(scratch, 'index'),
        GIT_WORK_TREE: scratch,
    };
    try {
        if (await git(
            gitDir,
            ['read-tree', '-m', '--aggressive', base, targetSha, sourceSha],
            env,
        ) === null) return null;
        const tree = (await git(gitDir, ['write-tree'], env))?.trim() ?? '';
        if (!/^[0-9a-f]{40}$/u.test(tree)) return null;
        const commit = (await git(
            gitDir,
            ['commit-tree', tree, '-p', targetSha, '-p', sourceSha, '-m', message],
            GIT_WRITE_ENV,
        ))?.trim() ?? '';
        if (!/^[0-9a-f]{40}$/u.test(commit)) return null;
        if (await git(
            gitDir,
            ['update-ref', `refs/heads/${branch}`, commit, targetSha],
        ) === null) return null;
        return commit;
    } finally {
        rmSync(scratch, {recursive: true, force: true});
    }
}

function branchSha(context: RequestContext, branch: string): Promise<string> {
    return tryRevParse(context.gitDir, branch)
        .then((sha) => sha ?? context.baseSha);
}

function discussionsPayload(context: RequestContext): Record<string, unknown>[] {
    const seeded = context.scenario.discussions.map((discussion, index) => ({
        id: discussion.id,
        notes: discussion.notes.map((note, noteIndex) => ({
            id: (index + 1) * 100 + noteIndex,
            // A scenario is written before the fixture repository is built, so
            // it cannot spell the head out. Seeding a prior review marker needs
            // it, which is what this placeholder is for.
            body: note.body.split('{{headSha}}').join(context.headSha),
            resolvable: note.resolvable,
            resolved: context.state.resolvedDiscussionIds.has(discussion.id) || note.resolved,
            system: note.system,
            author: {username: note.author},
        })),
    }));
    const created = new Map<string, Record<string, unknown>[]>();
    for (const note of context.state.publishedNotes) {
        if (note.discussionId === null) continue;
        created.set(note.discussionId, [
            ...(created.get(note.discussionId) ?? []),
            {id: note.id, body: note.body, resolvable: true, resolved: false, system: false},
        ]);
    }
    for (const [id, notes] of created) {
        const existing = seeded.find((discussion) => discussion.id === id);
        if (existing === undefined) {
            seeded.push({id, notes: notes as never});
            continue;
        }
        existing.notes.push(...(notes as never[]));
    }
    return seeded;
}

function knownDiscussion(context: RequestContext, discussionId: string): boolean {
    return context.scenario.discussions.some((discussion) => discussion.id === discussionId)
        || context.state.publishedNotes.some((note) => note.discussionId === discussionId);
}

/**
 * The diff anchor GitLab was asked for, or null for a general note. Only the
 * two fields a review comment is judged by are kept.
 */
function notePosition(
    body: Record<string, unknown>,
): {path: string; line: number} | null {
    const position = body.position;
    if (position === null || typeof position !== 'object') return null;
    const record = position as Record<string, unknown>;
    const path = record.newPath ?? record.new_path;
    const line = record.newLine ?? record.new_line;
    const parsedLine = typeof line === 'string' ? Number.parseInt(line, 10) : line;
    if (typeof path !== 'string' || typeof parsedLine !== 'number') return null;
    return Number.isSafeInteger(parsedLine) && parsedLine > 0
        ? {path, line: parsedLine}
        : null;
}

function recordNote(
    state: MutableState,
    body: string,
    discussionId: string | null,
    position: {path: string; line: number} | null,
): {id: number; body: string} {
    state.nextNoteId += 1;
    const note = {id: state.nextNoteId, body, discussionId, position};
    state.publishedNotes.push(note);
    return note;
}

function snapshotState(state: MutableState): GitLabStubState {
    return {
        publishedNotes: state.publishedNotes.map((note) => ({...note})),
        resolvedDiscussionIds: [...state.resolvedDiscussionIds],
        approvedShas: [...state.approvedShas],
        mergeRequests: [...state.mergeRequests.values()].map((mergeRequest) => ({
            iid: mergeRequest.iid,
            title: mergeRequest.title,
            description: mergeRequest.description,
            sourceBranch: mergeRequest.sourceBranch,
            targetBranch: mergeRequest.targetBranch,
            state: mergeRequest.state,
            origin: mergeRequest.origin,
            mergeCommitSha: mergeRequest.mergeCommitSha,
        })),
        pushedBranches: [...state.pushedBranches],
        pushEvents: state.pushEvents.map((event) => ({...event})),
        createdBranches: state.createdBranches.map((branch) => ({...branch})),
        createdTags: state.createdTags.map((tag) => ({...tag})),
        merges: state.merges.map((merge) => ({...merge})),
    };
}

function parseProjectRoute(
    pathname: string,
    projectId: number,
    projectPath: string,
): {suffix: string} | null {
    if (!pathname.startsWith(PROJECT_PREFIX)) return null;
    const rest = pathname.slice(PROJECT_PREFIX.length);
    const separator = rest.indexOf('/');
    const encoded = separator < 0 ? rest : rest.slice(0, separator);
    const projectReference = decodeURIComponent(encoded);
    if (projectReference !== String(projectId) && projectReference !== projectPath) return null;
    return {suffix: separator < 0 ? '' : rest.slice(separator + 1)};
}

function hasValidToken(request: IncomingMessage, accessToken: string): boolean {
    const authorization = request.headers.authorization ?? '';
    if (authorization === `Bearer ${accessToken}`) return true;
    return request.headers['private-token'] === accessToken;
}

function hasValidGitCredentials(request: IncomingMessage, accessToken: string): boolean {
    const authorization = request.headers.authorization ?? '';
    if (!authorization.startsWith('Basic ')) return false;
    try {
        const credentials = Buffer.from(authorization.slice('Basic '.length), 'base64')
            .toString('utf8');
        const separator = credentials.indexOf(':');
        return separator >= 0
            && credentials.slice(0, separator) === 'oauth2'
            && credentials.slice(separator + 1) === accessToken;
    } catch {
        return false;
    }
}

function respondGitUnauthorized(response: ServerResponse): void {
    const body = 'Authentication required.\n';
    response.writeHead(401, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(body)),
        'WWW-Authenticate': 'Basic realm="GitLab Stub"',
    });
    response.end(body);
}

async function readRawBody(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
}

/**
 * The parameters of one mutating request. The GitLab SDK sends some mutations
 * as a JSON body and others as a query string, so both are read and the body
 * wins: a stub that only looked at one of them would answer half the calls a
 * real flow makes.
 */
async function readParams(
    request: IncomingMessage,
    url: URL,
): Promise<Record<string, unknown>> {
    const body = await readJsonBody(request);
    const params: Record<string, unknown> = {};
    for (const [key, value] of url.searchParams) params[key] = value;
    return {...params, ...body};
}

async function readJsonBody(
    request: IncomingMessage,
): Promise<Record<string, unknown>> {
    const raw = (await readRawBody(request)).toString('utf8').trim();
    if (raw === '') return {};
    try {
        const parsed: unknown = JSON.parse(raw);
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : {};
    } catch {
        return {};
    }
}

function respondJson(
    response: ServerResponse,
    status: number,
    payload: unknown,
): void {
    const body = JSON.stringify(payload);
    response.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
    });
    response.end(body);
}

type StubBranch = {readonly name: string; readonly sha: string};

async function listBranches(gitDir: string): Promise<readonly StubBranch[]> {
    const output = await git(gitDir, [
        'for-each-ref',
        '--format=%(refname:short) %(objectname)',
        'refs/heads',
    ]);
    if (output === null) return [];
    return output.split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .map((line) => {
            const separator = line.lastIndexOf(' ');
            return {name: line.slice(0, separator), sha: line.slice(separator + 1)};
        })
        .filter(({name, sha}) => name !== '' && /^[0-9a-f]{40}$/u.test(sha));
}

async function tryRevParse(gitDir: string, revision: string): Promise<string | null> {
    const output = await git(gitDir, ['rev-parse', revision]);
    const sha = output?.trim() ?? '';
    return /^[0-9a-f]{40}$/u.test(sha) ? sha : null;
}

async function git(
    gitDir: string,
    args: readonly string[],
    env: Readonly<Record<string, string>> = {},
): Promise<string | null> {
    const child = spawn('git', ['--git-dir', gitDir, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {...process.env, ...env},
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
    });
    child.stderr.resume();
    const code = await new Promise<number>((resolve) => {
        child.once('close', (exitCode) => resolve(exitCode ?? 1));
    });
    return code === 0 ? stdout : null;
}

async function revParse(gitDir: string, revision: string): Promise<string> {
    const child = spawn('git', ['--git-dir', gitDir, 'rev-parse', revision], {
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
    });
    const code = await new Promise<number>((resolve) => {
        child.once('close', (exitCode) => resolve(exitCode ?? 1));
    });
    const sha = stdout.trim();
    if (code !== 0 || !/^[0-9a-f]{40}$/u.test(sha)) {
        throw new Error(
            `GitLab stub cannot resolve "${revision}" in ${gitDir}: ${stderr.trim() || 'no such revision'}`,
        );
    }
    return sha;
}

function closeServer(server: StubServer): Promise<void> {
    return new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
    });
}
