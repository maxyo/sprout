import {
    ExtensionModuleManifestSchema,
    IntegrationProviderMetadataSchema,
    McpToolContextSchema,
    SDK_MINIMUM_CORE_VERSION,
    SDK_VERSION_METADATA,
    ToolRedactionSchema,
    redactToolPayload,
    validateExtensionManifest,
    type ExtensionModuleManifestInput,
    type IntegrationProviderMetadata,
    type McpToolContext,
    type SdkVersionMetadata,
    type ToolMetadata,
    type ToolMethod,
} from '@sprout/sdk';
import {isSdkApiCompatible} from '@sprout/sdk/compatibility';
import {checkExtensionCompatibility} from '@sprout/sdk/extensions';
import {IntegrationProviderIdSchema} from '@sprout/sdk/integrations';
import {McpToolGrantSchema} from '@sprout/sdk/tools';
import {SDK_PUBLIC_API_VERSION} from '@sprout/sdk/version';
import {z} from 'zod';

export const externalModuleSdkMetadata: SdkVersionMetadata = SDK_VERSION_METADATA;

export const externalModuleCompatible = isSdkApiCompatible({
    publicApiVersion: `^${SDK_PUBLIC_API_VERSION}`,
});

export const scmProviderMetadata: IntegrationProviderMetadata = IntegrationProviderMetadataSchema.parse({
    id: IntegrationProviderIdSchema.parse('scm'),
    label: 'SCM',
    capabilities: {oauth: true, repositoryAuth: true},
});

const ReleaseNotesInput = z.object({projectKey: z.string().min(1)}).strict();
const ReleaseNotesOutput = z.object({markdown: z.string()}).strict();

export const releaseNotesToolMetadata: ToolMetadata<
    z.infer<typeof ReleaseNotesInput>,
    z.infer<typeof ReleaseNotesOutput>
> = {
    name: 'release-notes',
    description: 'Build release notes from repository metadata.',
    input: ReleaseNotesInput,
    output: ReleaseNotesOutput,
    effect: 'read',
    idempotent: true,
    surfaces: ['agent', 'workflow'],
    requiredIntegration: scmProviderMetadata.id,
    redaction: ToolRedactionSchema.parse({input: ['accessToken'], output: ['debug.headers']}),
};

export const releaseNotesTool: ToolMethod<
    z.infer<typeof ReleaseNotesInput>,
    z.infer<typeof ReleaseNotesOutput>
> = async (input, ctx: McpToolContext) => {
    McpToolContextSchema.parse(ctx);
    return {markdown: `Release notes for ${input.projectKey}`};
};

export const workflowLocalToolGrant = McpToolGrantSchema.parse({
    name: releaseNotesToolMetadata.name,
    approval: 'none',
    lockedArgs: {projectKey: 'ACME'},
});

export const redactedToolLogPayload = redactToolPayload(
    {projectKey: 'ACME', accessToken: 'sk-secret-token', debug: {headers: {authorization: 'Bearer token'}}},
    releaseNotesToolMetadata.redaction?.input,
);

export class AcmeReleaseModule {}

export const manifestInput: ExtensionModuleManifestInput = {
    manifestVersion: '1.0',
    metadata: {
        id: 'acme-release',
        packageName: '@acme/sprout-release-module',
        name: 'Acme Release Module',
        version: '1.0.0',
        description: 'Release tools and workflows for Acme teams.',
        authors: ['Acme Platform'],
        license: 'UNLICENSED',
        keywords: ['release'],
    },
    capabilities: ['tools', 'workflows'],
    nestjsModule: {
        entrypoint: './dist/external-module.js#AcmeReleaseModule',
    },
    workflowDirectories: ['./workflows'],
    permissions: {
        network: [{host: 'gitlab.example.com'}],
        integrations: [{provider: 'scm', scopes: ['read']}],
        filesystem: {read: ['./workflows'], write: []},
        credentials: [{name: 'scm-token', provider: 'scm'}],
    },
    compatibility: {
        sdk: {publicApiVersion: `^${SDK_VERSION_METADATA.publicApiVersion}`},
        core: {version: `>=${SDK_MINIMUM_CORE_VERSION} <2.0.0`},
        module: {version: '^1.0.0'},
    },
    resourceRequirements: {
        runtime: 'node',
        nodeVersion: '>=22.0.0 <23.0.0',
        memoryMb: 512,
        diskMb: 128,
    },
};

export const manifest = ExtensionModuleManifestSchema.parse(manifestInput);

export const manifestValidation = validateExtensionManifest(manifestInput, {
    coreVersion: SDK_MINIMUM_CORE_VERSION,
});

export const manifestCompatible = checkExtensionCompatibility(manifest.compatibility, {
    coreVersion: SDK_MINIMUM_CORE_VERSION,
    moduleVersion: manifest.metadata.version,
}).compatible;
