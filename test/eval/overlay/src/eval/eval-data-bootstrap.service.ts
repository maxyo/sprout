import {Injectable, type OnApplicationBootstrap} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {TeamService} from '../features/identity/users/team.service';
import {TeamEntity} from '../features/identity/users/team.entity';
import {TeamSettingsSchema} from '../features/identity/users/team-settings';
import {UserService} from '../features/identity/users/user.service';
import {UserEntity} from '../features/identity/users/user.entity';
import {IntegrationConnectionService} from '../features/identity/users/integration-connection.service';
import {IntegrationConnectionConfigSchema} from '../features/identity/users/integration-connection.repository';
import {IntegrationRegistryService} from '../features/integrations/core/integration-registry.service';
import {EVAL_DATA_FIXTURE} from './eval-data-fixture';

@Injectable()
export class EvalDataBootstrapService implements OnApplicationBootstrap {
    constructor(
        private readonly teams: TeamService,
        private readonly users: UserService,
        private readonly database: DataSource,
        private readonly connections: IntegrationConnectionService,
        private readonly registry: IntegrationRegistryService,
    ) {}

    async onApplicationBootstrap(): Promise<void> {
        const fixture = EVAL_DATA_FIXTURE;
        const team = await this.teams.ensureSystemTeam(fixture.team.id);
        const settings = TeamSettingsSchema.parse(JSON.parse(team.settingsJson) as unknown);
        if (settings.language !== fixture.team.language) {
            const result = await this.database.getRepository(TeamEntity).update(
                {teamId: team.teamId, revision: team.revision},
                {settingsJson: JSON.stringify(TeamSettingsSchema.parse({...settings, language: fixture.team.language})),
                    revision: team.revision + 1},
            );
            if (result.affected !== 1) throw new Error('Eval fixture team changed during bootstrap.');
            await this.teams.refresh();
        }
        const actor = await this.users.getOrCreateCanonical(fixture.actorUserId, undefined, team.teamId);
        if (!actor.active || actor.teamId !== team.teamId) throw new Error('Eval bootstrap actor is unavailable.');
        if (actor.role !== 'owner') {
            await this.database.getRepository(UserEntity).update({userId: actor.userId, teamId: team.teamId}, {role: 'owner'});
        }
        const scope = {kind: 'team' as const, id: team.teamId};
        const access = {callerUserId: actor.userId, callerTeamId: team.teamId, callerRole: 'owner' as const};
        for (const connection of fixture.connections) {
            const provider = this.registry.get(connection.provider);
            if (provider?.packageBinding === undefined) throw new Error(`Eval provider ${connection.provider} is not active.`);
            const config = IntegrationConnectionConfigSchema.parse(
                provider.configSchema?.parse(connection.config) ?? connection.config,
            );
            await this.connections.create({
                provider: connection.provider, packageBinding: provider.packageBinding, scope,
                connectionAlias: 'eval', state: 'enabled', capabilities: [],
                grants: {allowedUserIds: [actor.userId], allowedWorkflowNames: []},
                credential: connection.credential, config,
                idempotencyKey: `eval-bootstrap:${connection.provider}:v1`,
            }, access);
        }
    }
}
