import {randomUUID, createHash} from 'node:crypto';
import {readFile, realpath} from 'node:fs/promises';
import path from 'node:path';
import {BadRequestException, ConflictException, Injectable, Logger, NotFoundException, type OnApplicationBootstrap} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {JSON_SCHEMA, load} from 'js-yaml';
import {z} from 'zod';
import {TeamService} from '../../identity/users/team.service';
import {AgentConfigService} from '../../agent-configs/agent-config.service';
import {InstalledSproutPackageRegistry} from '../../integrations/packages/installed-sprout-package-registry.service';
import {WorkflowCatalogRegistryService, type ActiveWorkflowDefinition} from '../../workflows/catalog/workflow-catalog-registry.service';
import {DynamicWorkflowCompilerService} from '../../workflows/dynamic/dynamic-workflow-compiler.service';
import type {ValidatedDynamicWorkflow} from '../../workflows/dynamic/dynamic-workflow.contracts';
import {buildWorkflowCatalog} from '../../workflows/catalog/workflow-catalog-builder';
import {loadWorkflowPackage} from '../../workflows/catalog/workflow-package-discovery';
import {materializePackageModules, resolvePackageToolCompilationDescriptor, resolvePackageAgentToolIntegrationIds} from '../../workflows/catalog/package-module-loader';
import {stableSha256} from '../../workflows/engine/common';
import {PanelDraftBodySchema, PanelDraftSchema, PanelDraftUpdateSchema, PanelManagedVersionSchema, PanelWorkflowValidationSchema} from './panel-editing.contracts';
import {PanelEditAuditEntity, PanelWorkflowDraftEntity, PanelWorkflowVersionEntity} from './panel-editing.entities';
import {PanelStoredSnapshotSchema, managedPackageContracts, type PanelStoredSnapshot} from './panel-workflow-snapshot';

const SourceSchema = z.record(z.string(), z.json());

@Injectable()
export class PanelWorkflowEditingService implements OnApplicationBootstrap {
    private readonly logger = new Logger(PanelWorkflowEditingService.name);
    constructor(
        private readonly dataSource: DataSource,
        private readonly catalog: WorkflowCatalogRegistryService,
        private readonly compiler: DynamicWorkflowCompilerService,
        private readonly teams: TeamService,
        private readonly installed: InstalledSproutPackageRegistry,
        private readonly agents: AgentConfigService,
    ) {}

    async onApplicationBootstrap(): Promise<void> {
        for (const draft of await this.dataSource.getRepository(PanelWorkflowDraftEntity).find()) {
            try { await this.restore(draft); }
            catch (error) { this.logger.error(`Managed workflow ${draft.id} is unavailable: ${error instanceof Error ? error.message : String(error)}`); }
        }
    }

    async source(name: string) {
        const active = await this.catalog.getActiveWorkflow(name);
        if (active === null || active.managedTeamId !== undefined) throw new NotFoundException('Installed workflow not found.');
        const installed = this.installed.require(active.packageName, active.packageVersion);
        const root = await realpath(installed.packageRoot);
        const filename = await realpath(path.resolve(root, active.sourcePath));
        const relative = path.relative(root, filename);
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw new BadRequestException('Source is outside the package.');
        const yaml = await readFile(filename, 'utf8');
        const sourceDigest = `sha256:${createHash('sha256').update(yaml).digest('hex')}`;
        if (sourceDigest !== active.yamlDigest) throw new ConflictException('Installed workflow source changed since catalog activation.');
        return {name, yaml, sourceDigest, packageName: active.packageName, packageVersion: active.packageVersion, sourcePath: active.sourcePath};
    }

    async list(teamId: string) {
        await this.teams.require(teamId);
        return {items: (await this.dataSource.getRepository(PanelWorkflowDraftEntity).find({where: {teamId}, order: {updatedAt: 'DESC'}})).map(draftDto)};
    }

    async getDraft(id: string): Promise<PanelWorkflowDraftEntity> {
        const draft = await this.dataSource.getRepository(PanelWorkflowDraftEntity).findOneBy({id});
        if (draft === null) throw new NotFoundException('Workflow draft not found.');
        return draft;
    }

