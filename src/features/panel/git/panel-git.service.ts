import {createHash, randomUUID} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException} from '@nestjs/common';
import {DataSource, type Repository} from 'typeorm';
import {z} from 'zod';
import {IntegrationConnectionService} from '../../identity/users/integration-connection.service';
import {IntegrationCredentialService} from '../../identity/auth/integration-credential.service';
import {InstalledSproutPackageRegistry} from '../../integrations/packages/installed-sprout-package-registry.service';
import {stableSha256} from '../../workflows/engine/common';
import {redactWorkflowSensitiveString} from '../../workflows/runtime/workflow-redaction';
import {assertPanelTeamAccess} from '../panel-access';
import type {PanelPrincipal} from '../auth/panel-auth.service';
import {draftDto, PanelWorkflowEditingService} from '../editing/panel-workflow-editing.service';
import {PanelGitMappingBodySchema, PanelGitMappingSchema, PanelGitPublicationSchema, PanelGitPublishBodySchema} from './panel-git.contracts';
import {PanelGitMappingEntity, PanelGitPublicationEntity} from './panel-git.entities';
import {PanelGitLabClient, PanelGitRemoteError} from './panel-gitlab.client';
import {verifyPanelGitPackage, withPanelGitCheckout} from './panel-git-checkout';

const SnapshotSchema = z.strictObject({
    draftRevision: z.number().int().positive(), workflowName: z.string(), packageName: z.string(), packageVersion: z.string(),
    sourcePath: z.string(), filePath: z.string(), sourceDigest: z.string(), yaml: z.string().max(262_144),
    mapping: PanelGitMappingSchema, title: z.string(), description: z.string(),
});
type Snapshot = z.infer<typeof SnapshotSchema>;
const LEASE_MS = 120_000;

@Injectable()
export class PanelGitService {
    constructor(
        private readonly dataSource: DataSource,
        private readonly connections: IntegrationConnectionService,
        private readonly editing: PanelWorkflowEditingService,
        private readonly installed: InstalledSproutPackageRegistry,
        private readonly credentials: IntegrationCredentialService,
    ) {}

    async getMapping(principal: PanelPrincipal, packageName: string) {
        const row = await this.dataSource.getRepository(PanelGitMappingEntity).findOneBy({teamId: principal.teamId, packageName});
        return {mapping: row === null ? null : mappingDto(row)};
    }

