import {z} from 'zod';
import {
    type PackageModuleArtifactSnapshot,
} from '../catalog/package-module-loader';
import {
    WorkflowCatalogAgentConfigSchema,
    WorkflowAgentLlmBindingSchema,
} from '../engine/agent-llm-resolution';
import {
    CompiledWorkflowGraphSchema,
    type CompiledWorkflowGraph,
} from '../engine/compiled-workflow';
import {
    Sha256DigestSchema,
    stableSha256,
    WorkflowNameSchema,
} from '../engine/common';
import {WorkflowEngineContractArtifactSchema} from '../catalog/workflow-engine-tool-catalog';

export const DYNAMIC_WORKFLOW_SOURCE_MAX_BYTES = 256 * 1024;
export const DYNAMIC_WORKFLOW_MAX_JSON_NODES = 12_000;
export const DYNAMIC_WORKFLOW_MAX_JSON_DEPTH = 64;
export const DYNAMIC_WORKFLOW_MAX_OBJECT_PROPERTIES = 512;
export const DYNAMIC_WORKFLOW_MAX_ARRAY_ITEMS = 1_024;
export const DYNAMIC_WORKFLOW_MAX_STEPS = 128;
export const DYNAMIC_WORKFLOW_MAX_EDGES = 2_048;
export const DYNAMIC_WORKFLOW_MAX_ACTIONS = 128;
export const DYNAMIC_WORKFLOW_MAX_DIRECT_CHILDREN = 32;
export const DYNAMIC_WORKFLOW_MAX_REACHABLE_DEFINITIONS = 128;
export const DYNAMIC_WORKFLOW_MAX_CONTRACTS = 512;
export const DYNAMIC_WORKFLOW_MAX_CAPABILITY_BINDINGS = 512;
export const DYNAMIC_WORKFLOW_MAX_DEFINITIONS_PER_BINDING = 128;

export const DynamicWorkflowDefinitionIdSchema = z
    .uuid()
    .describe('Opaque dynamic workflow definition id.');

export const DynamicWorkflowOwnerSchema = z.object({
    ownerUserId: z.string().trim().min(1).max(256),
    ownerTeamId: z.string().trim().min(1).max(256).nullable(),
}).strict();

export type DynamicWorkflowOwner = z.infer<typeof DynamicWorkflowOwnerSchema>;

export const DynamicWorkflowConversationBindingSchema = z.object({
    conversationBindingId: z.string().trim().min(1).max(128),
}).strict();

export const DynamicWorkflowSourceSchema = z.record(z.string(), z.unknown())
    .superRefine((source, context) => {
        let byteLength: number;
        try {
            byteLength = Buffer.byteLength(JSON.stringify(source), 'utf8');
        } catch {
            context.addIssue({
                code: 'custom',
                message: 'Dynamic workflow source must be finite JSON.',
            });
            return;
        }
        if (byteLength > DYNAMIC_WORKFLOW_SOURCE_MAX_BYTES) {
            context.addIssue({
                code: 'custom',
                message: `Dynamic workflow source exceeds ${DYNAMIC_WORKFLOW_SOURCE_MAX_BYTES} bytes.`,
            });
        }
    });

export type DynamicWorkflowSource = z.infer<typeof DynamicWorkflowSourceSchema>;

export const DynamicWorkflowContractArtifactSchema = z.object({
    contractId: z.string().trim().min(1).max(4_096),
    schemaDigest: Sha256DigestSchema,
    effectiveSchemaId: z.string().trim().min(1).max(4_096),
    schema: z.record(z.string(), z.unknown()),
}).strict().superRefine((artifact, context) => {
    if (artifact.schema.$id !== artifact.contractId) {
        context.addIssue({
            code: 'custom',
            path: ['schema', '$id'],
            message: 'must match contractId',
        });
    }
    if (stableSha256(artifact.schema) !== artifact.schemaDigest) {
        context.addIssue({
            code: 'custom',
            path: ['schemaDigest'],
            message: 'must match the exact schema',
        });
    }
    const expectedEffectiveId = `${artifact.contractId}#sha256=`
        + artifact.schemaDigest.slice('sha256:'.length);
    if (artifact.effectiveSchemaId !== expectedEffectiveId) {
        context.addIssue({
            code: 'custom',
            path: ['effectiveSchemaId'],
            message: 'must match contractId and schemaDigest',
        });
    }
});

export type DynamicWorkflowContractArtifact = z.infer<
    typeof DynamicWorkflowContractArtifactSchema
