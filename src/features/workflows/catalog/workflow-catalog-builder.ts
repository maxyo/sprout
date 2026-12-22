import {
    IntegrationProviderMetadataSchema,
    type IntegrationProviderId,
    type IntegrationProviderMetadata,
} from '@sprout/sdk';
import {agentToolNames} from '../../agent-configs/schemas/agent-config.schema';
import {
    compileParsedWorkflowDsl,
    isCompiledWorkflowEntrypoint,
    isHandledMutationNode,
    type CompiledWorkflowGraph,
    type CompiledWorkflowNode,
    type WorkflowActionDescriptorContract,
    type WorkflowExpressionProgramEnvironmentRequest,
    type WorkflowIntegrationRequirementRequest,
    type WorkflowIntegrationRequirements,
    type WorkflowResolvedToolDescriptor,
    type WorkflowToolDescriptorRequest,
} from '../engine/compiler';
import {
    materializeWorkflowSchemaReferences,
    materializeWorkflowDsl,
    WorkflowIntegrationAliasMapSchema,
    type MaterializedWorkflowInlineContract,
    type WorkflowActionApprovalModes,
    type WorkflowDsl,
} from '../engine/dsl';
import {isRecord, stableJson, stableSha256} from '../engine/common';
import {
    assertWorkflowForkAgentParity,
    resolveWorkflowAgentLlmBinding,
    WorkflowCatalogAgentConfigSchema,
    WorkflowAgentLlmResolutionError,
    type WorkflowCatalogAgentConfig,
    type WorkflowAgentLlmBinding,
} from '../engine/agent-llm-resolution';
import {
    inferWorkflowScriptOutputTypes,
    validateWorkflowCatalogContractCompatibility,
    WorkflowContractCompatibilityError,
    WorkflowContractSchemaError,
} from '../engine/contract-compatibility';
import {trySynthesizeZodFromJsonSchema} from '../engine/json-schema-zod-synthesis';
import {
    lowerWorkflowLoopCallee,
    workflowLoopCallee,
    WorkflowLoopCalleeError,
    type WorkflowLoopCalleeContracts,
} from '../engine/workflow-loop-callee';
import {lowerWorkflowDialogStep, WorkflowDialogError} from '../engine/workflow-dialog';
import {compileZodScriptType} from '../engine/zod-script-bridge';
import {WORKFLOW_STEP_RUNTIME_SCRIPT_FIELDS} from '../engine/workflow-step-runtime';
import type {
    ZodScriptCompilation,
    ZodScriptNamedType,
} from '../engine/zod-script-bridge';
import type {ZodContractRegistry} from '../engine/zod-contract-registry';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
    WORKFLOW_MUTATION_REPORT_SCRIPT_FIELDS,
    workflowScriptSyntheticTypeName,
    type WorkflowScriptTypeEnvironmentDescriptor,
} from '../engine/workflow-script-type-environment';
import type {
    DiscoveredContractSchema,
    DiscoveredIntegrationProvider,
    DiscoveredWorkflowDefinition,
    DiscoveredWorkflowPackage,
} from './workflow-package-discovery';
import {createWorkflowContractSchemaIdentity} from './workflow-contract-schema-identity';
import {
    collectWorkflowToolSchemaReferences,
    resolveWorkflowToolSchemaReferences,
    WORKFLOW_TOOL_SCHEMA_REF_PREFIX,
    WorkflowToolSchemaReferenceError,
} from '../engine/workflow-tool-schema-reference';
import {
    WORKFLOW_ENGINE_CONTRACT_SCHEMAS,
    WORKFLOW_ENGINE_RESERVED_CONTRACT_IDS,
    WORKFLOW_ENGINE_STANDALONE_ZOD_SCHEMAS,
    WORKFLOW_ENGINE_ZOD_SCHEMAS,
    resolveWorkflowEngineToolCompilationDescriptor,
    workflowEngineContractArtifact,
    type WorkflowEngineContractArtifact,
} from './workflow-engine-tool-catalog';

export type WorkflowCatalogBuildErrorCode =
    | 'duplicate_package'
    | 'multiple_package_versions'
    | 'missing_package_dependency'
    | 'package_dependency_cycle'
    | 'duplicate_contract'
    | 'duplicate_integration'
    | 'invalid_integration'
    | 'missing_integration'
    | 'undeclared_integration_dependency'
    | 'integration_alias_binding_invalid'
    | 'child_integration_mapping_conflict'
    | 'duplicate_workflow'
    | 'workflow_compilation_failed'
    | 'workflow_name_mismatch'
    | 'agent_config_resolver_unavailable'
    | 'agent_not_found'
    | 'agent_llm_unresolvable'
    | 'agent_runtime_mounts_invalid'
    | 'agent_session_fork_mismatch'
    | 'missing_contract'
    | 'undeclared_contract_dependency'
    | 'inline_contract_scope_violation'
    | 'missing_child_workflow'
    | 'undeclared_child_workflow_dependency'
    | 'child_workflow_cycle'
    | 'concurrent_suspending_foreach'
    | 'invalid_contract_schema'
    | 'agent_output_schema_optional_property'
    | 'workflow_contract_incompatible'
    | 'zod_environment_unavailable';

export class WorkflowCatalogBuildError extends Error {
    public constructor(
        public readonly code: WorkflowCatalogBuildErrorCode,
        message: string,
        public readonly cause?: unknown,
    ) {
        super(message);
        this.name = 'WorkflowCatalogBuildError';
    }
}

export type BuiltWorkflowCatalogPackage = {
    readonly name: string;
    readonly version: string;
    readonly engineRange: string;
    readonly dependencies: readonly string[];
    readonly dependencyOrder: number;
    readonly manifestSha256: string;
    readonly inventorySha256: string;
    readonly normalizedInventorySha256: string;
    readonly packageSnapshotSha256: string;
    readonly workflowNames: readonly string[];
    readonly contractIds: readonly string[];
    readonly integrationIds: readonly string[];
};

export type WorkflowContractBindingUsage =
    | 'workflow_input'
    | 'workflow_output'
    | 'step_output'
    | 'action_request'
    | 'action_inspection'
    | 'action_result';

export type BuiltWorkflowContractBinding = {
    readonly contractId: string;
    readonly ownerPackageName: string | null;
    readonly usage: WorkflowContractBindingUsage;
    readonly stepId: string | null;
};

export type BuiltWorkflowChildBinding = {
    readonly workflowName: string;
    readonly ownerPackageName: string;
};

export type BuiltWorkflowCatalogWorkflow = {
    readonly name: string;
    readonly entrypoint: boolean;
    readonly packageName: string;
    readonly packageVersion: string;
    readonly relativePath: string;
    readonly yamlSha256: string;
    readonly definitionSha256: string;
    readonly graph: CompiledWorkflowGraph;
    readonly agents: readonly WorkflowCatalogAgentConfig[];
    readonly agentsDigest: string;
    readonly agentBindings: readonly WorkflowAgentLlmBinding[];
    readonly agentBindingsDigest: string;
    readonly contractBindings: readonly BuiltWorkflowContractBinding[];
    readonly engineContracts: readonly WorkflowEngineContractArtifact[];
    readonly childWorkflowBindings: readonly BuiltWorkflowChildBinding[];
    /**
     * `tool`/`agent` when this workflow is the pass-through child a single-callee
     * `forEach`/`repeat` lowered to, `null` for an authored workflow.
     */
    readonly loopCalleeKind: 'tool' | 'agent' | null;
};

export type BuiltWorkflowCatalogContract = {
    readonly contractId: string;
    readonly packageName: string;
    readonly packageVersion: string;
    readonly relativePath: string;
    readonly schemaSha256: string;
    readonly schemaDigest: string;
    readonly effectiveSchemaId: string;
    readonly schema: Readonly<Record<string, unknown>>;
};

export type BuiltWorkflowCatalogIntegration = {
    readonly id: string;
    readonly packageName: string;
    readonly packageVersion: string;
    readonly relativePath: string;
    readonly yamlSha256: string;
    readonly metadataDigest: string;
    readonly metadata: Readonly<IntegrationProviderMetadata>;
};

export type BuiltWorkflowCatalog = {
    readonly catalogSnapshotHash: string;
    readonly dependencyOrder: readonly string[];
    readonly packages: readonly BuiltWorkflowCatalogPackage[];
    readonly workflows: readonly BuiltWorkflowCatalogWorkflow[];
    readonly contracts: readonly BuiltWorkflowCatalogContract[];
    readonly integrations: readonly BuiltWorkflowCatalogIntegration[];
};

type PackageRecord = {
    readonly discovered: DiscoveredWorkflowPackage;
    readonly dependencyNames: readonly string[];
    dependencyOrder: number;
};

type WorkflowOwner = {
    readonly packageRecord: PackageRecord;
    readonly workflow: DiscoveredWorkflowDefinition;
};

type ContractOwner = {
    readonly packageRecord: PackageRecord;
    readonly contract: DiscoveredContractSchema;
};

type IntegrationOwner = {
    readonly packageRecord: PackageRecord;
    readonly integration: DiscoveredIntegrationProvider;
};

export type WorkflowCatalogBuildOptions = {
    readonly resolveAgentConfig?: (agentName: string) => unknown;
    readonly resolveToolDescriptor?: (
        request: WorkflowToolDescriptorRequest & {readonly packageName: string},
    ) => WorkflowResolvedToolDescriptor | undefined;
    readonly resolveAgentToolIntegrationIds?: (input: Readonly<{
        packageName: string;
        agentName: string;
        toolId: string;
    }>) => readonly string[] | undefined;
    readonly zodContracts?: ZodContractRegistry;
    /**
     * Why a JSON-Schema-authored contract could not be projected onto a live
     * Zod schema. Materialization records these instead of aborting, so this is
     * where the reason finally reaches the author — at the exact contract that
     * an expression needs and cannot get.
     */
    readonly contractSynthesisFailures?: ReadonlyMap<string, Error>;
    /**
     * The exact JavaScript type environment a workflow was compiled against, handed out
     * as it is built. Developer tooling needs the same environment the compiler
     * used; recomputing it elsewhere would let the two drift.
     */
    readonly onWorkflowScriptEnvironment?: (
        observation: WorkflowScriptEnvironmentObservation,
    ) => void;
};

export type WorkflowScriptEnvironmentObservation = Readonly<{
    workflowName: string;
    packageName: string;
    request: WorkflowExpressionProgramEnvironmentRequest;
    descriptor: WorkflowScriptTypeEnvironmentDescriptor;
}>;

export function buildWorkflowCatalog(
    discoveredPackages: readonly DiscoveredWorkflowPackage[],
    options: WorkflowCatalogBuildOptions = {},
): BuiltWorkflowCatalog {
    registerEngineExpressionContracts(options.zodContracts);
    const packages = selectPackages(resolveToolSchemaReferencePackages(
        expandInlineWorkflowPackages(discoveredPackages, options),
        options,
    ));
    const packagesByName = new Map(packages.map((entry) => [
        entry.discovered.manifest.name,
        entry,
    ]));
    validatePackageDependencies(packages, packagesByName);
    const dependencyOrder = calculatePackageDependencyOrder(packages, packagesByName);
    dependencyOrder.forEach((packageName, index) => {
        const packageRecord = packagesByName.get(packageName);
        if (packageRecord !== undefined) packageRecord.dependencyOrder = index;
    });

    const contractsById = collectContractOwners(packages);
    const integrationsById = collectIntegrationOwners(packages);
    const workflowsByName = collectWorkflowOwners(packages);
    const workflows = compileCatalogWorkflows(
        packages,
        contractsById,
        workflowsByName,
        {
            ...options,
            contractSynthesisFailures: synthesizeLoweredInlineZodContracts(
                contractsById,
                options,
            ),
        },
    );
    validateAgentBindingConsistency(workflows);
    validateWorkflowIntegrationAliases(
        workflows,
        integrationsById,
        packagesByName,
        options,
    );
    validateChildWorkflowGraph(workflows);
    validateConcurrentForEachSuspension(workflows);
    validateCatalogContractCompatibility(workflows, contractsById);

    const builtPackages = packages
        .map(buildCatalogPackage)
        .sort((left, right) => compareStrings(left.name, right.name));
    const builtContracts = [...contractsById.values()]
        .map(buildCatalogContract)
        .sort((left, right) => compareStrings(left.contractId, right.contractId));
    const builtIntegrations = [...integrationsById.values()]
        .map(buildCatalogIntegration)
        .sort((left, right) => compareStrings(left.id, right.id));
    const sortedWorkflows = workflows
        .sort((left, right) => compareStrings(left.name, right.name));
    const snapshotBody = {
        dependencyOrder,
        packages: builtPackages.map((entry) => ({
            name: entry.name,
            version: entry.version,
            engineRange: entry.engineRange,
            dependencies: entry.dependencies,
            dependencyOrder: entry.dependencyOrder,
            manifestSha256: entry.manifestSha256,
            normalizedInventorySha256: entry.normalizedInventorySha256,
            packageSnapshotSha256: entry.packageSnapshotSha256,
            workflowNames: entry.workflowNames,
            contractIds: entry.contractIds,
            integrationIds: entry.integrationIds,
        })),
        workflows: sortedWorkflows.map((entry) => ({
            name: entry.name,
            entrypoint: entry.entrypoint,
            packageName: entry.packageName,
            packageVersion: entry.packageVersion,
            relativePath: entry.relativePath,
            definitionSha256: entry.definitionSha256,
            definitionDigest: entry.graph.definitionDigest,
            graphDigest: entry.graph.graphDigest,
            agentsDigest: entry.agentsDigest,
            agentBindingsDigest: entry.agentBindingsDigest,
            contractBindings: entry.contractBindings,
            engineContracts: entry.engineContracts.map((contract) => ({
                contractId: contract.contractId,
                schemaDigest: contract.schemaDigest,
                effectiveSchemaId: contract.effectiveSchemaId,
            })),
            childWorkflowBindings: entry.childWorkflowBindings,
        })),
        contracts: builtContracts.map((entry) => ({
            contractId: entry.contractId,
            packageName: entry.packageName,
            packageVersion: entry.packageVersion,
            relativePath: entry.relativePath,
            schemaSha256: entry.schemaSha256,
            schemaDigest: entry.schemaDigest,
            effectiveSchemaId: entry.effectiveSchemaId,
        })),
        integrations: builtIntegrations.map((entry) => ({
            id: entry.id,
            packageName: entry.packageName,
            packageVersion: entry.packageVersion,
            relativePath: entry.relativePath,
            yamlSha256: entry.yamlSha256,
            metadataDigest: entry.metadataDigest,
        })),
    };

    return {
        catalogSnapshotHash: stableSha256(snapshotBody),
        dependencyOrder,
        packages: builtPackages,
        workflows: sortedWorkflows,
        contracts: builtContracts,
        integrations: builtIntegrations,
    };
}

