import {execFile} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {isIP} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {Injectable, Logger} from '@nestjs/common';
import {
    GitLabStubScenarioSchema,
    startGitLabStub,
    type GitLabStubHandle,
    type GitLabStubScenario,
} from '@sprout/scm/testing';
import {z} from 'zod';
import {EvalGitLabDiscussionsRequestSchema, EvalGitLabDiscussionsReceiptSchema,
    type EvalGitLabDiscussionsRequest, type EvalGitLabDiscussionsReceipt} from './eval-gitlab-discussions.schemas';
import {seedPinnedEvalRepository} from './eval-repository-source';
import {
    IntegrationConnectionService,
} from '../features/identity/users/integration-connection.service';
import {
    IntegrationRegistryService,
} from '../features/integrations/core/integration-registry.service';

const execFileAsync = promisify(execFile);
const FIXTURE_ROOT = process.env.EVAL_FIXTURES_DIR ?? '/opt/sprout/eval-fixtures';
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// The checkout runs in a bridge-network container while the app runs on the host
// network, so the stub has to be advertised at the bridge gateway rather than at
// loopback. The harness already computes that address for proxy exclusion.
const ADVERTISED_HOST = process.env.EVAL_DOCKER_BRIDGE_GATEWAY ?? '172.17.0.1';
const GITLAB_STUB_CA_CERT = process.env.EVAL_GITLAB_STUB_CA_CERT
    ?? '/opt/sprout/eval-certs/gitlab-stub-ca.crt';
const GITLAB_STUB_CA_KEY = process.env.EVAL_GITLAB_STUB_CA_KEY
    ?? '/opt/sprout/eval-certs/gitlab-stub-ca.key';

const GIT_ENV = {
    GIT_AUTHOR_NAME: 'Sprout Eval',
    GIT_AUTHOR_EMAIL: 'eval@sprout.invalid',
    GIT_COMMITTER_NAME: 'Sprout Eval',
    GIT_COMMITTER_EMAIL: 'eval@sprout.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
} as const;
const MAX_SNAPSHOT_FILES = 128;
const MAX_SNAPSHOT_FILE_BYTES = 64 * 1024;

const EvalGitLabBranchSnapshotRequestSchema = z.object({
    sourceBranch: z.string().trim().min(1).max(512),
    targetBranch: z.string().trim().min(1).max(512),
}).strict().refine(
    (request) => request.sourceBranch !== request.targetBranch,
    {message: 'sourceBranch must differ from targetBranch'},
);

export const EvalGitLabBranchSnapshotErrorSchema = z.object({
    sourceBranch: z.string().trim().min(1).max(512),
    targetBranch: z.string().trim().min(1).max(512),
    missingRef: z.enum(['source', 'target']),
    message: z.string().min(1),
}).strict();

export const EvalGitLabStubStateRequestSchema = z.object({
    userId: z.string().min(1).max(256),
    repositorySnapshot: EvalGitLabBranchSnapshotRequestSchema.optional(),
}).strict();

const EvalGitLabRepositorySeedSchema = z.object({
    fixture: z.string().min(1).max(128).regex(SAFE_NAME),
    patch: z.string().min(1).max(128).regex(SAFE_NAME).optional(),
    patches: z.array(z.string().min(1).max(128).regex(SAFE_NAME)).min(1).max(4).optional(),
}).strict().refine((request) => request.patch === undefined || request.patches === undefined,
    'patch and patches are mutually exclusive');

const EvalGitLabStubRequestObjectSchema = z.object({
    ...EvalGitLabRepositorySeedSchema.shape,
    userId: z.string().min(1).max(256),
    teamId: z.string().min(6).max(256).regex(/^eval:/u).optional(),
    scenario: z.record(z.string(), z.unknown()),
}).strict();

export const EvalGitLabStubRequestSchema = EvalGitLabStubRequestObjectSchema
    .refine((request) => request.patch === undefined || request.patches === undefined,
        'patch and patches are mutually exclusive');

export const EvalGitLabStubPayloadSchema = EvalGitLabStubRequestObjectSchema
    .omit({userId: true})
    .refine((request) => request.patch === undefined || request.patches === undefined,
        'patch and patches are mutually exclusive');

export type EvalGitLabStubRequest = z.infer<typeof EvalGitLabStubRequestSchema>;