>;

export const DynamicWorkflowCompiledDefinitionSchema = z.object({
    compiledGraph: CompiledWorkflowGraphSchema,
    engineContracts: z.array(WorkflowEngineContractArtifactSchema)
        .max(DYNAMIC_WORKFLOW_MAX_CONTRACTS),
    agents: z.array(WorkflowCatalogAgentConfigSchema).max(256),
    agentsDigest: Sha256DigestSchema,
    agentBindings: z.array(WorkflowAgentLlmBindingSchema).max(DYNAMIC_WORKFLOW_MAX_STEPS),
    agentBindingsDigest: Sha256DigestSchema,
}).strict().superRefine((definition, context) => {
    if (definition.agentsDigest !== stableSha256(definition.agents)) {
        context.addIssue({
            code: 'custom',
            path: ['agentsDigest'],
            message: 'must match the exact immutable agent set',
        });
    }
    if (definition.agentBindingsDigest !== stableSha256(definition.agentBindings)) {
        context.addIssue({
            code: 'custom',
            path: ['agentBindingsDigest'],
            message: 'must match the exact immutable agent bindings',
        });
    }
});

export type DynamicWorkflowCompiledDefinition = z.infer<
    typeof DynamicWorkflowCompiledDefinitionSchema
>;

export const DynamicWorkflowReachableDefinitionSchema = z.object({
    catalogSnapshotId: z.string().min(1).max(128),
    catalogSnapshotHash: Sha256DigestSchema,
    packageName: z.string().trim().min(1).max(214),
    packageVersion: z.string().trim().min(1).max(128),
    name: WorkflowNameSchema,
    graphDigest: Sha256DigestSchema,
    inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: z.record(z.string(), z.unknown()),
    definition: DynamicWorkflowCompiledDefinitionSchema,
}).strict().superRefine((reachable, context) => {
    if (
        reachable.definition.compiledGraph.name !== reachable.name
        || reachable.definition.compiledGraph.graphDigest !== reachable.graphDigest
    ) {
        context.addIssue({
            code: 'custom',
            path: ['definition', 'compiledGraph'],
            message: 'must match the reachable workflow identity',
        });
    }
});

export type DynamicWorkflowReachableDefinition = z.infer<
    typeof DynamicWorkflowReachableDefinitionSchema
>;

export const DynamicWorkflowRequiredPackageModuleSchema = z.object({
    packageName: z.string().trim().min(1).max(214),
    packageVersion: z.string().trim().min(1).max(128),
    artifactDigest: Sha256DigestSchema,
    descriptorDigest: Sha256DigestSchema,
    handlerDigest: Sha256DigestSchema,
}).strict();

export type DynamicWorkflowRequiredPackageModule = z.infer<
    typeof DynamicWorkflowRequiredPackageModuleSchema
>;

export const DynamicWorkflowCapabilityKindSchema = z.enum([
    'integration',
    'tool',
    'workflow',
    'agent',
]);

export type DynamicWorkflowCapabilityKind = z.infer<
    typeof DynamicWorkflowCapabilityKindSchema
>;

const DynamicWorkflowPackageRuntimeBindingShape = {
    packageName: z.string().trim().min(1).max(214),
    packageVersion: z.string().trim().min(1).max(128),
    artifactDigest: Sha256DigestSchema,
    id: z.string().trim().min(1).max(256),
    descriptorDigest: Sha256DigestSchema,
    handlerDigest: Sha256DigestSchema,
};

const DynamicWorkflowIntegrationRuntimeBindingSchema = z.object({
    ...DynamicWorkflowPackageRuntimeBindingShape,
    kind: z.literal('integration'),
}).strict();

const DynamicWorkflowToolRuntimeBindingSchema = z.object({
    ...DynamicWorkflowPackageRuntimeBindingShape,
    kind: z.literal('tool'),
}).strict();

const DynamicWorkflowCapabilityBindingCommonShape = {
    id: z.string().trim().min(1).max(256),
    descriptorDigest: Sha256DigestSchema,
};