function validateCatalogContractCompatibility(
    workflows: readonly BuiltWorkflowCatalogWorkflow[],
    contractsById: ReadonlyMap<string, ContractOwner>,
): void {
    const engineContracts = new Map(
        [...WORKFLOW_ENGINE_CONTRACT_SCHEMAS].map(([contractId, schema]) => [
            contractId,
            schema.jsonSchema,
        ] as const),
    );
    try {
        validateWorkflowCatalogContractCompatibility({
            contracts: new Map([
                ...[...contractsById].map(([contractId, owner]) => [
                    contractId,
                    owner.contract.schema,
                ] as const),
                ...engineContracts,
            ]),
            contractPackages: new Map([...contractsById].map(([contractId, owner]) => [
                contractId,
                owner.packageRecord.discovered.manifest.name,
            ])),
            packageDependencies: new Map([...new Set(
                [...contractsById.values()].map((owner) => owner.packageRecord),
            )].map((packageRecord) => [
                packageRecord.discovered.manifest.name,
                packageRecord.dependencyNames,
            ])),
            workflows,
        });
    } catch (error) {
        if (error instanceof WorkflowContractSchemaError) {
            throw new WorkflowCatalogBuildError(
                'invalid_contract_schema',
                error.message,
                error,
            );
        }
        if (!(error instanceof WorkflowContractCompatibilityError)) throw error;
        throw new WorkflowCatalogBuildError(
            'workflow_contract_incompatible',
            error.message,
            error,
        );
    }
}

export const buildWorkflowCatalogSnapshot = buildWorkflowCatalog;

/**
 * Package materialization synthesizes Zod for every contract it can see, but it
 * runs before inline workflow bodies are lowered, so the contracts those bodies
 * declare are not visible to it. Give them the same synthesized backing here,
 * under the same digest-keyed identity, so a lowered child is exactly as
 * expression-visible as a file-level workflow.
 */
function synthesizeLoweredInlineZodContracts(
    contractsById: ReadonlyMap<string, ContractOwner>,
    options: WorkflowCatalogBuildOptions,
): ReadonlyMap<string, Error> {
    const failures = new Map<string, Error>(options.contractSynthesisFailures ?? []);
    const registry = options.zodContracts;
    if (registry === undefined) return failures;
    for (const [contractId, owner] of contractsById) {
        if (owner.contract.sourceKind !== 'inline') continue;
        const identity = createWorkflowContractSchemaIdentity(
            contractId,
            stableSha256(owner.contract.schema),
        );
        if (registry.get(identity) !== undefined) continue;
        const outcome = trySynthesizeZodFromJsonSchema(contractId, owner.contract.schema);
        if (!outcome.ok) {
            failures.set(contractId, outcome.error);
            continue;
        }
        // A failure recorded during package materialization can be stale: a
        // contract that only carried an unresolved Tool schema reference then
        // synthesises cleanly now that the reference names a real contract.
        failures.delete(contractId);
        registry.register(identity, outcome.schema);
    }
    return failures;
}

/**
 * Turns every `sprout://tools/<id>/<slot>` reference an inline schema carries
 * into what it stands for: a `$ref` to the Tool descriptor's own contract, or —
 * for a reference that addresses a part — that part, materialized in place.
 *
 * This runs after inline bodies are lowered, so a body's own inline schemas are
 * covered too, and before contracts are collected, so nothing downstream ever
 * sees the address form. Resolution goes through exactly the descriptor lookup
 * a `tool:` step uses, which is what makes the Tool's availability rule — its
 * workflow surface and the compile unit's package dependency closure — apply
 * unchanged to a schema reference.
 */
function resolveToolSchemaReferencePackages(
    packages: readonly DiscoveredWorkflowPackage[],
    options: WorkflowCatalogBuildOptions,
): DiscoveredWorkflowPackage[] {
    const schemasByContractId = new Map<string, Readonly<Record<string, unknown>>>();
    for (const discovered of packages) {
        for (const contract of discovered.contracts) {
            schemasByContractId.set(contract.contractId, contract.schema);
        }
    }
    for (const [contractId, schema] of WORKFLOW_ENGINE_CONTRACT_SCHEMAS) {
        if (schemasByContractId.has(contractId)) continue;
        schemasByContractId.set(contractId, schema.jsonSchema);
    }
    return packages.map((discovered) => {
        const packageName = discovered.manifest.name;
        const resolvedSchemas = new Map<string, Readonly<Record<string, unknown>>>();
        const workflows = discovered.workflows.map((workflow) => {
            const inlineContracts = workflow.inlineContracts.map((contract) => {
                if (collectWorkflowToolSchemaReferences(contract.schema).length === 0) {
                    return contract;
                }
                const schema = resolveToolSchemaReferences({
                    contract,
                    packageName,
                    workflowName: workflow.name,
                    options,
                    schemasByContractId,
                });
                resolvedSchemas.set(contract.contractId, schema);
                return {
                    ...contract,
                    schema,
                    schemaYaml: stableJson(schema),
                    schemaSha256: stableSha256(schema).slice('sha256:'.length),
                };
            });
            const changed = inlineContracts.some((contract, index) =>
                contract !== workflow.inlineContracts[index]
            );
            if (!changed) return workflow;
            return {
                ...workflow,
                inlineContracts,
                definitionSha256: stableSha256({
                    definition: workflow.definition,
                    inlineContracts: inlineContracts.map((contract) => ({
                        contractId: contract.contractId,
                        usage: contract.usage,
                        stepId: contract.stepId,
                        schema: contract.schema,
                    })),
                    agentsDigest: workflow.agentsDigest,
                }).slice('sha256:'.length),
            };
        });
        if (resolvedSchemas.size === 0) return discovered;
        return {
            ...discovered,
            workflows,
            contracts: discovered.contracts.map((contract) => {
                const schema = resolvedSchemas.get(contract.contractId);
                if (schema === undefined) return contract;
                return {
                    ...contract,
                    schema,
                    schemaYaml: stableJson(schema),
                    schemaSha256: stableSha256(schema).slice('sha256:'.length),
                };
            }),
        };
    });
}

function resolveToolSchemaReferences(input: Readonly<{
    contract: DiscoveredContractSchema;
    packageName: string;
    workflowName: string;
    options: WorkflowCatalogBuildOptions;
    schemasByContractId: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
}>): Readonly<Record<string, unknown>> {
    try {
        return resolveWorkflowToolSchemaReferences(input.contract.schema, (reference) => {
            const descriptor = resolveWorkflowEngineToolCompilationDescriptor(
                reference.toolId,
                input.workflowName,
            ) ?? input.options.resolveToolDescriptor?.({
                toolId: reference.toolId,
                stepId: input.contract.stepId ?? input.contract.usage ?? 'schema',
                workflowName: input.workflowName,
                packageName: input.packageName,
            });
            if (descriptor === undefined) {
                throw new WorkflowCatalogBuildError(
                    'workflow_compilation_failed',
                    `Workflow "${input.workflowName}" references "${reference.source}" from `
                    + `${inlineContractLocation(input.contract)}, which requires an available `
                    + `workflow Tool "${reference.toolId}".`,
                );
            }
            const contractId = reference.slot === 'input'
                ? descriptor.input.contractId
                : descriptor.output.contractId;
            const jsonSchema = input.schemasByContractId.get(contractId);
            if (jsonSchema === undefined) {
                throw new WorkflowCatalogBuildError(
                    'missing_contract',
                    `Workflow "${input.workflowName}" references "${reference.source}", whose `
                    + `contract "${contractId}" is unavailable.`,
                );
            }
            return {contractId, jsonSchema};
        });
    } catch (error) {
        if (error instanceof WorkflowCatalogBuildError) throw error;
        if (!(error instanceof WorkflowToolSchemaReferenceError)) throw error;
        throw new WorkflowCatalogBuildError(
            'workflow_compilation_failed',
            `Workflow "${input.workflowName}" ${inlineContractLocation(input.contract)}: `
            + error.message,
            error,
        );
    }
}

function inlineContractLocation(contract: DiscoveredContractSchema): string {
    if (contract.usage === 'workflow_input') return 'inputSchema';
    if (contract.usage === 'workflow_output') return 'outputSchema';
    return `step "${contract.stepId ?? 'unknown'}" outputSchema`;
}

const INLINE_WORKFLOW_RESERVED_FIELDS = new Set([
    'dslVersion',
    'name',
    'entrypoint',
    'agents',
    'integrations',
    'assistantGuide',
]);

function expandInlineWorkflowPackages(
    discoveredPackages: readonly DiscoveredWorkflowPackage[],
    options: WorkflowCatalogBuildOptions,
): DiscoveredWorkflowPackage[] {
    return discoveredPackages.map((discovered) => {
        const packageName = discovered.manifest.name;
        const workflows: DiscoveredWorkflowDefinition[] = [];
        const generatedContracts: DiscoveredContractSchema[] = [];
        for (const workflow of discovered.workflows) {
            const generated: DiscoveredWorkflowDefinition[] = [];
            const definition = lowerInlineWorkflowReferences({
                rootWorkflowName: workflow.name,
                ownerWorkflow: workflow,
                definition: workflow.definition,
                path: [],
                generated,
                resolveLoopCalleeToolContracts: (toolId, stepId) =>
                    loopCalleeToolContracts({
                        toolId,
                        stepId,
                        packageName,
                        workflowName: workflow.name,
                        options,
                    }),
            });
            workflows.push({
                ...workflow,
                definition,
                definitionSha256: stableSha256({
                    definition,
                    inlineContracts: workflow.inlineContracts.map((contract) => ({
                        contractId: contract.contractId,
                        usage: contract.usage,
                        stepId: contract.stepId,
                        schema: contract.schema,
                    })),
                    agentsDigest: workflow.agentsDigest,
                }).slice('sha256:'.length),
            });
            workflows.push(...generated);
            for (const child of generated) generatedContracts.push(...child.inlineContracts);
        }
        if (generatedContracts.length === 0) return {...discovered, workflows};
        return {
            ...discovered,
            workflows,
            contracts: [...discovered.contracts, ...generatedContracts].sort((left, right) =>
                compareStrings(left.contractId, right.contractId)
                || compareStrings(left.relativePath, right.relativePath)
            ),
        };
    });
}

type InlineWorkflowLoweringContext = {
    rootWorkflowName: string;
    ownerWorkflow: DiscoveredWorkflowDefinition;
    path: readonly string[];
    generated: DiscoveredWorkflowDefinition[];
    resolveLoopCalleeToolContracts: (
        toolId: string,
        stepId: string,
    ) => WorkflowLoopCalleeContracts;
};