export type EvalGitLabStubResponse = {
    readonly baseUrl: string;
    readonly projectPath: string;
    /** Null when the case starts without a merge request, as a develop case does. */
    readonly mergeRequestIid: number | null;
    readonly baseSha: string;
    readonly previousHeadSha: string;
    readonly headSha: string;
    readonly connectionRef: string;
};

type ProvisionedStub = {
    readonly handle: GitLabStubHandle;
    readonly root: string;
};

@Injectable()
export class EvalGitLabStubService {
    private readonly logger = new Logger(EvalGitLabStubService.name);
    private readonly stubs = new Map<string, ProvisionedStub>();

    constructor(
        private readonly connections: IntegrationConnectionService,
        private readonly registry: IntegrationRegistryService,
    ) {}

    async provision(
        request: EvalGitLabStubRequest,
    ): Promise<EvalGitLabStubResponse> {
        const parsed = EvalGitLabStubRequestSchema.parse(request);
        const scenario = GitLabStubScenarioSchema.parse({
            ...parsed.scenario,
            projectPath: typeof parsed.scenario.projectPath === 'string'
                ? parsed.scenario.projectPath
                : 'sprout/fixture',
        });
        const projectPath = scenario.projectPath;
        const root = mkdtempSync(path.join(os.tmpdir(), 'eval-gitlab-'));
        try {
            const {previousHeadSha} = await seedEvalGitLabRepository(root, scenario, parsed);
            const tls = await issueGitLabStubCertificate(root, ADVERTISED_HOST);
            const handle = await startGitLabStub({
                repositoryRoot: root,
                host: '0.0.0.0',
                advertisedHost: ADVERTISED_HOST,
                tls,
                scenario: renderEvalGitLabDiscussionHistory(scenario, previousHeadSha),
            });
            this.stubs.set(parsed.userId, {handle, root});
            const connectionRef = await this.createConnection(parsed, handle, scenario);
            this.logger.log(
                `eval gitlab stub for ${parsed.userId} at ${handle.baseUrl} (${projectPath})`,
            );
            return {
                baseUrl: handle.baseUrl,
                projectPath: handle.projectPath,
                mergeRequestIid: handle.mergeRequestIid,
                baseSha: handle.baseSha,
                previousHeadSha,
                headSha: handle.headSha,
                connectionRef,
            };
        } catch (error) {
            rmSync(root, {recursive: true, force: true});
            throw error;
        }
    }

    async release(userId: string): Promise<void> {
        const stub = this.stubs.get(userId);
        if (stub === undefined) return;
        this.stubs.delete(userId);
        await stub.handle.close();
        rmSync(stub.root, {recursive: true, force: true});
    }

    async appendDiscussions(request: EvalGitLabDiscussionsRequest): Promise<EvalGitLabDiscussionsReceipt> {
        const {userId, ...append} = EvalGitLabDiscussionsRequestSchema.parse(request);
        const stub = this.stubs.get(userId);
        if (stub === undefined) throw new Error('Discussion append requires an existing eval stub.');
        const receipt = await stub.handle.appendDiscussions(append);
        return EvalGitLabDiscussionsReceiptSchema.parse({kind: 'gitlab_discussions_fixture', userId, ...receipt});
    }

    async stubState(
        userId: string,
        repositorySnapshot?: z.infer<typeof EvalGitLabBranchSnapshotRequestSchema>,
    ): Promise<unknown> {
        const stub = this.stubs.get(userId);
        if (stub === undefined) return null;
        if (repositorySnapshot === undefined) {
            return stub.handle.state();
        }
        const request = EvalGitLabBranchSnapshotRequestSchema.parse(repositorySnapshot);
        try {
            return {
                ...stub.handle.state(),
                repositorySnapshot: await readEvalGitLabRepositorySnapshot(
                    stub.root,
                    stub.handle.projectPath,
                    request,
                ),
            };
        } catch (error) {
            if (!(error instanceof EvalGitLabBranchSnapshotMissingRefError)) {
                throw error;
            }
            return {
                ...stub.handle.state(),
                repositorySnapshotError: {
                    sourceBranch: request.sourceBranch,
                    targetBranch: request.targetBranch,
                    missingRef: error.missingRef,
                    message: error.message,
                },
            };
        }
    }