export const DynamicWorkflowCapabilityBindingSchema = z.discriminatedUnion('kind', [
    z.object({
        ...DynamicWorkflowCapabilityBindingCommonShape,
        kind: z.literal('integration'),
        packageBinding: DynamicWorkflowIntegrationRuntimeBindingSchema,
    }).strict(),
    z.object({
        ...DynamicWorkflowCapabilityBindingCommonShape,
        kind: z.literal('tool'),
        packageBinding: DynamicWorkflowToolRuntimeBindingSchema.nullable(),
    }).strict(),
    z.object({
        ...DynamicWorkflowCapabilityBindingCommonShape,
        kind: z.enum(['workflow', 'agent']),
        packageBinding: z.null(),
    }).strict(),
]);

export type DynamicWorkflowCapabilityBinding = z.infer<
    typeof DynamicWorkflowCapabilityBindingSchema
>;

export const DynamicWorkflowProvenanceSchema = z.object({
    source: z.literal('workflow-master'),
    authorAgentName: z.literal('workflow-master'),
    ownerUserId: z.string().trim().min(1).max(256),
    ownerTeamId: z.string().trim().min(1).max(256).nullable(),
    conversationBindingId: z.string().trim().min(1).max(128),
    conversationBindingRevision: z.number().int().nonnegative(),
    createdAt: z.iso.datetime(),
}).strict();

export const DynamicWorkflowOriginSchema = z.object({
    type: z.literal('dynamic-v1'),
    definitionId: DynamicWorkflowDefinitionIdSchema,
    digest: Sha256DigestSchema,
}).strict();

export type DynamicWorkflowOrigin = z.infer<typeof DynamicWorkflowOriginSchema>;

export const DynamicWorkflowPersistedEnvelopeSchema = z.object({
    version: z.literal(1),
    id: DynamicWorkflowDefinitionIdSchema,
    source: DynamicWorkflowSourceSchema,
    sourceDigest: Sha256DigestSchema,
    definitionDigest: Sha256DigestSchema,
    graphDigest: Sha256DigestSchema,
    catalogSnapshotId: z.string().min(1).max(128),
    catalogSnapshotHash: Sha256DigestSchema,
    packageActivationDigest: Sha256DigestSchema,
    capabilityDigest: Sha256DigestSchema,
    capabilityBindings: z.array(DynamicWorkflowCapabilityBindingSchema)
        .max(DYNAMIC_WORKFLOW_MAX_CAPABILITY_BINDINGS),
    inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: z.record(z.string(), z.unknown()),
    definition: DynamicWorkflowCompiledDefinitionSchema,
    reachableDefinitions: z.array(DynamicWorkflowReachableDefinitionSchema)
        .max(DYNAMIC_WORKFLOW_MAX_REACHABLE_DEFINITIONS),
    contracts: z.array(DynamicWorkflowContractArtifactSchema)
        .max(DYNAMIC_WORKFLOW_MAX_CONTRACTS),
    requiredPackageModules: z.array(DynamicWorkflowRequiredPackageModuleSchema).max(256),
    provenance: DynamicWorkflowProvenanceSchema,
}).strict().superRefine((envelope, context) => {
    if (envelope.sourceDigest !== stableSha256(envelope.source)) {
        context.addIssue({
            code: 'custom',
            path: ['sourceDigest'],
            message: 'must match the canonical source',
        });
    }
    if (
        envelope.definitionDigest !== envelope.definition.compiledGraph.definitionDigest
        || envelope.graphDigest !== envelope.definition.compiledGraph.graphDigest
    ) {
        context.addIssue({
            code: 'custom',
            path: ['definition'],
            message: 'compiled definition digests do not match the envelope',
        });
    }
    if (envelope.capabilityDigest !== stableSha256(envelope.capabilityBindings)) {
        context.addIssue({
            code: 'custom',
            path: ['capabilityDigest'],
            message: 'must match the exact capability bindings',
        });
    }
    const contracts = new Map(
        envelope.contracts.map((artifact) => [artifact.contractId, artifact.schema] as const),
    );
    const inputSchema = contracts.get(envelope.definition.compiledGraph.inputSchema);
    const outputSchema = contracts.get(envelope.definition.compiledGraph.outputSchema);
    if (inputSchema === undefined || stableSha256(inputSchema) !== stableSha256(envelope.inputSchema)) {
        context.addIssue({
            code: 'custom',
            path: ['inputSchema'],
            message: 'must match the compiled root input contract',
        });
    }
    if (outputSchema === undefined || stableSha256(outputSchema) !== stableSha256(envelope.outputSchema)) {
        context.addIssue({
            code: 'custom',
            path: ['outputSchema'],
            message: 'must match the compiled root output contract',
        });
    }
    const requiredModules = new Set(envelope.requiredPackageModules.map((module) =>
        `${module.packageName}\u0000${module.packageVersion}\u0000${module.artifactDigest}`
    ));
    for (const [index, capability] of envelope.capabilityBindings.entries()) {
        const binding = capability.packageBinding;
        if (binding === null) continue;
        const key = `${binding.packageName}\u0000${binding.packageVersion}\u0000${binding.artifactDigest}`;
        if (requiredModules.has(key)) continue;
        context.addIssue({
            code: 'custom',
            path: ['capabilityBindings', index, 'packageBinding'],
            message: 'must have a matching required package module artifact',
        });
    }
    for (const [index, reachable] of envelope.reachableDefinitions.entries()) {
        if (
            reachable.catalogSnapshotId === envelope.catalogSnapshotId
            && reachable.catalogSnapshotHash === envelope.catalogSnapshotHash
        ) continue;
        context.addIssue({
            code: 'custom',
            path: ['reachableDefinitions', index],
            message: 'must come from the exact bound catalog snapshot',
        });
    }
    const reachableWorkflows = new Map(envelope.reachableDefinitions.map((reachable) => [
        reachable.name,
        reachable.graphDigest,
    ] as const));
    const boundWorkflows = new Map(envelope.capabilityBindings.flatMap((binding) =>
        binding.kind === 'workflow'
            ? [[binding.id, binding.descriptorDigest] as const]
            : []
    ));
    for (const [name, graphDigest] of reachableWorkflows) {
        if (boundWorkflows.get(name) === graphDigest) continue;
        context.addIssue({
            code: 'custom',
            path: ['capabilityBindings'],
            message: `must bind exact reachable workflow "${name}"`,
        });
    }
    for (const [name, graphDigest] of boundWorkflows) {
        if (reachableWorkflows.get(name) === graphDigest) continue;
        context.addIssue({
            code: 'custom',
            path: ['capabilityBindings'],
            message: `workflow binding "${name}" must match the reachable definition closure`,
        });
    }
});

