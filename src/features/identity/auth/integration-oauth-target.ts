import {z} from 'zod';
import {IntegrationConnectionAliasSchema, IntegrationConnectionRefSchema} from '@sprout/sdk';
import {CapabilitiesSchema, ConnectionGrantsSchema} from '../users/integration-connection.repository';

export const IntegrationOAuthTargetSchema = z.object({
    teamId: z.string().trim().min(1).max(128),
    connectionAlias: IntegrationConnectionAliasSchema,
    connectionRef: IntegrationConnectionRefSchema.optional(),
    expectedUpdatedAt: z.iso.datetime({offset: true}).optional(),
    capabilities: CapabilitiesSchema.default([]), grants: ConnectionGrantsSchema,
}).strict().refine(target => (target.connectionRef === undefined) === (target.expectedUpdatedAt === undefined), 'A connection replacement requires its version.');
export type IntegrationOAuthTarget = z.infer<typeof IntegrationOAuthTargetSchema>;
