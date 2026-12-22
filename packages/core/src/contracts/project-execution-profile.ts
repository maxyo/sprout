import {defineContract, z} from '@sprout/sdk/package';
import {
    AnalysisEvidenceSchema,
    HashValueSchema,
    RepositoryPathSchema,
    RepositoryRefSchema,
    RevisionRefSchema,
    UuidSchema,
} from './core-contracts';
import {
    BoundedTaskIdentifierSchema,
    TaskRfc3339Schema,
} from './task-contract-shared';
import {
    assertUnique,
    sameJson,
    stableIdentity,
} from './schema-refinements';
import {
    MAX_TASK_COLLECTION_ITEMS,
} from './schema-constraints';

export const ProjectKindRefSchema = z.object({
    kind: z.literal('standard'),
    value: z.enum([
        'application',
        'library',
        'service',
        'documentation',
        'firmware',
        'embedded',
        'hardware_interface',
        'data',
        'other',
    ]),
}).strict();

export const ToolchainKindRefSchema = z.object({
    kind: z.literal('standard'),
    value: z.enum([
        'node',
        'browser',
        'jvm',
        'dotnet',
        'native',
        'assembler',
        'linker',
        'emulator',
        'simulator',
        'fpga',
        'microcontroller',
        'container',
        'other',
    ]),
}).strict();

export const StandardTestLevelSchema = z.enum([
    'unit',
    'integration',
    'contract',
    'e2e',
    'regression',
    'property',
    'fuzz',
    'benchmark',
    'simulation',
    'emulation',
    'hardware_in_loop',
    'formal',
    'manual',
]);

export const TestLevelRefSchema = z.object({
    kind: z.literal('standard'),
    value: StandardTestLevelSchema,
}).strict();

export const LanguageFamilySchema = z.enum([
    'dynamic',
    'managed',
    'native',
    'assembly',
    'hdl',
    'data',
    'documentation',
    'mixed',
    'other',
]);

const BuildTargetProfileSchema = z.object({
    id: BoundedTaskIdentifierSchema,
    kind: z.enum(['application', 'library', 'firmware', 'image', 'package', 'test', 'other']),
    path: RepositoryPathSchema,
    toolchainIds: z.array(UuidSchema).min(1).max(MAX_TASK_COLLECTION_ITEMS),
}).strict().superRefine((target, context) => {
    assertUnique(target.toolchainIds, context, ['toolchainIds']);
});

const WorkspaceProfileSchema = z.object({
    kind: z.enum(['single_project', 'monorepo', 'multi_root', 'generated', 'other']),
    rootPaths: z.array(
        RepositoryPathSchema.or(z.literal('.')),
    ).min(1).max(MAX_TASK_COLLECTION_ITEMS),
    buildTargets: z.array(BuildTargetProfileSchema).max(MAX_TASK_COLLECTION_ITEMS),
}).strict().superRefine((workspace, context) => {
    assertUnique(workspace.rootPaths, context, ['rootPaths']);
    assertUnique(workspace.buildTargets.map(({id}) => id), context, ['buildTargets']);
});

const TargetPlatformProfileSchema = z.object({
    architecture: BoundedTaskIdentifierSchema,
    abi: BoundedTaskIdentifierSchema.nullable(),
    operatingSystem: BoundedTaskIdentifierSchema.nullable(),
    endianness: z.enum(['little', 'big', 'bi', 'not_applicable']),
    wordSizeBits: z.number().int().positive().max(4_096).nullable(),
    hardwareCapabilityIds: z.array(BoundedTaskIdentifierSchema).max(MAX_TASK_COLLECTION_ITEMS),
}).strict().superRefine((platform, context) => {
    assertUnique(platform.hardwareCapabilityIds, context, ['hardwareCapabilityIds']);
});

const ToolchainProfileSchema = z.object({
    id: UuidSchema,
    kind: ToolchainKindRefSchema,
    version: z.string().trim().min(1).max(256).nullable(),
    capabilities: z.array(BoundedTaskIdentifierSchema).max(MAX_TASK_COLLECTION_ITEMS),
    evidenceIds: z.array(UuidSchema).min(1).max(MAX_TASK_COLLECTION_ITEMS),
}).strict().superRefine((toolchain, context) => {
    assertUnique(toolchain.capabilities, context, ['capabilities']);
    assertUnique(toolchain.evidenceIds, context, ['evidenceIds']);
});

const SemanticNavigationProfileSchema = z.object({
    mode: z.enum(['lsp', 'tags', 'compiler_index', 'text_search', 'registered']),
    languageFamilies: z.array(LanguageFamilySchema).max(16),
    capabilityId: BoundedTaskIdentifierSchema,
    toolchainId: UuidSchema.nullable(),
}).strict().superRefine((navigation, context) => {
    assertUnique(navigation.languageFamilies, context, ['languageFamilies']);
});

const ExecutionConstraintProfileSchema = z.object({
    network: z.enum(['none', 'restricted', 'required']),
    offlineRequired: z.boolean(),
    allowedEndpointClasses: z.array(BoundedTaskIdentifierSchema).max(MAX_TASK_COLLECTION_ITEMS),
    licenseRequirementIds: z.array(BoundedTaskIdentifierSchema).max(MAX_TASK_COLLECTION_ITEMS),
    requiredCapabilityIds: z.array(BoundedTaskIdentifierSchema).max(MAX_TASK_COLLECTION_ITEMS),
    requiredResourceIds: z.array(BoundedTaskIdentifierSchema).max(MAX_TASK_COLLECTION_ITEMS),
    proseLimitations: z.array(z.string().trim().min(1).max(2_000))
        .max(MAX_TASK_COLLECTION_ITEMS),
}).strict().superRefine((constraints, context) => {
    assertUnique(constraints.allowedEndpointClasses, context, ['allowedEndpointClasses']);
    assertUnique(constraints.licenseRequirementIds, context, ['licenseRequirementIds']);
    assertUnique(constraints.requiredCapabilityIds, context, ['requiredCapabilityIds']);
    assertUnique(constraints.requiredResourceIds, context, ['requiredResourceIds']);
});