    async saveMapping(principal: PanelPrincipal, packageName: string, input: z.infer<typeof PanelGitMappingBodySchema>) {
        assertPanelTeamAccess(principal, principal.teamId, true);
        if (this.installed.getByName(packageName) === undefined) throw new NotFoundException('Installed package not found.');
        const client = await this.client(principal, input);
        const branch = await client.branch(input.baseRef);
        if (branch === null || branch.commit.id !== input.sourceCommit) throw new ConflictException('Source commit must equal the current GitLab base branch head.');
        return this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(PanelGitMappingEntity);
            const key = {teamId: principal.teamId, packageName};
            const {expectedRevision, ...config} = input;
            const update = {configJson: JSON.stringify(config), revision: expectedRevision + 1, updatedBy: principal.userId, updatedAt: new Date()};
            if (expectedRevision === 0) {
                if (await repository.existsBy(key)) throw new ConflictException('Mapping already exists. Reload its revision.');
                await repository.insert({...key, ...update});
            } else if ((await repository.update({...key, revision: expectedRevision}, update)).affected !== 1) {
                throw new ConflictException('Mapping changed. Reload before saving.');
            }
            return mappingDto(await repository.findOneByOrFail(key));
        });
    }

    async list(principal: PanelPrincipal, draftId: string) {
        await this.requireDraft(principal, draftId);
        const [rows, total] = await this.repository.findAndCount({where: {teamId: principal.teamId, draftId}, order: {createdAt: 'DESC'}, take: 100});
        return {items: rows.map(publicationDto), total};
    }

    async get(principal: PanelPrincipal, id: string) { return publicationDto(await this.requirePublication(principal, id)); }

    async publish(principal: PanelPrincipal, draftId: string, input: z.infer<typeof PanelGitPublishBodySchema>) {
        const inputDigest = stableSha256({draftId, ...input});
        let row = await this.repository.findOneBy({actorUserId: principal.userId, requestKey: input.idempotencyKey});
        if (row !== null) {
            if (row.inputDigest !== inputDigest || row.teamId !== principal.teamId) throw new ConflictException('Publication request key was already used for different inputs.');
            return publicationDto(row);
        }
        const draft = await this.requireDraft(principal, draftId);
        if (draft.revision !== input.expectedRevision) throw new ConflictException('Draft changed. Save and reload before publishing.');
        const origin = draftDto(draft).origin;
        if (origin.type !== 'package') throw new BadRequestException('Git publication requires an installed package draft.');
        const source = await this.editing.source(origin.workflowName);
        if (!origin.originalSourceDigest || origin.originalSourceDigest !== source.sourceDigest) throw new ConflictException('Draft has no matching pinned package baseline. Create a new draft from the installed workflow.');
        const {mapping} = await this.getMapping(principal, source.packageName);
        if (mapping === null || mapping.revision !== input.mappingRevision) throw new ConflictException('Git source mapping is missing or changed.');
        await this.client(principal, mapping);
        const filePath = path.posix.join(mapping.packageDirectory, source.sourcePath);
        if (filePath.startsWith('/') || filePath.split('/').some((segment) => segment === '..' || segment === '.git') || filePath.includes('\\')) throw new BadRequestException('Workflow source path is unsafe.');
        const snapshot = SnapshotSchema.parse({draftRevision: draft.revision, workflowName: origin.workflowName,
            packageName: source.packageName, packageVersion: source.packageVersion, sourcePath: source.sourcePath, filePath,
            sourceDigest: source.sourceDigest, yaml: draft.yaml, mapping, title: input.title, description: input.description});
        const id = randomUUID();
        row = this.repository.create({id, draftId, teamId: principal.teamId, actorUserId: principal.userId,
            requestKey: input.idempotencyKey, inputDigest, snapshotJson: JSON.stringify(snapshot), status: 'validating',
            branch: `sprout/workflow-${id}`, commitSha: null, mergeRequestUrl: null, error: null,
            leaseToken: null, leaseExpiresAt: null, createdAt: new Date(), updatedAt: new Date()});
        try { await this.repository.insert(row); }
        catch (error) {
            const concurrent = await this.repository.findOneBy({actorUserId: principal.userId, requestKey: input.idempotencyKey});
            if (concurrent === null) throw error;
            if (concurrent.inputDigest !== inputDigest) throw new ConflictException('Publication request key was already used for different inputs.');
            return publicationDto(concurrent);
        }
        return this.advance(principal, row);
    }

    async reconcile(principal: PanelPrincipal, id: string) {
        const row = await this.requirePublication(principal, id);
        if (row.actorUserId !== principal.userId) throw new ForbiddenException('Only the publication initiator can reconcile it with their connection authority.');
        return this.advance(principal, row);
    }

    private async advance(principal: PanelPrincipal, initial: PanelGitPublicationEntity) {
        if (['published', 'failed', 'recovery_required'].includes(initial.status)) return publicationDto(initial);
        const leaseToken = randomUUID();
        const acquired = await this.repository.createQueryBuilder().update().set({leaseToken, leaseExpiresAt: new Date(Date.now() + LEASE_MS)})
            .where('id = :id', {id: initial.id}).andWhere('(leaseToken IS NULL OR leaseExpiresAt <= :now)', {now: new Date()}).execute();
        if (acquired.affected !== 1) return publicationDto(await this.repository.findOneByOrFail({id: initial.id}));
        let row = await this.repository.findOneByOrFail({id: initial.id});
        const snapshot = SnapshotSchema.parse(JSON.parse(row.snapshotJson));
        try {
            const client = await this.client(principal, snapshot.mapping);
            if (row.status === 'validating') {
                await this.validate(client, snapshot);
                row = await this.transition(row, leaseToken, {status: 'validated', error: null});
            }
            if (row.status === 'validated') {
                await this.assertBase(client, snapshot);
                if (await client.branch(row.branch) !== null) throw new ConflictException('Publication branch already exists without a journaled commit.');
                const file = await client.file(snapshot.filePath, snapshot.mapping.sourceCommit);
                if (digest(decodeSource(file)) !== snapshot.sourceDigest) throw new ConflictException('Source file differs from the pinned package baseline.');
                row = await this.transition(row, leaseToken, {status: 'commit_pending', error: null});
                await client.createCommit({branch: row.branch, sourceCommit: snapshot.mapping.sourceCommit, filePath: snapshot.filePath,
                    lastCommitId: file.last_commit_id, yaml: snapshot.yaml, message: `Update workflow ${snapshot.workflowName}\n\n${marker(row.id)}`});
            }
            if (row.status === 'commit_pending') {
                const branch = await client.branch(row.branch);
                if (branch === null) return publicationDto(await this.transition(row, leaseToken, {error: 'Commit result is not visible. Reconcile later; the uncertain write will not be repeated.'}));
                await this.verifyCommit(client, row, snapshot, branch.commit.id);
                row = await this.transition(row, leaseToken, {status: 'committed', commitSha: branch.commit.id, error: null});
            }
            if (row.status === 'committed') {
                await this.assertBase(client, snapshot);
                const existing = await client.mergeRequests(row.branch, snapshot.mapping.baseRef);
                if (existing.length > 0) {
                    row = await this.acceptMergeRequest(client, row, leaseToken, snapshot, existing);
                    return publicationDto(row);
                }
                row = await this.transition(row, leaseToken, {status: 'mr_pending', error: null});
                await client.createMergeRequest({branch: row.branch, baseRef: snapshot.mapping.baseRef,
                    title: snapshot.title, description: `${snapshot.description}\n\n${marker(row.id)}`});
            }
            if (row.status === 'mr_pending') {
                const candidates = await client.mergeRequests(row.branch, snapshot.mapping.baseRef);
                if (candidates.length === 0) return publicationDto(await this.transition(row, leaseToken, {error: 'Merge request result is not visible. Reconcile later; the uncertain write will not be repeated.'}));
                row = await this.acceptMergeRequest(client, row, leaseToken, snapshot, candidates);
            }
        } catch (error) {
            const pending = row.status === 'commit_pending' || row.status === 'mr_pending';
            const status = pending && !(error instanceof ConflictException) ? row.status : pending ? 'recovery_required' : row.status === 'committed' ? 'recovery_required' : 'failed';
            const message = error instanceof PanelGitRemoteError ? error.message : error instanceof ConflictException || error instanceof BadRequestException ? error.message : 'Package validation or publication failed. Check the pinned source, package dependencies and connection.';
            row = await this.transition(row, leaseToken, {status, error: redactWorkflowSensitiveString(message).slice(0, 2_000)});
        } finally {
            await this.repository.update({id: row.id, leaseToken}, {leaseToken: null, leaseExpiresAt: null});
        }
        return publicationDto(row);
    }

    private async validate(client: PanelGitLabClient, snapshot: Snapshot): Promise<void> {
        await this.assertBase(client, snapshot);
        const active = await this.editing.source(snapshot.workflowName);
        if (active.sourceDigest !== snapshot.sourceDigest || active.packageName !== snapshot.packageName || active.packageVersion !== snapshot.packageVersion) throw new ConflictException('Installed workflow changed after publication was requested.');
        const installed = this.installed.require(snapshot.packageName, snapshot.packageVersion);
        const archive = await client.archive(snapshot.mapping.sourceCommit);
        await withPanelGitCheckout(archive, async (checkout) => {
            await verifyPanelGitPackage(checkout, snapshot.mapping.packageDirectory, installed);
            const source = await readFile(path.join(checkout, snapshot.filePath), 'utf8');
            if (digest(source) !== snapshot.sourceDigest) throw new ConflictException('Repository workflow source differs from the pinned installed workflow.');
            await writeFile(path.join(checkout, snapshot.filePath), snapshot.yaml, {flag: 'w'});
            const result = await this.editing.validatePackageDraft(snapshot.workflowName, await readFile(path.join(checkout, snapshot.filePath), 'utf8'));
            if (!result.valid) throw new BadRequestException(`Package catalog validation failed: ${result.errors.map((error) => error.message).join('; ').slice(0, 1_500)}`);
        });
    }

    private async verifyCommit(client: PanelGitLabClient, row: PanelGitPublicationEntity, snapshot: Snapshot, sha: string): Promise<void> {
        const [commit, file, changes] = await Promise.all([client.commit(sha), client.file(snapshot.filePath, sha), client.diff(sha)]);
        if (commit.parent_ids.length !== 1 || commit.parent_ids[0] !== snapshot.mapping.sourceCommit || !commit.message.includes(marker(row.id))
            || decodeSource(file) !== snapshot.yaml || changes.length !== 1 || changes[0].old_path !== snapshot.filePath || changes[0].new_path !== snapshot.filePath
            || changes[0].new_file || changes[0].renamed_file || changes[0].deleted_file) throw new ConflictException('Remote branch does not match the exact journaled single-file publication.');
    }

    private async acceptMergeRequest(client: PanelGitLabClient, row: PanelGitPublicationEntity, leaseToken: string, snapshot: Snapshot, candidates: Awaited<ReturnType<PanelGitLabClient['mergeRequests']>>) {
        if (candidates.length !== 1 || candidates[0].source_branch !== row.branch || candidates[0].target_branch !== snapshot.mapping.baseRef
            || !candidates[0].description?.includes(marker(row.id)) || candidates[0].sha !== row.commitSha) throw new ConflictException('GitLab merge request does not match the journaled publication.');
        return this.transition(row, leaseToken, {status: 'published', mergeRequestUrl: client.safeMergeRequestUrl(candidates[0].web_url), error: null});
    }

    private async assertBase(client: PanelGitLabClient, snapshot: Snapshot): Promise<void> {
        const branch = await client.branch(snapshot.mapping.baseRef);
        if (branch === null || branch.commit.id !== snapshot.mapping.sourceCommit) throw new ConflictException('GitLab base branch changed. Review and update the source mapping before a new publication.');
    }

    private async client(principal: PanelPrincipal, mapping: Pick<z.infer<typeof PanelGitMappingSchema>, 'connectionRef' | 'repository'>): Promise<PanelGitLabClient> {
        const access = {callerUserId: principal.userId, callerTeamId: principal.teamId};
        const rows = (await Promise.all([
            this.connections.listOwnedForProvider({kind: 'user', id: principal.userId}, 'gitlab', access),
            this.connections.listOwnedForProvider({kind: 'team', id: principal.teamId}, 'gitlab', access),
        ])).flat().filter((candidate) => candidate.reference.connectionRef === mapping.connectionRef);
        if (rows.length !== 1) throw new ForbiddenException('Select an available GitLab connection owned by you or authorized for your team.');
        if (rows[0].reference.scope.kind === 'user') {
            const binding = await this.credentials.resolveUserCredentialBindingByRef(principal.userId, 'gitlab', mapping.connectionRef);
            if (binding === null) throw new ForbiddenException('GitLab credentials could not be refreshed. Reconnect the integration.');
            try { return new PanelGitLabClient(binding.integrationConfig, binding, mapping.repository); }
            catch { throw new BadRequestException('GitLab connection credentials or server settings are invalid. Reconnect it first.'); }
        }
        const result = await this.connections.resolveCredentialMaterial({origin: 'canonical', selector: rows[0].reference, requiredCapabilities: [], requireExplicitSelection: true}, access);
        if (!result.ok) throw new ForbiddenException('The GitLab connection is unavailable or not authorized.');
        try { return new PanelGitLabClient(result.connection.connection.config, result.credential, mapping.repository); }
        catch { throw new BadRequestException('GitLab connection credentials or server settings are invalid. Reconnect it first.'); }
    }

    private async requireDraft(principal: PanelPrincipal, id: string) {
        const draft = await this.editing.getDraft(id);
        if (draft.teamId !== principal.teamId) throw new NotFoundException('Draft not found in your team.');
        return draft;
    }
    private async requirePublication(principal: PanelPrincipal, id: string) {
        const row = await this.repository.findOneBy({id, teamId: principal.teamId});
        if (row === null) throw new NotFoundException('Publication not found.');
        return row;
    }
    private async transition(row: PanelGitPublicationEntity, leaseToken: string, update: Partial<Pick<PanelGitPublicationEntity, 'status' | 'error' | 'commitSha' | 'mergeRequestUrl'>>) {
        const result = await this.repository.createQueryBuilder().update().set({...update, updatedAt: new Date(), leaseExpiresAt: new Date(Date.now() + LEASE_MS)})
            .where('id = :id AND leaseToken = :leaseToken AND status = :status AND leaseExpiresAt > :now', {id: row.id, leaseToken, status: row.status, now: new Date()}).execute();
        if (result.affected !== 1) throw new ConflictException('Publication lease expired. Reconcile the saved journal.');
        return this.repository.findOneByOrFail({id: row.id});
    }
    private get repository(): Repository<PanelGitPublicationEntity> { return this.dataSource.getRepository(PanelGitPublicationEntity); }
}

