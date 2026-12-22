import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';
import {gzipSync} from 'node:zlib';
import {ConflictException, ForbiddenException} from '@nestjs/common';
import {Test} from '@nestjs/testing';
import {pack} from 'tar-stream';
import {DataSource} from 'typeorm';
import {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import {InstalledSproutPackageRegistry} from '../../../src/features/integrations/packages/installed-sprout-package-registry.service';
import {PanelWorkflowEditingService} from '../../../src/features/panel/editing/panel-workflow-editing.service';
import {PanelGitService} from '../../../src/features/panel/git/panel-git.service';
import {PanelGitMappingEntity, PanelGitPublicationEntity} from '../../../src/features/panel/git/panel-git.entities';
import {PanelGitMappingBodySchema} from '../../../src/features/panel/git/panel-git.contracts';
import {withPanelGitCheckout} from '../../../src/features/panel/git/panel-git-checkout';
import type {PanelPrincipal} from '../../../src/features/panel/auth/panel-auth.service';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {AddPanelGit1789000300000} from '../../../src/platform/persistence/migrations/1789000300000-add-panel-git';

const SOURCE = 'name: hello\ndescription: Original\n';
const EDITED = 'name: hello\ndescription: Edited\n';
const BASE = 'a'.repeat(40);
const COMMIT = 'b'.repeat(40);

async function archive(entries: Array<{name: string; content?: string; type?: 'symlink'; linkname?: string}>): Promise<Buffer> {
    const tar = pack();
    for (const entry of entries) tar.entry({name: entry.name, ...(entry.type ? {type: entry.type, linkname: entry.linkname} : {})}, entry.content ?? '');
    tar.finalize();
    const chunks: Buffer[] = [];
    for await (const chunk of tar) { assert.ok(Buffer.isBuffer(chunk)); chunks.push(chunk); }
    return gzipSync(Buffer.concat(chunks));
}

async function fixture(t: TestContext, mode: 'normal' | 'commit-response-lost' | 'commit-not-dispatched' | 'mr-response-lost' | 'validation-failed' | 'wrong-parent' | 'source-mismatch' = 'normal') {
    const directory = await mkdtemp(path.join(tmpdir(), 'panel-git-test-'));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const packageJson = JSON.stringify({name: '@sprout/example', version: '1.0.0', dependencies: {'@sprout/core': '^3.0.0'}});
    await mkdir(path.join(directory, 'workflows'));
    await writeFile(path.join(directory, 'package.json'), packageJson);
    await writeFile(path.join(directory, 'workflows/hello.yaml'), SOURCE);
    const tar = await archive([{name: 'repo/pkg/package.json', content: packageJson}, {name: 'repo/pkg/workflows/hello.yaml', content: mode === 'source-mismatch' ? 'changed upstream' : SOURCE}]);
    const database = new DataSource({type: 'better-sqlite3', database: ':memory:', synchronize: false, entities: [PanelGitMappingEntity, PanelGitPublicationEntity]});
    await database.initialize();
    await new AddPanelGit1789000300000().up(database.createQueryRunner());
    t.after(() => database.destroy());
    const user = Object.assign(new UserEntity(), {userId: 'admin', teamId: 'core', role: 'admin' as const, name: 'Operator'});
    const context = {channel: 'slack' as const, userId: 'admin', externalUserId: 'U1', channelId: 'D1', threadId: null, tenantId: 'T1', isDirectMessage: true};
    const actor: PanelPrincipal = {user, userId: 'admin', teamId: 'core', channel: 'slack', externalUserId: 'U1', sessionId: randomUUID(), expiresAt: new Date(Date.now() + 60_000), csrfToken: 'csrf', destination: {channel: 'slack', context}, authMethod: 'magic_link', sessionCreatedAt: new Date()};
    const draftId = randomUUID();
    const sourceDigest = `sha256:${createHash('sha256').update(SOURCE).digest('hex')}`;
    const draft = {id: draftId, teamId: 'core', name: 'hello', yaml: EDITED, originJson: JSON.stringify({type: 'package', workflowName: 'hello', originalSourceDigest: sourceDigest}), revision: 1, publishedVersion: null, createdBy: 'admin', updatedAt: new Date()};
    let commitBody: {branch: string; commit_message: string} | null = null;
    let mrBody: {source_branch: string; target_branch: string; description: string} | null = null;
    let commits = 0; let mergeRequests = 0; let validations = 0;
    const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
    const commit = () => ({id: COMMIT, parent_ids: [mode === 'wrong-parent' ? 'c'.repeat(40) : BASE], message: commitBody?.commit_message ?? ''});
    const mergeRequest = () => ({iid: 1, source_branch: mrBody?.source_branch ?? '', target_branch: mrBody?.target_branch ?? '', description: mrBody?.description ?? '', sha: COMMIT, web_url: 'https://gitlab.example/team/repo/-/merge_requests/1'});
    t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const route = decodeURIComponent(url.pathname.split('/projects/')[1]).slice('team/repo/'.length);
        assert.equal(new Headers(init?.headers).get('private-token'), 'secret');
        assert.equal(init?.redirect, 'error');
        if (route.startsWith('repository/branches/')) {
            const name = route.slice('repository/branches/'.length);
            return Promise.resolve(name === 'main' ? response({name, commit: {id: BASE}}) : commitBody?.branch === name ? response({name, commit: {id: COMMIT}}) : response({}, 404));
        }
        if (route === 'repository/archive.tar.gz') return Promise.resolve(new Response(new Uint8Array(tar)));
        if (route.startsWith('repository/files/')) {
            const content = url.searchParams.get('ref') === BASE ? SOURCE : EDITED;
            return Promise.resolve(response({file_path: 'pkg/workflows/hello.yaml', encoding: 'base64', content: Buffer.from(content).toString('base64'), size: Buffer.byteLength(content), last_commit_id: BASE}));
        }
        if (route === 'repository/commits' && init?.method === 'POST') {
            commits++;
            if (mode === 'commit-not-dispatched') return Promise.reject(new Error('network unavailable'));
            const body = JSON.parse(String(init.body)) as {branch: string; commit_message: string; start_sha: string; force: boolean; actions: Array<{content: string; last_commit_id: string}>};
            assert.equal(body.start_sha, BASE); assert.equal(body.force, false); assert.equal(body.actions.length, 1); assert.equal(body.actions[0].content, EDITED); assert.equal(body.actions[0].last_commit_id, BASE);
            commitBody = body;
            if (mode === 'commit-response-lost') return Promise.reject(new Error('response lost'));
            return Promise.resolve(response(commit(), 201));
        }
        if (route === `repository/commits/${COMMIT}`) return Promise.resolve(response(commit()));
        if (route === `repository/commits/${COMMIT}/diff`) return Promise.resolve(response([{old_path: 'pkg/workflows/hello.yaml', new_path: 'pkg/workflows/hello.yaml', new_file: false, renamed_file: false, deleted_file: false}]));
        if (route === 'merge_requests' && init?.method === 'POST') {
            mergeRequests++; mrBody = JSON.parse(String(init.body)) as NonNullable<typeof mrBody>;
            if (mode === 'mr-response-lost') return Promise.reject(new Error('response lost'));
            return Promise.resolve(response(mergeRequest(), 201));
        }
        if (route === 'merge_requests') return Promise.resolve(response(mrBody === null ? [] : [mergeRequest()]));
        throw new Error(`Unexpected route: ${route}`);
    });
    const reference = {provider: 'gitlab', scope: {kind: 'user', id: actor.userId}, connectionRef: 'connection-1'};
    const installed = {packageRoot: directory, packageJsonPath: path.join(directory, 'package.json'), metadata: {workflows: {directory: 'workflows'}}};
    const module = await Test.createTestingModule({providers: [PanelGitService,
        {provide: DataSource, useValue: database},
        {provide: IntegrationConnectionService, useValue: {
            listOwnedForProvider: (scope: {kind: string}) => Promise.resolve(scope.kind === 'user' ? [{reference}] : []),
            resolveCredentialMaterial: () => Promise.resolve({ok: true, connection: {ok: true, connection: {config: {baseUrl: 'https://gitlab.example'}}}, credential: {authType: 'pat_bearer', accessToken: 'secret'}}),
        }},
        {provide: InstalledSproutPackageRegistry, useValue: {getByName: () => installed, require: () => installed}},
        {provide: IntegrationCredentialService, useValue: {resolveUserCredentialBindingByRef: (userId: string, provider: string, ref: string) => {
            assert.equal(userId, actor.userId); assert.equal(provider, 'gitlab'); assert.equal(ref, reference.connectionRef);
            return Promise.resolve({integrationConfig: {baseUrl: 'https://gitlab.example'}, authType: 'pat_bearer', accessToken: 'secret'});
        }}},
        {provide: PanelWorkflowEditingService, useValue: {getDraft: () => Promise.resolve(draft), source: () => Promise.resolve({name: 'hello', yaml: SOURCE, sourceDigest, packageName: '@sprout/example', packageVersion: '1.0.0', sourcePath: 'workflows/hello.yaml'}),
            validatePackageDraft: () => {validations++; return Promise.resolve({valid: mode !== 'validation-failed', errors: [{message: 'Invalid package contract'}]}); },
        }},
    ]}).compile();
    t.after(() => module.close());
    const service = module.get(PanelGitService);
    await service.saveMapping(actor, '@sprout/example', {expectedRevision: 0, connectionRef: 'connection-1', repository: 'team/repo', baseRef: 'main', packageDirectory: 'pkg', sourceCommit: BASE});
    const input = {idempotencyKey: randomUUID(), expectedRevision: 1, mappingRevision: 1, title: 'Update hello', description: ''};
    return {service, actor, draftId, input, database, counts: () => ({commits, mergeRequests, validations})};
}