export const ProjectExecutionProfileSchema = defineContract(
    'sprout://contracts/project-execution-profile',
    z.object({
        id: UuidSchema,
        repository: RepositoryRefSchema,
        revision: RevisionRefSchema,
        projectKind: ProjectKindRefSchema,
        languageFamilies: z.array(LanguageFamilySchema).min(1).max(16),
        languages: z.array(BoundedTaskIdentifierSchema).max(MAX_TASK_COLLECTION_ITEMS),
        workspace: WorkspaceProfileSchema,
        targetPlatforms: z.array(TargetPlatformProfileSchema).max(MAX_TASK_COLLECTION_ITEMS),
        toolchains: z.array(ToolchainProfileSchema).min(1).max(MAX_TASK_COLLECTION_ITEMS),
        semanticNavigation: z.array(SemanticNavigationProfileSchema)
            .min(1)
            .max(MAX_TASK_COLLECTION_ITEMS),
        testLevels: z.array(TestLevelRefSchema).max(MAX_TASK_COLLECTION_ITEMS),
        artifactMediaTypes: z.array(
            z.string().trim().min(3).max(255).regex(
                /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i,
            ),
        ).max(MAX_TASK_COLLECTION_ITEMS),
        requiresHardware: z.boolean(),
        constraints: ExecutionConstraintProfileSchema,
        evidences: z.array(AnalysisEvidenceSchema).min(1).max(MAX_TASK_COLLECTION_ITEMS),
        capabilitySetHash: HashValueSchema,
        profileHash: HashValueSchema,
        detectedAt: TaskRfc3339Schema,
    }).strict().superRefine((profile, context) => {
        if (!sameJson(profile.repository, profile.revision.repository)) {
            context.addIssue({
                code: 'custom',
                message: 'revision repository must match profile repository',
                path: ['revision', 'repository'],
            });
        }
        assertUnique(profile.languageFamilies, context, ['languageFamilies']);
        assertUnique(profile.languages, context, ['languages']);
        assertUnique(profile.toolchains.map(({id}) => id), context, ['toolchains']);
        assertUnique(profile.testLevels.map(stableIdentity), context, ['testLevels']);
        assertUnique(profile.artifactMediaTypes, context, ['artifactMediaTypes']);
        assertUnique(profile.evidences.map(({id}) => id), context, ['evidences']);
        const toolchainIds = new Set(profile.toolchains.map(({id}) => id));
        const evidenceIds = new Set(profile.evidences.map(({id}) => id));
        for (let index = 0; index < profile.workspace.buildTargets.length; index += 1) {
            for (const toolchainId of profile.workspace.buildTargets[index].toolchainIds) {
                if (!toolchainIds.has(toolchainId)) {
                    context.addIssue({
                        code: 'custom',
                        message: `unknown toolchain "${toolchainId}"`,
                        path: ['workspace', 'buildTargets', index, 'toolchainIds'],
                    });
                }
            }
        }
        for (let index = 0; index < profile.toolchains.length; index += 1) {
            for (const evidenceId of profile.toolchains[index].evidenceIds) {
                if (!evidenceIds.has(evidenceId)) {
                    context.addIssue({
                        code: 'custom',
                        message: `unknown evidence "${evidenceId}"`,
                        path: ['toolchains', index, 'evidenceIds'],
                    });
                }
            }
        }
        for (let index = 0; index < profile.semanticNavigation.length; index += 1) {
            const navigation = profile.semanticNavigation[index];
            if (navigation.toolchainId !== null && !toolchainIds.has(navigation.toolchainId)) {
                context.addIssue({
                    code: 'custom',
                    message: `unknown toolchain "${navigation.toolchainId}"`,
                    path: ['semanticNavigation', index, 'toolchainId'],
                });
            }
            for (const family of navigation.languageFamilies) {
                if (!profile.languageFamilies.includes(family)) {
                    context.addIssue({
                        code: 'custom',
                        message: `language family "${family}" is not declared by the profile`,
                        path: ['semanticNavigation', index, 'languageFamilies'],
                    });
                }
            }
        }
        if (!profile.semanticNavigation.some(({mode}) => mode === 'text_search')) {
            context.addIssue({
                code: 'custom',
                message: 'semanticNavigation must include text_search',
                path: ['semanticNavigation'],
            });
        }
        const platformRequired = profile.projectKind.value === 'firmware'
            || profile.projectKind.value === 'embedded'
            || profile.projectKind.value === 'hardware_interface'
            || profile.languageFamilies.some((family) =>
                family === 'native' || family === 'assembly' || family === 'hdl'
            );
        if (platformRequired && profile.targetPlatforms.length === 0) {
            context.addIssue({
                code: 'custom',
                message: 'native, assembly, HDL, firmware and hardware profiles require a target platform',
                path: ['targetPlatforms'],
            });
        }
    }),
);

export type ProjectExecutionProfile = z.infer<typeof ProjectExecutionProfileSchema>;