function mappingDto(row: PanelGitMappingEntity) {
    return PanelGitMappingSchema.parse({...JSON.parse(row.configJson), teamId: row.teamId, packageName: row.packageName, revision: row.revision, updatedAt: row.updatedAt.toISOString()});
}
export function publicationDto(row: PanelGitPublicationEntity) {
    const snapshot = SnapshotSchema.parse(JSON.parse(row.snapshotJson));
    return PanelGitPublicationSchema.parse({id: row.id, draftId: row.draftId, draftRevision: snapshot.draftRevision,
        packageName: snapshot.packageName, actorUserId: row.actorUserId, status: row.status, branch: row.branch,
        baseRef: snapshot.mapping.baseRef, sourceCommit: snapshot.mapping.sourceCommit, commitSha: row.commitSha,
        mergeRequestUrl: row.mergeRequestUrl, error: row.error, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString()});
}
function digest(value: string): string { return `sha256:${createHash('sha256').update(value).digest('hex')}`; }
function marker(id: string): string { return `Sprout-Publication: ${id}`; }
function decodeSource(file: {content: string; size: number}): string {
    if (file.size > 262_144) throw new BadRequestException('GitLab workflow source exceeds 256 KiB.');
    const source = Buffer.from(file.content.replace(/\s/gu, ''), 'base64');
    if (source.length !== file.size) throw new BadRequestException('GitLab returned an invalid workflow file.');
    return source.toString('utf8');
}
