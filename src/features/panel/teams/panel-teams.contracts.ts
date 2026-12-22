import {z} from 'zod';
import {TeamIdSchema, TeamSettingsSchema, UserRoleSchema} from '../../identity/users/team-settings';
import {definePanelOperation} from '../panel-http-contract';

export const PanelTeamPathSchema = z.strictObject({teamId: TeamIdSchema});
export const PanelTeamMemberPathSchema = PanelTeamPathSchema.extend({userId: z.string().trim().min(1).max(256)});
export const PanelTeamCreateSchema = z.strictObject({teamId: TeamIdSchema, name: z.string().trim().min(1).max(500), settings: TeamSettingsSchema});
export const PanelTeamUpdateSchema = z.strictObject({expectedRevision: z.number().int().positive(), name: z.string().trim().min(1).max(500), settings: TeamSettingsSchema});
export const PanelTeamSchema = z.strictObject({teamId: TeamIdSchema, name: z.string(), settings: TeamSettingsSchema, revision: z.number().int().positive(), updatedAt: z.iso.datetime()});
export const PanelTeamListSchema = z.strictObject({items: z.array(PanelTeamSchema)});
export const PanelTeamMemberSchema = z.strictObject({userId: z.string(), name: z.string().nullable(), teamId: TeamIdSchema, role: UserRoleSchema, active: z.boolean(), revision: z.number().int().positive()});
export const PanelTeamMembersSchema = z.strictObject({items: z.array(PanelTeamMemberSchema)});
export const PanelTeamMemberUpdateSchema = z.strictObject({expectedRevision: z.number().int().nonnegative(), role: UserRoleSchema, active: z.boolean()});

export const panelTeamsOperations = [
    definePanelOperation({method: 'get', path: '/api/panel/teams', operationId: 'panelListTeams', summary: 'List accessible teams and their settings', response: PanelTeamListSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/teams', operationId: 'panelCreateTeam', summary: 'Create a team as administrator', body: PanelTeamCreateSchema, response: PanelTeamSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/teams/{teamId}', operationId: 'panelGetTeam', summary: 'Read team settings', params: PanelTeamPathSchema, response: PanelTeamSchema}),
    definePanelOperation({method: 'patch', path: '/api/panel/teams/{teamId}', operationId: 'panelUpdateTeam', summary: 'Update team settings with a revision check', params: PanelTeamPathSchema, body: PanelTeamUpdateSchema, response: PanelTeamSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/teams/{teamId}/members', operationId: 'panelListTeamMembers', summary: 'List team members including revoked memberships', params: PanelTeamPathSchema, response: PanelTeamMembersSchema}),
    definePanelOperation({method: 'put', path: '/api/panel/teams/{teamId}/members/{userId}', operationId: 'panelUpdateTeamMember', summary: 'Add, revoke, restore or reassign a team member', params: PanelTeamMemberPathSchema, body: PanelTeamMemberUpdateSchema, response: PanelTeamMemberSchema}),
] as const;