function lowerInlineWorkflowReferences(input: InlineWorkflowLoweringContext & {
    definition: Readonly<Record<string, unknown>>;
}): Readonly<Record<string, unknown>> {
    if (!isRecord(input.definition.steps)) return input.definition;
    const steps = Object.fromEntries(Object.entries(input.definition.steps).map(([stepId, rawStep]) => {
        if (!isRecord(rawStep)) return [stepId, rawStep] as const;
        return [stepId, lowerInlineWorkflowStep({
            ...input,
            step: rawStep,
            path: [...input.path, stepId],
        })] as const;
    }));
    return {...input.definition, steps};
}

function lowerInlineWorkflowStep(input: InlineWorkflowLoweringContext & {
    step: Readonly<Record<string, unknown>>;
}): Readonly<Record<string, unknown>> {
    let step: Readonly<Record<string, unknown>> = lowerDialogStep(input, input.step);
    if (isRecord(step.workflow)) {
        step = {
            ...step,
            workflow: materializeInlineWorkflow({...input, inline: step.workflow}),
        };
    }
    for (const field of ['forEach', 'repeat'] as const) {
        const authored = step[field];
        if (!isRecord(authored)) continue;
        const callee = workflowLoopCallee(authored);
        const config = lowerLoopCalleeConfig(input, field, authored);
        if (!isRecord(config.workflow)) continue;
        const dialog = field === 'repeat' && config.synthesizedBy === 'dialog';
        const loopCallee = dialog ? 'agent' : callee?.kind;
        step = {
            ...step,
            [field]: {
                ...config,
                workflow: materializeInlineWorkflow({
                    ...input,
                    inline: config.workflow,
                    path: [...input.path, dialog ? 'dialog' : field],
                    ...(loopCallee === undefined ? {} : {loopCallee}),
                }),
            },
        };
    }
    const branch = step.branch;
    if (!isRecord(branch)) return step;
    const cases = Array.isArray(branch.cases)
        ? branch.cases.map((candidate: unknown, index) => {
            if (!isRecord(candidate) || !isRecord(candidate.target)) return candidate;
            return {
                ...candidate,
                target: lowerInlineWorkflowTarget({
                    ...input,
                    target: candidate.target,
                    path: [...input.path, 'branch', `case-${index}`],
                }),
            };
        })
        : branch.cases;
    const fallback = isRecord(branch.default)
        ? lowerInlineWorkflowTarget({
            ...input,
            target: branch.default,
            path: [...input.path, 'branch', 'default'],
        })
        : branch.default;
    return {
        ...step,
        branch: {
            ...branch,
            cases,
            ...(fallback === undefined ? {} : {default: fallback}),
        },
    };
}

/**
 * Rewrites an authored `dialog` step into the `repeat` it stands for. The
 * `synthesizedBy` marker is what lets that loop exceed the authored repeat cap,
 * so an authored document may not declare it itself.
 */
function lowerDialogStep(
    input: InlineWorkflowLoweringContext,
    step: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
    const location = `${input.rootWorkflowName}:${input.path.join('.')}`;
    if (isRecord(step.repeat) && Object.prototype.hasOwnProperty.call(step.repeat, 'synthesizedBy')) {
        throw new WorkflowCatalogBuildError(
            'workflow_compilation_failed',
            `repeat step at "${location}" must not declare the reserved field "synthesizedBy".`,
        );
    }
    if (!Object.prototype.hasOwnProperty.call(step, 'dialog')) return step;
    try {
        return lowerWorkflowDialogStep(location, step);
    } catch (error) {
        if (!(error instanceof WorkflowDialogError)) throw error;
        throw new WorkflowCatalogBuildError('workflow_compilation_failed', error.message, error);
    }
}

/**
 * Turns `forEach`/`repeat` over one Tool or agent into the ordinary inline-body
 * form. Everything after this point — persistence, tracing, cycle and
 * suspension checks, contract typing — sees a plain deterministic child, so the
 * sugar costs the rest of the pipeline nothing.
 */
function lowerLoopCalleeConfig(
    input: InlineWorkflowLoweringContext,
    field: 'forEach' | 'repeat',
    config: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
    const callee = workflowLoopCallee(config);
    if (callee === null) return config;
    const stepId = input.path[input.path.length - 1] ?? field;
    const location = `${input.rootWorkflowName}:${[...input.path, field].join('.')}`;
    try {
        return lowerWorkflowLoopCallee({
            field,
            location,
            config,
            toolContracts: callee.kind === 'tool'
                ? input.resolveLoopCalleeToolContracts(callee.name, stepId)
                : null,
            agentDefaultOutputSchema: input.ownerWorkflow.agents
                .find((agent) => agent.name === callee.name)?.defaults?.outputSchema,
        });
    } catch (error) {
        if (!(error instanceof WorkflowLoopCalleeError)) throw error;
        throw new WorkflowCatalogBuildError(
            'workflow_compilation_failed',
            error.message,
            error,
        );
    }
}

function loopCalleeToolContracts(input: {
    toolId: string;
    stepId: string;
    packageName: string;
    workflowName: string;
    options: WorkflowCatalogBuildOptions;
}): WorkflowLoopCalleeContracts {
    const descriptor = resolveWorkflowEngineToolCompilationDescriptor(
        input.toolId,
        input.workflowName,
    ) ?? input.options.resolveToolDescriptor?.({
        toolId: input.toolId,
        stepId: input.stepId,
        workflowName: input.workflowName,
        packageName: input.packageName,
    });
    if (descriptor === undefined) {
        throw new WorkflowCatalogBuildError(
            'workflow_compilation_failed',
            `Workflow "${input.workflowName}" step "${input.stepId}" loops over Tool `
            + `"${input.toolId}", which has no available descriptor.`,
        );
    }
    return {
        inputSchema: descriptor.input.contractId,
        outputSchema: descriptor.output.contractId,
    };
}

function lowerInlineWorkflowTarget(input: InlineWorkflowLoweringContext & {
    target: Readonly<Record<string, unknown>>;
}): Readonly<Record<string, unknown>> {
    if (!isRecord(input.target.workflow)) return input.target;
    return {
        ...input.target,
        workflow: materializeInlineWorkflow({...input, inline: input.target.workflow}),
    };
}

function materializeInlineWorkflow(input: InlineWorkflowLoweringContext & {
    inline: Readonly<Record<string, unknown>>;
    loopCallee?: 'tool' | 'agent';
}): string {
    for (const field of INLINE_WORKFLOW_RESERVED_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(input.inline, field)) continue;
        throw new WorkflowCatalogBuildError(
            'workflow_compilation_failed',
            `Inline workflow at "${input.rootWorkflowName}:${input.path.join('.')}" `
            + `must not declare reserved field "${field}".`,
        );
    }
    for (const field of ['inputSchema', 'outputSchema'] as const) {
        const declared = input.inline[field];
        if (typeof declared === 'string' || isRecord(declared)) continue;
        throw new WorkflowCatalogBuildError(
            'workflow_compilation_failed',
            `Inline workflow at "${input.rootWorkflowName}:${input.path.join('.')}" `
            + `must declare ${field} as a registered contract id or an inline JSON Schema.`,
        );
    }
    const name = inlineWorkflowName(input.rootWorkflowName, input.path, input.inline);
    const loweredBody = lowerInlineWorkflowReferences({
        ...input,
        definition: input.inline,
    });
    const definition = {
        ...loweredBody,
        dslVersion: 3,
        name,
        entrypoint: false,
        description: typeof loweredBody.description === 'string'
            ? loweredBody.description
            : `Inline workflow for ${input.rootWorkflowName}:${input.path.join('.')}.`,
        agents: input.ownerWorkflow.definition.agents,
        integrations: input.ownerWorkflow.definition.integrations,
    };
    const materialized = materializeWorkflowSchemaReferences(
        definition,
        {localAgents: input.ownerWorkflow.agents},
    );
    const normalizedDefinition = {
        ...materialized.document,
        agents: input.ownerWorkflow.definition.agents,
        integrations: input.ownerWorkflow.definition.integrations,
    };
    const relativePath = `${input.ownerWorkflow.relativePath}#inline/${input.path.join('/')}`;
    const inlineContracts = materialized.inlineContracts.map((contract) =>
        inlineWorkflowContractSchema(input.ownerWorkflow, relativePath, name, contract)
    );
    input.generated.push({
        name,
        relativePath,
        sourcePath: input.ownerWorkflow.sourcePath,
        realPath: input.ownerWorkflow.realPath,
        yaml: stableJson(normalizedDefinition),
        yamlSha256: stableSha256(normalizedDefinition).slice('sha256:'.length),
        definitionSha256: stableSha256({
            definition: normalizedDefinition,
            inlineContracts: inlineContracts.map((contract) => ({
                contractId: contract.contractId,
                usage: contract.usage,
                stepId: contract.stepId,
                schema: contract.schema,
            })),
            agentsDigest: input.ownerWorkflow.agentsDigest,
        }).slice('sha256:'.length),
        definition: normalizedDefinition,
        inlineContracts,
        agents: input.ownerWorkflow.agents,
        agentsDigest: input.ownerWorkflow.agentsDigest,
        internal: {
            parentWorkflowName: input.rootWorkflowName,
            ownerStepPath: input.path.join('.'),
            ...(input.loopCallee === undefined ? {} : {loopCallee: input.loopCallee}),
        },
    });
    return name;
}

/**
 * An inline workflow body may declare its own inline JSON Schemas. They are
 * lowered exactly like the ones a file-level workflow declares — same
 * `sprout://inline-contracts/<hash>` namespace, same synthesized Zod backing —
 * but they are owned by the generated child, whose name nothing outside this
 * file can reach. That is what keeps the scope rule honest while letting a
 * throwaway grouping body skip minting a public contract id.
 */
function inlineWorkflowContractSchema(
    ownerWorkflow: DiscoveredWorkflowDefinition,
    relativePath: string,
    workflowName: string,
    contract: MaterializedWorkflowInlineContract,
): DiscoveredContractSchema {
    const fragment = contract.usage === 'workflow_input'
        ? 'inputSchema'
        : contract.usage === 'workflow_output'
            ? 'outputSchema'
            : `steps/${contract.stepId ?? 'unknown'}/outputSchema`;
    return {
        contractId: contract.contractId,
        relativePath: `${relativePath}#${fragment}`,
        sourcePath: ownerWorkflow.sourcePath,
        realPath: ownerWorkflow.realPath,
        schema: contract.schema,
        schemaYaml: stableJson(contract.schema),
        schemaSha256: stableSha256(contract.schema).slice('sha256:'.length),
        sourceKind: 'inline',
        workflowName,
        usage: contract.usage,
        stepId: contract.stepId,
    };
}

function inlineWorkflowName(
    rootWorkflowName: string,
    path: readonly string[],
    definition: Readonly<Record<string, unknown>>,
): string {
    const readablePath = path.join('-').toLowerCase()
        .replace(/[^a-z0-9._/-]+/gu, '-')
        .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gu, '') || 'workflow';
    const readable = `${rootWorkflowName}/inline/${readablePath}`;
    if (readable.length <= 256) return readable;
    const suffix = stableSha256({path, definition}).slice('sha256:'.length, 12);
    const tail = `/inline/${readablePath.slice(-96)}-${suffix}`;
    const prefix = rootWorkflowName.slice(0, Math.max(1, 256 - tail.length))
        .replace(/[^a-z0-9]$/u, 'x');
    return `${prefix}${tail}`;
}

function selectPackages(
    discoveredPackages: readonly DiscoveredWorkflowPackage[],
): PackageRecord[] {
    const selectedByName = new Map<string, PackageRecord>();
    const selectedIdentities = new Set<string>();
    const packages: PackageRecord[] = [];

    for (const discovered of discoveredPackages) {
        const {name, version, dependencies} = discovered.manifest;
        const identity = `${name}@${version}`;
        if (selectedIdentities.has(identity)) {
            throw new WorkflowCatalogBuildError(
                'duplicate_package',
                `Workflow package "${identity}" is selected more than once.`,
            );
        }
        const existing = selectedByName.get(name);
        if (existing !== undefined) {
            throw new WorkflowCatalogBuildError(
                'multiple_package_versions',
                `Workflow package "${name}" has multiple selected versions: `
                + `${existing.discovered.manifest.version}, ${version}.`,
            );
        }
        const record: PackageRecord = {
            discovered,
            dependencyNames: [...dependencies].sort(compareStrings),
            dependencyOrder: -1,
        };
        selectedIdentities.add(identity);
        selectedByName.set(name, record);
        packages.push(record);
    }

    return packages.sort((left, right) => compareStrings(
        left.discovered.manifest.name,
        right.discovered.manifest.name,
    ));
}

function validatePackageDependencies(
    packages: readonly PackageRecord[],
    packagesByName: ReadonlyMap<string, PackageRecord>,
): void {
    for (const packageRecord of packages) {
        const packageName = packageRecord.discovered.manifest.name;
        for (const dependencyName of packageRecord.dependencyNames) {
            if (!packagesByName.has(dependencyName)) {
                throw new WorkflowCatalogBuildError(
                    'missing_package_dependency',
                    `Workflow package "${packageName}" depends on missing package `
                    + `"${dependencyName}".`,
                );
            }
        }
    }
}

