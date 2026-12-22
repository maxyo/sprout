import {z} from 'zod';
import {stableSha256} from '../../workflows/engine/common';
import {CompiledWorkflowGraphSchema} from '../../workflows/engine/compiler';
import {WorkflowAgentLlmBindingSchema, WorkflowCatalogAgentConfigSchema} from '../../workflows/engine/agent-llm-resolution';
import {WorkflowCatalogPackagePolicySnapshotSchema} from '../../workflows/catalog/workflow-catalog-package-policy';
import {parsePackageModuleArtifactSnapshot} from '../../workflows/catalog/package-module-loader';
import {DynamicWorkflowContractArtifactSchema} from '../../workflows/dynamic/dynamic-workflow.contracts';

export const PanelStoredDefinitionSchema = z.object({
    id: z.string(), catalogSnapshotId: z.string(), catalogSnapshotHash: z.string(),
    packageName: z.string(), packageVersion: z.string(), name: z.string(), entrypoint: z.boolean(),
    description: z.string().nullable(), goal: z.string().nullable(), displayName: z.string().optional(),
    assistantGuide: CompiledWorkflowGraphSchema.shape.assistantGuide,
    sourcePath: z.string(), yamlDigest: z.string(), graphDigest: z.string(),
    inputSchema: z.record(z.string(), z.unknown()), outputSchema: z.record(z.string(), z.unknown()),
    ...WorkflowCatalogPackagePolicySnapshotSchema.shape,
    builtAt: z.coerce.date(), compiledGraph: CompiledWorkflowGraphSchema,
    engineContracts: z.array(z.object({contractId: z.string(), schemaDigest: z.string(), effectiveSchemaId: z.string(), jsonSchema: z.record(z.string(), z.unknown())})),
    agents: z.array(WorkflowCatalogAgentConfigSchema), agentsDigest: z.string(),
    agentBindings: z.array(WorkflowAgentLlmBindingSchema), agentBindingsDigest: z.string(),
    managedTeamId: z.string().optional(),
});
export const PanelStoredSnapshotSchema = z.strictObject({
    version: z.literal(1), teamId: z.string(), rootName: z.string(), snapshotId: z.string(),
    definitions: z.array(PanelStoredDefinitionSchema),
    contracts: z.array(DynamicWorkflowContractArtifactSchema),
    artifacts: z.array(z.unknown().transform((value, context) => {
        try { return parsePackageModuleArtifactSnapshot(value); }
        catch (error) { context.addIssue({code: 'custom', message: error instanceof Error ? error.message : 'Invalid package artifact'}); return z.NEVER; }
    })),
});
export type PanelStoredSnapshot = z.infer<typeof PanelStoredSnapshotSchema>;


export function managedPackageContracts(snapshot: PanelStoredSnapshot) {
    const engineContracts = new Map(snapshot.definitions.flatMap((definition) =>
        definition.engineContracts.map((contract) => [contract.contractId, contract] as const)));
    return snapshot.contracts.filter((contract) => {
        const engine = engineContracts.get(contract.contractId);
        if (engine === undefined) return true;
        if (engine.schemaDigest !== contract.schemaDigest
            || engine.effectiveSchemaId !== contract.effectiveSchemaId
            || stableSha256(engine.jsonSchema) !== stableSha256(contract.schema)) {
            throw new Error(`Managed engine contract "${contract.contractId}" does not match its immutable definition.`);
        }
        return false;
    });
}