    private async createConnection(
        request: EvalGitLabStubRequest,
        handle: GitLabStubHandle,
        scenario: GitLabStubScenario,
    ): Promise<string> {
        // The binding must be the installed package's own, or the connection is
        // stale on first use: its config revision digests the live config schema.
        const packageBinding = this.registry.get('gitlab')?.packageBinding;
        if (packageBinding === undefined) {
            throw new Error('The gitlab integration is not active in this build.');
        }
        const summary = await this.connections.create({
            provider: 'gitlab',
            packageBinding,
            scope: {kind: 'user', id: request.userId},
            connectionAlias: 'eval',
            state: 'enabled',
            capabilities: [],
            grants: {allowedUserIds: [], allowedWorkflowNames: []},
            credential: {
                authType: 'pat_bearer',
                accessToken: scenario.accessToken,
                refreshToken: null,
                expiresAt: null,
                scopes: null,
                accountId: 'sprout-bot',
            },
            config: {baseUrl: handle.baseUrl, requestTimeoutMs: 30_000},
            idempotencyKey: `eval-gitlab-${randomUUID()}`,
        }, {callerUserId: request.userId});
        return summary.reference.connectionRef;
    }
}

type SnapshotFileStatus = 'added' | 'modified' | 'deleted' | 'type_changed';

class EvalGitLabBranchSnapshotMissingRefError extends Error {
    constructor(
        readonly missingRef: 'source' | 'target',
        readonly branch: string,
    ) {
        super(
            missingRef === 'source'
                ? `GitLab repository snapshot unavailable: source branch "${branch}" does not exist in the stub repository yet. The workflow likely failed before the first push created it.`
                : `GitLab repository snapshot unavailable: target branch "${branch}" does not exist in the stub repository.`,
        );
        this.name = EvalGitLabBranchSnapshotMissingRefError.name;
    }
}

export async function readEvalGitLabRepositorySnapshot(
    root: string,
    projectPath: string,
    request: z.infer<typeof EvalGitLabBranchSnapshotRequestSchema>,
): Promise<Record<string, unknown>> {
    const gitDir = path.join(root, `${projectPath}.git`);
    await assertBranchName(gitDir, request.sourceBranch);
    await assertBranchName(gitDir, request.targetBranch);
    const sourceSha = await readBranchCommitSha(
        gitDir,
        request.sourceBranch,
        'source',
    );
    const targetSha = await readBranchCommitSha(
        gitDir,
        request.targetBranch,
        'target',
    );
    const rawDiff = await readGitBuffer(gitDir, [
        'diff',
        '--name-status',
        '-z',
        '--no-renames',
        targetSha,
        sourceSha,
        '--',
    ]);
    const entries = parseSnapshotEntries(rawDiff);
    const selected = entries.slice(0, MAX_SNAPSHOT_FILES);
    const files = await Promise.all(selected.map(async (entry) => ({
        ...entry,
        ...(entry.status === 'deleted'
            ? {content: null, contentTruncated: false, binary: false}
            : await readSnapshotFile(gitDir, sourceSha, entry.path)),
    })));
    return {
        sourceBranch: request.sourceBranch,
        targetBranch: request.targetBranch,
        sourceSha,
        targetSha,
        files,
        totalFiles: entries.length,
        filesTruncated: entries.length > selected.length,
    };
}

async function assertBranchName(gitDir: string, branch: string): Promise<void> {
    await execFileAsync('git', ['check-ref-format', '--branch', branch], {
        cwd: gitDir,
        env: {...process.env, ...GIT_ENV},
    });
}

function parseSnapshotEntries(raw: Buffer): {path: string; status: SnapshotFileStatus}[] {
    const records = raw.toString('utf8').split('\0');
    if (records.at(-1) === '') records.pop();
    if (records.length % 2 !== 0) {
        throw new Error('Git returned an invalid branch snapshot name-status stream.');
    }
    const entries: {path: string; status: SnapshotFileStatus}[] = [];
    for (let index = 0; index < records.length; index += 2) {
        const code = records[index];
        const filePath = records[index + 1];
        if (code === undefined || filePath === undefined) {
            throw new Error('Git returned an incomplete branch snapshot entry.');
        }
        const status = snapshotStatus(code);
        assertSnapshotPath(filePath);
        entries.push({path: filePath, status});
    }
    return entries;
}

function snapshotStatus(code: string): SnapshotFileStatus {
    switch (code.charAt(0)) {
        case 'A': return 'added';
        case 'M': return 'modified';
        case 'D': return 'deleted';
        case 'T': return 'type_changed';
        default: throw new Error(`Unsupported Git branch snapshot status: ${code}`);
    }
}