function calculatePackageDependencyOrder(
    packages: readonly PackageRecord[],
    packagesByName: ReadonlyMap<string, PackageRecord>,
): string[] {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const stack: string[] = [];
    const ordered: string[] = [];

    const visit = (packageName: string): void => {
        if (visited.has(packageName)) return;
        if (visiting.has(packageName)) {
            const cycleStart = stack.indexOf(packageName);
            const cycle = [...stack.slice(cycleStart), packageName];
            throw new WorkflowCatalogBuildError(
                'package_dependency_cycle',
                `Workflow package dependency graph contains a cycle: ${cycle.join(' -> ')}.`,
            );
        }
        const packageRecord = packagesByName.get(packageName);
        if (packageRecord === undefined) {
            throw new WorkflowCatalogBuildError(
                'missing_package_dependency',
                `Workflow package dependency is missing: "${packageName}".`,
            );
        }
        visiting.add(packageName);
        stack.push(packageName);
        for (const dependencyName of packageRecord.dependencyNames) visit(dependencyName);
        stack.pop();
        visiting.delete(packageName);
        visited.add(packageName);
        ordered.push(packageName);
    };

    for (const packageRecord of packages) {
        visit(packageRecord.discovered.manifest.name);
    }
    return ordered;
}

function collectContractOwners(
    packages: readonly PackageRecord[],
): Map<string, ContractOwner> {
    const contracts = new Map<string, ContractOwner>();
    const reservedEngineContractIds = new Set(WORKFLOW_ENGINE_RESERVED_CONTRACT_IDS);
    for (const packageRecord of packages) {
        const packageName = packageRecord.discovered.manifest.name;
        for (const contract of packageRecord.discovered.contracts) {
            if (
                reservedEngineContractIds.has(contract.contractId)
                || contract.contractId.startsWith(WORKFLOW_TOOL_SCHEMA_REF_PREFIX)
            ) {
                throw new WorkflowCatalogBuildError(
                    'duplicate_contract',
                    `Package "${packageName}" cannot shadow engine-owned contract `
                    + `"${contract.contractId}".`,
                );
            }
            const existing = contracts.get(contract.contractId);
            if (existing !== undefined) {
                throw new WorkflowCatalogBuildError(
                    'duplicate_contract',
                    `Contract "${contract.contractId}" is declared by both `
                    + `"${existing.packageRecord.discovered.manifest.name}" and `
                    + `"${packageName}".`,
                );
            }
            contracts.set(contract.contractId, {packageRecord, contract});
        }
    }
    return contracts;
}

function collectIntegrationOwners(
    packages: readonly PackageRecord[],
): Map<string, IntegrationOwner> {
    const integrations = new Map<string, IntegrationOwner>();
    for (const packageRecord of packages) {
        const packageName = packageRecord.discovered.manifest.name;
        for (const integration of packageRecord.discovered.integrations) {
            const parsedMetadata = IntegrationProviderMetadataSchema.safeParse(
                integration.metadata,
            );
            if (
                !parsedMetadata.success
                || parsedMetadata.data.id !== integration.id
                || stableSha256(parsedMetadata.data) !== integration.metadataDigest
            ) {
                throw new WorkflowCatalogBuildError(
                    'invalid_integration',
                    `Integration "${integration.id}" in package "${packageName}" changed `
                    + 'or became invalid after discovery.',
                    parsedMetadata.success ? undefined : parsedMetadata.error,
                );
            }
            const existing = integrations.get(integration.id);
            if (existing !== undefined) {
                throw new WorkflowCatalogBuildError(
                    'duplicate_integration',
                    `Integration "${integration.id}" is declared by both `
                    + `"${existing.packageRecord.discovered.manifest.name}" and `
                    + `"${packageName}".`,
                );
            }
            integrations.set(integration.id, {packageRecord, integration});
        }
    }
    return integrations;
}

function collectWorkflowOwners(
    packages: readonly PackageRecord[],
): Map<string, WorkflowOwner> {
    const workflows = new Map<string, WorkflowOwner>();
    for (const packageRecord of packages) {
        const packageName = packageRecord.discovered.manifest.name;
        for (const workflow of packageRecord.discovered.workflows) {
            const existing = workflows.get(workflow.name);
            if (existing !== undefined) {
                throw new WorkflowCatalogBuildError(
                    'duplicate_workflow',
                    `Workflow "${workflow.name}" is declared by both `
                    + `"${existing.packageRecord.discovered.manifest.name}" and `
                    + `"${packageName}".`,
                );
            }
            workflows.set(workflow.name, {packageRecord, workflow});
        }
    }
    return workflows;
}

function compileCatalogWorkflows(
    packages: readonly PackageRecord[],
    contractsById: ReadonlyMap<string, ContractOwner>,
    workflowsByName: ReadonlyMap<string, WorkflowOwner>,
    options: WorkflowCatalogBuildOptions,
): BuiltWorkflowCatalogWorkflow[] {
    const workflows: BuiltWorkflowCatalogWorkflow[] = [];
    const globalAgentConfigs = new Map<string, WorkflowCatalogAgentConfig | null>();
    for (const packageRecord of packages) {
        const packageWorkflows = [...packageRecord.discovered.workflows]
            .sort((left, right) => compareStrings(left.name, right.name));
        for (const workflow of packageWorkflows) {
            const graph = compileWorkflow(
                packageRecord,
                workflow,
                contractsById,
                workflowsByName,
                options,
                globalAgentConfigs,
            );
            const packageName = packageRecord.discovered.manifest.name;
            if (graph.name !== workflow.name) {
                throw new WorkflowCatalogBuildError(
                    'workflow_name_mismatch',
                    `Discovered workflow "${workflow.name}" in package "${packageName}" `
                    + `compiled as "${graph.name}".`,
                );
            }
            assertAgentOutputSchemasAreExhaustivelyRequired(graph, contractsById);
            const contractBindings = resolveWorkflowContractBindings(
                packageRecord,
                graph,
                contractsById,
            );
            const engineContractIds = new Set(
                contractBindings
                    .filter(({ownerPackageName}) => ownerPackageName === null)
                    .map(({contractId}) => contractId),
            );
            for (const node of graph.nodes) {
                if (node.toolDescriptor === undefined) continue;
                if (node.toolDescriptor.packageRuntimeBinding !== null) continue;
                engineContractIds.add(node.toolDescriptor.input.contractId);
                engineContractIds.add(node.toolDescriptor.output.contractId);
            }
            for (const contractId of referencedEngineContractIds(
                contractBindings.map(({contractId}) => contractId),
                contractsById,
            )) {
                engineContractIds.add(contractId);
            }
            const engineContracts = [...engineContractIds]
                .sort(compareStrings).map((contractId) => {
                    const artifact = workflowEngineContractArtifact(contractId);
                    if (artifact === null) {
                        throw new WorkflowCatalogBuildError(
                            'missing_contract',
                            `Workflow "${graph.name}" references unavailable engine contract `
                            + `"${contractId}".`,
                        );
                    }
                    return artifact;
                });
            const childWorkflowBindings = resolveChildWorkflowBindings(
                packageRecord,
                graph,
                workflowsByName,
            );
            const agentResolution = resolveWorkflowAgents(
                workflow,
                graph,
                options,
                globalAgentConfigs,
            );
            workflows.push({
                name: graph.name,
                entrypoint: isCompiledWorkflowEntrypoint(graph),
                packageName,
                packageVersion: packageRecord.discovered.manifest.version,
                relativePath: workflow.relativePath,
                yamlSha256: workflow.yamlSha256,
                definitionSha256: workflow.definitionSha256,
                graph,
                agents: agentResolution.agents,
                agentsDigest: stableSha256(agentResolution.agents),
                agentBindings: agentResolution.bindings,
                agentBindingsDigest: stableSha256(agentResolution.bindings),
                contractBindings,
                engineContracts,
                childWorkflowBindings,
                loopCalleeKind: workflow.internal?.loopCallee ?? null,
            });
        }
    }
    return workflows;
}

function resolveWorkflowAgents(
    workflow: DiscoveredWorkflowDefinition,
    graph: CompiledWorkflowGraph,
    options: WorkflowCatalogBuildOptions,
    globalAgentConfigs: Map<string, WorkflowCatalogAgentConfig | null>,
): {
    agents: WorkflowCatalogAgentConfig[];
    bindings: WorkflowAgentLlmBinding[];
} {
    const agentNodes = graph.nodes.filter((node) => 'agent' in node.definition);
    const workflowAgents = new Map(workflow.agents.map((agent) => [agent.name, agent]));
    const selectedAgents = new Map<string, WorkflowCatalogAgentConfig>(
        workflow.agents.map((agent) => [agent.name, agent.config]),
    );
    for (const agent of workflow.agents) {
        if (agent.configDigest !== stableSha256(agent.config)) {
            throw new WorkflowCatalogBuildError(
                'agent_llm_unresolvable',
                `Workflow "${graph.name}" local agent "${agent.name}" changed after discovery.`,
            );
        }
    }
    const bindings = agentNodes.map((node) => {
        if (!('agent' in node.definition)) {
            throw new WorkflowCatalogBuildError(
                'agent_llm_unresolvable',
                `Workflow "${graph.name}" step "${node.id}" is not an agent step.`,
            );
        }
        const localAgent = workflowAgents.get(node.definition.agent);
        const agentConfig = localAgent?.config ?? resolveGlobalAgentConfig(
            graph.name,
            node.definition.agent,
            options,
            globalAgentConfigs,
        );
        if (agentConfig === undefined) {
            throw new WorkflowCatalogBuildError(
                'agent_not_found',
                `Workflow "${graph.name}" references unknown agent `
                + `"${node.definition.agent}" at step "${node.id}".`,
            );
        }
        if (node.definition.mounts !== undefined) {
            if (agentConfig.runtime.mode !== 'agent') {
                throw new WorkflowCatalogBuildError(
                    'agent_runtime_mounts_invalid',
                    `Workflow "${graph.name}" step "${node.id}" declares dynamic mounts for `
                    + `direct agent "${agentConfig.name}".`,
                );
            }

        }
        selectedAgents.set(agentConfig.name, agentConfig);
        try {
            return resolveWorkflowAgentLlmBinding({
                stepId: node.id,
                agentName: node.definition.agent,
                stepSelection: node.definition.llm,
                catalogSelection: localAgent?.llmSelection,
                agentConfig,
            });
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new WorkflowCatalogBuildError(
                'agent_llm_unresolvable',
                `Workflow "${graph.name}" step "${node.id}" has no valid immutable LLM `
                + `selection: ${detail}`,
                error instanceof WorkflowAgentLlmResolutionError ? error : undefined,
            );
        }
    });
    try {
        assertWorkflowForkAgentParity({
            workflowName: graph.name,
            steps: agentNodes.map((node) => ({
                stepId: node.id,
                runtimeMode: 'agent' in node.definition
                    ? (selectedAgents.get(node.definition.agent)?.runtime.mode ?? '')
                    : '',
                session: 'agent' in node.definition ? node.definition.session : undefined,
            })),
            bindings,
        });
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new WorkflowCatalogBuildError(
            'agent_session_fork_mismatch',
            detail,
            error instanceof WorkflowAgentLlmResolutionError ? error : undefined,
        );
    }
    return {
        agents: [...selectedAgents.values()].sort((left, right) =>
            compareStrings(left.name, right.name)
        ),
        bindings,
    };
}

function resolveGlobalAgentConfig(
    workflowName: string,
    agentName: string,
    options: WorkflowCatalogBuildOptions,
    cache: Map<string, WorkflowCatalogAgentConfig | null>,
): WorkflowCatalogAgentConfig | undefined {
    const cached = cache.get(agentName);
    if (cached !== undefined) return cached ?? undefined;
    const resolveAgentConfig = options.resolveAgentConfig;
    if (resolveAgentConfig === undefined) {
        throw new WorkflowCatalogBuildError(
            'agent_config_resolver_unavailable',
            `Workflow "${workflowName}" contains agent steps, but catalog build has no immutable `
            + 'agent configuration resolver.',
        );
    }
    const resolved = resolveAgentConfig(agentName);
    if (resolved === undefined) {
        cache.set(agentName, null);
        return undefined;
    }
    try {
        const parsed = WorkflowCatalogAgentConfigSchema.parse(resolved);
        cache.set(agentName, parsed);
        return parsed;
    } catch (error) {
        throw new WorkflowCatalogBuildError(
            'agent_llm_unresolvable',
            `Workflow "${workflowName}" global agent "${agentName}" has an invalid immutable `
            + 'configuration.',
            error,
        );
    }
}

