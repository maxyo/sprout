import {isIP} from 'node:net';
import {z} from 'zod';
import {
    SDK_MINIMUM_CORE_VERSION,
    SDK_PUBLIC_API_VERSION,
    VersionStringSchema,
} from './version';
import {VersionRangeSchema, satisfiesVersionRange} from './version-range';

export const ExtensionManifestVersionSchema = z.literal('1.0');

export const ExtensionIdentifierSchema = z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/);

export const ExtensionPackageNameSchema = z
    .string()
    .min(1)
    .max(214)
    .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);

export const ExtensionCapabilitySchema = z.enum(['tools', 'integrations', 'workflows']);

export const JsonSchemaDescriptorSchema = z.record(z.string(), z.unknown());

const DescriptionSchema = z.string().trim().min(1).max(4000);
const TitleSchema = z.string().trim().min(1).max(160);
const ExportRefSchema = z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^\.\/[^\s#\\]+(?:#[A-Za-z_$][A-Za-z0-9_$]*)?$/)
    .refine((entrypoint) => !hasTraversalSegment(entrypoint));
const NetworkHostSchema = z
    .string()
    .min(1)
    .max(253)
    .refine((host) => host.trim() === host && isNetworkHost(host));

function hasTraversalSegment(entrypoint: string): boolean {
    const [path] = entrypoint.split('#', 1);

    return path.split('/').includes('..');
}

const DirectoryRefSchema = z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^\.\/[^\s#\\]+$/)
    .refine((entrypoint) => !hasTraversalSegment(entrypoint));

function isNetworkHost(host: string): boolean {
    if (isIP(host) !== 0) return true;
    if (/^\d+(?:\.\d+){3}$/u.test(host)) return false;

    return host.split('.').every(isDnsHostnameLabel);
}

function isDnsHostnameLabel(label: string): boolean {
    return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u.test(label);
}

export const ExtensionToolDescriptorSchema = z
    .object({
        kind: z.literal('tool'),
        name: ExtensionIdentifierSchema,
        title: TitleSchema.optional(),
        description: DescriptionSchema,
        entrypoint: ExportRefSchema,
        inputSchema: JsonSchemaDescriptorSchema,
        outputSchema: JsonSchemaDescriptorSchema.optional(),
        requiresApproval: z.boolean().default(false),
        timeoutMs: z.number().int().positive().max(600_000).optional(),
        permissions: z.array(ExtensionIdentifierSchema).default([]),
    })
    .strict();

export const ExtensionIntegrationDescriptorSchema = z
    .object({
        kind: z.literal('integration'),
        provider: ExtensionIdentifierSchema,
        title: TitleSchema,
        description: DescriptionSchema.optional(),
        entrypoint: ExportRefSchema,
        auth: z
            .object({
                type: z.enum(['none', 'apiKey', 'basic', 'oauth2', 'webhookSecret']),
                scopes: z.array(ExtensionIdentifierSchema).default([]),
                credentialRef: ExtensionIdentifierSchema.optional(),
            })
            .strict(),
        capabilities: z.array(ExtensionIdentifierSchema).min(1),
        permissions: z.array(ExtensionIdentifierSchema).default([]),
    })
    .strict();

export const ExtensionWorkflowDescriptorSchema = z
    .object({
        kind: z.literal('workflow'),
        name: ExtensionIdentifierSchema,
        title: TitleSchema,
        description: DescriptionSchema.optional(),
        workflowId: ExtensionIdentifierSchema,
        entrypoint: ExportRefSchema,
        inputSchema: JsonSchemaDescriptorSchema.optional(),
        outputSchema: JsonSchemaDescriptorSchema.optional(),
        permissions: z.array(ExtensionIdentifierSchema).default([]),
    })
    .strict();

export const ExtensionDescriptorSchema = z.discriminatedUnion('kind', [
    ExtensionToolDescriptorSchema,
    ExtensionIntegrationDescriptorSchema,
    ExtensionWorkflowDescriptorSchema,
]);

export const ExtensionModuleMetadataSchema = z
    .object({
        id: ExtensionIdentifierSchema,
        packageName: ExtensionPackageNameSchema,
        name: TitleSchema,
        version: VersionStringSchema,
        description: DescriptionSchema.optional(),
        authors: z.array(z.string().trim().min(1).max(160)).default([]),
        license: z.string().trim().min(1).max(80).optional(),
        homepage: z.string().url().optional(),
        repository: z.string().url().optional(),
        keywords: z.array(ExtensionIdentifierSchema).default([]),
    })
    .strict();

export const ExtensionPermissionSetSchema = z
    .object({
        network: z
            .array(
                z
                    .object({
                        host: NetworkHostSchema,
                        protocols: z.array(z.enum(['http', 'https'])).min(1).default(['https']),
                        ports: z.array(z.number().int().min(1).max(65_535)).default([]),
                    })
                    .strict(),
            )
            .default([]),
        integrations: z
            .array(
                z
                    .object({
                        provider: ExtensionIdentifierSchema,
                        scopes: z.array(ExtensionIdentifierSchema).default([]),
                    })
                    .strict(),
            )
            .default([]),
        filesystem: z
            .object({
                read: z.array(z.string().trim().min(1).max(512)).default([]),
                write: z.array(z.string().trim().min(1).max(512)).default([]),
            })
            .strict()
            .default(() => ({read: [], write: []})),
        credentials: z
            .array(
                z
                    .object({
                        name: ExtensionIdentifierSchema,
                        provider: ExtensionIdentifierSchema.optional(),
                        required: z.boolean().default(true),
                    })
                    .strict(),
            )
            .default([]),
    })
    .strict();

export const ExtensionResourceRequirementsSchema = z
    .object({
        runtime: z.literal('node').default('node'),
        nodeVersion: VersionRangeSchema.optional(),
        memoryMb: z.number().int().positive().max(65_536).optional(),
        diskMb: z.number().int().positive().max(1_048_576).optional(),
        timeoutMs: z.number().int().positive().max(3_600_000).optional(),
        environment: z
            .array(
                z
                    .object({
                        name: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
                        required: z.boolean().default(false),
                        description: DescriptionSchema.optional(),
                    })
                    .strict(),
            )
            .default([]),
    })
    .strict();

export const ExtensionCompatibilityRequirementSchema = z
    .object({
        sdk: z
            .object({
                publicApiVersion: VersionRangeSchema,
            })
            .strict(),
        core: z
            .object({
                version: VersionRangeSchema,
            })
            .strict(),
        module: z
            .object({
                version: VersionRangeSchema,
            })
            .strict()
            .optional(),
    })
    .strict();

export const ExtensionCompatibilityEnvironmentSchema = z
    .object({
        sdkPublicApiVersion: z.string().min(1).default(SDK_PUBLIC_API_VERSION),
        coreVersion: z.string().min(1).default(SDK_MINIMUM_CORE_VERSION),
        moduleVersion: z.string().min(1).optional(),
    })
    .strict();

export const ExtensionNestModuleSchema = z
    .object({
        entrypoint: ExportRefSchema,
    })
    .strict();

export const ExtensionModuleManifestSchema = z
    .object({
        manifestVersion: ExtensionManifestVersionSchema,
        metadata: ExtensionModuleMetadataSchema,
        capabilities: z.array(ExtensionCapabilitySchema).min(1),
        nestjsModule: ExtensionNestModuleSchema,
        workflowDirectories: z.array(DirectoryRefSchema).default([]),
        permissions: ExtensionPermissionSetSchema,
        compatibility: ExtensionCompatibilityRequirementSchema,
        resourceRequirements: ExtensionResourceRequirementsSchema,
    })
    .strict()
    .superRefine((manifest, ctx) => {
        const hasWorkflowCapability = manifest.capabilities.includes('workflows');
        if (hasWorkflowCapability && manifest.workflowDirectories.length === 0) {
            ctx.addIssue({
                code: 'custom',
                path: ['workflowDirectories'],
                message: 'Workflow capability must declare at least one workflow directory.',
            });
        }

        if (!hasWorkflowCapability && manifest.workflowDirectories.length > 0) {
            ctx.addIssue({
                code: 'custom',
                path: ['capabilities'],
                message: 'Workflow directories require the workflows capability.',
            });
        }
    });

export const ExtensionCompatibilityErrorSchema = z
    .object({
        code: z.enum(['sdk_version_unsupported', 'core_version_unsupported', 'module_version_unsupported']),
        path: z.string().min(1),
        message: z.string().min(1),
    })
    .strict();

export const ExtensionValidationErrorSchema = z
    .object({
        code: z.enum(['schema_invalid', 'compatibility_failed']),
        path: z.string().min(1),
        message: z.string().min(1),
        details: z.array(ExtensionCompatibilityErrorSchema).optional(),
    })
    .strict();

export const ExtensionCompatibilityResultSchema = z.discriminatedUnion('compatible', [
    z.object({compatible: z.literal(true)}).strict(),
    z.object({compatible: z.literal(false), errors: z.array(ExtensionCompatibilityErrorSchema).min(1)}).strict(),
]);

export type ExtensionCapability = z.infer<typeof ExtensionCapabilitySchema>;
export type ExtensionToolDescriptor = z.infer<typeof ExtensionToolDescriptorSchema>;
export type ExtensionIntegrationDescriptor = z.infer<typeof ExtensionIntegrationDescriptorSchema>;
export type ExtensionWorkflowDescriptor = z.infer<typeof ExtensionWorkflowDescriptorSchema>;
export type ExtensionDescriptor = z.infer<typeof ExtensionDescriptorSchema>;
export type ExtensionModuleMetadata = z.infer<typeof ExtensionModuleMetadataSchema>;
export type ExtensionPermissionSet = z.infer<typeof ExtensionPermissionSetSchema>;
export type ExtensionResourceRequirements = z.infer<typeof ExtensionResourceRequirementsSchema>;
export type ExtensionCompatibilityRequirement = z.infer<typeof ExtensionCompatibilityRequirementSchema>;
export type ExtensionCompatibilityEnvironment = z.infer<typeof ExtensionCompatibilityEnvironmentSchema>;
export type ExtensionNestModule = z.infer<typeof ExtensionNestModuleSchema>;
export type ExtensionModuleManifest = z.infer<typeof ExtensionModuleManifestSchema>;
export type ExtensionModuleManifestInput = z.input<typeof ExtensionModuleManifestSchema>;
export type ExtensionValidationError = z.infer<typeof ExtensionValidationErrorSchema>;
export type ExtensionCompatibilityError = z.infer<typeof ExtensionCompatibilityErrorSchema>;
export type ExtensionCompatibilityResult = z.infer<typeof ExtensionCompatibilityResultSchema>;

export type ExtensionManifestValidationResult =
    | {success: true; manifest: ExtensionModuleManifest; compatibility: Extract<ExtensionCompatibilityResult, {compatible: true}>}
    | {success: false; errors: ExtensionValidationError[]};

export function checkExtensionCompatibility(
    requirement: ExtensionCompatibilityRequirement,
    environment: Partial<ExtensionCompatibilityEnvironment> = {},
): ExtensionCompatibilityResult {
    const parsedRequirement = ExtensionCompatibilityRequirementSchema.parse(requirement);
    const parsedEnvironment = ExtensionCompatibilityEnvironmentSchema.parse(environment);
    const errors: ExtensionCompatibilityError[] = [];

    if (!satisfiesVersionRange(parsedEnvironment.sdkPublicApiVersion, parsedRequirement.sdk.publicApiVersion)) {
        errors.push({
            code: 'sdk_version_unsupported',
            path: '$.compatibility.sdk.publicApiVersion',
            message: 'SDK public API version is not supported by this module.',
        });
    }

    if (!satisfiesVersionRange(parsedEnvironment.coreVersion, parsedRequirement.core.version)) {
        errors.push({
            code: 'core_version_unsupported',
            path: '$.compatibility.core.version',
            message: 'Core version is not supported by this module.',
        });
    }

    if (
        parsedRequirement.module
        && (
            !parsedEnvironment.moduleVersion
            || !satisfiesVersionRange(parsedEnvironment.moduleVersion, parsedRequirement.module.version)
        )
    ) {
        errors.push({
            code: 'module_version_unsupported',
            path: '$.compatibility.module.version',
            message: 'Module version is not supported by this compatibility requirement.',
        });
    }

    if (errors.length > 0) return {compatible: false, errors};

    return {compatible: true};
}

export function validateExtensionManifest(
    input: unknown,
    environment: Partial<ExtensionCompatibilityEnvironment> = {},
): ExtensionManifestValidationResult {
    const parsed = ExtensionModuleManifestSchema.safeParse(input);
    if (!parsed.success) {
        return {
            success: false,
            errors: parsed.error.issues.map(renderZodIssue),
        };
    }

    const compatibility = checkExtensionCompatibility(parsed.data.compatibility, {
        ...environment,
        moduleVersion: parsed.data.metadata.version,
    });

    if (!compatibility.compatible) {
        return {
            success: false,
            errors: [
                {
                    code: 'compatibility_failed',
                    path: '$.compatibility',
                    message: 'Extension compatibility requirements were not satisfied.',
                    details: compatibility.errors,
                },
            ],
        };
    }

    return {success: true, manifest: parsed.data, compatibility};
}

function renderZodIssue(issue: z.core.$ZodIssue): ExtensionValidationError {
    return {
        code: 'schema_invalid',
        path: renderIssuePath(issue.path),
        message: schemaIssueMessage(issue.code),
    };
}

function renderIssuePath(path: readonly PropertyKey[]): string {
    if (path.length === 0) return '$';

    return path.reduce<string>((rendered, segment) => {
        if (typeof segment === 'number') return `${rendered}[${segment}]`;
        if (typeof segment === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment)) return `${rendered}.${segment}`;

        return `${rendered}[*]`;
    }, '$');
}

function schemaIssueMessage(code: string): string {
    switch (code) {
        case 'invalid_type':
            return 'Manifest value has an invalid type.';
        case 'invalid_value':
            return 'Manifest value is not one of the allowed values.';
        case 'unrecognized_keys':
            return 'Manifest contains unsupported fields.';
        case 'too_small':
            return 'Manifest value is smaller than the allowed minimum.';
        case 'too_big':
            return 'Manifest value is larger than the allowed maximum.';
        case 'invalid_format':
            return 'Manifest value has an invalid format.';
        case 'custom':
            return 'Manifest violates an extension contract rule.';
        default:
            return 'Manifest value failed validation.';
    }
}