export type DynamicWorkflowPersistedEnvelope = z.infer<
    typeof DynamicWorkflowPersistedEnvelopeSchema
>;

export type DynamicWorkflowDefinition = DynamicWorkflowPersistedEnvelope & Readonly<{
    origin: DynamicWorkflowOrigin;
    workflowName: string;
    description: string | null;
    createdAt: Date;
}>;

export type DynamicWorkflowUnavailableReason = Readonly<{
    code: 'dsl_version_unsupported' | 'compilation_failed';
    message: string;
}>;

export type DynamicWorkflowUnavailableSummary = Readonly<{
    id: string;
    name: string;
    description: string | null;
    sourceDslVersion: number | null;
}>;

export type DynamicWorkflowDefinitionAvailability =
    | Readonly<{
        availability: 'available';
        definition: DynamicWorkflowDefinition;
    }>
    | Readonly<{
        availability: 'unavailable';
        summary: DynamicWorkflowUnavailableSummary;
        reason: DynamicWorkflowUnavailableReason;
    }>;

export type ValidateDynamicWorkflowInput = DynamicWorkflowOwner & Readonly<{
    conversationBindingId: string;
    conversationBindingRevision: number;
    authorAgentName: 'workflow-master';
    source: DynamicWorkflowSource;
}>;

export type CreateDynamicWorkflowInput = ValidateDynamicWorkflowInput;

export type DynamicWorkflowOwnedLookup = DynamicWorkflowOwner & Readonly<{
    conversationBindingId: string;
}>;

export type DynamicWorkflowOwnedGet = DynamicWorkflowOwnedLookup & Readonly<{
    id: string;
}>;

export type DeleteDynamicWorkflowConversationInput = DynamicWorkflowOwnedLookup;

export type ValidatedDynamicWorkflow = Omit<
    DynamicWorkflowPersistedEnvelope,
    'id' | 'provenance'
> & Readonly<{
    workflowName: string;
    description: string | null;
}>;

export type DynamicWorkflowPackageArtifactResolver = (
    definition: DynamicWorkflowDefinition,
) => Promise<readonly PackageModuleArtifactSnapshot[]>;

export function compiledDefinition(
    graph: CompiledWorkflowGraph,
    input: Omit<DynamicWorkflowCompiledDefinition, 'compiledGraph'>,
): DynamicWorkflowCompiledDefinition {
    return DynamicWorkflowCompiledDefinitionSchema.parse({
        compiledGraph: graph,
        ...input,
    });
}