function assertSnapshotPath(filePath: string): void {
    const segments = filePath.split('/');
    if (
        !filePath
        || path.isAbsolute(filePath)
        || filePath.includes('\\')
        || filePath.includes('\0')
        || segments.some((segment) => !segment || segment === '.' || segment === '..')
    ) {
        throw new Error('Git returned an invalid branch snapshot path.');
    }
}

async function readSnapshotFile(
    gitDir: string,
    sourceSha: string,
    filePath: string,
): Promise<{content: string | null; contentTruncated: boolean; binary: boolean}> {
    const objectSpec = `${sourceSha}:${filePath}`;
    const sizeText = await readGitText(gitDir, ['cat-file', '-s', objectSpec]);
    const size = Number.parseInt(sizeText, 10);
    if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error(`Git returned an invalid blob size for ${filePath}.`);
    }
    if (size > MAX_SNAPSHOT_FILE_BYTES) {
        return {content: null, contentTruncated: true, binary: false};
    }
    const content = await readGitBuffer(gitDir, ['cat-file', 'blob', objectSpec]);
    const binary = content.includes(0);
    return {
        content: binary ? null : content.toString('utf8'),
        contentTruncated: false,
        binary,
    };
}

async function readGitText(cwd: string, args: string[]): Promise<string> {
    return (await readGitBuffer(cwd, args)).toString('utf8').trim();
}

async function readBranchCommitSha(
    gitDir: string,
    branch: string,
    missingRef: 'source' | 'target',
): Promise<string> {
    try {
        return await readGitText(
            gitDir,
            ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
        );
    } catch (error) {
        if (isMissingRevisionError(error)) {
            throw new EvalGitLabBranchSnapshotMissingRefError(missingRef, branch);
        }
        throw error;
    }
}

function isMissingRevisionError(error: unknown): boolean {
    if (error === null || typeof error !== 'object') return false;
    const stderr = 'stderr' in error ? error.stderr : undefined;
    const text = Buffer.isBuffer(stderr)
        ? stderr.toString('utf8')
        : typeof stderr === 'string'
            ? stderr
            : '';
    return /Needed a single revision|unknown revision|bad revision|ambiguous argument/u.test(text);
}

async function readGitBuffer(cwd: string, args: string[]): Promise<Buffer> {
    const result = await execFileAsync('git', args, {
        cwd,
        env: {...process.env, ...GIT_ENV},
        encoding: 'buffer',
        maxBuffer: 2 * 1024 * 1024,
    });
    return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
}