function validateAgentBindingConsistency(
    workflows: readonly BuiltWorkflowCatalogWorkflow[],
): void {
    const configDigests = new Map<string, string>();
    for (const workflow of workflows) {
        if (workflow.agentsDigest !== stableSha256(workflow.agents)) {
            throw new WorkflowCatalogBuildError(
                'agent_llm_unresolvable',
                `Workflow "${workflow.name}" immutable agent digest is invalid.`,
            );
        }
        const agentsByName = new Map(workflow.agents.map((agent) => [agent.name, agent]));
        for (const binding of workflow.agentBindings) {
            const agent = agentsByName.get(binding.agentName);
            if (
                agent === undefined
                || binding.agentConfigDigest !== stableSha256(agent)
            ) {
                throw new WorkflowCatalogBuildError(
                    'agent_llm_unresolvable',
                    `Workflow "${workflow.name}" binding for agent "${binding.agentName}" `
                    + 'does not match its scoped immutable configuration.',
                );
            }
            const scopedAgentName = `${workflow.name}\u0000${binding.agentName}`;
            const existing = configDigests.get(scopedAgentName);
            if (existing !== undefined && existing !== binding.agentConfigDigest) {
                throw new WorkflowCatalogBuildError(
                    'agent_llm_unresolvable',
                    `Agent "${binding.agentName}" changed while workflow `
                    + `"${workflow.name}" was built.`,
                );
            }
            configDigests.set(scopedAgentName, binding.agentConfigDigest);
        }
    }
}

function compileWorkflow(
    packageRecord: PackageRecord,
    workflow: DiscoveredWorkflowDefinition,
    contractsById: ReadonlyMap<string, ContractOwner>,
    workflowsByName: ReadonlyMap<string, WorkflowOwner>,
    options: WorkflowCatalogBuildOptions,
    globalAgentConfigs: Map<string, WorkflowCatalogAgentConfig | null>,
): CompiledWorkflowGraph {
    try {
        const packageName = packageRecord.discovered.manifest.name;
        const admissionWorkflowName = workflow.internal?.parentWorkflowName
            ?? workflow.name;
        const zodContracts = options.zodContracts;
        const {parsedWorkflow, actionApprovalModes} = parseCatalogWorkflowDefinition(
            workflow.definition,
        );
        assertWorkflowCompilationContractScopes(
            packageRecord,
            parsedWorkflow,
            contractsById,
        );
        return compileParsedWorkflowDsl(parsedWorkflow, {
            deferExpressionTypeCheckingToContractValidation: true,
            resolveToolDescriptor: (request) =>
                resolveWorkflowEngineToolCompilationDescriptor(
                    request.toolId,
                    admissionWorkflowName,
                )
                ?? options.resolveToolDescriptor?.({
                    ...request,
                    workflowName: admissionWorkflowName,
                    packageName,
                }),
            resolveIntegrationRequirements: (request) => resolveIntegrationRequirements({
                request,
                packageRecord,
                workflow,
                workflowsByName,
                options,
                globalAgentConfigs,
            }),
            resolveZodEnvironment: (
                request: WorkflowExpressionProgramEnvironmentRequest,
            ) => {
                if (zodContracts === undefined) {
                    throw new WorkflowCatalogBuildError(
                        'zod_environment_unavailable',
                        `Workflow "${request.workflowName}" contains expressions but its `
                        + 'catalog build has no exact Zod contract registry.',
                    );
                }
                const descriptor = compileWorkflowZodEnvironment(
                    request,
                    zodContracts,
                    contractsById,
                    workflowsByName,
                    options.contractSynthesisFailures ?? new Map<string, Error>(),
                );
                options.onWorkflowScriptEnvironment?.({
                    workflowName: request.workflowName,
                    packageName,
                    request,
                    descriptor,
                });
                return descriptor;
            },
        }, actionApprovalModes);
    } catch (error) {
        if (error instanceof WorkflowCatalogBuildError) throw error;
        const packageName = packageRecord.discovered.manifest.name;
        const detail = error instanceof Error ? error.message : String(error);
        throw new WorkflowCatalogBuildError(
            'workflow_compilation_failed',
            `Workflow "${workflow.name}" from package "${packageName}" failed to compile: `
            + detail,
            error,
        );
    }
}

/**
 * What a step needs bound when it declares no integration mapping of its own.
 *
 * A missing agent or child workflow answers with no requirement: the checks
 * that name those failures precisely run after compilation.
 */
function resolveIntegrationRequirements(input: {
    request: WorkflowIntegrationRequirementRequest;
    packageRecord: PackageRecord;
    workflow: DiscoveredWorkflowDefinition;
    workflowsByName: ReadonlyMap<string, WorkflowOwner>;
    options: WorkflowCatalogBuildOptions;
    globalAgentConfigs: Map<string, WorkflowCatalogAgentConfig | null>;
}): WorkflowIntegrationRequirements {
    const {request} = input;
    if (request.kind === 'child') {
        const owner = input.workflowsByName.get(request.childWorkflowName);
        if (owner === undefined) return {};
        const parsed = WorkflowIntegrationAliasMapSchema.safeParse(
            owner.workflow.definition.integrations ?? {},
        );
        return parsed.success ? parsed.data : {};
    }
    const local = input.workflow.agents.find((agent) => agent.name === request.agentName);
    const agent = local?.config ?? resolveGlobalAgentConfig(
        request.workflowName,
        request.agentName,
        input.options,
        input.globalAgentConfigs,
    );
    if (agent === undefined) return {};
    return Object.fromEntries(requiredAgentIntegrationProviders(
        input.packageRecord.discovered.manifest.name,
        agent,
        input.options,
    ).map((provider) => [provider, provider]));
}

function parseCatalogWorkflowDefinition(
    definition: Readonly<Record<string, unknown>>,
): Readonly<{
    parsedWorkflow: WorkflowDsl;
    actionApprovalModes: WorkflowActionApprovalModes;
}> {
    const materialized = materializeWorkflowDsl(definition);
    return {
        parsedWorkflow: materialized.workflow,
        actionApprovalModes: materialized.actionApprovalModes,
    };
}

function assertWorkflowCompilationContractScopes(
    packageRecord: PackageRecord,
    workflow: WorkflowDsl,
    contractsById: ReadonlyMap<string, ContractOwner>,
): void {
    resolveContractBinding(
        packageRecord,
        workflow.name,
        workflow.inputSchema,
        'workflow_input',
        null,
        contractsById,
    );
    resolveContractBinding(
        packageRecord,
        workflow.name,
        workflow.outputSchema,
        'workflow_output',
        null,
        contractsById,
    );
    for (const step of workflow.steps) {
        if ('outputSchema' in step && step.outputSchema !== undefined) {
            resolveContractBinding(
                packageRecord,
                workflow.name,
                step.outputSchema,
                'step_output',
                step.id,
                contractsById,
            );
        }
    }
}

type WorkflowZodEnvironmentContract = Readonly<{
    role: string;
    contractId: string;
    schemaDigest: string;
}>;

type CompiledWorkflowZodEnvironmentContract = WorkflowZodEnvironmentContract & Readonly<{
    compilation: ZodScriptCompilation;
    scriptType: string;
    environmentDigest: string;
}>;

function compileWorkflowZodEnvironment(
    request: WorkflowExpressionProgramEnvironmentRequest,
    registry: ZodContractRegistry,
    contractsById: ReadonlyMap<string, ContractOwner>,
    workflowsByName: ReadonlyMap<string, WorkflowOwner>,
    synthesisFailures: ReadonlyMap<string, Error>,
): WorkflowScriptTypeEnvironmentDescriptor {
    if (request.expressionPrograms.length === 0 && !request.nodes.some((node) => 'code' in node.definition)) {
        return createWorkflowScriptTypeEnvironmentDescriptor({
            namedTypes: [],
            variables: [],
        });
    }

    const inlineTreeRoot = workflowsByName.get(request.workflowName)
        ?.workflow.internal?.parentWorkflowName
        ?? request.workflowName;
    const environmentContracts = new Map<string, WorkflowZodEnvironmentContract>();
    const childOutputContracts = new Map<string, string>();
    const addContract = (
        role: string,
        contractId: string,
        declarationSite?: InlineContractDeclarationSite,
    ): void => {
        assertInlineEnvironmentContractScope(
            request.workflowName,
            role,
            contractId,
            contractsById,
            declarationSite,
        );
        const identity = workflowContractIdentity(
            request.workflowName,
            contractId,
            contractsById,
        );
        const key = `${role.length}:${role}${identity.contractId}\u0000${identity.schemaDigest}`;
        environmentContracts.set(key, {
            role,
            contractId: identity.contractId,
            schemaDigest: identity.schemaDigest,
        });
    };
    addContract('inputs', request.inputSchema);
    addContract('returns', request.outputSchema);

    const nodesById = new Map(request.nodes.map((node) => [node.id, node]));
    const visitedSteps = new Set<string>();
    const addChildOutput = (role: string, workflowName: string): void => {
        const child = workflowsByName.get(workflowName);
        if (child === undefined) {
            throw new WorkflowCatalogBuildError(
                'missing_child_workflow',
                `Workflow "${request.workflowName}" references missing child workflow `
                + `"${workflowName}".`,
            );
        }
        const {parsedWorkflow} = parseCatalogWorkflowDefinition(child.workflow.definition);
        const childDsl = parsedWorkflow;
        childOutputContracts.set(workflowName, childDsl.outputSchema);
        const inlineBodyOfSameRoot =
            child.workflow.internal?.parentWorkflowName === inlineTreeRoot;
        addContract(role, childDsl.outputSchema, inlineBodyOfSameRoot
            ? {workflowName: childDsl.name, usage: 'workflow_output', stepId: null}
            : undefined);
    };
    const addStepOutput = (stepId: string): void => {
        if (visitedSteps.has(stepId)) return;
        visitedSteps.add(stepId);
        const node = nodesById.get(stepId);
        if (node === undefined) {
            throw new Error(
                `Workflow "${request.workflowName}" JavaScript environment references missing step `
                + `"${stepId}".`,
            );
        }
        const definition = node.definition;
        if (node.kind === 'tool' && node.toolDescriptor?.effect === 'mutation') {
            addContract(
                `steps.${stepId}.output`,
                node.toolDescriptor.output.contractId,
            );
            return;
        }
        if ('outputSchema' in definition && definition.outputSchema !== undefined) {
            addContract(`steps.${stepId}.output`, definition.outputSchema);
            return;
        }
        if ('workflow' in definition) {
            addChildOutput(`steps.${stepId}.output`, definition.workflow);
            return;
        }
        if ('forEach' in definition) {
            addChildOutput(`steps.${stepId}.output.items`, definition.forEach.workflow);
            return;
        }
        if ('repeat' in definition) {
            addChildOutput(`steps.${stepId}.output.accumulator`, definition.repeat.workflow);
            return;
        }
        if (!('branch' in definition)) return;
        for (const target of [
            ...definition.branch.cases.map((branchCase) => branchCase.target),
            ...(definition.branch.default === undefined
                ? []
                : [definition.branch.default]),
        ]) {
            if ('workflow' in target) {
                addChildOutput(`steps.${stepId}.output.branch.${target.workflow}`, target.workflow);
            } else {
                addStepOutput(target.step);
            }
        }
    };
    for (const node of request.nodes) addStepOutput(node.id);

    const contractRefDigests = exactContractRefDigests(contractsById);
    const compilations = new Map<string, ReturnType<typeof compileZodScriptType>>();
    const contracts = [...environmentContracts.values()]
        .sort((left, right) =>
            compareStrings(left.role, right.role)
            || compareStrings(left.contractId, right.contractId)
            || compareStrings(left.schemaDigest, right.schemaDigest)
        )
        .map((binding) => {
            const identityKey = `${binding.contractId}\u0000${binding.schemaDigest}`;
            let compilation = compilations.get(identityKey);
            if (compilation === undefined) {
                const registered = registry.get(binding);
                if (registered === undefined) {
                    const owner = contractsById.get(binding.contractId);
                    const provenance = owner?.contract.sourceKind ?? 'engine-owned';
                    const failure = synthesisFailures.get(binding.contractId);
                    throw new Error(
                        `Workflow "${request.workflowName}" JavaScript environment requires exact live `
                        + `Zod backing for ${binding.role} contract "${binding.contractId}" `
                        + `(${binding.schemaDigest}); ${provenance} JSON Schema is not `
                        + 'expression-visible without Zod backing.'
                        + (failure === undefined ? '' : ` ${failure.message}`),
                    );
                }
                try {
                    compilation = compileZodScriptType(registered.schema, {
                        registry,
                        contractId: binding.contractId,
                        schemaDigest: binding.schemaDigest,
                        contractRefDigests,
                    });
                } catch (error) {
                    const detail = error instanceof Error ? error.message : String(error);
                    throw new Error(
                        `Workflow "${request.workflowName}" cannot expose ${binding.role} contract `
                        + `"${binding.contractId}" to JavaScript: ${detail}`,
                    );
                }
                compilations.set(identityKey, compilation);
            }
            return {
                ...binding,
                compilation,
                scriptType: compilation.scriptType,
                environmentDigest: compilation.environmentDigest,
            };
        });
    const outputTypes = inferWorkflowScriptOutputTypes({
        workflowName: request.workflowName,
        inputSchema: request.inputSchema,
        nodes: request.nodes,
        contracts: new Map([
            ...WORKFLOW_ENGINE_CONTRACT_SCHEMAS,
            ...[...contractsById].map(([id, owner]) => [id, owner.contract.schema] as const),
        ]),
        childOutputContracts,
    });
    return buildWorkflowScriptTypeEnvironmentDescriptor(request, contracts, outputTypes);
}

