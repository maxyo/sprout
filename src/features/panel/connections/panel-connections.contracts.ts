import {z} from 'zod';
import {definePanelOperation} from '../panel-http-contract';
import {ConnectionGrantsSchema, CapabilitiesSchema, IntegrationConnectionConfigSchema} from '../../identity/users/integration-connection.repository';
import {IntegrationConnectionAliasSchema, IntegrationConnectionPackageBindingSchema, IntegrationConnectionRefSchema} from '@sprout/sdk';
import {PanelConnectionResultSchema, PanelSetupBodySchema, PanelSetupFormSchema, PanelProvidersResponseSchema} from '../operations/panel-operations.contracts';
import {PanelOkSchema} from '../auth/panel-auth.contracts';
import {IntegrationInvocationSchema, InvocationHistoryQuerySchema} from '../../integrations/audit/integration-invocation.service';

export const TeamConnectionParamsSchema = z.object({teamId: z.string().min(1).max(128)}).strict();
export const TeamConnectionRefParamsSchema = TeamConnectionParamsSchema.extend({connectionRef: IntegrationConnectionRefSchema});
export const TeamConnectionProviderParamsSchema = TeamConnectionParamsSchema.extend({provider: z.string().min(1).max(128)});
export const TeamConnectionSchema = z.object({
    connectionRef: IntegrationConnectionRefSchema, connectionAlias: z.string(), provider: z.string(),
    teamId: z.string(), state: z.enum(['enabled', 'disabled', 'unavailable']),
    capabilities: z.array(z.string()), grants: ConnectionGrantsSchema,
    packageBinding: IntegrationConnectionPackageBindingSchema, updatedAt: z.iso.datetime(), createdAt: z.iso.datetime(),
});
export const TeamConnectionsResponseSchema = z.object({items: z.array(TeamConnectionSchema), total: z.number().int().nonnegative()});
export const TeamConnectionVersionSchema = z.object({expectedUpdatedAt: z.iso.datetime({offset: true})}).strict();
export const TeamConnectionPatchSchema = TeamConnectionVersionSchema.extend({
    connectionAlias: IntegrationConnectionAliasSchema.optional(), state: z.enum(['enabled', 'disabled']).optional(),
    capabilities: CapabilitiesSchema.optional(), grants: ConnectionGrantsSchema.optional(), config: IntegrationConnectionConfigSchema.optional(),
}).refine(value => Object.keys(value).length > 1, 'At least one change is required.');
export const TeamConnectionSetupSchema = PanelSetupBodySchema.extend({
    grants: ConnectionGrantsSchema, capabilities: CapabilitiesSchema.default([]), idempotencyKey: z.uuid(),
    connectionRef: IntegrationConnectionRefSchema.optional(), expectedUpdatedAt: z.iso.datetime({offset: true}).optional(),
}).refine(value => (value.connectionRef === undefined) === (value.expectedUpdatedAt === undefined), 'Credential rotation requires the connection version.');
export const TeamConnectionHistorySchema = z.object({items: z.array(IntegrationInvocationSchema), total: z.number().int(), retentionDays: z.literal(365)});
export const TeamConnectionChangeSchema = z.object({id: z.string(), createdAt: z.string(), actorUserId: z.string(), teamId: z.string().nullable(), connectionRef: z.string(), provider: z.string(), operation: z.string(), changedFields: z.array(z.string()), version: z.string().nullable()});
export const TeamConnectionChangesSchema = z.object({items: z.array(TeamConnectionChangeSchema), total: z.number().int().nonnegative()});
export const panelConnectionOperations = [
    definePanelOperation({method: 'get', path: '/api/panel/teams/{teamId}/connection-providers', operationId: 'panelTeamConnectionProviders', summary: 'List team connection providers including OAuth', params: TeamConnectionParamsSchema, response: PanelProvidersResponseSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/teams/{teamId}/connections', operationId: 'panelListTeamConnections', summary: 'List safe team connection metadata', params: TeamConnectionParamsSchema, response: TeamConnectionsResponseSchema}),
    definePanelOperation({method: 'patch', path: '/api/panel/teams/{teamId}/connections/{connectionRef}', operationId: 'panelUpdateTeamConnection', summary: 'Edit team connection with optimistic concurrency', params: TeamConnectionRefParamsSchema, body: TeamConnectionPatchSchema, response: TeamConnectionSchema}),
    definePanelOperation({method: 'delete', path: '/api/panel/teams/{teamId}/connections/{connectionRef}', operationId: 'panelDeleteTeamConnection', summary: 'Delete team connection and retain audit history', params: TeamConnectionRefParamsSchema, body: TeamConnectionVersionSchema, response: PanelOkSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/teams/{teamId}/connection-providers/{provider}', operationId: 'panelTeamConnectionForm', summary: 'Read a provider setup form for the selected team', params: TeamConnectionProviderParamsSchema, response: PanelSetupFormSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/teams/{teamId}/connection-providers/{provider}/prepare', operationId: 'panelPrepareTeamConnection', summary: 'Prepare staged setup for the selected team', params: TeamConnectionProviderParamsSchema, body: PanelSetupBodySchema, response: PanelSetupFormSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/teams/{teamId}/connection-providers/{provider}/connect', operationId: 'panelConnectTeamProvider', summary: 'Create or rotate a team connection', params: TeamConnectionProviderParamsSchema, body: TeamConnectionSetupSchema, response: PanelConnectionResultSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/teams/{teamId}/connection-history', operationId: 'panelTeamConnectionHistory', summary: 'Read actual connection invocations', params: TeamConnectionParamsSchema, query: InvocationHistoryQuerySchema, response: TeamConnectionHistorySchema}),
    definePanelOperation({method: 'get', path: '/api/panel/teams/{teamId}/connection-changes', operationId: 'panelTeamConnectionChanges', summary: 'Read secret-free connection configuration changes', params: TeamConnectionParamsSchema, query: InvocationHistoryQuerySchema, response: TeamConnectionChangesSchema}),
] as const;