// A review starts with the fixture on its exact target ref and the patch on its
// exact source ref. A development case has no merge request, so it intentionally
// starts with only the declared default branch.
export async function seedEvalGitLabRepository(
    root: string,
    scenario: GitLabStubScenario,
    request: Pick<EvalGitLabStubRequest, 'fixture' | 'patch' | 'patches'>,
): Promise<{readonly previousHeadSha: string}> {
    const parsed = EvalGitLabRepositorySeedSchema.parse({
        fixture: request.fixture,
        patch: request.patch,
        patches: request.patches,
    });
    const patches = parsed.patches ?? (parsed.patch === undefined ? [] : [parsed.patch]);
    if (patches.length > 0 && scenario.mergeRequest === undefined) {
        throw new Error('An eval GitLab patch requires a seeded merge request.');
    }
    const work = path.join(root, 'work');
    const fixtureDirectory = path.join(FIXTURE_ROOT, request.fixture);
    if (!await seedPinnedEvalRepository(fixtureDirectory, work, scenario.defaultBranch)) {
        const fixture = path.join(fixtureDirectory, 'repository');
        await execFileAsync('mkdir', ['-p', work]);
        await execFileAsync('cp', ['-R', `${fixture}/.`, work]);
        await git(work, 'init', '--initial-branch', scenario.defaultBranch, '.');
        await git(work, 'add', '-A');
        await git(work, 'commit', '-m', 'base');
    }

    let previousHeadSha = (await readGitBuffer(work, ['rev-parse', 'HEAD'])).toString('utf8').trim();
    const mergeRequest = scenario.mergeRequest;
    if (mergeRequest !== undefined) {
        if (mergeRequest.targetBranch !== scenario.defaultBranch) {
            await git(
                work,
                'branch',
                mergeRequest.targetBranch,
                scenario.defaultBranch,
            );
        }
        await git(
            work,
            'checkout',
            '-b',
            mergeRequest.sourceBranch,
            mergeRequest.targetBranch,
        );
        for (const [index, name] of patches.entries()) {
            previousHeadSha = (await readGitBuffer(work, ['rev-parse', 'HEAD'])).toString('utf8').trim();
            const patch = path.join(fixtureDirectory, 'patches', name);
            await git(work, 'apply', '--whitespace=nowarn', patch);
            await git(work, 'add', '-A');
            await git(work, 'commit', '-m', index === 0 ? 'change under review' : `revision ${index + 1}`);
        }
    }

    // A release case declares several merge requests instead of one change under
    // review, and there is no per-change patch fixture to apply: every declared
    // source branch gets exactly one commit that adds its own marker file, so
    // the branches really diverge from the base branch and merge cleanly into
    // one release branch. The commit is deterministic, so its SHA is stable.
    for (const declared of scenario.mergeRequests) {
        if (declared.targetBranch !== scenario.defaultBranch) {
            await git(work, 'branch', '--force', declared.targetBranch, scenario.defaultBranch);
        }
        await git(work, 'checkout', '-B', declared.sourceBranch, declared.targetBranch);
        const marker = path.join(work, 'eval', `${declared.sourceBranch.split('/').join('-')}.txt`);
        await execFileAsync('mkdir', ['-p', path.dirname(marker)]);
        writeFileSync(marker, `${declared.sourceBranch}\n`);
        await git(work, 'add', '-A');
        await git(work, 'commit', '-m', `!${declared.iid} ${declared.title}`);
        await git(work, 'checkout', scenario.defaultBranch);
    }

    // A tag the scenario names a revision for is created as a real ref, because
    // a release flow asks for the commits between its last tag and the base
    // branch and that range has to resolve in the served repository.
    for (const tag of scenario.tags) {
        if (tag.ref === undefined) continue;
        await git(work, 'tag', tag.name, tag.ref);
    }

    const bare = path.join(root, `${scenario.projectPath}.git`);
    await execFileAsync('mkdir', ['-p', path.dirname(bare)]);
    await git(root, 'clone', '--bare', work, bare);
    await git(bare, 'symbolic-ref', 'HEAD', `refs/heads/${scenario.defaultBranch}`);
    return {previousHeadSha};
}

export function renderEvalGitLabDiscussionHistory(
    scenario: GitLabStubScenario,
    previousHeadSha: string,
): GitLabStubScenario {
    return {
        ...scenario,
        discussions: scenario.discussions.map((discussion) => ({
            ...discussion,
            notes: discussion.notes.map((note) => ({
                ...note,
                body: note.body.split('{{previousHeadSha}}').join(previousHeadSha),
            })),
        })),
    };
}

async function git(cwd: string, ...args: string[]): Promise<void> {
    await execFileAsync('git', args, {cwd, env: {...process.env, ...GIT_ENV}});
}

async function issueGitLabStubCertificate(
    root: string,
    advertisedHost: string,
): Promise<{key: Buffer; cert: Buffer}> {
    if (isIP(advertisedHost) === 0) {
        throw new Error(
            `Eval GitLab stub advertised host must be an IP address, got "${advertisedHost}".`,
        );
    }
    const keyPath = path.join(root, 'gitlab-stub.key');
    const requestPath = path.join(root, 'gitlab-stub.csr');
    const certificatePath = path.join(root, 'gitlab-stub.crt');
    const extensionsPath = path.join(root, 'gitlab-stub.ext');
    await execFileAsync('openssl', [
        'req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
        '-nodes', '-keyout', keyPath, '-out', requestPath,
        '-subj', '/CN=Sprout Eval GitLab Stub',
    ]);
    writeFileSync(extensionsPath, [
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature,keyAgreement',
        'extendedKeyUsage=serverAuth',
        `subjectAltName=IP:${advertisedHost}`,
        '',
    ].join('\n'));
    await execFileAsync('openssl', [
        'x509', '-req',
        '-in', requestPath,
        '-CA', GITLAB_STUB_CA_CERT,
        '-CAkey', GITLAB_STUB_CA_KEY,
        '-set_serial', `0x${randomBytes(16).toString('hex')}`,
        '-out', certificatePath,
        '-days', '2',
        '-sha256',
        '-extfile', extensionsPath,
    ]);
    return {
        key: readFileSync(keyPath),
        cert: readFileSync(certificatePath),
    };
}