    async get(id: string) { return draftDto(await this.getDraft(id)); }

    async create(body: z.infer<typeof PanelDraftBodySchema>, actorUserId: string) {
        const input = PanelDraftBodySchema.parse(body);
        await this.teams.require(input.teamId);
        const origin = input.origin.type === 'package'
            ? {...input.origin, originalSourceDigest: (await this.source(input.origin.workflowName)).sourceDigest}
            : input.origin;
        const draft = this.dataSource.getRepository(PanelWorkflowDraftEntity).create({
            id: randomUUID(), teamId: input.teamId, name: input.name, yaml: input.yaml,
            originJson: JSON.stringify(origin), revision: 1, publishedVersion: null,
            createdBy: actorUserId, updatedAt: new Date(),
        });
        await this.dataSource.transaction(async (manager) => {
            await manager.save(draft);
            await manager.save(PanelEditAuditEntity, editAudit(actorUserId, draft.teamId, 'workflow.draft.create', draft.id, input));
        });
        return draftDto(draft);
    }

    async update(id: string, body: z.infer<typeof PanelDraftUpdateSchema>, actorUserId: string) {
        const input = PanelDraftUpdateSchema.parse(body);
        return this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(PanelWorkflowDraftEntity);
            const current = await repository.findOneBy({id});
            if (current === null) throw new NotFoundException('Workflow draft not found.');
            const result = await repository.update({id, revision: input.expectedRevision}, {
                name: input.name, yaml: input.yaml, revision: input.expectedRevision + 1, updatedAt: new Date(),
            });
            if (result.affected !== 1) throw new ConflictException('Draft changed. Reload before saving.');
            await manager.save(PanelEditAuditEntity, editAudit(actorUserId, current.teamId, 'workflow.draft.update', id, input));
            return draftDto(await repository.findOneByOrFail({id}));
        });
    }

    async validate(id: string, actorUserId: string) {
        const draft = await this.getDraft(id);
        const origin = draftDto(draft).origin;
        if (origin.type === 'package') return this.validatePackageDraft(origin.workflowName, draft.yaml);
        let source: z.infer<typeof SourceSchema> | null = null;
        try {
            source = parseWorkflowSource(draft.yaml);
            const compiled = await this.compile(draft, actorUserId, 1);
            return PanelWorkflowValidationSchema.parse({valid: true, sourceDigest: compiled.sourceDigest, source,
                graph: JSON.parse(JSON.stringify(compiled.definition.compiledGraph)) as unknown, errors: []});
        } catch (error) {
            return PanelWorkflowValidationSchema.parse({valid: false, sourceDigest: source === null ? null : stableSha256(source),
                source, graph: null, errors: [{path: '', message: error instanceof Error ? error.message : String(error)}]});
        }
    }

    async validatePackageDraft(workflowName: string, yaml: string) {
        let source: z.infer<typeof SourceSchema> | null = null;
        try {
            source = parseWorkflowSource(yaml);
            const original = await this.source(workflowName);
            if (source.name !== workflowName) throw new BadRequestException('A package edit must preserve its workflow name.');
            const activeArtifacts = await this.catalog.listPackageModuleSnapshots();
            const discovered = this.installed.getSnapshot().map((installed) => loadWorkflowPackage(installed.packageRoot, undefined, {
                ...(installed.metadata.name === original.packageName
                    ? {workflowSourceOverrides: new Map([[original.sourcePath, yaml]])} : {}),
            }));
            const materialized = materializePackageModules(discovered);
            for (const module of materialized.registries.modules) {
                if (!activeArtifacts.some((active) => active.packageName === module.packageName && active.packageVersion === module.packageVersion
                    && active.artifactDigest === module.artifactDigest && active.descriptorDigest === module.descriptorDigest && active.handlerDigest === module.handlerDigest)) {
                    throw new ConflictException('Installed package artifacts differ from the active catalog.');
                }
            }
            const built = buildWorkflowCatalog(materialized.packages, {
                resolveAgentConfig: (name) => this.agents.byName(name),
                resolveToolDescriptor: (request) => resolvePackageToolCompilationDescriptor(materialized, request),
                resolveAgentToolIntegrationIds: (input) => resolvePackageAgentToolIntegrationIds(materialized, input),
                zodContracts: materialized.registries.zodContracts,
                contractSynthesisFailures: materialized.synthesisFailures,
            });
            const edited = built.workflows.find((workflow) => workflow.name === workflowName);
            if (edited === undefined) throw new BadRequestException('Edited workflow is missing from the compiled catalog.');
            return PanelWorkflowValidationSchema.parse({valid: true, sourceDigest: `sha256:${createHash('sha256').update(yaml).digest('hex')}`,
                source, graph: JSON.parse(JSON.stringify(edited.graph)) as unknown, errors: []});
        } catch (error) {
            return PanelWorkflowValidationSchema.parse({valid: false, sourceDigest: source === null ? null : stableSha256(source),
                source, graph: null, errors: [{path: '', message: error instanceof Error ? error.message : String(error)}]});
        }
    }

    async publish(id: string, expectedRevision: number, actorUserId: string) {
        const draft = await this.getDraft(id);
        if (draft.revision !== expectedRevision) throw new ConflictException('Draft changed. Reload before publishing.');
        if (draftDto(draft).origin.type !== 'managed') throw new BadRequestException('Package drafts are published through Git.');
        const previous = await this.dataSource.getRepository(PanelWorkflowVersionEntity).findOne({where: {workflowId: id}, order: {version: 'DESC'}});
        const version = (previous?.version ?? 0) + 1;
        const validated = await this.compile(draft, actorUserId, version);
        const snapshot = await this.snapshot(draft, version, validated);
        const row = this.dataSource.getRepository(PanelWorkflowVersionEntity).create({
            id: randomUUID(), workflowId: id, version, executionName: snapshot.rootName,
            yaml: draft.yaml, snapshotJson: JSON.stringify(snapshot), sourceDigest: validated.sourceDigest,
            graphDigest: validated.graphDigest, createdBy: actorUserId, createdAt: new Date(),
        });
        await this.dataSource.transaction(async (manager) => {
            const updated = await manager.getRepository(PanelWorkflowDraftEntity).update({id, revision: expectedRevision}, {
                publishedVersion: version, revision: expectedRevision + 1, updatedAt: new Date(),
            });
            if (updated.affected !== 1) throw new ConflictException('Draft changed during publication.');
            await manager.save(row);
            await manager.save(PanelEditAuditEntity, editAudit(actorUserId, draft.teamId, 'workflow.publish', `${id}:${version}`, {sourceDigest: row.sourceDigest, graphDigest: row.graphDigest}));
        });
        await this.restore(await this.getDraft(id));
        return this.versionDto(row, true);
    }

    async versions(id: string) {
        const draft = await this.getDraft(id);
        return {items: await Promise.all((await this.dataSource.getRepository(PanelWorkflowVersionEntity).find({where: {workflowId: id}, order: {version: 'DESC'}}))
            .map((row) => this.versionDto(row, row.version === draft.publishedVersion)))};
    }

    async activate(id: string, version: number, expectedRevision: number, actorUserId: string) {
        const draft = await this.getDraft(id);
        const row = await this.dataSource.getRepository(PanelWorkflowVersionEntity).findOneBy({workflowId: id, version});
        if (row === null) throw new NotFoundException('Workflow version not found.');
        const reason = await this.unavailableReason(row);
        if (reason !== null) throw new ConflictException(reason);
        await this.dataSource.transaction(async (manager) => {
            const updated = await manager.getRepository(PanelWorkflowDraftEntity).update({id, revision: expectedRevision}, {
                publishedVersion: version, revision: expectedRevision + 1, updatedAt: new Date(),
            });
            if (updated.affected !== 1) throw new ConflictException('Draft changed. Reload before activating.');
            await manager.save(PanelEditAuditEntity, editAudit(actorUserId, draft.teamId, 'workflow.activate', `${id}:${version}`, {version}));
        });
        await this.restore(await this.getDraft(id));
        return this.versionDto(row, true);
    }

    async resolvePublished(id: string, version?: number): Promise<{executionName: string; teamId: string}> {
        const draft = await this.getDraft(id);
        const selected = version ?? draft.publishedVersion;
        if (selected === null) throw new ConflictException('Workflow has no published version.');
        const row = await this.dataSource.getRepository(PanelWorkflowVersionEntity).findOneBy({workflowId: id, version: selected});
        if (row === null) throw new NotFoundException('Workflow version not found.');
        const reason = await this.unavailableReason(row);
        if (reason !== null) throw new ConflictException(reason);
        this.register(row, true);
        return {executionName: row.executionName, teamId: draft.teamId};
    }

    private compile(draft: PanelWorkflowDraftEntity, actorUserId: string, version: number) {
        return this.compiler.validateManaged({ownerUserId: actorUserId, ownerTeamId: draft.teamId,
            source: {...parseWorkflowSource(draft.yaml), name: draft.name}, executionName: `managed-${draft.id}-v${version}`});
    }

    private async snapshot(draft: PanelWorkflowDraftEntity, version: number, validated: ValidatedDynamicWorkflow): Promise<PanelStoredSnapshot> {
        const snapshotId = `managed:${draft.id}:${version}`;
        const root = validated.definition;
        const policy = {};
        const rootDefinition: ActiveWorkflowDefinition = {
            id: snapshotId, catalogSnapshotId: snapshotId, catalogSnapshotHash: validated.graphDigest,
            packageName: '@sprout/managed', packageVersion: '1.0.0', name: root.compiledGraph.name,
            entrypoint: true, displayName: draft.name, description: validated.description, goal: root.compiledGraph.goal,
            assistantGuide: root.compiledGraph.assistantGuide, sourcePath: `managed/${draft.id}/${version}.yaml`,
            yamlDigest: validated.sourceDigest, graphDigest: validated.graphDigest,
            inputSchema: validated.inputSchema, outputSchema: validated.outputSchema,
            packageRuntimePolicy: policy, packagePolicyDigest: stableSha256(policy), builtAt: new Date(),
            ...root, managedTeamId: draft.teamId,
        };
        const definitions = [rootDefinition];
        for (const child of validated.reachableDefinitions) {
            const exact = await this.catalog.getWorkflowFromSnapshot(child.catalogSnapshotId, child.name);
            if (exact === null || exact.graphDigest !== child.graphDigest
                || exact.catalogSnapshotId !== child.catalogSnapshotId || exact.catalogSnapshotHash !== child.catalogSnapshotHash
                || exact.packageName !== child.packageName || exact.packageVersion !== child.packageVersion
                || exact.agentsDigest !== child.definition.agentsDigest || exact.agentBindingsDigest !== child.definition.agentBindingsDigest) {
                throw new ConflictException('Dependency changed during publication.');
            }
            definitions.push({...exact, catalogSnapshotId: snapshotId, catalogSnapshotHash: validated.graphDigest});
        }
        const catalogArtifacts = await this.catalog.listPackageModuleSnapshots(validated.catalogSnapshotId);
        const artifacts = validated.requiredPackageModules.map((required) => {
            const exact = catalogArtifacts.find((candidate) => candidate.packageName === required.packageName
                && candidate.packageVersion === required.packageVersion && candidate.artifactDigest === required.artifactDigest
                && candidate.descriptorDigest === required.descriptorDigest && candidate.handlerDigest === required.handlerDigest);
            if (exact === undefined) throw new ConflictException('Exact dependency artifact changed during publication.');
            return exact;
        });
        return PanelStoredSnapshotSchema.parse({version: 1, teamId: draft.teamId, rootName: rootDefinition.name,
            snapshotId, definitions, contracts: validated.contracts, artifacts});
    }

    private async unavailableReason(row: PanelWorkflowVersionEntity): Promise<string | null> {
        try {
            const stored = PanelStoredSnapshotSchema.parse(JSON.parse(row.snapshotJson));
            const current = await this.catalog.listPackageModuleSnapshots();
            for (const artifact of stored.artifacts) {
                if (!current.some((candidate) => candidate.packageName === artifact.packageName
                    && candidate.packageVersion === artifact.packageVersion && candidate.artifactDigest === artifact.artifactDigest
                    && candidate.descriptorDigest === artifact.descriptorDigest && candidate.handlerDigest === artifact.handlerDigest)) {
                    return `Exact dependency ${artifact.packageName}@${artifact.packageVersion} is unavailable. Publish a validated new version.`;
                }
            }
            return null;
        } catch (error) { return error instanceof Error ? error.message : 'Stored version is invalid.'; }
    }

    private async restore(draft: PanelWorkflowDraftEntity): Promise<void> {
        this.catalog.clearManagedEntrypoints(draft.id);
        for (const row of await this.dataSource.getRepository(PanelWorkflowVersionEntity).find({where: {workflowId: draft.id}})) {
            const snapshot = PanelStoredSnapshotSchema.safeParse(JSON.parse(row.snapshotJson) as unknown);
            if (!snapshot.success) {
                this.logger.warn(`Managed workflow ${draft.id} version ${row.version} uses an incompatible stored snapshot; retained for inspection, republish a validated version to run it.`);
                continue;
            }
            const available = await this.unavailableReason(row) === null;
            this.register(row, available);
        }
    }

    private register(row: PanelWorkflowVersionEntity, active: boolean): void {
        const stored = PanelStoredSnapshotSchema.parse(JSON.parse(row.snapshotJson));
        this.catalog.registerManagedSnapshot({id: stored.snapshotId, rootName: stored.rootName, active,
            definitions: stored.definitions, artifacts: stored.artifacts,
            contracts: managedPackageContracts(stored).map((contract) => ({...contract, id: `${stored.snapshotId}:${contract.contractId}`,
                catalogSnapshotId: stored.snapshotId, packageName: '@sprout/managed', packageVersion: '1.0.0',
                sourcePath: 'managed', builtAt: row.createdAt})),
        });
    }

    private async versionDto(row: PanelWorkflowVersionEntity, active: boolean) {
        const unavailableReason = await this.unavailableReason(row);
        return PanelManagedVersionSchema.parse({ref: {type: 'managed', id: row.workflowId, version: row.version},
            executionName: row.executionName, sourceDigest: row.sourceDigest, graphDigest: row.graphDigest,
            createdAt: row.createdAt.toISOString(), createdBy: row.createdBy, available: unavailableReason === null, unavailableReason, active});
    }
}