void test('Git publication validates the full isolated package before a single commit and MR', async (t) => {
    const f = await fixture(t);
    const result = await f.service.publish(f.actor, f.draftId, f.input);
    assert.equal(result.status, 'published', result.error ?? undefined);
    assert.match(result.mergeRequestUrl ?? '', /merge_requests\/1$/u);
    assert.deepEqual(f.counts(), {commits: 1, mergeRequests: 1, validations: 1});
    assert.equal((await f.service.publish(f.actor, f.draftId, f.input)).id, result.id);
    await assert.rejects(f.service.publish(f.actor, f.draftId, {...f.input, title: 'Changed immutable request'}), ConflictException);
    const journal = await f.database.getRepository(PanelGitPublicationEntity).findOneByOrFail({id: result.id});
    assert.equal(journal.snapshotJson.includes('secret'), false);
});

void test('concurrent identical publication requests dispatch only one commit and MR', async (t) => {
    const f = await fixture(t);
    const results = await Promise.all([f.service.publish(f.actor, f.draftId, f.input), f.service.publish(f.actor, f.draftId, f.input)]);
    assert.equal(results[0].id, results[1].id);
    assert.equal((await f.service.get(f.actor, results[0].id)).status, 'published');
    assert.deepEqual(f.counts(), {commits: 1, mergeRequests: 1, validations: 1});
});

