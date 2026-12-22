import {z} from 'zod';
import {TeamModulePolicySchema} from '../../modules/module-management.types';
import {TeamCredentialAliasConfigSchema} from '../auth/team-credential.types';

export const TeamIdSchema = z.string().trim().min(1).max(120).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u);
export const UserRoleSchema = z.enum(['admin', 'owner', 'user']);
export const TeamSettingsSchema = z.strictObject({
    prompt: z.string().trim().max(100_000).nullable().default(null),
    language: z.string().trim().min(1).max(120).nullable().default(null),
    modulePolicies: z.array(TeamModulePolicySchema).max(500).default([]),
    credentialAliases: z.array(TeamCredentialAliasConfigSchema).max(500).default([]),
}).superRefine((settings, context) => {
    const modules = new Set<string>();
    for (const [index, policy] of settings.modulePolicies.entries()) {
        const key = policy.id.toLowerCase();
        if (modules.has(key)) context.addIssue({code: 'custom', message: 'Duplicate module policy.', path: ['modulePolicies', index, 'id']});
        modules.add(key);
    }
    const aliases = new Set<string>();
    for (const [index, alias] of settings.credentialAliases.entries()) {
        const key = `${alias.provider}:${alias.alias}`;
        if (aliases.has(key)) context.addIssue({code: 'custom', message: 'Duplicate credential alias.', path: ['credentialAliases', index, 'alias']});
        aliases.add(key);
    }
});
export type TeamSettings = z.infer<typeof TeamSettingsSchema>;