export function parseWorkflowSource(yaml: string): z.infer<typeof SourceSchema> {
    if (Buffer.byteLength(yaml, 'utf8') > 262_144) throw new BadRequestException('Workflow source exceeds 256 KiB.');
    const parsed: unknown = load(yaml, {schema: JSON_SCHEMA});
    const pending: Array<{value: unknown; depth: number}> = [{value: parsed, depth: 0}];
    let nodes = 0;
    while (pending.length > 0) {
        const current = pending.pop();
        if (current === undefined) break;
        if (++nodes > 12_000 || current.depth > 64) throw new BadRequestException('Workflow source is too deeply nested or too large.');
        if (current.value !== null && typeof current.value === 'object') {
            const values: unknown[] = Object.values(current.value);
            if (values.length > (Array.isArray(current.value) ? 1024 : 512)) throw new BadRequestException('Workflow source collection is too large.');
            for (const value of values) pending.push({value, depth: current.depth + 1});
        }
    }
    return SourceSchema.parse(parsed);
}

export function draftDto(draft: PanelWorkflowDraftEntity) {
    return PanelDraftSchema.parse({id: draft.id, teamId: draft.teamId, name: draft.name, yaml: draft.yaml,
        revision: draft.revision, publishedVersion: draft.publishedVersion, createdBy: draft.createdBy,
        origin: JSON.parse(draft.originJson) as unknown, updatedAt: draft.updatedAt.toISOString()});
}

export function editAudit(actorUserId: string, teamId: string, operation: string, target: string, input: unknown): PanelEditAuditEntity {
    return Object.assign(new PanelEditAuditEntity(), {id: randomUUID(), actorUserId, teamId, operation, target,
        inputDigest: stableSha256(input), status: 'completed', createdAt: new Date(), completedAt: new Date()});
}
