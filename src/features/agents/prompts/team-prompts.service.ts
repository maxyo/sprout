import {Injectable} from '@nestjs/common';
import {TeamService} from '../../identity/users/team.service';

@Injectable()
export class TeamPromptsService {
    constructor(private readonly teams: TeamService) {}

    getDirections(): Array<{id: string; name: string}> { return this.teams.cachedTeams(); }

    getDirectionPrompt(teamId: string | null | undefined): string | null {
        return teamId ? this.teams.getSettings(teamId)?.prompt ?? null : null;
    }

    getDirectionLanguage(teamId: string | null | undefined): string | null {
        return teamId ? this.teams.getSettings(teamId)?.language ?? null : null;
    }
}
