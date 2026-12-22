import {z} from 'zod';
import {VersionStringSchema} from './version';

export const IntegrationProviderIdSchema = z.string().regex(/^[a-z][a-z0-9._:-]{0,62}$/);
export const IntegrationAuthTypeSchema = z.enum([
    'oauth',
    'pat_bearer',
    'pat_basic',
    'username_password',
]);

export const IntegrationConnectionRefSchema = z
    .string()
    .min(8)
    .max(512)
    .refine(value => value.startsWith('declared:')
        ? [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
        : value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value), 'Invalid connection reference.');

export const IntegrationConnectionAliasSchema = z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/);

export const INTEGRATION_CONNECTION_SELECTION_MAX_PROVIDERS = 64;

export const IntegrationConnectionSelectionMapSchema = z
    .record(IntegrationProviderIdSchema, IntegrationConnectionRefSchema)
    .superRefine((selection, ctx) => {
        if (Object.keys(selection).length > INTEGRATION_CONNECTION_SELECTION_MAX_PROVIDERS) {
            ctx.addIssue({
                code: 'custom',
                message: `At most ${INTEGRATION_CONNECTION_SELECTION_MAX_PROVIDERS} integration connections may be selected.`,
            });
        }
    });

export const IntegrationConnectionScopeKindSchema = z.enum(['user', 'team']);

export const IntegrationConnectionScopeSchema = z
    .object({
        kind: IntegrationConnectionScopeKindSchema,
        id: z.string().trim().min(1).max(128),
    })
    .strict();

export const IntegrationConnectionCapabilitySchema = z.string().regex(/^[a-z][a-z0-9._:-]{0,62}$/);

export const IntegrationConnectionPackageBindingSchema = z
    .object({
        packageName: z.string()
            .trim()
            .min(1)
            .max(214)
            .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u),
        packageVersion: VersionStringSchema,
        credentialSchemaVersion: z.number().int().positive(),
        configRevision: z.string().trim().min(1).max(256),
    })
    .strict();

const IntegrationConnectionSelectorShape = {
    provider: IntegrationProviderIdSchema,
    scope: IntegrationConnectionScopeSchema,
    connectionRef: IntegrationConnectionRefSchema.optional(),
};

export const IntegrationConnectionSelectorSchema = z
    .object(IntegrationConnectionSelectorShape)
    .strict();

export const IntegrationConnectionReferenceSchema = z
    .object({
        provider: IntegrationProviderIdSchema,
        scope: IntegrationConnectionScopeSchema,
        connectionRef: IntegrationConnectionRefSchema,
    })
    .strict();

export const TrustedInteractiveIntegrationConnectionSelectorSchema = z
    .object({
        ...IntegrationConnectionSelectorShape,
        connectionAlias: IntegrationConnectionAliasSchema.optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
        if (value.connectionRef && value.connectionAlias) {
            ctx.addIssue({
                code: 'custom',
                path: ['connectionAlias'],
                message: 'connectionRef and connectionAlias are mutually exclusive',
            });
        }
    });

export const IntegrationConnectionSelectionErrorCodeSchema = z.enum([
    'connection_required',
    'connection_ambiguous',
    'connection_unavailable',
    'connection_not_allowed',
    'connection_provider_mismatch',
    'connection_scope_mismatch',
    'connection_disabled',
    'connection_capability_denied',
]);

export const IntegrationConnectionSelectionErrorSchema = z
    .object({
        code: IntegrationConnectionSelectionErrorCodeSchema,
        message: z.string().min(1).max(500),
        provider: IntegrationProviderIdSchema,
        scope: IntegrationConnectionScopeSchema,
        connectionRef: IntegrationConnectionRefSchema.optional(),
    })
    .strict();

export const IntegrationPatHintsSchema = z
    .object({
        providerLabel: z.string().min(1),
        instructions: z.string().min(1),
        requiresEmail: z.boolean(),
        tokenPlaceholder: z.string().min(1).optional(),
    })
    .strict();

export const IntegrationUsernamePasswordHintsSchema = z
    .object({
        providerLabel: z.string().min(1),
        instructions: z.string().min(1),
    })
    .strict();

export const IntegrationProviderCapabilitiesSchema = z
    .object({
        oauth: z.boolean().optional(),
        pat: z.boolean().optional(),
        usernamePassword: z.boolean().optional(),
        repositoryAuth: z.boolean().optional(),
    })
    .strict();

export const IntegrationProviderMetadataSchema = z
    .object({
        id: IntegrationProviderIdSchema,
        label: z.string().min(1),
        order: z.number().int().optional(),
        capabilities: IntegrationProviderCapabilitiesSchema.optional(),
    })
    .strict();

export const IntegrationPackageConfigSchema = z
    .object({
        module: z.string().min(1),
        export: z.string().min(1).optional(),
        enabled: z.boolean().optional(),
    })
    .strict();

export type IntegrationProviderId = z.infer<typeof IntegrationProviderIdSchema>;
export type IntegrationAuthType = z.infer<typeof IntegrationAuthTypeSchema>;
export type IntegrationConnectionRef = z.infer<typeof IntegrationConnectionRefSchema>;
export type IntegrationConnectionAlias = z.infer<typeof IntegrationConnectionAliasSchema>;
export type IntegrationConnectionSelectionMap =
    z.infer<typeof IntegrationConnectionSelectionMapSchema>;
export type IntegrationConnectionScopeKind = z.infer<typeof IntegrationConnectionScopeKindSchema>;
export type IntegrationConnectionScope = z.infer<typeof IntegrationConnectionScopeSchema>;
export type IntegrationConnectionCapability = z.infer<typeof IntegrationConnectionCapabilitySchema>;
export type IntegrationConnectionPackageBinding =
    z.infer<typeof IntegrationConnectionPackageBindingSchema>;
export type IntegrationConnectionSelector = z.infer<typeof IntegrationConnectionSelectorSchema>;
export type IntegrationConnectionReference = z.infer<typeof IntegrationConnectionReferenceSchema>;
export type TrustedInteractiveIntegrationConnectionSelector = z.infer<typeof TrustedInteractiveIntegrationConnectionSelectorSchema>;
export type IntegrationConnectionSelectionErrorCode = z.infer<typeof IntegrationConnectionSelectionErrorCodeSchema>;
export type IntegrationConnectionSelectionError = z.infer<typeof IntegrationConnectionSelectionErrorSchema>;
export type IntegrationPatHints = z.infer<typeof IntegrationPatHintsSchema>;
export type IntegrationUsernamePasswordHints =
    z.infer<typeof IntegrationUsernamePasswordHintsSchema>;
export type IntegrationProviderCapabilities = z.infer<typeof IntegrationProviderCapabilitiesSchema>;
export type IntegrationProviderMetadata = z.infer<typeof IntegrationProviderMetadataSchema>;
export type IntegrationPackageConfig = z.infer<typeof IntegrationPackageConfigSchema>;
