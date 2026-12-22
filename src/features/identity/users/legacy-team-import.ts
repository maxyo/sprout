import {createHash, randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {In, type DataSource, type EntityManager} from 'typeorm';
import {z} from 'zod';
import {IntegrationConnectionReferenceSchema, type IntegrationConnectionPackageBinding} from '@sprout/sdk';
import {type RawConfig} from '../../../platform/config/config-loader';
import {DeclaredIntegrationConnectionsSchema, declaredConnectionRef} from '../../integrations/core/declared-integration-connections.schema';
import {WorkflowRunEntity} from '../../workflows/entities/workflow-run.entity';
import {TeamModuleConfigSchema} from '../../modules/module-management.types';
import type {TokenCipherService} from '../auth/token-cipher.service';
import {IntegrationConnectionEntity} from './entities/integration-connection.entity';
import {IntegrationConnectionRepository, IntegrationConnectionCreateInputSchema, type IntegrationConnectionCreateInput, normalizeConnectionAlias} from './integration-connection.repository';
import {TeamAccessService} from './team-access.service';
import {TeamAuditEntity} from './team-audit.entity';
import {TeamEntity} from './team.entity';
import {TeamIdSchema, TeamSettingsSchema, type TeamSettings} from './team-settings';
import {UserEntity} from './user.entity';

export class LegacyTeamImportError extends Error {
    constructor(readonly code: string) { super(code); }
}

export type LegacyImportProvider = {
    binding: IntegrationConnectionPackageBinding;
    config: z.ZodType;
    credential: z.ZodType;
    legacyConfigRevision?: string;
};
export const LegacyImportOptionsSchema = z.object({
    actorUserId: z.string().min(1).max(128).optional(),
    normalTeamId: TeamIdSchema.optional(),
    normalConnectionRef: z.string().min(1).max(512).optional(),
    databaseSourceRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
}).strict().refine(value => (value.normalTeamId === undefined) === (value.normalConnectionRef === undefined));
export type LegacyImportOptions = z.input<typeof LegacyImportOptionsSchema>;
export type LegacyTeamImportPlan = {
    teams: ReadonlyMap<string, Partial<TeamSettings>>;
    connections: readonly (IntegrationConnectionCreateInput & {connectionRef: string})[];
    actorUserId?: string;
    databaseBinding?: IntegrationConnectionPackageBinding;
    verifyNormalTarget?: {teamId: string; connectionRef: string};
};

export function prepareLegacyTeamImport(raw: RawConfig, providers: ReadonlyMap<string, LegacyImportProvider>, rawOptions: LegacyImportOptions): LegacyTeamImportPlan {
    try {
        const options = LegacyImportOptionsSchema.parse(rawOptions);
        const teams = new Map<string, Partial<TeamSettings>>();
        const set = (teamId: string, key: keyof TeamSettings, value: unknown) => {
            const id = TeamIdSchema.parse(teamId);
            const current = teams.get(id) ?? {};
            const validated = TeamSettingsSchema.parse({[key]: value})[key];
            if (current[key] !== undefined && !isDeepStrictEqual(current[key], validated)) throw new LegacyTeamImportError('legacy_import_duplicate_team_setting');
            teams.set(id, {...current, [key]: validated});
        };
        for (const [key, rawValue] of Object.entries(raw)) {
            if (!key.startsWith('sprout/team.')) continue;
            const match = /^sprout\/team\.(.+)\.(prompt|language|credentials|modules)$/u.exec(key);
            if (!match) throw new LegacyTeamImportError('legacy_import_unsupported_team_setting');
            const [, teamId, field] = match;
            if (field === 'prompt' || field === 'language') set(teamId, field, rawValue);
            else if (field === 'modules') set(teamId, 'modulePolicies', jsonValue(rawValue));
            else {
                const aliases = z.record(z.string(), z.record(z.string(), z.unknown())).parse(jsonValue(rawValue));
                set(teamId, 'credentialAliases', Object.entries(aliases).map(([alias, value]) => ({...value, alias})));
            }
        }
        if (raw['sprout/modules'] !== undefined) {
            const modules = TeamModuleConfigSchema.parse(jsonValue(raw['sprout/modules']));
            for (const [teamId, policies] of Object.entries(modules.teams)) set(teamId, 'modulePolicies', policies);
        }
        const declared = DeclaredIntegrationConnectionsSchema.parse(jsonValue(raw['sprout/integrations.connections'] ?? []));
        let normalMatches = 0;
        const connections = declared.map(connection => {
            const connectionRef = declaredConnectionRef(connection);
            const provider = providers.get(connection.provider);
            if (!provider) throw new LegacyTeamImportError('legacy_import_provider_unavailable');
            if (connection.scope.kind === 'team' && !teams.has(connection.scope.id)) teams.set(TeamIdSchema.parse(connection.scope.id), {});
            let config = connection.config;
            if (connection.provider === 'database') {
                if (!options.databaseSourceRevision || options.databaseSourceRevision !== provider.legacyConfigRevision) throw new LegacyTeamImportError('legacy_import_database_source_binding_mismatch');
                const normal = connectionRef === options.normalConnectionRef && connection.scope.kind === 'team' && connection.scope.id === options.normalTeamId;
                normalMatches += Number(normal);
                config = {...config, approvesMode: normal ? 'normal' : 'critical'};
            }
            return {...IntegrationConnectionCreateInputSchema.parse({
                provider: connection.provider, scope: connection.scope, connectionAlias: connection.alias,
                capabilities: connection.capabilities, grants: connection.grants,
                config: provider.config.parse(config), credential: provider.credential.parse(connection.credential),
                packageBinding: provider.binding,
                idempotencyKey: `legacy-config-v1:${createHash('sha256').update(connectionRef).digest('hex')}`,
            }), connectionRef};
        });
        if (options.normalConnectionRef && declared.length > 0 && normalMatches !== 1) throw new LegacyTeamImportError('legacy_import_normal_target_not_unique');
        if ((teams.size || connections.length) && !options.actorUserId) throw new LegacyTeamImportError('legacy_import_actor_required');
        return {teams, connections, actorUserId: options.actorUserId, databaseBinding: providers.get('database')?.binding,
            ...(options.normalConnectionRef && options.normalTeamId && normalMatches === 0 ? {verifyNormalTarget: {teamId: options.normalTeamId, connectionRef: options.normalConnectionRef}} : {})};
    } catch (error) {
        if (error instanceof LegacyTeamImportError) throw error;
        throw new LegacyTeamImportError('legacy_import_invalid_source');
    }
}

export async function importLegacyTeamPlan(dataSource: DataSource, cipher: TokenCipherService, plan: LegacyTeamImportPlan, apply: boolean) {
    return dataSource.transaction(async manager => {
        const persistedDatabase = await manager.getRepository(IntegrationConnectionEntity).find({where: {provider: 'database'}});
        for (const row of persistedDatabase) {
            if (!plan.databaseBinding || row.packageName !== plan.databaseBinding.packageName || row.packageVersion !== plan.databaseBinding.packageVersion
                || row.credentialSchemaVersion !== plan.databaseBinding.credentialSchemaVersion || row.configRevision !== plan.databaseBinding.configRevision) {
                throw new LegacyTeamImportError('legacy_import_persisted_database_binding_mismatch');
            }
        }
        const repository = new IntegrationConnectionRepository(manager.getRepository(IntegrationConnectionEntity), cipher);
        if (plan.verifyNormalTarget) {
            const target = await repository.findByRef(plan.verifyNormalTarget.connectionRef);
            if (!target || target.provider !== 'database' || target.scope.kind !== 'team' || target.scope.id !== plan.verifyNormalTarget.teamId || target.config.approvesMode !== 'normal') {
                throw new LegacyTeamImportError('legacy_import_normal_target_mismatch');
            }
        }
        if (plan.teams.size === 0 && plan.connections.length === 0) return {teams: 0, connections: 0, importedTeams: 0, importedConnections: 0};
        if (!plan.actorUserId) throw new LegacyTeamImportError('legacy_import_actor_required');
        await new TeamAccessService(dataSource).requireAdmin(plan.actorUserId, manager);
        const teamChanges: Array<{teamId: string; existing: TeamEntity | null; settings: TeamSettings}> = [];
        const defaults = TeamSettingsSchema.parse({});
        for (const [teamId, patch] of plan.teams) {
            const existing = await manager.getRepository(TeamEntity).findOneBy({teamId});
            const current = TeamSettingsSchema.parse(existing ? JSON.parse(existing.settingsJson) as unknown : {});
            for (const key of Object.keys(patch) as Array<keyof TeamSettings>) {
                if (!isDeepStrictEqual(current[key], patch[key]) && (!isDeepStrictEqual(current[key], defaults[key]) || (existing !== null && existing.revision !== 1))) throw new LegacyTeamImportError('legacy_import_team_conflict');
            }
            const settings = TeamSettingsSchema.parse({...current, ...patch});
            for (const alias of settings.credentialAliases) {
                if (!await manager.getRepository(UserEntity).existsBy({userId: alias.ownerUserId, teamId, active: true})) throw new LegacyTeamImportError('legacy_import_alias_owner_mismatch');
            }
            if (!existing || !isDeepStrictEqual(current, settings)) teamChanges.push({teamId, existing, settings});
        }
        const pending: typeof plan.connections[number][] = [];
        for (const input of plan.connections) {
            if (input.scope.kind === 'user' && !await manager.getRepository(UserEntity).existsBy({userId: input.scope.id, active: true})) throw new LegacyTeamImportError('legacy_import_user_missing');
            const existing = await repository.findByRef(input.connectionRef);
            if (existing) {
                const equal = existing.provider === input.provider && existing.normalizedAlias === normalizeConnectionAlias(input.connectionAlias)
                    && isDeepStrictEqual(existing.scope, input.scope) && isDeepStrictEqual(existing.packageBinding, input.packageBinding)
                    && isDeepStrictEqual(existing.config, input.config) && isDeepStrictEqual(existing.grants, input.grants)
                    && isDeepStrictEqual(existing.capabilities, input.capabilities) && existing.state === input.state;
                if (!equal || !isDeepStrictEqual(await repository.readCredential(existing.connectionId), input.credential)) throw new LegacyTeamImportError('legacy_import_connection_conflict');
            } else {
                const aliases = await repository.listForScope(input.scope);
                if (aliases.some(row => row.provider === input.provider && row.normalizedAlias === normalizeConnectionAlias(input.connectionAlias))) throw new LegacyTeamImportError('legacy_import_alias_conflict');
                pending.push(input);
            }
        }
        if (pending.length && dataSource.hasMetadata(WorkflowRunEntity)) {
            const refs = new Set(pending.map(input => input.connectionRef));
            const active = await manager.getRepository(WorkflowRunEntity).find({
                select: {id: true, connectionBindingsJson: true},
                where: {status: In(['queued', 'running', 'waiting', 'cancelling', 'recovery_required'])},
            });
            if (active.some(run => legacyBindingsUseReferences(run.connectionBindingsJson, refs))) throw new LegacyTeamImportError('legacy_import_bound_workflows');
        }
        if (apply) {
            for (const {teamId, existing, settings} of teamChanges) {
                const teams = manager.getRepository(TeamEntity);
                if (existing) {
                    const result = await teams.update({teamId, revision: existing.revision}, {settingsJson: JSON.stringify(settings), revision: existing.revision + 1});
                    if (result.affected !== 1) throw new LegacyTeamImportError('legacy_import_team_conflict');
                } else await teams.insert({teamId, name: teamId, settingsJson: JSON.stringify(settings), revision: 1});
                await audit(manager, plan.actorUserId, teamId, teamId, existing ? existing.revision + 1 : 1, ['settings']);
            }
            for (const input of pending) {
                const created = await repository.importConnection(input);
                await audit(manager, plan.actorUserId, input.scope.kind === 'team' ? input.scope.id : (await manager.getRepository(UserEntity).findOneByOrFail({userId: input.scope.id})).teamId, created.connectionRef, 1, ['connection']);
                const stored = await repository.findByRef(input.connectionRef);
                if (!stored || !isDeepStrictEqual(stored.config, input.config) || !isDeepStrictEqual(await repository.readCredential(stored.connectionId), input.credential)) throw new LegacyTeamImportError('legacy_import_readback_failed');
            }
        }
        return {teams: plan.teams.size, connections: plan.connections.length, importedTeams: teamChanges.length, importedConnections: pending.length};
    });
}

function jsonValue(value: unknown): unknown { return typeof value === 'string' ? JSON.parse(value) as unknown : value; }

async function audit(manager: EntityManager, actorUserId: string, teamId: string, targetId: string, revision: number, fields: string[]) {
    await manager.getRepository(TeamAuditEntity).insert({id: randomUUID(), actorUserId, teamId, operation: 'legacy.import', targetId, revision, changedFieldsJson: JSON.stringify(fields), createdAt: new Date()});
}

export function legacyBindingsUseReferences(json: string, refs: ReadonlySet<string>): boolean {
    try {
        const bindings = z.object({integrations: z.array(z.object({connectionReference: IntegrationConnectionReferenceSchema}))}).parse(JSON.parse(json) as unknown);
        return bindings.integrations.some(binding => refs.has(binding.connectionReference.connectionRef));
    } catch {
        throw new LegacyTeamImportError('legacy_import_workflow_binding_invalid');
    }
}
