import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import {AgentConfigService} from '../../agent-configs/agent-config.service';
import {agentToolNames} from '../../agent-configs/schemas/agent-config.schema';
import {TeamModulePolicyService, type ModuleKind} from '../../modules';
import {assertToolWorkflowVisibility} from '../../mcp/tools/tool-surfaces';
import {
    createExactPackageModuleZodContractRegistry,
    packageDescriptorIntegrationIds,
    type LoadedPackageDescriptor,
    type LoadedPackageModule,
    type PackageModuleRegistries,
    type PackageRuntimeBinding,
} from '../catalog/package-module-loader';
import {PackageRuntimeRegistryService} from '../catalog/package-runtime-registry.service';
import {
    type ActiveWorkflowDefinition,
    WorkflowCatalogRegistryService,
    type WorkflowCatalogContract,
    type WorkflowCatalogSnapshot,
} from '../catalog/workflow-catalog-registry.service';
import {createWorkflowContractSchemaIdentity} from '../catalog/workflow-contract-schema-identity';
import {
    assertWorkflowForkAgentParity,
    materializeWorkflowLocalAgentDefinition,
    resolveWorkflowAgentLlmBinding,
    WorkflowCatalogAgentConfigSchema,
    type MaterializedWorkflowLocalAgent,
    type WorkflowCatalogAgentConfig,
    type WorkflowAgentLlmBinding,
    type WorkflowForkParityStep,
} from '../engine/agent-llm-resolution';
import {
    compileParsedDynamicWorkflowDsl,
    compileParsedWorkflowDsl,
    type WorkflowResolvedToolDescriptor,
} from '../engine/compiler';
import {validateWorkflowCatalogContractCompatibility} from '../engine/contract-compatibility';
import type {CompiledWorkflowGraph} from '../engine/compiled-workflow';
import {stableSha256, WorkflowNameSchema} from '../engine/common';
import {
    materializeDynamicWorkflowDsl,
    type MaterializedDynamicWorkflowDsl,
    type WorkflowDsl,
} from '../engine/dsl';
import {compileDynamicWorkflowScriptEnvironment} from './dynamic-workflow-script-environment';
import {isDynamicWorkflowAuthorableAgent} from './dynamic-workflow-agent-policy';
import {
    WORKFLOW_ENGINE_RESERVED_CONTRACT_IDS,
    WORKFLOW_ENGINE_ZOD_SCHEMAS,
    resolveWorkflowEngineTool,
    resolveWorkflowEngineToolCompilationDescriptor,
    workflowEngineContractArtifact,
} from '../catalog/workflow-engine-tool-catalog';
import {
    DYNAMIC_WORKFLOW_MAX_ACTIONS,
    DYNAMIC_WORKFLOW_MAX_ARRAY_ITEMS,
    DYNAMIC_WORKFLOW_MAX_CAPABILITY_BINDINGS,
    DYNAMIC_WORKFLOW_MAX_CONTRACTS,
    DYNAMIC_WORKFLOW_MAX_DIRECT_CHILDREN,
    DYNAMIC_WORKFLOW_MAX_EDGES,
    DYNAMIC_WORKFLOW_MAX_JSON_DEPTH,
    DYNAMIC_WORKFLOW_MAX_JSON_NODES,
    DYNAMIC_WORKFLOW_MAX_OBJECT_PROPERTIES,
    DYNAMIC_WORKFLOW_MAX_REACHABLE_DEFINITIONS,
    DYNAMIC_WORKFLOW_MAX_STEPS,
    DynamicWorkflowContractArtifactSchema,
    DynamicWorkflowOwnerSchema,
    DynamicWorkflowSourceSchema,
    compiledDefinition,
    type DynamicWorkflowCapabilityBinding,
    type DynamicWorkflowContractArtifact,
    type DynamicWorkflowOwner,
    type DynamicWorkflowReachableDefinition,
    type DynamicWorkflowRequiredPackageModule,
    type ValidateDynamicWorkflowInput,
    type ValidatedDynamicWorkflow,
} from './dynamic-workflow.contracts';

const FORBIDDEN_ROOT_FIELDS = new Set(['internal', 'public', 'visibility']);
const FORBIDDEN_EXACT_KEYS = new Set([
    'auth',
    'authentication',
    'authorization',
    'connection',
    'connectionbinding',
    'connectionbindings',
    'credential',
    'credentialbinding',
    'credentialbindings',
    'credentials',
    'secret',
    'secrets',
    'token',
]);
const FORBIDDEN_SUFFIXES = [
    'accesstoken',
    'apikey',
    'apitoken',
    'authorizationheader',
    'authtoken',
    'bearertoken',
    'clientcertificate',
    'clientid',
    'clientsecret',
    'connectionid',
    'connectionname',
    'connectionref',
    'credentialid',
    'credentialname',
    'credentialref',
    'passphrase',
    'password',
    'privatekey',
    'refreshtoken',
    'secretkey',
    'secretref',
    'secretvalue',
    'signingkey',
    'subscriptionid',
    'subscriptionref',
] as const;

type JsonObject = Readonly<Record<string, unknown>>;
type ResolvedDynamicWorkflowAgent = Readonly<{
    config: WorkflowCatalogAgentConfig;
    source: 'local' | 'catalog';
}>;

function dynamicAgentIntegrationProviders(
    agent: WorkflowCatalogAgentConfig,
    packages: PackageModuleRegistries,
): readonly string[] {
    const providers = new Set<string>(agent.requiredIntegrations);
    for (const toolName of agentToolNames(agent.tools)) {
        const loaded = packages.tools.get(toolName);
        if (loaded !== undefined) {
            const module = requiredOwningModule(packages, loaded.binding);
            for (const provider of packageDescriptorIntegrationIds(module, loaded.descriptor)) {
                providers.add(provider);
            }
            continue;
        }
        for (const provider of resolveWorkflowEngineToolCompilationDescriptor(
            toolName,
            agent.name,
        )?.integrationIds ?? []) {
            providers.add(provider);
        }
    }
    return [...providers].sort();
}

/**
 * The agent configurations a dynamic workflow can name, before the graph is
 * compiled. Local declarations that fail to materialize are dropped: agent
 * resolution reports those precisely once the graph exists.
 */
function declaredDynamicAgentConfigs(
    workflow: WorkflowDsl,
    globalAgents: readonly WorkflowCatalogAgentConfig[],
): ReadonlyMap<string, WorkflowCatalogAgentConfig> {
    const agents = new Map(globalAgents.map((agent) => [agent.name, agent]));
    for (const definition of workflow.agents.definitions) {
        try {
            const local = materializeWorkflowLocalAgentDefinition(definition);
            agents.set(local.config.name, local.config);
        } catch {
            continue;
        }
    }
    return agents;
}