/**
 * Where an inline contract is allowed to have been declared for the role being
 * bound. It defaults to "this workflow, at the position the role names"; the
 * one exception is a lowered inline workflow body, whose output contract the
 * owning parent legitimately reads through `steps.<id>.output` even though the
 * declaration site is the generated child.
 */
type InlineContractDeclarationSite = Readonly<{
    workflowName: string;
    usage: Extract<
        WorkflowContractBindingUsage,
        'workflow_input' | 'workflow_output' | 'step_output'
    >;
    stepId: string | null;
}>;

function assertInlineEnvironmentContractScope(
    workflowName: string,
    role: string,
    contractId: string,
    contractsById: ReadonlyMap<string, ContractOwner>,
    declarationSite?: InlineContractDeclarationSite,
): void {
    const owner = contractsById.get(contractId);
    if (owner?.contract.sourceKind !== 'inline') return;
    const roleBinding = environmentRoleContractBinding(role);
    const binding = declarationSite
        ?? (roleBinding === null ? null : {workflowName, ...roleBinding});
    if (binding === null) return;
    if (
        owner.contract.workflowName === binding.workflowName
        && owner.contract.usage === binding.usage
        && owner.contract.stepId === binding.stepId
    ) {
        return;
    }
    throw new WorkflowCatalogBuildError(
        'inline_contract_scope_violation',
        `Workflow "${workflowName}" cannot reuse inline contract "${contractId}" outside `
        + 'its exact declaration site.',
    );
}

function environmentRoleContractBinding(
    role: string,
): Readonly<{
    usage: Extract<WorkflowContractBindingUsage, 'workflow_input' | 'workflow_output' | 'step_output'>;
    stepId: string | null;
}> | null {
    if (role === 'inputs') {
        return {usage: 'workflow_input', stepId: null};
    }
    if (role === 'returns') {
        return {usage: 'workflow_output', stepId: null};
    }
    const match = /^steps\.([^.:]+)\.output(?:$|[.])/.exec(role);
    if (match === null) return null;
    return {usage: 'step_output', stepId: match[1]};
}

function buildWorkflowScriptTypeEnvironmentDescriptor(
    request: WorkflowExpressionProgramEnvironmentRequest,
    contracts: readonly CompiledWorkflowZodEnvironmentContract[],
    outputTypes: ReadonlyMap<string, string>,
): WorkflowScriptTypeEnvironmentDescriptor {
    const namedTypes: ZodScriptNamedType[] = contracts.flatMap(({compilation}) =>
        compilation.namedTypes
    );
    const contractsByRole = new Map(contracts.map((contract) => [contract.role, contract]));
    const syntheticType = (
        role: string,
        fields: Readonly<Record<string, string>>,
    ): string => {
        const name = workflowScriptSyntheticTypeName(
            request.workflowName,
            role,
            fields,
        );
        namedTypes.push(Object.freeze({
            name,
            fields: Object.freeze({...fields}),
        }));
        return name;
    };
    const requiredRoleType = (role: string): string => {
        const contract = contractsByRole.get(role);
        if (contract === undefined) {
            throw new Error(
                `Workflow "${request.workflowName}" JavaScript environment is missing compiled role `
                + `"${role}".`,
            );
        }
        return contract.scriptType;
    };
    const nodeOutputType = (
        node: WorkflowExpressionProgramEnvironmentRequest['nodes'][number],
    ): string => {
        const definition = node.definition;
        if (node.kind === 'tool' && node.toolDescriptor?.effect === 'mutation') {
            return requiredRoleType(`steps.${node.id}.output`);
        }
        if ('outputSchema' in definition && definition.outputSchema !== undefined) {
            return requiredRoleType(`steps.${node.id}.output`);
        }
        if ('workflow' in definition) {
            return requiredRoleType(`steps.${node.id}.output`);
        }
        if ('forEach' in definition) {
            const childOutput = requiredRoleType(`steps.${node.id}.output.items`);
            const itemType = syntheticType(
                `steps.${node.id}.output.completed.item`,
                {
                    key: 'string',
                    output: childOutput,
                },
            );
            return syntheticType(
                `steps.${node.id}.output`,
                {
                    completed: `Array<${itemType}>`,
                    missingKeys: 'Array<string>',
                },
            );
        }
        if ('repeat' in definition) {
            return syntheticType(
                `steps.${node.id}.output`,
                {
                    accumulator: requiredRoleType(
                        `steps.${node.id}.output.accumulator`,
                    ),
                    iterations: 'number',
                    maxIterationsReached: 'boolean',
                },
            );
        }
        if ('questionSet' in definition) {
            const answerType = syntheticType(
                `steps.${node.id}.output.answers.item`,
                {
                    answerId: 'string',
                    answerOrdinal: 'number',
                    responderUserId: 'unknown',
                    response: 'WorkflowScriptJsonValue',
                    waitRequestId: 'string',
                },
            );
            return syntheticType(
                `steps.${node.id}.output`,
                {
                    answers: `Array<${answerType}>`,
                    questionSetId: 'string',
                    questionSetRevision: 'number',
                },
            );
        }
        return outputTypes.get(node.id) ?? 'unknown';
    };

    const conditionalStepIds = new Set<string>();
    for (const node of request.nodes) {
        const definition = node.definition;
        if (
            ('when' in definition && definition.when !== undefined)
            || ('questionSet' in definition && definition.questionSet.when !== undefined)
            || isHandledMutationNode(node)
        ) {
            conditionalStepIds.add(node.id);
        }
        if (!('branch' in definition)) continue;
        for (const target of [
            ...definition.branch.cases.map((branchCase) => branchCase.target),
            ...(definition.branch.default === undefined
                ? []
                : [definition.branch.default]),
        ]) {
            if ('step' in target) conditionalStepIds.add(target.step);
        }
    }

    const stepFields: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const node of [...request.nodes].sort((left, right) =>
        left.id.localeCompare(right.id)
    )) {
        const outputType = conditionalStepIds.has(node.id)
            ? `(${nodeOutputType(node)}) | null`
            : nodeOutputType(node);
        const isMutation = node.kind === 'tool'
            && node.toolDescriptor?.effect === 'mutation';
        const executionType = isMutation
            ? syntheticType(`steps.${node.id}.execution`, {
                state: 'string',
                actionRef: 'unknown',
                failure: 'unknown',
                recovery: 'unknown',
            })
            : 'null';
        const outcomeType = syntheticType(`steps.${node.id}.outcome`, {
            output: outputType,
            execution: executionType,
            failure: 'unknown',
        });
        stepFields[node.id] = syntheticType(
            `steps.${node.id}`,
            {
                output: outputType,
                sessionRef: 'unknown',
                runtime: syntheticType(`steps.${node.id}.runtime`, WORKFLOW_STEP_RUNTIME_SCRIPT_FIELDS),
                execution: executionType,
                outcome: outcomeType,
                // Only a mutation step has a report; a read step that asks for
                // one must fail typing rather than read a fabricated "skipped".
                ...(isMutation
                    ? {
                        report: syntheticType(
                            `steps.${node.id}.report`,
                            WORKFLOW_MUTATION_REPORT_SCRIPT_FIELDS,
                        ),
                    }
                    : {}),
            },
        );
    }
    const stepsType = syntheticType('steps', stepFields);
    const runType = syntheticType('run', {
        id: 'string',
        workflowName: 'string',
        startedAt: 'string',
    });

    return createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes,
        variables: [
            {name: 'accumulator', type: 'unknown'},
            {name: 'context', type: 'unknown'},
            {name: 'index', type: 'number'},
            {name: 'inputs', type: requiredRoleType('inputs')},
            {name: 'item', type: 'unknown'},
            {name: 'iteration', type: 'number'},
            {name: 'run', type: runType},
            {name: 'session', type: 'unknown'},
            {name: 'steps', type: stepsType},
        ],
        contractBindings: contracts.map((contract) => ({
            role: contract.role,
            contractId: contract.contractId,
            schemaDigest: contract.schemaDigest,
            scriptType: contract.scriptType,
            environmentDigest: contract.environmentDigest,
        })),
    });
}

function workflowContractIdentity(
    workflowName: string,
    contractId: string,
    contractsById: ReadonlyMap<string, ContractOwner>,
): Readonly<{contractId: string; schemaDigest: string}> {
    const owner = contractsById.get(contractId);
    if (owner !== undefined) {
        return createWorkflowContractSchemaIdentity(
            owner.contract.contractId,
            stableSha256(owner.contract.schema),
        );
    }
    const engineContract = workflowEngineContractArtifact(contractId);
    if (engineContract !== null) {
        return {
            contractId: engineContract.contractId,
            schemaDigest: engineContract.schemaDigest,
        };
    }
    throw new WorkflowCatalogBuildError(
        'missing_contract',
        `Workflow "${workflowName}" references missing contract "${contractId}".`,
    );
}

function exactContractRefDigests(
    contractsById: ReadonlyMap<string, ContractOwner>,
): ReadonlyMap<string, string> {
    const digests = new Map<string, string>();
    for (const [contractId, owner] of contractsById) {
        digests.set(
            contractId,
            createWorkflowContractSchemaIdentity(
                contractId,
                stableSha256(owner.contract.schema),
            ).schemaDigest,
        );
    }
    for (const contractId of WORKFLOW_ENGINE_RESERVED_CONTRACT_IDS) {
        const artifact = workflowEngineContractArtifact(contractId);
        if (artifact !== null) digests.set(contractId, artifact.schemaDigest);
    }
    return digests;
}

function registerEngineExpressionContracts(registry: ZodContractRegistry | undefined): void {
    if (registry === undefined) return;
    for (const contract of [
        ...WORKFLOW_ENGINE_ZOD_SCHEMAS,
        ...WORKFLOW_ENGINE_STANDALONE_ZOD_SCHEMAS,
    ]) {
        registry.register(contract.identity, contract.schema);
    }
}

const AGENT_OUTPUT_SCHEMA_NON_SCHEMA_KEYS: ReadonlySet<string> = new Set([
    'const',
    'default',
    'enum',
    'examples',
    'required',
]);

function isSchemaObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findOptionalSchemaProperty(
    schema: unknown,
    path: readonly string[],
): string | null {
    if (Array.isArray(schema)) {
        for (const entry of schema) {
            const optional = findOptionalSchemaProperty(entry, path);
            if (optional !== null) return optional;
        }
        return null;
    }
    if (!isSchemaObject(schema)) return null;
    const properties = schema.properties;
    if (isSchemaObject(properties)) {
        const required = new Set(
            Array.isArray(schema.required)
                ? schema.required.filter((name): name is string => typeof name === 'string')
                : [],
        );
        for (const key of Object.keys(properties).sort(compareStrings)) {
            if (!required.has(key)) return [...path, key].join('.');
        }
        for (const key of Object.keys(properties).sort(compareStrings)) {
            const optional = findOptionalSchemaProperty(properties[key], [...path, key]);
            if (optional !== null) return optional;
        }
    }
    for (const key of Object.keys(schema).sort(compareStrings)) {
        if (key === 'properties' || AGENT_OUTPUT_SCHEMA_NON_SCHEMA_KEYS.has(key)) continue;
        const optional = findOptionalSchemaProperty(schema[key], path);
        if (optional !== null) return optional;
    }
    return null;
}

function assertAgentOutputSchemasAreExhaustivelyRequired(
    graph: CompiledWorkflowGraph,
    contractsById: ReadonlyMap<string, ContractOwner>,
): void {
    for (const node of graph.nodes) {
        if (!('agent' in node.definition)) continue;
        const contractId = node.definition.outputSchema;
        if (typeof contractId !== 'string') continue;
        const owner = contractsById.get(contractId);
        if (owner === undefined) continue;
        const optional = findOptionalSchemaProperty(owner.contract.schema, []);
        if (optional === null) continue;
        throw new WorkflowCatalogBuildError(
            'agent_output_schema_optional_property',
            `Workflow "${graph.name}" step "${node.id}" binds agent output contract `
            + `"${contractId}", whose property "${optional}" is not required. Providers reject `
            + 'an optional property in a strict structured-output schema at runtime: declare '
            + 'every property as required and model absence with null, [] or "".',
        );
    }
}

