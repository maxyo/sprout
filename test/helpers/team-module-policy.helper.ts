import type {TeamService} from '../../src/features/identity/users/team.service';
import {TeamSettingsSchema} from '../../src/features/identity/users/team-settings';
import {TeamModuleConfigSchema} from '../../src/features/modules/module-management.types';
import {TeamModulePolicyService} from '../../src/features/modules/team-module-policy.service';
import type {RawConfig} from '../../src/platform/config/config-loader';

export function createModulePolicyFixture(fixture: RawConfig): TeamModulePolicyService {
    const parsed = TeamModuleConfigSchema.parse(fixture['sprout/modules']);
    const settings = new Map(Object.entries(parsed.teams).map(([teamId, modulePolicies]) => [teamId, TeamSettingsSchema.parse({modulePolicies})]));
    const teams = {getSettings: (teamId: string) => settings.get(teamId) ?? null, cachedTeams: () => [...settings.keys()].map((id) => ({id, name: id}))} as TeamService;
    const service = new TeamModulePolicyService(undefined, undefined, teams);
    service.reload({'sprout/modules': {defaults: parsed.defaults}});
    return service;
}