function integrationMappingOf(
    definition: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> {
    const integrations = definition.integrations;
    if (integrations === null || typeof integrations !== 'object' || Array.isArray(integrations)) {
        return {};
    }
    return Object.fromEntries(Object.entries(integrations).filter((entry): entry is [string, string] =>
        typeof entry[1] === 'string'
    ));
}

function integrationAliasValue(
    mapping: Readonly<Record<string, string>>,
    alias: string,
): string | undefined {
    const value: unknown = mapping[alias];
    return typeof value === 'string' ? value : undefined;
}

function compiledChildWorkflowTargets(
    node: CompiledWorkflowGraph['nodes'][number],
): readonly Readonly<{workflowName: string; mapping: Readonly<Record<string, string>>}>[] {
    const definition = node.definition;
    if ('workflow' in definition) {
        return [{workflowName: definition.workflow, mapping: integrationMappingOf(definition)}];
    }
    if ('forEach' in definition) {
        return [{workflowName: definition.forEach.workflow, mapping: integrationMappingOf(definition.forEach)}];
    }
    if ('repeat' in definition) {
        return [{workflowName: definition.repeat.workflow, mapping: integrationMappingOf(definition.repeat)}];
    }
    if (!('branch' in definition)) return [];
    return [
        ...definition.branch.cases.map((branchCase) => branchCase.target),
        ...(definition.branch.default === undefined ? [] : [definition.branch.default]),
    ].flatMap((target) => 'workflow' in target
        ? [{workflowName: target.workflow, mapping: integrationMappingOf(target)}]
        : []);
}

export class DynamicWorkflowValidationError extends Error {
    public constructor(
        public readonly code:
            | 'invalid_source'
            | 'forbidden_source'
            | 'definition_quota_exceeded'
            | 'catalog_unavailable'
            | 'capability_denied'
            | 'compilation_failed'
            | 'catalog_changed',
        message: string,
        public readonly path: readonly (string | number)[] = [],
        public readonly cause?: unknown,
    ) {
        super(message);
        this.name = 'DynamicWorkflowValidationError';
    }
}

@Injectable()
export class DynamicWorkflowCompilerService {
    public constructor(
        private readonly catalog: WorkflowCatalogRegistryService,
        private readonly packages: PackageRuntimeRegistryService,
        private readonly agents: AgentConfigService,
        private readonly modules: TeamModulePolicyService,
    ) {}

    async validate(input: ValidateDynamicWorkflowInput): Promise<ValidatedDynamicWorkflow> {
        return this.validateSource(input);
    }

    async validateManaged(input: Readonly<{
        ownerUserId: string;
        ownerTeamId: string;
        source: Readonly<Record<string, unknown>>;
        executionName: string;
    }>): Promise<ValidatedDynamicWorkflow> {
        return this.validateSource(input, WorkflowNameSchema.parse(input.executionName));
    }

    private async validateSource(
        input: Pick<ValidateDynamicWorkflowInput, 'ownerUserId' | 'ownerTeamId' | 'source'>,
        managedName?: string,
    ): Promise<ValidatedDynamicWorkflow> {
        const owner = DynamicWorkflowOwnerSchema.parse({
            ownerUserId: input.ownerUserId,
            ownerTeamId: input.ownerTeamId,
        });
        const source = parseAndBoundSource(input.source);
        const displayName = WorkflowNameSchema.parse(source.name);
        const description = typeof source.description === 'string' ? source.description : null;
        assertSafeSource(source);

        const catalog = await this.requireActiveCatalog();
        const packages = this.requireActivePackages();
        const packageEpoch = this.packages.activationEpoch();
        const globalAgents = this.agents.listAll()
            .map((agent) => WorkflowCatalogAgentConfigSchema.parse(agent))
            .filter(isDynamicWorkflowAuthorableAgent)
            .sort((left, right) => left.name.localeCompare(right.name));
        const globalAgentsDigest = stableSha256(globalAgents);
        const sourceDigest = stableSha256(source);
        const internalNameDigest = stableSha256({
            source,
            catalogSnapshotHash: catalog.catalogSnapshotHash,
            packageActivationDigest: packages.activationDigest,
            agents: globalAgents.map((agent) => ({
                name: agent.name,
                digest: stableSha256(agent),
            })),
        });
        const internalName = managedName ?? `dynamic-${internalNameDigest.slice('sha256:'.length)}`;
        const materialized = materializeInternalWorkflow(source, internalName);
        assertDynamicWorkflowPolicy(materialized.workflow);

        const directChildNames = collectLiteralChildWorkflowNames(materialized.workflow.steps);
        if (directChildNames.length > DYNAMIC_WORKFLOW_MAX_DIRECT_CHILDREN) {
            throw forbidden(
                `Dynamic workflow has more than ${DYNAMIC_WORKFLOW_MAX_DIRECT_CHILDREN} direct children.`,
                ['steps'],
            );
        }
        const directChildren = await this.resolveDirectChildren(
            directChildNames,
            owner,
            catalog,
        );
        const reachable = await this.resolveReachableDefinitions(directChildren, catalog);
        const contractUniverse = await this.collectContractUniverse(
            catalog,
            packages,
            materialized,
            reachable,
        );
        const contractUniverseById = new Map(
            contractUniverse.map((artifact) => [artifact.contractId, artifact.schema] as const),
        );
        const zodContracts = createExactPackageModuleZodContractRegistry(
            packages.modules,
            WORKFLOW_ENGINE_ZOD_SCHEMAS,
            Object.fromEntries(contractUniverseById),
        );
        const contractIdentities = new Map(
            contractUniverse.map((artifact) => [artifact.contractId, {
                contractId: artifact.contractId,
                schemaDigest: artifact.schemaDigest,
            }] as const),
        );
        const childOutputContracts = new Map(
            directChildren.map((definition) => [
                definition.name,
                definition.compiledGraph.outputSchema,
            ] as const),
        );
        const childrenByName = new Map(reachable.map((definition) => [
            definition.name,
            definition,
        ]));
        const declaredAgentsByName = declaredDynamicAgentConfigs(
            materialized.workflow,
            globalAgents,
        );

        let graph;
        try {
            const compile: typeof compileParsedDynamicWorkflowDsl = managedName === undefined
                ? compileParsedDynamicWorkflowDsl
                : (input, options) => compileParsedWorkflowDsl(
                    input.workflow, options, input.actionApprovalModes,
                );
            graph = compile(materialized, {
                deferExpressionTypeCheckingToContractValidation: true,
                resolveToolDescriptor: ({toolId}) => {
                    const engine = resolveWorkflowEngineTool(toolId);
                    const loaded = packages.tools.get(toolId);
                    if (engine !== null && loaded !== undefined) {
                        throw new DynamicWorkflowValidationError(
                            'catalog_unavailable',
                            `Workflow Tool "${toolId}" has multiple authorities.`,
                        );
                    }
                    if (engine !== null) {
                        return resolveWorkflowEngineToolCompilationDescriptor(
                            toolId,
                            internalName,
                        );
                    }
                    if (loaded === undefined) return undefined;
                    this.assertPackageCapability(owner, loaded, 'tool');
                    if (!loaded.descriptor.surfaces.includes('workflow')) {
                        throw forbidden(
                            `Tool "${toolId}" does not expose the workflow surface.`,
                        );
                    }
                    assertToolWorkflowVisibility(
                        loaded.descriptor.visibility,
                        internalName,
                        toolId,
                        forbidden,
                    );
                    return packageToolDescriptor(packages, loaded);
                },
                resolveIntegrationRequirements: (request) => {
                    if (request.kind === 'child') {
                        return childrenByName.get(request.childWorkflowName)
                            ?.compiledGraph.integrations ?? {};
                    }
                    const agent = declaredAgentsByName.get(request.agentName);
                    if (agent === undefined) return {};
                    return Object.fromEntries(
                        dynamicAgentIntegrationProviders(agent, packages)
                            .map((provider) => [provider, provider]),
                    );
                },
                resolveZodEnvironment: (request) => compileDynamicWorkflowScriptEnvironment({
                    request,
                    registry: zodContracts,
                    contractIdentities,
                    contractSchemas: contractUniverseById,
                    childOutputContracts,
                }),
            });
        } catch (error) {
            if (error instanceof DynamicWorkflowValidationError) throw error;
            throw new DynamicWorkflowValidationError(
                'compilation_failed',
                error instanceof Error ? error.message : 'Dynamic workflow compilation failed.',
                [],
                error,
            );
        }
        assertCompiledBounds(
            graph.nodes.length,
            graph.edges.length,
            graph.effects.length,
            graph.nodes.filter((node) =>
                node.kind === 'tool' && node.toolDescriptor?.effect === 'mutation'
            ).length,
        );
        assertAgentOutputSchemasAreRequired(graph, contractUniverseById);

        const contractArtifacts = selectContractClosure(contractUniverse, [
            graph,
            ...reachable.map(({compiledGraph}) => compiledGraph),
            ...materialized.inlineContracts.map(({contractId}) => contractId),
        ]);
        const contractsById = new Map(
            contractArtifacts.map((artifact) => [artifact.contractId, artifact.schema] as const),
        );

        const agentResolution = this.resolveAgents(
            materialized.workflow,
            graph,
            globalAgents,
            packages,
            owner,
        );
        this.assertIntegrationAliasBindings(
            graph,
            agentResolution.resolvedAgents,
            reachable,
            packages,
            owner,
        );
        const engineContracts = WORKFLOW_ENGINE_RESERVED_CONTRACT_IDS.flatMap((contractId) => {
            const artifact = workflowEngineContractArtifact(contractId);
            return artifact === null ? [] : [artifact];
        });
        const definition = compiledDefinition(graph, {
            engineContracts,
            agents: agentResolution.agents,
            agentsDigest: stableSha256(agentResolution.agents),
            agentBindings: agentResolution.bindings,
            agentBindingsDigest: stableSha256(agentResolution.bindings),
        });
        const reachableDefinitions = reachable.map(toReachableDefinition);
        assertConcurrentForEachCannotSuspend([
            {name: internalName, graph},
            ...reachableDefinitions.map((child) => ({
                name: child.name,
                graph: child.definition.compiledGraph,
            })),
        ]);
        try {
            validateWorkflowCatalogContractCompatibility({
                contracts: contractsById,
                workflows: [
                    {name: internalName, graph},
                    ...reachableDefinitions.map((child) => ({
                        name: child.name,
                        graph: child.definition.compiledGraph,
                    })),
                ],
            });
        } catch (error) {
            throw new DynamicWorkflowValidationError(
                'compilation_failed',
                error instanceof Error
                    ? error.message
                    : 'Dynamic workflow contracts are incompatible.',
                [],
                error,
            );
        }

        const capabilityBindings = this.collectCapabilityBindings(
            graph,
            reachable,
            agentResolution.resolvedAgents,
            packages,
            owner,
        );
        const requiredPackageModules = collectRequiredPackageModules(
            capabilityBindings,
            reachable,
            packages,
        );
        const inputSchema = requiredContract(contractsById, graph.inputSchema);
        const outputSchema = requiredContract(contractsById, graph.outputSchema);
        assertSafePublishedSchema(inputSchema, 'inputSchema');
        assertSafePublishedSchema(outputSchema, 'outputSchema');

        await this.assertPublicationStable(
            catalog,
            packages.activationDigest,
            packageEpoch,
            globalAgentsDigest,
        );
        return Object.freeze({
            version: 1 as const,
            workflowName: displayName,
            description,
            source,
            sourceDigest,
            definitionDigest: graph.definitionDigest,
            graphDigest: graph.graphDigest,
            catalogSnapshotId: catalog.id,
            catalogSnapshotHash: catalog.catalogSnapshotHash,
            packageActivationDigest: packages.activationDigest,
            capabilityDigest: stableSha256(capabilityBindings),
            capabilityBindings,
            inputSchema,
            outputSchema,
            definition,
            reachableDefinitions,
            contracts: contractArtifacts,
            requiredPackageModules,
        });
    }

    private async requireActiveCatalog(): Promise<WorkflowCatalogSnapshot> {
        const snapshot = await this.catalog.getActiveSnapshot();
        if (snapshot !== null) return snapshot;
        throw new DynamicWorkflowValidationError(
            'catalog_unavailable',
            'The workflow catalog has no active snapshot.',
        );
    }

    private requireActivePackages(): PackageModuleRegistries {
        const snapshot = this.packages.activeSnapshot();
        if (snapshot !== null) return snapshot;
        throw new DynamicWorkflowValidationError(
            'catalog_unavailable',
            'The package capability catalog has no active snapshot.',
        );
    }

    private async resolveDirectChildren(
        names: readonly string[],
        owner: DynamicWorkflowOwner,
        snapshot: WorkflowCatalogSnapshot,
    ): Promise<ActiveWorkflowDefinition[]> {
        const definitions: ActiveWorkflowDefinition[] = [];
        for (const name of names) {
            const definition = await this.catalog.getActiveWorkflow(name);
            if (
                definition === null
                || definition.catalogSnapshotId !== snapshot.id
                || definition.catalogSnapshotHash !== snapshot.catalogSnapshotHash
                || !definition.entrypoint
                || !definition.compiledGraph.entrypoint
            ) {
                throw forbidden(
                    `Dynamic workflow references unavailable public workflow "${name}".`,
                );
            }
            this.assertCapability(owner, definition.packageName, 'workflow', definition.name);
            definitions.push(definition);
        }
        return definitions;
    }

    private async resolveReachableDefinitions(
        roots: readonly ActiveWorkflowDefinition[],
        snapshot: WorkflowCatalogSnapshot,
    ): Promise<ActiveWorkflowDefinition[]> {
        const definitions = new Map<string, ActiveWorkflowDefinition>();
        const pending = [...roots];
        while (pending.length > 0) {
            const current = pending.shift();
            if (current === undefined || definitions.has(current.name)) continue;
            definitions.set(current.name, current);
            if (definitions.size > DYNAMIC_WORKFLOW_MAX_REACHABLE_DEFINITIONS) {
                throw forbidden(
                    `Dynamic workflow reaches more than ${DYNAMIC_WORKFLOW_MAX_REACHABLE_DEFINITIONS} workflows.`,
                );
            }
            for (const childName of current.compiledGraph.literalChildWorkflowNames) {
                if (definitions.has(childName)) continue;
                const child = await this.catalog.getWorkflowFromSnapshot(snapshot.id, childName);
                if (
                    child === null
                    || child.catalogSnapshotHash !== snapshot.catalogSnapshotHash
                ) {
                    throw new DynamicWorkflowValidationError(
                        'catalog_unavailable',
                        `Catalog child workflow "${childName}" is missing from the exact snapshot.`,
                    );
                }
                pending.push(child);
            }
        }
        return [...definitions.values()].sort((left, right) => left.name.localeCompare(right.name));
    }

    private async collectContractUniverse(
        snapshot: WorkflowCatalogSnapshot,
        packages: PackageModuleRegistries,
        materialized: MaterializedDynamicWorkflowDsl,
        authorizedWorkflows: readonly ActiveWorkflowDefinition[],
    ): Promise<DynamicWorkflowContractArtifact[]> {
        const result = new Map<string, DynamicWorkflowContractArtifact>();
        const add = (
            contractId: string,
            schema: Readonly<Record<string, unknown>>,
            claimedDigest?: string,
        ): void => {
            const schemaDigest = stableSha256(schema);
            if (claimedDigest !== undefined && claimedDigest !== schemaDigest) {
                throw new DynamicWorkflowValidationError(
                    'catalog_unavailable',
                    `Contract "${contractId}" changed while authoring the workflow.`,
                );
            }
            const identity = createWorkflowContractSchemaIdentity(contractId, schemaDigest);
            const artifact = {
                ...identity,
                schema,
            };
            const parsed = DynamicWorkflowContractArtifactSchema.parse(artifact);
            const previous = result.get(contractId);
            if (previous !== undefined && previous.schemaDigest !== parsed.schemaDigest) {
                throw new DynamicWorkflowValidationError(
                    'catalog_unavailable',
                    `Contract identity collision for "${contractId}".`,
                );
            }
            result.set(contractId, parsed);
        };
        const catalogContracts = await this.catalog.getContractsFromSnapshot(snapshot.id);
        for (const contract of catalogContracts) addCatalogContract(add, contract);
        for (const module of packages.modules) {
            for (const descriptor of module.descriptors) {
                for (const schema of Object.values(descriptor.schemas)) {
                    add(schema.contractId, schema.jsonSchema, schema.schemaDigest);
                }
            }
        }
        for (const inline of materialized.inlineContracts) {
            add(inline.contractId, inline.schema);
        }
        for (const contractId of WORKFLOW_ENGINE_RESERVED_CONTRACT_IDS) {
            const artifact = workflowEngineContractArtifact(contractId);
            if (artifact !== null) add(
                artifact.contractId,
                artifact.jsonSchema,
                artifact.schemaDigest,
            );
        }
        for (const child of authorizedWorkflows) {
            child.engineContracts.forEach((artifact) => {
                add(
                    artifact.contractId,
                    artifact.jsonSchema,
                    artifact.schemaDigest,
                );
            });
        }
        return [...result.values()].sort((left, right) =>
            left.contractId.localeCompare(right.contractId)
        );
    }

    private resolveAgents(
        workflow: WorkflowDsl,
        graph: ValidatedDynamicWorkflow['definition']['compiledGraph'],
        globalAgents: readonly WorkflowCatalogAgentConfig[],
        packages: PackageModuleRegistries,
        owner: DynamicWorkflowOwner,
    ): Readonly<{
        agents: WorkflowCatalogAgentConfig[];
        resolvedAgents: ResolvedDynamicWorkflowAgent[];
        bindings: WorkflowAgentLlmBinding[];
    }> {
        const localAgents = new Map<string, MaterializedWorkflowLocalAgent>();
        for (const definition of workflow.agents.definitions) {
            const local = materializeWorkflowLocalAgentDefinition(definition);
            if (!isDynamicWorkflowAuthorableAgent(local.config)) {
                throw forbidden(
                    `Dynamic workflow local agent name "${local.config.name}" is host-reserved.`,
                    ['agents', 'definitions'],
                );
            }
            this.assertLocalAgentCapabilities(local.config, packages, owner);
            localAgents.set(local.config.name, local);
        }
        const globals = new Map(globalAgents.map((agent) => [agent.name, agent]));
        const selected = new Map<string, ResolvedDynamicWorkflowAgent>();
        const bindings: WorkflowAgentLlmBinding[] = [];
        const forkParitySteps: WorkflowForkParityStep[] = [];
        for (const node of graph.nodes) {
            if (!('agent' in node.definition)) continue;
            const local = localAgents.get(node.definition.agent);
            const agent = local?.config ?? globals.get(node.definition.agent);
            if (agent === undefined) {
                throw forbidden(`Unknown or unavailable agent "${node.definition.agent}".`);
            }
            selected.set(agent.name, {
                config: agent,
                source: local === undefined ? 'catalog' : 'local',
            });
            bindings.push(resolveWorkflowAgentLlmBinding({
                stepId: node.id,
                agentName: node.definition.agent,
                stepSelection: node.definition.llm,
                catalogSelection: local?.llmSelection,
                agentConfig: agent,
            }));
            forkParitySteps.push({
                stepId: node.id,
                runtimeMode: agent.runtime.mode,
                session: node.definition.session,
            });
        }
        // An authored workflow chooses its own models, so the scout/worker model
        // parity a fork needs is not something convention can be trusted for here.
        try {
            assertWorkflowForkAgentParity({
                workflowName: workflow.name,
                steps: forkParitySteps,
                bindings,
            });
        } catch (error) {
            throw forbidden(error instanceof Error ? error.message : String(error), ['steps']);
        }
        const resolvedAgents = [...selected.values()].sort((left, right) =>
            left.config.name.localeCompare(right.config.name)
        );
        return Object.freeze({
            agents: resolvedAgents.map(({config}) => config),
            resolvedAgents,
            bindings,
        });
    }

    private assertLocalAgentCapabilities(
        agent: WorkflowCatalogAgentConfig,
        packages: PackageModuleRegistries,
        owner: DynamicWorkflowOwner,
    ): void {
        for (const toolName of agentToolNames(agent.tools)) {
            const tool = packages.tools.get(toolName);
            if (tool === undefined) {
                throw forbidden(
                    `Dynamic local agent "${agent.name}" requests non-authorable tool "${toolName}".`,
                );
            }
            if (!tool.descriptor.surfaces.includes('agent')) {
                throw forbidden(
                    `Dynamic local agent "${agent.name}" requests Tool "${toolName}" `
                    + 'without the agent surface.',
                );
            }
            const allowedAgents = tool.descriptor.visibility?.allowedAgents;
            if (allowedAgents !== undefined && !allowedAgents.includes(agent.name)) {
                throw forbidden(
                    `Dynamic local agent "${agent.name}" is outside Tool "${toolName}" visibility.`,
                );
            }
            this.assertPackageCapability(owner, tool, 'tool');
        }
        for (const integrationId of agent.requiredIntegrations) {
            const integration = packages.integrations.get(integrationId);
            if (integration === undefined) {
                throw forbidden(
                    `Dynamic local agent "${agent.name}" requests unknown integration "${integrationId}".`,
                );
            }
            this.assertPackageCapability(owner, integration, 'integration');
        }
    }

    private assertIntegrationAliasBindings(
        graph: CompiledWorkflowGraph,
        resolvedAgents: readonly ResolvedDynamicWorkflowAgent[],
        reachable: readonly ActiveWorkflowDefinition[],
        packages: PackageModuleRegistries,
        owner: DynamicWorkflowOwner,
    ): void {
        for (const provider of Object.values(graph.integrations)) {
            const integration = packages.integrations.get(provider);
            if (integration === undefined) {
                throw forbidden(
                    `Dynamic workflow alias references unknown integration provider "${provider}".`,
                    ['integrations'],
                );
            }
            this.assertPackageCapability(owner, integration, 'integration');
        }
        const agentsByName = new Map(resolvedAgents.map(({config}) => [config.name, config]));
        const childrenByName = new Map(reachable.map((definition) => [
            definition.name,
            definition,
        ]));
        const routedChildren = new Map<string, Readonly<Record<string, string>>>();
        for (const node of graph.nodes) {
            if (node.toolDescriptor !== undefined) {
                this.assertExactIntegrationAliasMapping(
                    graph,
                    `Tool step "${node.id}"`,
                    node.toolDescriptor.integrationIds,
                    integrationMappingOf(node.definition),
                );
            }
            if ('agent' in node.definition) {
                const agent = agentsByName.get(node.definition.agent);
                if (agent === undefined) {
                    throw forbidden(
                        `Dynamic workflow agent step "${node.id}" has no resolved agent.`,
                        ['steps', node.id],
                    );
                }
                this.assertExactIntegrationAliasMapping(
                    graph,
                    `agent step "${node.id}"`,
                    dynamicAgentIntegrationProviders(agent, packages),
                    integrationMappingOf(node.definition),
                );
            }
            for (const target of compiledChildWorkflowTargets(node)) {
                const child = childrenByName.get(target.workflowName);
                if (child === undefined) continue;
                const childAliases = Object.keys(child.compiledGraph.integrations).sort();
                const actualAliases = Object.keys(target.mapping).sort();
                const missing = childAliases.filter((alias) => !actualAliases.includes(alias));
                const extra = actualAliases.filter((alias) => !childAliases.includes(alias));
                if (missing.length > 0 || extra.length > 0) {
                    throw forbidden(
                        `Dynamic workflow child step "${node.id}" must bind exactly child aliases `
                        + `[${childAliases.join(', ')}]; missing [${missing.join(', ')}], `
                        + `extra [${extra.join(', ')}].`,
                        ['steps', node.id, 'integrations'],
                    );
                }
                for (const childAlias of childAliases) {
                    const parentAlias = integrationAliasValue(target.mapping, childAlias);
                    if (
                        parentAlias === undefined
                        || integrationAliasValue(graph.integrations, parentAlias)
                            !== integrationAliasValue(child.compiledGraph.integrations, childAlias)
                    ) {
                        throw forbidden(
                            `Dynamic workflow child step "${node.id}" binds alias `
                            + `"${childAlias}" to an incompatible parent alias.`,
                            ['steps', node.id, 'integrations', childAlias],
                        );
                    }
                }
                const canonical = Object.fromEntries(
                    Object.entries(target.mapping).sort(([left], [right]) =>
                        left.localeCompare(right)
                    ),
                );
                const previous = routedChildren.get(child.name);
                if (previous !== undefined && stableSha256(previous) !== stableSha256(canonical)) {
                    throw forbidden(
                        `Dynamic workflow maps child "${child.name}" integrations inconsistently.`,
                        ['steps', node.id, 'integrations'],
                    );
                }
                routedChildren.set(child.name, canonical);
            }
        }
    }

    private assertExactIntegrationAliasMapping(
        graph: CompiledWorkflowGraph,
        location: string,
        expectedProviders: readonly string[],
        mapping: Readonly<Record<string, string>>,
    ): void {
        const expected = [...new Set(expectedProviders)].sort();
        const actual = Object.keys(mapping).sort();
        const missing = expected.filter((provider) => !actual.includes(provider));
        const extra = actual.filter((provider) => !expected.includes(provider));
        if (missing.length > 0 || extra.length > 0) {
            throw forbidden(
                `Dynamic workflow ${location} integration mapping must bind exactly `
                + `[${expected.join(', ')}]; missing [${missing.join(', ')}], `
                + `extra [${extra.join(', ')}].`,
                ['steps'],
            );
        }
        for (const provider of expected) {
            const alias = integrationAliasValue(mapping, provider);
            if (
                alias !== undefined
                && integrationAliasValue(graph.integrations, alias) === provider
            ) continue;
            throw forbidden(
                `Dynamic workflow ${location} binds provider "${provider}" to an incompatible `
                + 'or undeclared workflow alias.',
                ['steps'],
            );
        }
    }

    private collectCapabilityBindings(
        graph: ValidatedDynamicWorkflow['definition']['compiledGraph'],
        authorizedWorkflows: readonly ActiveWorkflowDefinition[],
        agents: readonly ResolvedDynamicWorkflowAgent[],
        packages: PackageModuleRegistries,
        owner: DynamicWorkflowOwner,
    ): DynamicWorkflowCapabilityBinding[] {
        const bindings = new Map<string, DynamicWorkflowCapabilityBinding>();
        const add = (binding: DynamicWorkflowCapabilityBinding): void => {
            bindings.set(`${binding.kind}\u0000${binding.id}\u0000${binding.descriptorDigest}`, binding);
        };
        for (const node of graph.nodes) {
            if (node.kind !== 'tool') continue;
            const descriptor = node.toolDescriptor;
            if (descriptor === undefined) {
                throw new DynamicWorkflowValidationError(
                    'compilation_failed',
                    `Compiled Tool step "${node.id}" has no exact Tool descriptor.`,
                    ['steps', node.id],
                );
            }
            const loaded = packages.tools.get(descriptor.toolId);
            if (loaded !== undefined) {
                if (loaded.descriptorDigest !== descriptor.descriptorDigest) {
                    throw new DynamicWorkflowValidationError(
                        'catalog_unavailable',
                        `Compiled Tool "${descriptor.toolId}" no longer resolves exactly.`,
                        ['steps', node.id],
                    );
                }
                add(packageCapability('tool', loaded));
                continue;
            }
            const engine = resolveWorkflowEngineTool(descriptor.toolId);
            if (
                engine === null
                || engine.descriptor.descriptorDigest !== descriptor.descriptorDigest
            ) {
                throw new DynamicWorkflowValidationError(
                    'catalog_unavailable',
                    `Compiled Tool "${descriptor.toolId}" no longer resolves exactly.`,
                    ['steps', node.id],
                );
            }
            add({
                kind: 'tool',
                id: descriptor.toolId,
                packageBinding: null,
                descriptorDigest: descriptor.descriptorDigest,
            });
        }
        for (const child of authorizedWorkflows) {
            add({
                kind: 'workflow',
                id: child.name,
                packageBinding: null,
                descriptorDigest: child.graphDigest,
            });
        }
        for (const {config: agent, source} of agents) {
            if (source === 'catalog') {
                add({
                    kind: 'agent',
                    id: agent.name,
                    packageBinding: null,
                    descriptorDigest: stableSha256(agent),
                });
            }
            for (const toolName of agentToolNames(agent.tools)) {
                const loaded = packages.tools.get(toolName);
                if (loaded !== undefined) {
                    if (!loaded.descriptor.surfaces.includes('agent')) {
                        throw new DynamicWorkflowValidationError(
                            'catalog_unavailable',
                            `Agent "${agent.name}" Tool "${toolName}" no longer exposes the agent surface.`,
                        );
                    }
                    const allowedAgents = loaded.descriptor.visibility?.allowedAgents;
                    if (allowedAgents !== undefined && !allowedAgents.includes(agent.name)) {
                        throw new DynamicWorkflowValidationError(
                            'capability_denied',
                            `Agent "${agent.name}" is outside Tool "${toolName}" visibility.`,
                        );
                    }
                    this.assertPackageCapability(owner, loaded, 'tool');
                    add(packageCapability('tool', loaded));
                }
            }
            for (const integrationId of agent.requiredIntegrations) {
                const loaded = packages.integrations.get(integrationId);
                if (loaded !== undefined) {
                    this.assertPackageCapability(owner, loaded, 'integration');
                    add(packageCapability('integration', loaded));
                }
            }
        }
        for (const binding of [...bindings.values()]) {
            if (binding.packageBinding === null) continue;
            const loaded = packages.tools.get(binding.id);
            if (loaded === undefined) continue;
            const module = requiredOwningModule(packages, loaded.binding);
            for (const integrationId of packageDescriptorIntegrationIds(
                module,
                loaded.descriptor,
            )) {
                const integration = packages.integrations.get(integrationId);
                if (integration === undefined) {
                    throw new DynamicWorkflowValidationError(
                        'catalog_unavailable',
                        `Capability "${binding.id}" requires unavailable integration "${integrationId}".`,
                    );
                }
                this.assertPackageCapability(owner, integration, 'integration');
                add(packageCapability('integration', integration));
            }
        }
        const result = [...bindings.values()].sort(compareCapabilityBindings);
        if (result.length > DYNAMIC_WORKFLOW_MAX_CAPABILITY_BINDINGS) {
            throw forbidden(
                `Dynamic workflow binds more than ${DYNAMIC_WORKFLOW_MAX_CAPABILITY_BINDINGS} capabilities.`,
            );
        }
        return result;
    }

    private assertPackageCapability(
        owner: DynamicWorkflowOwner,
        loaded: LoadedPackageDescriptor,
        kind: ModuleKind,
    ): void {
        this.assertCapability(owner, loaded.packageName, kind, loaded.descriptor.id);
    }

    private assertCapability(
        owner: DynamicWorkflowOwner,
        moduleId: string,
        kind: ModuleKind,
        capability: string,
    ): void {
        const decision = this.modules.checkAccess({
            moduleId,
            kind,
            capability,
            ...(owner.ownerTeamId === null ? {} : {teamId: owner.ownerTeamId}),
        });
        if (decision.ok) return;
        throw new DynamicWorkflowValidationError('capability_denied', decision.message);
    }

    private async assertPublicationStable(
        snapshot: WorkflowCatalogSnapshot,
        activationDigest: string,
        packageEpoch: number,
        globalAgentsDigest: string,
    ): Promise<void> {
        const current = await this.catalog.getActiveSnapshot();
        if (
            current?.id !== snapshot.id
            || current.catalogSnapshotHash !== snapshot.catalogSnapshotHash
            || this.packages.activationDigest() !== activationDigest
            || this.packages.activationEpoch() !== packageEpoch
            || stableSha256(this.agents.listAll()
                .map((agent) => WorkflowCatalogAgentConfigSchema.parse(agent))
                .filter(isDynamicWorkflowAuthorableAgent)
                .sort((left, right) => left.name.localeCompare(right.name)))
                !== globalAgentsDigest
        ) {
            throw new DynamicWorkflowValidationError(
                'catalog_changed',
                'The authorized capability catalog changed during validation; retry authoring.',
            );
        }
    }
}

function parseAndBoundSource(value: unknown): JsonObject {
    assertFiniteBoundedJson(value);
    const parsed = DynamicWorkflowSourceSchema.safeParse(value);
    if (parsed.success) return parsed.data;
    throw new DynamicWorkflowValidationError(
        'invalid_source',
        parsed.error.issues[0]?.message ?? 'Dynamic workflow source is invalid.',
        (parsed.error.issues[0]?.path ?? []).filter(
            (segment): segment is string | number => typeof segment !== 'symbol',
        ),
        parsed.error,
    );
}

function assertFiniteBoundedJson(value: unknown): void {
    const pending: Array<Readonly<{value: unknown; depth: number; path: (string | number)[]}>> = [
        {value, depth: 0, path: []},
    ];
    const visited = new WeakSet();
    let nodes = 0;
    while (pending.length > 0) {
        const current = pending.pop();
        if (current === undefined) break;
        nodes += 1;
        if (nodes > DYNAMIC_WORKFLOW_MAX_JSON_NODES) {
            throw forbidden(
                `Dynamic workflow exceeds ${DYNAMIC_WORKFLOW_MAX_JSON_NODES} JSON nodes.`,
                current.path,
            );
        }
        if (current.depth > DYNAMIC_WORKFLOW_MAX_JSON_DEPTH) {
            throw forbidden(
                `Dynamic workflow exceeds JSON depth ${DYNAMIC_WORKFLOW_MAX_JSON_DEPTH}.`,
                current.path,
            );
        }
        const nested = current.value;
        if (
            nested === null
            || typeof nested === 'string'
            || typeof nested === 'boolean'
            || (typeof nested === 'number' && Number.isFinite(nested))
        ) continue;
        if (typeof nested !== 'object') {
            throw forbidden('Dynamic workflow must contain only finite JSON values.', current.path);
        }
        if (visited.has(nested)) {
            throw forbidden('Dynamic workflow must not contain recursive object aliases.', current.path);
        }
        visited.add(nested);
        if (Array.isArray(nested)) {
            if (nested.length > DYNAMIC_WORKFLOW_MAX_ARRAY_ITEMS) {
                throw forbidden(
                    `Array exceeds ${DYNAMIC_WORKFLOW_MAX_ARRAY_ITEMS} items.`,
                    current.path,
                );
            }
            for (let index = nested.length - 1; index >= 0; index -= 1) {
                pending.push({
                    value: nested[index],
                    depth: current.depth + 1,
                    path: [...current.path, index],
                });
            }
            continue;
        }
        if (Object.getPrototypeOf(nested) !== Object.prototype) {
            throw forbidden('Dynamic workflow objects must be plain JSON objects.', current.path);
        }
        const entries = Object.entries(nested);
        if (entries.length > DYNAMIC_WORKFLOW_MAX_OBJECT_PROPERTIES) {
            throw forbidden(
                `Object exceeds ${DYNAMIC_WORKFLOW_MAX_OBJECT_PROPERTIES} properties.`,
                current.path,
            );
        }
        for (const [key, child] of entries.reverse()) {
            pending.push({
                value: child,
                depth: current.depth + 1,
                path: [...current.path, key],
            });
        }
    }
}

function assertSafeSource(source: JsonObject): void {
    for (const key of FORBIDDEN_ROOT_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(source, key)) {
            throw forbidden(`Dynamic workflow root field "${key}" is host-owned.`, [key]);
        }
    }
    const pending: Array<Readonly<{value: unknown; path: (string | number)[]}>> = [
        {value: source, path: []},
    ];
    while (pending.length > 0) {
        const current = pending.pop();
        if (current === undefined) break;
        if (Array.isArray(current.value)) {
            current.value.forEach((item, index) => pending.push({
                value: item,
                path: [...current.path, index],
            }));
            continue;
        }
        if (current.value === null || typeof current.value !== 'object') continue;
        for (const [key, value] of Object.entries(current.value)) {
            if (isForbiddenKey(key)) {
                throw forbidden(
                    `Dynamic workflow field "${key}" may select or contain credentials or secrets.`,
                    [...current.path, key],
                );
            }
            pending.push({value, path: [...current.path, key]});
        }
    }
}