/**
 * Every engine-owned contract a workflow's own contracts reach through `$ref`,
 * transitively. A package inline schema may `$ref` an engine contract, and the
 * run's contract closure resolves such a reference only from the workflow's
 * snapshotted engine contracts — so what the closure will need has to be
 * collected here, not just what a binding names directly.
 */
function referencedEngineContractIds(
    seedContractIds: readonly string[],
    contractsById: ReadonlyMap<string, ContractOwner>,
): readonly string[] {
    const engineContractIds = new Set<string>();
    const visited = new Set<string>();
    const pending = [...seedContractIds];
    while (pending.length > 0) {
        const contractId = pending.pop();
        if (contractId === undefined || visited.has(contractId)) continue;
        visited.add(contractId);
        const engineSchema = WORKFLOW_ENGINE_CONTRACT_SCHEMAS.get(contractId);
        if (engineSchema !== undefined) engineContractIds.add(contractId);
        const schema = contractsById.get(contractId)?.contract.schema
            ?? engineSchema?.jsonSchema;
        if (schema === undefined) continue;
        for (const reference of externalContractSchemaReferences(schema)) {
            if (!visited.has(reference)) pending.push(reference);
        }
    }
    return [...engineContractIds].sort(compareStrings);
}

function externalContractSchemaReferences(
    schema: Readonly<Record<string, unknown>>,
): readonly string[] {
    const references = new Set<string>();
    const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
            for (const item of value) visit(item);
            return;
        }
        if (!isRecord(value)) return;
        for (const [key, nested] of Object.entries(value)) {
            if (key === '$ref' && typeof nested === 'string' && !nested.startsWith('#')) {
                const referenced = nested.split('#', 1)[0];
                if (referenced.length > 0) references.add(referenced);
                continue;
            }
            visit(nested);
        }
    };
    visit(schema);
    return [...references];
}

function resolveWorkflowContractBindings(
    packageRecord: PackageRecord,
    graph: CompiledWorkflowGraph,
    contractsById: ReadonlyMap<string, ContractOwner>,
): BuiltWorkflowContractBinding[] {
    const bindings: BuiltWorkflowContractBinding[] = [
        resolveContractBinding(
            packageRecord,
            graph.name,
            graph.inputSchema,
            'workflow_input',
            null,
            contractsById,
        ),
        resolveContractBinding(
            packageRecord,
            graph.name,
            graph.outputSchema,
            'workflow_output',
            null,
            contractsById,
        ),
    ];
    for (const node of graph.nodes) {
        if ('outputSchema' in node.definition) {
            const outputSchema = node.definition.outputSchema;
            if (outputSchema !== undefined) {
                bindings.push(resolveContractBinding(
                    packageRecord,
                    graph.name,
                    outputSchema,
                    'step_output',
                    node.id,
                    contractsById,
                ));
            }
        }
        const mutationContracts = mutationToolContracts(node);
        if (mutationContracts !== null) {
            bindings.push(resolveActionContractBinding(
                packageRecord,
                graph.name,
                mutationContracts.request,
                'action_request',
                node.id,
                contractsById,
            ));
            if (mutationContracts.inspection !== null) {
                bindings.push(resolveActionContractBinding(
                    packageRecord,
                    graph.name,
                    mutationContracts.inspection,
                    'action_inspection',
                    node.id,
                    contractsById,
                ));
            }
            bindings.push(resolveActionContractBinding(
                packageRecord,
                graph.name,
                mutationContracts.result,
                'action_result',
                node.id,
                contractsById,
            ));
            continue;
        }
    }
    return bindings.sort(compareContractBindings);
}

function mutationToolContracts(
    node: CompiledWorkflowNode,
): Readonly<{
    request: WorkflowActionDescriptorContract;
    inspection: WorkflowActionDescriptorContract | null;
    result: WorkflowActionDescriptorContract;
}> | null {
    if (node.kind !== 'tool' || node.toolDescriptor?.effect !== 'mutation') {
        return null;
    }
    return {
        request: node.toolDescriptor.input,
        inspection: node.toolDescriptor.inspection,
        result: node.toolDescriptor.output,
    };
}

function resolveActionContractBinding(
    packageRecord: PackageRecord,
    workflowName: string,
    identity: WorkflowActionDescriptorContract,
    usage: Extract<
        WorkflowContractBindingUsage,
        'action_request' | 'action_inspection' | 'action_result'
    >,
    stepId: string,
    contractsById: ReadonlyMap<string, ContractOwner>,
): BuiltWorkflowContractBinding {
    const binding = resolveContractBinding(
        packageRecord,
        workflowName,
        identity.contractId,
        usage,
        stepId,
        contractsById,
    );
    const owner = contractsById.get(identity.contractId);
    const expected = owner === undefined
        ? workflowEngineContractArtifact(identity.contractId)
        : createWorkflowContractSchemaIdentity(
            owner.contract.contractId,
            stableSha256(owner.contract.schema),
        );
    if (
        expected === null
        || expected.schemaDigest !== identity.schemaDigest
        || expected.effectiveSchemaId !== identity.effectiveSchemaId
    ) {
        throw new WorkflowCatalogBuildError(
            'workflow_contract_incompatible',
            `Workflow "${workflowName}" action contract "${identity.contractId}" at step `
            + `"${stepId}" does not match the exact registered ${usage.replace('_', ' ')} `
            + 'schema identity.',
        );
    }
    return binding;
}

function resolveContractBinding(
    packageRecord: PackageRecord,
    workflowName: string,
    contractId: string,
    usage: WorkflowContractBindingUsage,
    stepId: string | null,
    contractsById: ReadonlyMap<string, ContractOwner>,
): BuiltWorkflowContractBinding {
    const packageName = packageRecord.discovered.manifest.name;
    const owner = contractsById.get(contractId);
    const location = stepId === null
        ? usage.replace('_', ' ')
        : usage === 'step_output'
            ? `step "${stepId}" output`
            : `step "${stepId}" ${usage.replace('_', ' ')}`;
    if (owner === undefined) {
        if (workflowEngineContractArtifact(contractId) !== null) {
            return {
                contractId,
                ownerPackageName: null,
                usage,
                stepId,
            };
        }
        throw new WorkflowCatalogBuildError(
            'missing_contract',
            `Workflow "${workflowName}" in package "${packageName}" references missing `
            + `contract "${contractId}" as ${location}.`,
        );
    }
    const ownerPackageName = owner.packageRecord.discovered.manifest.name;
    if (
        owner.contract.sourceKind === 'inline'
        && (
            owner.contract.workflowName !== workflowName
            || owner.contract.usage !== usage
            || owner.contract.stepId !== stepId
        )
    ) {
        throw new WorkflowCatalogBuildError(
            'inline_contract_scope_violation',
            `Workflow "${workflowName}" in package "${packageName}" cannot reuse inline `
            + `contract "${contractId}" outside its exact declaration site.`,
        );
    }
    if (!canAccessPackage(packageRecord, ownerPackageName)) {
        throw new WorkflowCatalogBuildError(
            'undeclared_contract_dependency',
            `Workflow "${workflowName}" in package "${packageName}" references contract `
            + `"${contractId}" from undeclared dependency "${ownerPackageName}".`,
        );
    }
    return {
        contractId,
        ownerPackageName,
        usage,
        stepId,
    };
}

function resolveChildWorkflowBindings(
    packageRecord: PackageRecord,
    graph: CompiledWorkflowGraph,
    workflowsByName: ReadonlyMap<string, WorkflowOwner>,
): BuiltWorkflowChildBinding[] {
    const bindings: BuiltWorkflowChildBinding[] = [];
    const packageName = packageRecord.discovered.manifest.name;
    for (const childWorkflowName of graph.literalChildWorkflowNames) {
        const owner = workflowsByName.get(childWorkflowName);
        if (owner === undefined) {
            throw new WorkflowCatalogBuildError(
                'missing_child_workflow',
                `Workflow "${graph.name}" in package "${packageName}" references missing `
                + `child workflow "${childWorkflowName}".`,
            );
        }
        const ownerPackageName = owner.packageRecord.discovered.manifest.name;
        if (!canAccessPackage(packageRecord, ownerPackageName)) {
            throw new WorkflowCatalogBuildError(
                'undeclared_child_workflow_dependency',
                `Workflow "${graph.name}" in package "${packageName}" references child `
                + `workflow "${childWorkflowName}" from undeclared dependency `
                + `"${ownerPackageName}".`,
            );
        }
        bindings.push({
            workflowName: childWorkflowName,
            ownerPackageName,
        });
    }
    return bindings.sort((left, right) => compareStrings(
        left.workflowName,
        right.workflowName,
    ));
}

function validateWorkflowIntegrationAliases(
    workflows: readonly BuiltWorkflowCatalogWorkflow[],
    integrationsById: ReadonlyMap<string, IntegrationOwner>,
    packagesByName: ReadonlyMap<string, PackageRecord>,
    options: WorkflowCatalogBuildOptions,
): void {
    const workflowsByName = new Map(workflows.map((workflow) => [workflow.name, workflow]));
    for (const workflow of workflows) {
        const packageRecord = packagesByName.get(workflow.packageName);
        if (packageRecord === undefined) {
            throw new WorkflowCatalogBuildError(
                'workflow_compilation_failed',
                `Workflow "${workflow.name}" has no owning package record.`,
            );
        }
        for (const [alias, provider] of Object.entries(workflow.graph.integrations)) {
            const owner = integrationsById.get(provider);
            if (owner === undefined) {
                throw new WorkflowCatalogBuildError(
                    'missing_integration',
                    `Workflow "${workflow.name}" alias "${alias}" references unavailable `
                    + `integration provider "${provider}".`,
                );
            }
            const ownerPackageName = owner.packageRecord.discovered.manifest.name;
            if (!canAccessPackage(packageRecord, ownerPackageName)) {
                throw new WorkflowCatalogBuildError(
                    'undeclared_integration_dependency',
                    `Workflow "${workflow.name}" alias "${alias}" references integration `
                    + `provider "${provider}" from undeclared dependency `
                    + `"${ownerPackageName}".`,
                );
            }
        }
        const agentsByName = new Map(workflow.agents.map((agent) => [agent.name, agent]));
        for (const node of workflow.graph.nodes) {
            if (node.toolDescriptor !== undefined) {
                assertExactIntegrationAliasMapping({
                    workflow,
                    location: `Tool step "${node.id}"`,
                    expectedProviders: node.toolDescriptor.integrationIds,
                    mapping: integrationMappingOf(node.definition),
                });
            }
            if ('agent' in node.definition) {
                const agent = agentsByName.get(node.definition.agent);
                if (agent === undefined) {
                    throw new WorkflowCatalogBuildError(
                        'agent_not_found',
                        `Workflow "${workflow.name}" has no resolved agent `
                        + `"${node.definition.agent}" at step "${node.id}".`,
                    );
                }
                assertExactIntegrationAliasMapping({
                    workflow,
                    location: `agent step "${node.id}"`,
                    expectedProviders: requiredAgentIntegrationProviders(
                        workflow.packageName,
                        agent,
                        options,
                    ),
                    mapping: integrationMappingOf(node.definition),
                });
            }
            for (const child of childWorkflowTargets(node)) {
                const childWorkflow = workflowsByName.get(child.workflowName);
                if (childWorkflow === undefined) {
                    throw new WorkflowCatalogBuildError(
                        'missing_child_workflow',
                        `Workflow "${workflow.name}" references missing child workflow `
                        + `"${child.workflowName}".`,
                    );
                }
                assertExactChildIntegrationAliasMapping({
                    parent: workflow,
                    child: childWorkflow,
                    location: child.location,
                    mapping: child.mapping,
                });
            }
        }
    }

    for (const root of workflows) {
        const routedChildren = new Map<string, Readonly<Record<string, string>>>();
        visitWorkflowIntegrationRouting({
            root,
            current: root,
            routing: Object.fromEntries(Object.keys(root.graph.integrations).map((alias) => [alias, alias])),
            workflowsByName,
            routedChildren,
            visiting: new Set(),
        });
    }
}

function requiredAgentIntegrationProviders(
    packageName: string,
    agent: WorkflowCatalogAgentConfig,
    options: WorkflowCatalogBuildOptions,
): readonly IntegrationProviderId[] {
    const providers = new Set<IntegrationProviderId>(agent.requiredIntegrations);
    for (const toolName of agentToolNames(agent.tools)) {
        const descriptor = resolveWorkflowEngineToolCompilationDescriptor(toolName, agent.name);
        const packageProviders = descriptor === undefined
            ? options.resolveAgentToolIntegrationIds?.({
                packageName,
                agentName: agent.name,
                toolId: toolName,
            })
            : undefined;
        for (const provider of descriptor?.integrationIds ?? packageProviders ?? []) {
            providers.add(provider);
        }
    }
    return [...providers].sort(compareStrings);
}

