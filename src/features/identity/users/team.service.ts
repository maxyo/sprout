import {ConflictException, Injectable, type OnModuleInit} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository} from 'typeorm';
import {TeamEntity} from './team.entity';
import {TeamSettingsSchema, type TeamSettings} from './team-settings';

@Injectable()
export class TeamService implements OnModuleInit {
    private readonly cache = new Map<string, {name: string; settings: TeamSettings}>();

    constructor(@InjectRepository(TeamEntity) private readonly repo: Repository<TeamEntity>) {}

    async onModuleInit(): Promise<void> { await this.refresh(); }

    async refresh(): Promise<void> {
        const teams = await this.list();
        const prepared = teams.map((team) => ({team, settings: TeamSettingsSchema.parse(JSON.parse(team.settingsJson) as unknown)}));
        this.cache.clear();
        for (const {team, settings} of prepared) this.cache.set(team.teamId, {name: team.name, settings});
    }

    getSettings(teamId: string): TeamSettings | null {
        const value = this.cache.get(teamId)?.settings;
        return value === undefined ? null : structuredClone(value);
    }

    cachedTeams(): Array<{id: string; name: string}> {
        return [...this.cache.entries()].map(([id, team]) => ({id, name: team.name}));
    }

    list(): Promise<TeamEntity[]> { return this.repo.find({order: {name: 'ASC', teamId: 'ASC'}}); }

    async require(teamId: string): Promise<TeamEntity> {
        const normalized = teamId.trim();
        const team = normalized ? await this.repo.findOne({where: {teamId: normalized}}) : null;
        if (team === null) throw new UserTeamRequiredError(`Unknown Sprout team: ${teamId}`);
        return team;
    }

    async ensureSystemTeam(teamId: string, name: string = teamId): Promise<TeamEntity> {
        const normalized = teamId.trim();
        if (!normalized) throw new UserTeamRequiredError();
        await this.repo.createQueryBuilder().insert().values({teamId: normalized, name: name.trim() || normalized, settingsJson: '{}', revision: 1}).orIgnore().execute();
        await this.refresh();
        return this.require(normalized);
    }

    async onlyTeam(): Promise<TeamEntity | null> {
        const teams = await this.list();
        return teams.length === 1 ? teams[0] ?? null : null;
    }
}

export class UserTeamRequiredError extends Error {
    readonly code = 'user_team_required' as const;
    constructor(message: string = 'A Sprout team must be selected before the user can be registered.') {
        super(message);
        this.name = UserTeamRequiredError.name;
    }
}

export function teamRevisionConflict(): ConflictException {
    return new ConflictException({code: 'revision_conflict', message: 'The team or member changed. Reload before saving.'});
}