function assertSafePublishedSchema(schema: JsonObject, field: string): void {
    try {
        assertSafeSource(schema);
    } catch (error) {
        if (!(error instanceof DynamicWorkflowValidationError)) throw error;
        throw forbidden(
            `Dynamic workflow ${field} exposes a credential or secret selector: ${error.message}`,
            [field, ...error.path],
        );
    }
}

function isForbiddenKey(key: string): boolean {
    const normalized = key.replace(/[^A-Za-z0-9]/gu, '').toLocaleLowerCase();
    return FORBIDDEN_EXACT_KEYS.has(normalized)
        || FORBIDDEN_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function materializeInternalWorkflow(
    source: JsonObject,
    internalName: string,
): MaterializedDynamicWorkflowDsl {
    try {
        return materializeDynamicWorkflowDsl({...source, name: internalName});
    } catch (error) {
        if (error instanceof DynamicWorkflowValidationError) throw error;
        const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
        throw new DynamicWorkflowValidationError(
            'invalid_source',
            (error instanceof z.ZodError ? missingRootFieldsDiagnostic(source, error) : null)
                ?? (error instanceof Error ? error.message : 'Dynamic workflow source is invalid.'),
            (issue?.path ?? []).filter(
                (segment): segment is string | number => typeof segment !== 'symbol',
            ),
            error,
        );
    }
}

function missingRootFieldsDiagnostic(source: JsonObject, error: z.ZodError): string | null {
    const missing = ['steps', 'returns'].filter((field) => source[field] === undefined
        && error.issues.some((issue) => issue.path.length === 1 && issue.path[0] === field));
    if (missing.length === 0) return null;
    const paths: string[] = [];
    const pending: Array<{value: unknown; pointer: string}> = [{value: source, pointer: ''}];
    let omitted = false;
    for (let index = 0; index < pending.length; index += 1) {
        const current = pending[index];
        if (current.value === null || typeof current.value !== 'object') continue;
        const entries: Array<[string, unknown]> = Object.entries(current.value);
        for (const [key, value] of entries) {
            const pointer = `${current.pointer}/${key.replace(/~/gu, '~0').replace(/\//gu, '~1')}`;
            if (Buffer.byteLength(pointer, 'utf8') > 256) {
                omitted = true;
                continue;
            }
            if (current.pointer !== '' && missing.includes(key)) {
                if (paths.length < 8) paths.push(pointer);
                else omitted = true;
            }
            if (value !== null && typeof value === 'object') {
                if (pending.length < 256) pending.push({value, pointer});
                else omitted = true;
            }
        }
    }
    return `Missing required workflow root fields: ${missing.join(', ')}. `
        + 'Declare these fields directly on the workflow object, alongside inputSchema and outputSchema. '
        + `Submitted root keys: ${boundedDiagnosticNames(Object.keys(source))}. `
        + `Nested fields with matching names (JSON pointers): ${boundedDiagnosticNames(paths)}. `
        + 'Nested fields do not satisfy root requirements; correct their placement and validate again.'
        + (omitted ? ' Nested path search was limited; additional paths may be omitted.' : '');
}

function boundedDiagnosticNames(names: readonly string[]): string {
    const shown: string[] = [];
    for (const name of names) {
        if (shown.length >= 16 || Buffer.byteLength(JSON.stringify([...shown, name]), 'utf8') > 1_024) continue;
        shown.push(name);
    }
    return JSON.stringify(shown) + (shown.length < names.length ? ` (${names.length - shown.length} omitted)` : '');
}

function assertDynamicWorkflowPolicy(workflow: WorkflowDsl): void {
    if (!workflow.entrypoint) {
        throw forbidden('Dynamic workflow roots must be launchable entrypoints.', ['entrypoint']);
    }
    if (workflow.inputValidator !== undefined) {
        throw forbidden('Dynamic workflows may not select an inputValidator.', ['inputValidator']);
    }
    if (workflow.agents.include.length > 0) {
        throw forbidden('Dynamic workflows may not include agent definitions from the filesystem.', [
            'agents',
            'include',
        ]);
    }
    if (workflow.steps.length > DYNAMIC_WORKFLOW_MAX_STEPS) {
        throw forbidden(
            `Dynamic workflow exceeds ${DYNAMIC_WORKFLOW_MAX_STEPS} steps.`,
            ['steps'],
        );
    }
}

function collectLiteralChildWorkflowNames(steps: WorkflowDsl['steps']): string[] {
    const names = new Set<string>();
    const addTarget = (target: {workflow?: string}): void => {
        if (target.workflow !== undefined) names.add(target.workflow);
    };
    for (const step of steps) {
        if ('workflow' in step) names.add(step.workflow);
        if ('forEach' in step) names.add(step.forEach.workflow);
        if ('branch' in step) {
            step.branch.cases.forEach(({target}) => {
                if ('workflow' in target) addTarget(target);
            });
            if (step.branch.default !== undefined && 'workflow' in step.branch.default) {
                addTarget(step.branch.default);
            }
        }
    }
    return [...names].sort();
}

function packageToolDescriptor(
    packages: PackageModuleRegistries,
    loaded: LoadedPackageDescriptor,
): WorkflowResolvedToolDescriptor {
    if (loaded.descriptor.kind !== 'tool') {
        throw new DynamicWorkflowValidationError(
            'catalog_unavailable',
            `Capability "${loaded.descriptor.id}" is not a Tool.`,
        );
    }
    const module = requiredOwningModule(packages, loaded.binding);
    const input = requiredDescriptorSchema(loaded, 'input');
    const output = requiredDescriptorSchema(loaded, 'output');
    return {
        effect: loaded.descriptor.effect,
        idempotent: loaded.descriptor.idempotent,
        surfaces: [...loaded.descriptor.surfaces],
        integrationIds: [...packageDescriptorIntegrationIds(module, loaded.descriptor)],
        descriptorDigest: loaded.binding.descriptorDigest,
        requiredApproval: loaded.descriptor.effect === 'mutation'
            ? loaded.descriptor.approvalFloor
            : null,
        packageRuntimeBinding: {
            ...loaded.binding,
            kind: 'tool' as const,
        },
        input: schemaIdentity(input),
        inspection: loaded.descriptor.effect === 'mutation' ? schemaIdentity(input) : null,
        output: schemaIdentity(output),
    };
}

function schemaIdentity(schema: Readonly<{
    contractId: string;
    schemaDigest: string;
    effectiveSchemaId: string;
}>): Readonly<{
    contractId: string;
    schemaDigest: string;
    effectiveSchemaId: string;
}> {
    return {
        contractId: schema.contractId,
        schemaDigest: schema.schemaDigest,
        effectiveSchemaId: schema.effectiveSchemaId,
    };
}

function requiredDescriptorSchema(
    loaded: LoadedPackageDescriptor,
    slot: 'input' | 'output',
) {
    return loaded.schemas[slot];
}

function requiredOwningModule(
    packages: PackageModuleRegistries,
    binding: PackageRuntimeBinding,
): LoadedPackageModule {
    const module = packages.modules.find((candidate) =>
        candidate.packageName === binding.packageName
        && candidate.packageVersion === binding.packageVersion
        && candidate.artifactDigest === binding.artifactDigest
    );
    if (module !== undefined) return module;
    throw new DynamicWorkflowValidationError(
        'catalog_unavailable',
        `Exact package module for capability "${binding.id}" is unavailable.`,
    );
}

function addCatalogContract(
    add: (
        contractId: string,
        schema: Readonly<Record<string, unknown>>,
        claimedDigest?: string,
    ) => void,
    contract: WorkflowCatalogContract,
): void {
    add(contract.contractId, contract.schema, contract.schemaDigest);
}

function toReachableDefinition(
    child: ActiveWorkflowDefinition,
): DynamicWorkflowReachableDefinition {
    return {
        catalogSnapshotId: child.catalogSnapshotId,
        catalogSnapshotHash: child.catalogSnapshotHash,
        packageName: child.packageName,
        packageVersion: child.packageVersion,
        name: child.name,
        graphDigest: child.graphDigest,
        inputSchema: child.inputSchema,
        outputSchema: child.outputSchema,
        definition: compiledDefinition(child.compiledGraph, {
            engineContracts: [...child.engineContracts],
            agents: [...child.agents],
            agentsDigest: child.agentsDigest,
            agentBindings: [...child.agentBindings],
            agentBindingsDigest: child.agentBindingsDigest,
        }),
    };
}

function packageCapability(
    kind: 'integration' | 'tool',
    loaded: LoadedPackageDescriptor,
): DynamicWorkflowCapabilityBinding {
    if (loaded.binding.kind !== kind) {
        throw new DynamicWorkflowValidationError(
            'catalog_unavailable',
            `Capability "${loaded.descriptor.id}" has unexpected binding kind "${loaded.binding.kind}".`,
        );
    }
    const common = {
        id: loaded.descriptor.id,
        descriptorDigest: loaded.descriptorDigest,
    };
    if (kind === 'integration') {
        return {
            ...common,
            kind,
            packageBinding: {...loaded.binding, kind},
        };
    }
    return {
        ...common,
        kind,
        packageBinding: {...loaded.binding, kind},
    };
}

function collectRequiredPackageModules(
    capabilities: readonly DynamicWorkflowCapabilityBinding[],
    reachable: readonly ActiveWorkflowDefinition[],
    packages: PackageModuleRegistries,
): DynamicWorkflowRequiredPackageModule[] {
    const keys = new Set<string>();
    const addLoadedDescriptor = (loaded: LoadedPackageDescriptor): void => {
        keys.add(packageModuleKey(loaded.binding));
        if (loaded.descriptor.kind !== 'tool') return;
        const module = requiredOwningModule(packages, loaded.binding);
        for (const integrationId of packageDescriptorIntegrationIds(
            module,
            loaded.descriptor,
        )) {
            const integration = packages.integrations.get(integrationId);
            if (integration !== undefined) keys.add(packageModuleKey(integration.binding));
        }
    };
    for (const capability of capabilities) {
        const binding = capability.packageBinding;
        if (binding !== null) keys.add(packageModuleKey(binding));
    }
    for (const child of reachable) {
        const module = packages.modules.find((candidate) =>
            candidate.packageName === child.packageName
            && candidate.packageVersion === child.packageVersion
        );
        if (module !== undefined) keys.add(packageModuleKey(module));
        for (const node of child.compiledGraph.nodes) {
            if (node.kind !== 'tool' || node.toolDescriptor === undefined) continue;
            const loaded = packages.tools.get(node.toolDescriptor.toolId);
            if (loaded !== undefined) addLoadedDescriptor(loaded);
        }
        for (const agent of child.agents) {
            for (const toolName of agentToolNames(agent.tools)) {
                const tool = packages.tools.get(toolName);
                if (tool !== undefined) addLoadedDescriptor(tool);
            }
            for (const integrationId of agent.requiredIntegrations) {
                const integration = packages.integrations.get(integrationId);
                if (integration !== undefined) keys.add(packageModuleKey(integration.binding));
            }
        }
    }
    const modulesByKey = new Map(packages.modules.map((module) => [
        packageModuleKey(module),
        module,
    ]));
    const modulesByName = new Map(packages.modules.map((module) => [
        module.packageName,
        module,
    ]));
    const pending = [...keys].sort();
    while (pending.length > 0) {
        const key = pending.shift();
        if (key === undefined) continue;
        const module = modulesByKey.get(key);
        if (module === undefined) continue;
        for (const dependencyName of module.dependencies) {
            const dependency = modulesByName.get(dependencyName);
            if (dependency === undefined) {
                throw new DynamicWorkflowValidationError(
                    'catalog_unavailable',
                    `Package "${module.packageName}" requires missing active dependency `
                    + `"${dependencyName}".`,
                );
            }
            const dependencyKey = packageModuleKey(dependency);
            if (keys.has(dependencyKey)) continue;
            keys.add(dependencyKey);
            pending.push(dependencyKey);
            pending.sort();
        }
    }
    const required = packages.modules
        .filter((module) => keys.has(packageModuleKey(module)))
        .map((module) => ({
            packageName: module.packageName,
            packageVersion: module.packageVersion,
            artifactDigest: module.artifactDigest,
            descriptorDigest: module.descriptorDigest,
            handlerDigest: module.handlerDigest,
        }))
        .sort((left, right) =>
            left.packageName.localeCompare(right.packageName)
            || left.packageVersion.localeCompare(right.packageVersion)
            || left.artifactDigest.localeCompare(right.artifactDigest)
        );
    if (required.length !== keys.size) {
        throw new DynamicWorkflowValidationError(
            'catalog_unavailable',
            'The dynamic workflow package closure is missing an exact active module artifact.',
        );
    }
    return required;
}

function packageModuleKey(binding: Readonly<{
    packageName: string;
    packageVersion: string;
    artifactDigest: string;
}>): string {
    return `${binding.packageName}\u0000${binding.packageVersion}\u0000${binding.artifactDigest}`;
}

function requiredContract(
    contracts: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
    contractId: string,
): Readonly<Record<string, unknown>> {
    const schema = contracts.get(contractId);
    if (schema !== undefined) return schema;
    throw new DynamicWorkflowValidationError(
        'catalog_unavailable',
        `Required contract "${contractId}" is unavailable.`,
    );
}

function assertCompiledBounds(
    nodes: number,
    edges: number,
    effects: number,
    mutations: number,
): void {
    if (nodes > DYNAMIC_WORKFLOW_MAX_STEPS) {
        throw forbidden(`Compiled graph exceeds ${DYNAMIC_WORKFLOW_MAX_STEPS} nodes.`);
    }
    if (edges > DYNAMIC_WORKFLOW_MAX_EDGES) {
        throw forbidden(`Compiled graph exceeds ${DYNAMIC_WORKFLOW_MAX_EDGES} edges.`);
    }
    if (effects > DYNAMIC_WORKFLOW_MAX_EDGES) {
        throw forbidden(`Compiled graph exceeds ${DYNAMIC_WORKFLOW_MAX_EDGES} effects.`);
    }
    if (mutations > DYNAMIC_WORKFLOW_MAX_ACTIONS) {
        throw forbidden(`Compiled graph exceeds ${DYNAMIC_WORKFLOW_MAX_ACTIONS} mutations.`);
    }
}

function assertConcurrentForEachCannotSuspend(
    workflows: readonly Readonly<{name: string; graph: CompiledWorkflowGraph}>[],
): void {
    const byName = new Map(workflows.map((workflow) => [workflow.name, workflow]));
    const memo = new Map<string, boolean>();
    const maySuspend = (workflowName: string, visiting: ReadonlySet<string>): boolean => {
        const cached = memo.get(workflowName);
        if (cached !== undefined) return cached;
        if (visiting.has(workflowName)) return true;
        const workflow = byName.get(workflowName);
        if (workflow === undefined) return true;
        const nestedVisiting = new Set(visiting);
        nestedVisiting.add(workflowName);
        const suspends = workflow.graph.nodes.some((node) => {
            const step = node.definition;
            if ('questionSet' in step) return true;
            if (node.kind === 'tool' && node.toolDescriptor?.effect === 'mutation') return true;
            if ('workflow' in step) {
                return step.execution === 'persistedChild'
                    || maySuspend(step.workflow, nestedVisiting);
            }
            if ('forEach' in step) {
                return step.forEach.execution === 'persistedChild'
                    || maySuspend(step.forEach.workflow, nestedVisiting);
            }
            if (!('branch' in step)) return false;
            const targets = [
                ...step.branch.cases.map(({target}) => target),
                ...(step.branch.default === undefined ? [] : [step.branch.default]),
            ];
            return targets.some((target) =>
                'workflow' in target
                && (
                    target.execution === 'persistedChild'
                    || maySuspend(target.workflow, nestedVisiting)
                )
            );
        });
        memo.set(workflowName, suspends);
        return suspends;
    };
    for (const workflow of workflows) {
        for (const node of workflow.graph.nodes) {
            const step = node.definition;
            if (!('forEach' in step) || step.forEach.maxConcurrency <= 1) continue;
            if (step.forEach.execution === 'persistedChild') continue;
            if (!maySuspend(step.forEach.workflow, new Set([workflow.name]))) continue;
            throw forbidden(
                `Workflow "${workflow.name}" forEach step "${step.id}" targets a child `
                + 'that can suspend; maxConcurrency must be 1.',
                ['steps', node.id, 'forEach', 'maxConcurrency'],
            );
        }
    }
}

const AGENT_OUTPUT_NON_SCHEMA_KEYS = new Set([
    'const',
    'default',
    'enum',
    'examples',
    'required',
]);

function assertAgentOutputSchemasAreRequired(
    graph: CompiledWorkflowGraph,
    contracts: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
): void {
    for (const node of graph.nodes) {
        if (!('agent' in node.definition)) continue;
        const schema = contracts.get(node.definition.outputSchema);
        if (schema === undefined) continue;
        const optional = findOptionalSchemaProperty(schema, []);
        if (optional === null) continue;
        throw forbidden(
            `Agent step "${node.id}" output contract "${node.definition.outputSchema}" has `
            + `optional property "${optional}"; every structured-output property must be required.`,
            ['steps', node.id, 'outputSchema'],
        );
    }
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
    if (!isJsonObject(schema)) return null;
    const properties = schema.properties;
    if (isJsonObject(properties)) {
        const required = new Set(
            Array.isArray(schema.required)
                ? schema.required.filter((name): name is string => typeof name === 'string')
                : [],
        );
        for (const key of Object.keys(properties).sort()) {
            if (!required.has(key)) return [...path, key].join('.');
        }
        for (const key of Object.keys(properties).sort()) {
            const optional = findOptionalSchemaProperty(properties[key], [...path, key]);
            if (optional !== null) return optional;
        }
    }
    for (const key of Object.keys(schema).sort()) {
        if (key === 'properties' || AGENT_OUTPUT_NON_SCHEMA_KEYS.has(key)) continue;
        const optional = findOptionalSchemaProperty(schema[key], path);
        if (optional !== null) return optional;
    }
    return null;
}

function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function selectContractClosure(
    universe: readonly DynamicWorkflowContractArtifact[],
    roots: readonly unknown[],
): DynamicWorkflowContractArtifact[] {
    const byId = new Map(universe.map((artifact) => [artifact.contractId, artifact] as const));
    const selected = new Map<string, DynamicWorkflowContractArtifact>();
    const pending = new Set<string>();
    const collectReferences = (value: unknown): void => {
        if (typeof value === 'string') {
            const [contractId] = value.split('#', 1) as [string];
            if (byId.has(contractId)) pending.add(contractId);
            return;
        }
        if (Array.isArray(value)) {
            value.forEach(collectReferences);
            return;
        }
        if (!isJsonObject(value)) return;
        Object.values(value).forEach(collectReferences);
    };
    roots.forEach(collectReferences);
    while (pending.size > 0) {
        const [contractId] = [...pending].sort() as [string, ...string[]];
        pending.delete(contractId);
        if (selected.has(contractId)) continue;
        const artifact = byId.get(contractId);
        if (artifact === undefined) continue;
        selected.set(contractId, artifact);
        collectReferences(artifact.schema);
        if (selected.size + pending.size > DYNAMIC_WORKFLOW_MAX_CONTRACTS) {
            throw forbidden(
                `Dynamic workflow contract closure exceeds ${DYNAMIC_WORKFLOW_MAX_CONTRACTS} contracts.`,
            );
        }
    }
    return [...selected.values()].sort((left, right) =>
        left.contractId.localeCompare(right.contractId)
    );
}

function compareCapabilityBindings(
    left: DynamicWorkflowCapabilityBinding,
    right: DynamicWorkflowCapabilityBinding,
): number {
    return left.kind.localeCompare(right.kind)
        || left.id.localeCompare(right.id)
        || left.descriptorDigest.localeCompare(right.descriptorDigest);
}

function forbidden(
    message: string,
    path: readonly (string | number)[] = [],
): DynamicWorkflowValidationError {
    return new DynamicWorkflowValidationError('forbidden_source', message, path);
}