function assertExactIntegrationAliasMapping(input: {
    workflow: BuiltWorkflowCatalogWorkflow;
    location: string;
    expectedProviders: readonly string[];
    mapping: Readonly<Record<string, string>>;
}): void {
    const expected = [...new Set(input.expectedProviders)].sort(compareStrings);
    const actual = Object.keys(input.mapping).sort(compareStrings);
    const missing = expected.filter((provider) => !actual.includes(provider));
    const extra = actual.filter((provider) => !expected.includes(provider));
    if (missing.length > 0 || extra.length > 0) {
        throw new WorkflowCatalogBuildError(
            'integration_alias_binding_invalid',
            `Workflow "${input.workflow.name}" ${input.location} integration mapping must `
            + `bind exactly [${expected.join(', ')}]; missing [${missing.join(', ')}], `
            + `extra [${extra.join(', ')}].`,
        );
    }
    for (const provider of expected) {
        const alias = recordStringValue(input.mapping, provider);
        const declaredProvider = alias === undefined
            ? undefined
            : recordStringValue(input.workflow.graph.integrations, alias);
        if (declaredProvider === provider) continue;
        throw new WorkflowCatalogBuildError(
            'integration_alias_binding_invalid',
            `Workflow "${input.workflow.name}" ${input.location} binds provider `
            + `"${provider}" to incompatible or undeclared alias "${alias ?? ''}".`,
        );
    }
}

function assertExactChildIntegrationAliasMapping(input: {
    parent: BuiltWorkflowCatalogWorkflow;
    child: BuiltWorkflowCatalogWorkflow;
    location: string;
    mapping: Readonly<Record<string, string>>;
}): void {
    const expected = Object.keys(input.child.graph.integrations).sort(compareStrings);
    const actual = Object.keys(input.mapping).sort(compareStrings);
    const missing = expected.filter((alias) => !actual.includes(alias));
    const extra = actual.filter((alias) => !expected.includes(alias));
    if (missing.length > 0 || extra.length > 0) {
        throw new WorkflowCatalogBuildError(
            'integration_alias_binding_invalid',
            `Workflow "${input.parent.name}" ${input.location} must bind exactly the child `
            + `aliases [${expected.join(', ')}]; missing [${missing.join(', ')}], `
            + `extra [${extra.join(', ')}].`,
        );
    }
    for (const childAlias of expected) {
        const parentAlias = recordStringValue(input.mapping, childAlias);
        if (
            parentAlias !== undefined
            && recordStringValue(input.parent.graph.integrations, parentAlias)
                === recordStringValue(input.child.graph.integrations, childAlias)
        ) continue;
        throw new WorkflowCatalogBuildError(
            'integration_alias_binding_invalid',
            `Workflow "${input.parent.name}" ${input.location} binds child alias `
            + `"${childAlias}" to incompatible or undeclared parent alias `
            + `"${parentAlias ?? ''}".`,
        );
    }
}

function visitWorkflowIntegrationRouting(input: {
    root: BuiltWorkflowCatalogWorkflow;
    current: BuiltWorkflowCatalogWorkflow;
    routing: Readonly<Record<string, string>>;
    workflowsByName: ReadonlyMap<string, BuiltWorkflowCatalogWorkflow>;
    routedChildren: Map<string, Readonly<Record<string, string>>>;
    visiting: Set<string>;
}): void {
    if (input.visiting.has(input.current.name)) return;
    input.visiting.add(input.current.name);
    for (const node of input.current.graph.nodes) {
        for (const target of childWorkflowTargets(node)) {
            const child = input.workflowsByName.get(target.workflowName);
            if (child === undefined) continue;
            const childRoutingEntries: Array<readonly [string, string]> = [];
            for (const alias of Object.keys(child.graph.integrations)) {
                const parentAlias = recordStringValue(target.mapping, alias);
                const rootAlias = parentAlias === undefined
                    ? undefined
                    : recordStringValue(input.routing, parentAlias);
                if (rootAlias === undefined) {
                    throw new WorkflowCatalogBuildError(
                        'integration_alias_binding_invalid',
                        `Workflow "${input.current.name}" cannot route child alias `
                        + `"${alias}" to the root workflow.`,
                    );
                }
                childRoutingEntries.push([alias, rootAlias]);
            }
            const childRouting = Object.fromEntries(childRoutingEntries);
            const canonical = Object.fromEntries(Object.entries(childRouting).sort(([left], [right]) =>
                left.localeCompare(right)
            ));
            const previous = input.routedChildren.get(child.name);
            if (previous !== undefined && stableJson(previous) !== stableJson(canonical)) {
                throw new WorkflowCatalogBuildError(
                    'child_integration_mapping_conflict',
                    `Executable closure rooted at "${input.root.name}" maps child workflow `
                    + `"${child.name}" integrations inconsistently.`,
                );
            }
            input.routedChildren.set(child.name, canonical);
            visitWorkflowIntegrationRouting({
                ...input,
                current: child,
                routing: canonical,
            });
        }
    }
    input.visiting.delete(input.current.name);
}

function integrationMappingOf(step: Readonly<Record<string, unknown>>): Readonly<Record<string, string>> {
    return isRecord(step.integrations)
        ? Object.fromEntries(Object.entries(step.integrations).filter((entry): entry is [string, string] =>
            typeof entry[1] === 'string'
        ))
        : {};
}

function recordStringValue(
    record: Readonly<Record<string, string>>,
    key: string,
): string | undefined {
    const value: unknown = record[key];
    return typeof value === 'string' ? value : undefined;
}

function childWorkflowTargets(
    node: CompiledWorkflowNode,
): Array<Readonly<{
    workflowName: string;
    location: string;
    mapping: Readonly<Record<string, string>>;
}>> {
    const definition = node.definition;
    if ('workflow' in definition) {
        return [{
            workflowName: definition.workflow,
            location: `child step "${node.id}"`,
            mapping: integrationMappingOf(definition),
        }];
    }
    if ('forEach' in definition) {
        return [{
            workflowName: definition.forEach.workflow,
            location: `forEach step "${node.id}"`,
            mapping: integrationMappingOf(definition.forEach),
        }];
    }
    if ('repeat' in definition) {
        return [{
            workflowName: definition.repeat.workflow,
            location: `repeat step "${node.id}"`,
            mapping: integrationMappingOf(definition.repeat),
        }];
    }
    if (!('branch' in definition)) return [];
    const targets = [
        ...definition.branch.cases.map((branchCase) => branchCase.target),
        ...(definition.branch.default === undefined ? [] : [definition.branch.default]),
    ];
    return targets.flatMap((target, index) => 'workflow' in target ? [{
        workflowName: target.workflow,
        location: `branch step "${node.id}" target ${index + 1}`,
        mapping: integrationMappingOf(target),
    }] : []);
}

function canAccessPackage(
    packageRecord: PackageRecord,
    targetPackageName: string,
): boolean {
    const packageName = packageRecord.discovered.manifest.name;
    return targetPackageName === packageName
        || packageRecord.dependencyNames.includes(targetPackageName);
}

function validateChildWorkflowGraph(
    workflows: readonly BuiltWorkflowCatalogWorkflow[],
): void {
    const workflowsByName = new Map(workflows.map((workflow) => [
        workflow.name,
        workflow,
    ]));
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const stack: string[] = [];

    const visit = (workflowName: string): void => {
        if (visited.has(workflowName)) return;
        if (visiting.has(workflowName)) {
            const cycleStart = stack.indexOf(workflowName);
            const cycle = [...stack.slice(cycleStart), workflowName];
            throw new WorkflowCatalogBuildError(
                'child_workflow_cycle',
                `Workflow child graph contains a cycle: ${cycle.join(' -> ')}.`,
            );
        }
        const workflow = workflowsByName.get(workflowName);
        if (workflow === undefined) return;
        visiting.add(workflowName);
        stack.push(workflowName);
        for (const child of workflow.childWorkflowBindings) {
            visit(child.workflowName);
        }
        stack.pop();
        visiting.delete(workflowName);
        visited.add(workflowName);
    };

    for (const workflow of workflows) visit(workflow.name);
}

function validateConcurrentForEachSuspension(
    workflows: readonly BuiltWorkflowCatalogWorkflow[],
): void {
    const workflowsByName = new Map(workflows.map((workflow) => [
        workflow.name,
        workflow,
    ]));
    const suspensionMemo = new Map<string, boolean>();

    const workflowMaySuspend = (
        workflowName: string,
        visiting: ReadonlySet<string>,
    ): boolean => {
        const cached = suspensionMemo.get(workflowName);
        if (cached !== undefined) return cached;
        if (visiting.has(workflowName)) return true;
        const workflow = workflowsByName.get(workflowName);
        if (workflow === undefined) return true;
        const nestedVisiting = new Set(visiting);
        nestedVisiting.add(workflowName);
        const suspends = workflow.graph.nodes.some((node) => {
            const step = node.definition;
            if ('questionSet' in step) return true;
            if ('tool' in step && step.mutation !== null) return true;
            if ('workflow' in step) {
                return step.execution === 'persistedChild'
                    || workflowMaySuspend(step.workflow, nestedVisiting);
            }
            if ('forEach' in step) {
                return step.forEach.execution === 'persistedChild'
                    || workflowMaySuspend(step.forEach.workflow, nestedVisiting);
            }
            if ('repeat' in step) return true;
            if (!('branch' in step)) return false;
            const targets = [
                ...step.branch.cases.map(({target}) => target),
                ...(step.branch.default === undefined ? [] : [step.branch.default]),
            ];
            return targets.some((target) =>
                'workflow' in target
                && (
                    target.execution === 'persistedChild'
                    || workflowMaySuspend(target.workflow, nestedVisiting)
                )
            );
        });
        suspensionMemo.set(workflowName, suspends);
        return suspends;
    };

    for (const workflow of workflows) {
        for (const node of workflow.graph.nodes) {
            const step = node.definition;
            if (!('forEach' in step) || step.forEach.maxConcurrency <= 1) continue;
            if (step.forEach.execution === 'persistedChild') continue;
            const suspends = workflowMaySuspend(
                step.forEach.workflow,
                new Set([workflow.name]),
            );
            if (!suspends) continue;
            throw new WorkflowCatalogBuildError(
                'concurrent_suspending_foreach',
                `Workflow "${workflow.name}" forEach step "${step.id}" targets child `
                + `"${step.forEach.workflow}" whose execution graph can suspend; `
                + 'maxConcurrency must be 1.',
            );
        }
    }
}

function buildCatalogPackage(packageRecord: PackageRecord): BuiltWorkflowCatalogPackage {
    const {discovered} = packageRecord;
    return {
        name: discovered.manifest.name,
        version: discovered.manifest.version,
        engineRange: discovered.manifest.engineRange,
        dependencies: packageRecord.dependencyNames,
        dependencyOrder: packageRecord.dependencyOrder,
        manifestSha256: discovered.manifestSha256,
        inventorySha256: discovered.inventorySha256,
        normalizedInventorySha256: discovered.normalizedInventorySha256,
        packageSnapshotSha256: discovered.snapshotSha256,
        workflowNames: discovered.workflows
            .filter((workflow) => workflow.internal === undefined)
            .map((workflow) => workflow.name)
            .sort(compareStrings),
        contractIds: discovered.contracts
            .map((contract) => contract.contractId)
            .sort(compareStrings),
        integrationIds: discovered.integrations
            .map((integration) => integration.id)
            .sort(compareStrings),
    };
}

function buildCatalogContract(owner: ContractOwner): BuiltWorkflowCatalogContract {
    const identity = createWorkflowContractSchemaIdentity(
        owner.contract.contractId,
        stableSha256(owner.contract.schema),
    );
    return {
        contractId: identity.contractId,
        packageName: owner.packageRecord.discovered.manifest.name,
        packageVersion: owner.packageRecord.discovered.manifest.version,
        relativePath: owner.contract.relativePath,
        schemaSha256: owner.contract.schemaSha256,
        schemaDigest: identity.schemaDigest,
        effectiveSchemaId: identity.effectiveSchemaId,
        schema: owner.contract.schema,
    };
}

function buildCatalogIntegration(owner: IntegrationOwner): BuiltWorkflowCatalogIntegration {
    return {
        id: owner.integration.id,
        packageName: owner.packageRecord.discovered.manifest.name,
        packageVersion: owner.packageRecord.discovered.manifest.version,
        relativePath: owner.integration.relativePath,
        yamlSha256: owner.integration.yamlSha256,
        metadataDigest: owner.integration.metadataDigest,
        metadata: owner.integration.metadata,
    };
}

function compareContractBindings(
    left: BuiltWorkflowContractBinding,
    right: BuiltWorkflowContractBinding,
): number {
    return compareStrings(left.usage, right.usage)
        || compareStrings(left.stepId ?? '', right.stepId ?? '')
        || compareStrings(left.contractId, right.contractId);
}

function compareStrings(left: string, right: string): number {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
}
