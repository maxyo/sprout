import {z} from 'zod';
import {
    CredentialAliasSchema,
    CredentialScopeSchema,
    IntegrationProviderIdSchema,
    WorkflowCredentialSelectionSchema,
    WorkflowCredentialSelectorSchema,
    type IntegrationProviderId,
    type WorkflowCredentialSelection,
    type WorkflowCredentialSelector,
} from '@sprout/sdk';

export {CredentialAliasSchema, CredentialScopeSchema, WorkflowCredentialSelectorSchema};
export const WorkflowCredentialsSchema = WorkflowCredentialSelectionSchema;
export type {WorkflowCredentialSelection, WorkflowCredentialSelector};

export const TeamCredentialAliasConfigSchema = z.object({
    alias: CredentialAliasSchema,
    provider: IntegrationProviderIdSchema,
    ownerUserId: z.string().min(1),
    scopes: z.array(CredentialScopeSchema).default([]),
    allowedUsers: z.array(z.string().min(1)).default([]),
    allowedWorkflows: z.array(z.string().min(1)).default([]),
    fallback: z.enum(['none', 'user']).default('none'),
}).strict();

export type TeamCredentialAliasConfig = z.infer<typeof TeamCredentialAliasConfigSchema>;

export type CredentialAuditRef = {
    source: 'user' | 'team';
    provider: IntegrationProviderId;
    alias?: string;
    scope?: string;
    ownerUserId?: string;
    teamId?: string;
    fallback?: 'none' | 'user';
};