for (const mode of ['commit-response-lost', 'mr-response-lost', 'commit-not-dispatched'] as const) {
    void test(`Git publication safely reconciles ${mode} without repeating uncertain writes`, async (t) => {
        const f = await fixture(t, mode);
        const first = await f.service.publish(f.actor, f.draftId, f.input);
        assert.equal(first.status, mode === 'mr-response-lost' ? 'mr_pending' : 'commit_pending');
        const recovered = await f.service.reconcile(f.actor, first.id);
        assert.equal(recovered.status, mode === 'commit-not-dispatched' ? 'commit_pending' : 'published', recovered.error ?? undefined);
        assert.equal(f.counts().commits, 1);
        assert.equal(f.counts().mergeRequests, mode === 'commit-not-dispatched' ? 0 : 1);
        await assert.rejects(f.service.reconcile({...f.actor, userId: 'other-admin'}, first.id), ForbiddenException);
    });
}

void test('catalog validation failure prevents every GitLab write', async (t) => {
    const f = await fixture(t, 'validation-failed');
    const result = await f.service.publish(f.actor, f.draftId, f.input);
    assert.equal(result.status, 'failed');
    assert.deepEqual(f.counts(), {commits: 0, mergeRequests: 0, validations: 1});
});

void test('GitLab branch divergence prevents merge request publication', async (t) => {
    const f = await fixture(t, 'wrong-parent');
    const result = await f.service.publish(f.actor, f.draftId, f.input);
    assert.equal(result.status, 'recovery_required');
    assert.deepEqual(f.counts(), {commits: 1, mergeRequests: 0, validations: 1});
});

void test('a remote package source mismatch is rejected before compilation or writes', async (t) => {
    const f = await fixture(t, 'source-mismatch');
    const result = await f.service.publish(f.actor, f.draftId, f.input);
    assert.equal(result.status, 'failed');
    assert.deepEqual(f.counts(), {commits: 0, mergeRequests: 0, validations: 0});
});

void test('isolated checkout rejects traversal and symlinks and materializes regular files', async () => {
    await assert.rejects(withPanelGitCheckout(await archive([{name: 'repo/../../outside', content: 'bad'}]), () => Promise.resolve()), /unsafe path/u);
    await assert.rejects(withPanelGitCheckout(await archive([{name: 'repo/link', type: 'symlink', linkname: '/tmp'}]), () => Promise.resolve()), /unsupported link/u);
    const result = await withPanelGitCheckout(await archive([{name: 'repo/file', content: 'safe'}]), (directory) => readFile(path.join(directory, 'file'), 'utf8'));
    assert.equal(result, 'safe');
    assert.equal(PanelGitMappingBodySchema.safeParse({expectedRevision: 0, connectionRef: 'x', repository: 'team/repo', baseRef: 'main', packageDirectory: '../escape', sourceCommit: BASE}).success, false);
});
