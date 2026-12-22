import {z} from 'zod';

export const ModuleKindSchema = z.enum(['integration', 'tool', 'function', 'workflow', 'external_mcp']);
export type ModuleKind = z.infer<typeof ModuleKindSchema>;

export const ModuleCredentialSourceSchema = z.enum(['none', 'config', 'user', 'team']);
export type ModuleCredentialSource = z.infer<typeof ModuleCredentialSourceSchema>;

const IdentifierSchema = z.string().min(1).max(160);
const TeamIdSchema = z.string().min(1).max(120);
const DEFAULT_CREDENTIAL_PERMISSIONS = {
    allowedSources: [],
    deniedSources: [],
    allowedAliases: [],
    deniedAliases: [],
    allowedScopes: [],
    deniedScopes: [],
} satisfies {
    allowedSources: ModuleCredentialSource[];
    deniedSources: ModuleCredentialSource[];
    allowedAliases: string[];
    deniedAliases: string[];
    allowedScopes: string[];
    deniedScopes: string[];
};
const DEFAULT_RESOURCE_PERMISSIONS = {
    allowedResources: [],
    deniedResources: [],
} satisfies {
    allowedResources: string[];
    deniedResources: string[];
};
const EMPTY_CONFIGURED_APPROVAL_PERMISSIONS = {};
const DEFAULT_MODULE_PERMISSIONS = {
    credentials: DEFAULT_CREDENTIAL_PERMISSIONS,
    resources: DEFAULT_RESOURCE_PERMISSIONS,
    approvals: EMPTY_CONFIGURED_APPROVAL_PERMISSIONS,
};

export const ModuleCredentialPermissionSchema = z.object({
    allowedSources: z.array(ModuleCredentialSourceSchema).default([]),
    deniedSources: z.array(ModuleCredentialSourceSchema).default([]),
    allowedAliases: z.array(IdentifierSchema).default([]),
    deniedAliases: z.array(IdentifierSchema).default([]),
    allowedScopes: z.array(IdentifierSchema).default([]),
    deniedScopes: z.array(IdentifierSchema).default([]),
}).strict().default(DEFAULT_CREDENTIAL_PERMISSIONS);

export const ModuleResourcePermissionSchema = z.object({
    allowPrivateNetwork: z.boolean().optional(),
    allowedResources: z.array(IdentifierSchema).default([]),
    deniedResources: z.array(IdentifierSchema).default([]),
}).strict().default(DEFAULT_RESOURCE_PERMISSIONS);

export const ModuleApprovalPermissionOverrideSchema = z.object({
    allowApprovalBypass: z.boolean().optional(),
}).strict().default(EMPTY_CONFIGURED_APPROVAL_PERMISSIONS);

export const ModuleApprovalPermissionSchema = z.object({
    allowApprovalBypass: z.boolean().default(true),
}).strict();

export const DEFAULT_MODULE_APPROVAL_PERMISSIONS = ModuleApprovalPermissionSchema.parse({});

export const ModulePermissionSchema = z.object({
    credentials: ModuleCredentialPermissionSchema,
    resources: ModuleResourcePermissionSchema,
    approvals: ModuleApprovalPermissionOverrideSchema,
}).strict().default(DEFAULT_MODULE_PERMISSIONS);

export const ModulePolicySchema = z.object({
    id: IdentifierSchema,
    kind: ModuleKindSchema.optional(),
    enabled: z.boolean().optional(),
    capabilities: z.record(IdentifierSchema, z.boolean()).default({}),
    permissions: ModulePermissionSchema,
}).strict();

export const TeamModulePolicySchema = ModulePolicySchema;

export const TeamModuleConfigSchema = z.object({
    defaults: z.array(ModulePolicySchema).default([]),
    teams: z.record(TeamIdSchema, z.array(TeamModulePolicySchema)).default({}),
}).strict().default({defaults: [], teams: {}});

export type ModulePermission = z.infer<typeof ModulePermissionSchema>;
export type EffectiveModulePermission = Omit<ModulePermission, 'approvals'> & {
    approvals: z.infer<typeof ModuleApprovalPermissionSchema>;
};
export type ModulePolicy = z.infer<typeof ModulePolicySchema>;
export type TeamModulePolicy = z.infer<typeof TeamModulePolicySchema>;
export type TeamModuleConfig = z.infer<typeof TeamModuleConfigSchema>;

export type ModuleRegistrationRef = {
    moduleId: string;
    kind: ModuleKind;
    capability?: string;
};

export type ModuleCredentialAccess = {
    source: ModuleCredentialSource;
    alias?: string;
    scope?: string;
};

export type ModuleResourceAccess = {
    resource?: string;
    privateNetwork?: boolean;
};

export type ModuleApprovalAccess = {
    bypass?: boolean;
};

export type ModuleAccessRequest = ModuleRegistrationRef & {
    teamId?: string | null;
    credential?: ModuleCredentialAccess;
    resource?: ModuleResourceAccess;
    approval?: ModuleApprovalAccess;
};

export type ModuleAccessDecision =
    | {ok: true}
    | {ok: false; code: ModuleAccessDenialCode; message: string};

export type ModuleAccessDenialCode =
    | 'module_disabled'
    | 'capability_disabled'
    | 'credential_denied'
    | 'resource_denied'
    | 'approval_denied';
