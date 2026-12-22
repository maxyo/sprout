import {randomUUID} from 'node:crypto';
import {ConflictException, ForbiddenException, Injectable, NotFoundException} from '@nestjs/common';
import {DataSource, LessThan, type EntityManager} from 'typeorm';
import {z} from 'zod';
import {TeamAccessService} from '../../identity/users/team-access.service';
import {TeamService, teamRevisionConflict} from '../../identity/users/team.service';
import {TeamEntity} from '../../identity/users/team.entity';
import {TeamAuditEntity} from '../../identity/users/team-audit.entity';
import {UserEntity} from '../../identity/users/user.entity';
import {TeamSettingsSchema, type TeamSettings} from '../../identity/users/team-settings';
import {PanelLoginTokenEntity, PanelSessionEntity} from '../auth/panel-auth.entities';
import {PanelTeamCreateSchema, PanelTeamMemberSchema, PanelTeamMemberUpdateSchema, PanelTeamSchema, PanelTeamUpdateSchema} from './panel-teams.contracts';

@Injectable()
export class PanelTeamsService {
    constructor(private readonly dataSource: DataSource, private readonly teams: TeamService, private readonly access: TeamAccessService) {}

    async list(actorUserId: string) {
        const actor = await this.access.requireUser(actorUserId);
        const teams = actor.role === 'admin' ? await this.teams.list() : [await this.teams.require(actor.teamId)];
        return {items: teams.map(teamView)};
    }

    async get(actorUserId: string, teamId: string) {
        await this.access.requireTeam(actorUserId, teamId);
        return teamView(await this.teams.require(teamId));
    }

    async create(actorUserId: string, input: z.infer<typeof PanelTeamCreateSchema>) {
        const parsed = PanelTeamCreateSchema.parse(input);
        await this.dataSource.transaction(async (manager) => {
            await this.access.requireAdmin(actorUserId, manager);
            const repository = manager.getRepository(TeamEntity);
            if (await repository.existsBy({teamId: parsed.teamId})) throw new ConflictException('This team already exists.');
            await this.validateAliases(manager, parsed.teamId, parsed.settings);
            await repository.insert({teamId: parsed.teamId, name: parsed.name, settingsJson: JSON.stringify(parsed.settings), revision: 1});
            await this.audit(manager, actorUserId, parsed.teamId, 'team.create', parsed.teamId, 1, ['name', 'settings']);
        });
        await this.teams.refresh();
        return this.get(actorUserId, parsed.teamId);
    }

    async update(actorUserId: string, teamId: string, input: z.infer<typeof PanelTeamUpdateSchema>) {
        const parsed = PanelTeamUpdateSchema.parse(input);
        await this.dataSource.transaction(async (manager) => {
            await this.access.requireTeam(actorUserId, teamId, 'manage', manager);
            await this.validateAliases(manager, teamId, parsed.settings);
            const repository = manager.getRepository(TeamEntity);
            const previous = await repository.findOneBy({teamId});
            if (previous === null) throw new NotFoundException('Team not found.');
            const result = await repository.update({teamId, revision: parsed.expectedRevision}, {name: parsed.name, settingsJson: JSON.stringify(parsed.settings), revision: parsed.expectedRevision + 1});
            if (result.affected !== 1) throw teamRevisionConflict();
            const previousSettings = TeamSettingsSchema.parse(JSON.parse(previous.settingsJson) as unknown);
            const fields = [
                ...(previous.name === parsed.name ? [] : ['name']),
                ...Object.keys(parsed.settings).filter((key) => JSON.stringify(previousSettings[key as keyof TeamSettings]) !== JSON.stringify(parsed.settings[key as keyof TeamSettings])),
            ];
            await this.audit(manager, actorUserId, teamId, 'team.update', teamId, parsed.expectedRevision + 1, fields);
        });
        await this.teams.refresh();
        return this.get(actorUserId, teamId);
    }

    async members(actorUserId: string, teamId: string) {
        await this.access.requireTeam(actorUserId, teamId);
        await this.teams.require(teamId);
        const members = await this.dataSource.getRepository(UserEntity).find({where: {teamId}, order: {userId: 'ASC'}});
        return {items: members.map(memberView)};
    }

    async updateMember(actorUserId: string, teamId: string, userId: string, input: z.infer<typeof PanelTeamMemberUpdateSchema>) {
        const parsed = PanelTeamMemberUpdateSchema.parse(input);
        return this.dataSource.transaction(async (manager) => {
            const actor = await this.access.requireTeam(actorUserId, teamId, 'manage', manager);
            if (!await manager.getRepository(TeamEntity).existsBy({teamId})) throw new NotFoundException('Team not found.');
            const repository = manager.getRepository(UserEntity);
            const current = await repository.findOneBy({userId});
            if (actor.role !== 'admin' && (parsed.role !== 'user' || (current !== null && (current.teamId !== teamId || current.role !== 'user')))) {
                throw new ForbiddenException('Owners can only manage ordinary members of their own team.');
            }
            if (actor.userId === userId && (!parsed.active || parsed.role !== actor.role || teamId !== actor.teamId)) {
                throw new ForbiddenException('Ask another administrator to change your own administrative membership.');
            }
            if (current === null) {
                if (parsed.expectedRevision !== 0) throw teamRevisionConflict();
                await repository.insert({userId, teamId, role: parsed.role, active: parsed.active, revision: 1});
            } else {
                const changed = await repository.update({userId, revision: parsed.expectedRevision}, {teamId, role: parsed.role, active: parsed.active, revision: parsed.expectedRevision + 1});
                if (changed.affected !== 1) throw teamRevisionConflict();
            }
            if (!parsed.active) {
                await manager.getRepository(PanelSessionEntity).delete({userId});
                await manager.getRepository(PanelLoginTokenEntity).delete({userId});
            }
            const revision = parsed.expectedRevision + 1;
            await this.audit(manager, actorUserId, teamId, current === null ? 'member.add' : parsed.active ? 'member.update' : 'member.revoke', userId, revision, ['teamId', 'role', 'active']);
            if (current !== null && current.teamId !== teamId) await this.audit(manager, actorUserId, current.teamId, 'member.transfer_out', userId, revision, ['teamId']);
            const updated = await repository.findOneByOrFail({userId});
            return memberView(updated);
        });
    }

    private async validateAliases(manager: EntityManager, teamId: string, settings: TeamSettings): Promise<void> {
        for (const alias of settings.credentialAliases) {
            const owner = await manager.getRepository(UserEntity).findOneBy({userId: alias.ownerUserId, teamId, active: true});
            if (owner === null) throw new ConflictException('Credential aliases must name an active member of the target team.');
        }
    }

    private async audit(manager: EntityManager, actorUserId: string, teamId: string, operation: string, targetId: string, revision: number, fields: string[]): Promise<void> {
        const repository = manager.getRepository(TeamAuditEntity);
        const now = new Date();
        await repository.insert({id: randomUUID(), actorUserId, teamId, operation, targetId, revision, changedFieldsJson: JSON.stringify(fields), createdAt: now});
        await repository.delete({createdAt: LessThan(new Date(now.getTime() - 365 * 86_400_000))});
    }
}

function teamView(team: TeamEntity) {
    return PanelTeamSchema.parse({teamId: team.teamId, name: team.name, settings: TeamSettingsSchema.parse(JSON.parse(team.settingsJson) as unknown), revision: team.revision, updatedAt: team.updatedAt.toISOString()});
}

function memberView(user: UserEntity) {
    return PanelTeamMemberSchema.parse({userId: user.userId, name: user.name, teamId: user.teamId, role: user.role, active: user.active, revision: user.revision});
}
