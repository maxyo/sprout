import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import {
    type CompiledWorkflowGraph,
    isCompiledWorkflowEntrypoint,
} from '../engine/compiled-workflow';
import type {
    WorkflowCatalogAgentConfig,
    WorkflowAgentLlmBinding,
} from '../engine/agent-llm-resolution';
import {
    ContractIdSchema,
    stableSha256,
    WORKFLOW_ENGINE_VERSION,
    WorkflowNameSchema,
} from '../engine/common';
import type {WorkflowEngineContractArtifact} from './workflow-engine-tool-catalog';
import type {
    BuiltWorkflowCatalog,
    BuiltWorkflowCatalogContract,
    BuiltWorkflowCatalogPackage,
    BuiltWorkflowCatalogWorkflow,
} from './workflow-catalog-builder';
import {
    NpmPackageNameSchema,
    WorkflowCatalogPackagePolicySnapshotSchema,
    type WorkflowCatalogPackagePolicySnapshot,
} from './workflow-catalog-package-policy';
import {
    snapshotPackageModuleArtifact,
    type LoadedPackageModule,
    type PackageModuleArtifactSnapshot,
} from './package-module-loader';

export const WorkflowCatalogPackagePolicySchema = z.object({
    packageName: NpmPackageNameSchema,
    ...WorkflowCatalogPackagePolicySnapshotSchema.shape,
}).strict().superRefine((source, context) => {
    if (source.packagePolicyDigest !== stableSha256(source.packageRuntimePolicy)) {
        context.addIssue({
            code: 'custom',
            path: ['packagePolicyDigest'],
            message: 'must match the canonical package runtime policy',
        });
    }
});

export type WorkflowCatalogPackagePolicy = z.infer<typeof WorkflowCatalogPackagePolicySchema>;

export type ActivateWorkflowCatalogInput = {
    catalog: BuiltWorkflowCatalog;
    packagePolicies: readonly WorkflowCatalogPackagePolicy[];
    packageModules?: readonly LoadedPackageModule[];
    sourceConfigDigest?: string;
    builtAt?: Date;
};

export type WorkflowCatalogSnapshot = {
    id: string;
    catalogSnapshotHash: string;
    status: 'active';
    engineVersion: string;
    sourceConfigDigest: string;
    builtAt: Date;
    activatedAt: Date;
};

export type WorkflowCatalogItem = {
    managedTeamId?: string;
    displayName?: string;
    id: string;
    catalogSnapshotId: string;
    catalogSnapshotHash: string;
    packageName: string;
    packageVersion: string;
    name: string;
    entrypoint: boolean;
    description: string | null;
    goal: string | null;
    assistantGuide: CompiledWorkflowGraph['assistantGuide'];
    integrations?: CompiledWorkflowGraph['integrations'];
    sourcePath: string;
    yamlDigest: string;
    graphDigest: string;
    inputSchema: Readonly<Record<string, unknown>>;
    outputSchema: Readonly<Record<string, unknown>>;
    packageRuntimePolicy: WorkflowCatalogPackagePolicySnapshot['packageRuntimePolicy'];
    packagePolicyDigest: string;
    builtAt: Date;
};

export type ActiveWorkflowDefinition = WorkflowCatalogItem & {
    managedTeamId?: string;
    compiledGraph: CompiledWorkflowGraph;
    engineContracts: readonly WorkflowEngineContractArtifact[];
    agents: readonly WorkflowCatalogAgentConfig[];
    agentsDigest: string;
    agentBindings: readonly WorkflowAgentLlmBinding[];
    agentBindingsDigest: string;
};

export type WorkflowCatalogContract = {
    id: string;
    catalogSnapshotId: string;
    packageName: string;
    packageVersion: string;
    contractId: string;
    sourcePath: string;
    schemaDigest: string;
    effectiveSchemaId: string;
    schema: Readonly<Record<string, unknown>>;
    builtAt: Date;
};

type LiveCatalog = Readonly<{
    snapshot: WorkflowCatalogSnapshot;
    workflows: readonly ActiveWorkflowDefinition[];
    workflowsByName: ReadonlyMap<string, ActiveWorkflowDefinition>;
    contracts: readonly WorkflowCatalogContract[];
    contractsById: ReadonlyMap<string, WorkflowCatalogContract>;
    packageModules: readonly PackageModuleArtifactSnapshot[];
}>;

@Injectable()
export class WorkflowCatalogRegistryService {
    private readonly managedSnapshots = new Map<string, Readonly<{
        definitions: readonly ActiveWorkflowDefinition[];
        contracts: readonly WorkflowCatalogContract[];
        artifacts: readonly PackageModuleArtifactSnapshot[];
    }>>();
    private readonly managedEntrypoints = new Map<string, ActiveWorkflowDefinition>();

    registerManagedSnapshot(input: Readonly<{
        id: string;
        definitions: readonly ActiveWorkflowDefinition[];
        contracts: readonly WorkflowCatalogContract[];
        artifacts: readonly PackageModuleArtifactSnapshot[];
        rootName: string;
        active: boolean;
    }>): void {
        if (!input.id.startsWith('managed:')) throw new Error('Invalid managed snapshot identity.');
        const root = input.definitions.find((definition) => definition.name === input.rootName);
        if (root === undefined || root.managedTeamId === undefined) {
            throw new Error('Managed snapshot requires an explicitly scoped root.');
        }
        this.managedSnapshots.set(input.id, Object.freeze({...input}));
        if (input.active) this.managedEntrypoints.set(root.name, root);
        else this.managedEntrypoints.delete(root.name);
    }

    clearManagedEntrypoints(workflowId: string): void {
        const prefix = `managed:${workflowId}:`;
        for (const [name, definition] of this.managedEntrypoints) {
            if (definition.catalogSnapshotId.startsWith(prefix)) this.managedEntrypoints.delete(name);
        }
    }
    private live: LiveCatalog | null = null;

    activate(input: ActivateWorkflowCatalogInput): Promise<WorkflowCatalogSnapshot> {
        const builtAt = input.builtAt ?? new Date();
        const policies = normalizePackagePolicies(input.catalog.packages, input.packagePolicies);
        const policyByPackage = new Map(policies.map((policy) => [policy.packageName, policy]));
        const packageModules = normalizePackageModuleSnapshots(
            input.catalog.packages,
            input.packageModules ?? [],
        );
        const sourceConfigDigest = input.sourceConfigDigest ?? stableSha256(policies);
        const catalogSnapshotHash = stableSha256({
            catalog: input.catalog.catalogSnapshotHash,
            policies,
            modules: packageModules.map((module) => ({
                packageName: module.packageName,
                packageVersion: module.packageVersion,
                artifactDigest: module.artifactDigest,
            })),
            sourceConfigDigest,
        });
        const snapshot: WorkflowCatalogSnapshot = Object.freeze({
            id: 'live',
            catalogSnapshotHash,
            status: 'active',
            engineVersion: WORKFLOW_ENGINE_VERSION,
            sourceConfigDigest,
            builtAt,
            activatedAt: builtAt,
        });
        const contracts = Object.freeze(input.catalog.contracts.map((contract) =>
            toLiveContract(contract, snapshot, builtAt)
        ));
        const contractSchemas = new Map(contracts.map((contract) => [
            contract.contractId,
            contract.schema,
        ]));
        const workflows = Object.freeze(input.catalog.workflows.map((workflow) => {
            const policy = policyByPackage.get(workflow.packageName);
            if (policy === undefined) {
                throw new Error(`Missing runtime policy for package "${workflow.packageName}".`);
            }
            return toLiveWorkflow(workflow, snapshot, policy, contractSchemas, builtAt);
        }));
        this.live = Object.freeze({
            snapshot,
            workflows,
            workflowsByName: new Map(workflows.map((workflow) => [workflow.name, workflow])),
            contracts,
            contractsById: new Map(contracts.map((contract) => [contract.contractId, contract])),
            packageModules,
        });
        return Promise.resolve(snapshot);
    }

    getActiveSnapshot(): Promise<WorkflowCatalogSnapshot | null> {
        return Promise.resolve(this.live?.snapshot ?? null);
    }

    listActiveWorkflows(options?: Readonly<{managedTeamId: string}>): Promise<WorkflowCatalogItem[]> {
        return Promise.resolve(
            [...(this.live?.workflows ?? []), ...[...this.managedEntrypoints.values()]
                .filter((definition) => options !== undefined
                    && (options.managedTeamId === '*' || definition.managedTeamId === options.managedTeamId))].filter((workflow) =>
                isCompiledWorkflowEntrypoint(workflow.compiledGraph)
            ),
        );
    }

    getActiveWorkflow(name: string): Promise<ActiveWorkflowDefinition | null> {
        const workflowName = WorkflowNameSchema.parse(name);
        const workflow = this.managedEntrypoints.get(workflowName)
            ?? this.live?.workflowsByName.get(workflowName) ?? null;
        return Promise.resolve(
            workflow !== null && isCompiledWorkflowEntrypoint(workflow.compiledGraph)
                ? workflow
                : null,
        );
    }

    getWorkflowFromSnapshot(
        _catalogSnapshotId: string,
        name: string,
    ): Promise<ActiveWorkflowDefinition | null> {
        if (_catalogSnapshotId.startsWith('managed:')) {
            return Promise.resolve(this.managedSnapshots.get(_catalogSnapshotId)?.definitions
                .find((definition) => definition.name === name) ?? null);
        }
        return Promise.resolve(this.live?.workflowsByName.get(WorkflowNameSchema.parse(name)) ?? null);
    }

    getContractsFromSnapshot(
        _catalogSnapshotId: string,
        contractIds?: readonly string[],
    ): Promise<WorkflowCatalogContract[]> {
        if (_catalogSnapshotId.startsWith('managed:')) {
            const contracts = this.managedSnapshots.get(_catalogSnapshotId)?.contracts ?? [];
            return Promise.resolve(contracts.filter((contract) =>
                contractIds === undefined || contractIds.includes(contract.contractId)));
        }
        const live = this.live;
        if (live === null) return Promise.resolve([]);
        if (contractIds === undefined) return Promise.resolve([...live.contracts]);
        const ids = [...new Set(contractIds.map((id) => ContractIdSchema.parse(id)))].sort();
        return Promise.resolve(ids.flatMap((id) => {
            const contract = live.contractsById.get(id);
            return contract === undefined ? [] : [contract];
        }));
    }

    listPackageModuleSnapshots(
        _catalogSnapshotId?: string,
    ): Promise<readonly PackageModuleArtifactSnapshot[]> {
        if (_catalogSnapshotId?.startsWith('managed:')) {
            return Promise.resolve(this.managedSnapshots.get(_catalogSnapshotId)?.artifacts ?? []);
        }
        return Promise.resolve(this.live?.packageModules ?? Object.freeze([]));
    }
}

function toLiveWorkflow(
    workflow: BuiltWorkflowCatalogWorkflow,
    snapshot: WorkflowCatalogSnapshot,
    policy: WorkflowCatalogPackagePolicy,
    contracts: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
    builtAt: Date,
): ActiveWorkflowDefinition {
    const availableContracts = new Map(contracts);
    for (const contract of workflow.engineContracts) {
        availableContracts.set(contract.contractId, contract.jsonSchema);
    }
    const inputSchema = requiredContract(availableContracts, workflow.graph.inputSchema, workflow.name);
    const outputSchema = requiredContract(availableContracts, workflow.graph.outputSchema, workflow.name);
    return Object.freeze({
        id: `live:${workflow.name}`,
        catalogSnapshotId: snapshot.id,
        catalogSnapshotHash: snapshot.catalogSnapshotHash,
        packageName: workflow.packageName,
        packageVersion: workflow.packageVersion,
        name: workflow.name,
        entrypoint: workflow.entrypoint,
        description: workflow.graph.description,
        goal: workflow.graph.goal,
        assistantGuide: workflow.graph.assistantGuide,
        integrations: workflow.graph.integrations,
        sourcePath: workflow.relativePath,
        yamlDigest: normalizeDigest(workflow.yamlSha256),
        graphDigest: workflow.graph.graphDigest,
        inputSchema,
        outputSchema,
        packageRuntimePolicy: policy.packageRuntimePolicy,
        packagePolicyDigest: policy.packagePolicyDigest,
        builtAt,
        compiledGraph: workflow.graph,
        engineContracts: workflow.engineContracts,
        agents: workflow.agents,
        agentsDigest: workflow.agentsDigest,
        agentBindings: workflow.agentBindings,
        agentBindingsDigest: workflow.agentBindingsDigest,
    });
}

function toLiveContract(
    contract: BuiltWorkflowCatalogContract,
    snapshot: WorkflowCatalogSnapshot,
    builtAt: Date,
): WorkflowCatalogContract {
    return Object.freeze({
        id: `live:${contract.contractId}`,
        catalogSnapshotId: snapshot.id,
        packageName: contract.packageName,
        packageVersion: contract.packageVersion,
        contractId: contract.contractId,
        sourcePath: contract.relativePath,
        schemaDigest: contract.schemaDigest,
        effectiveSchemaId: contract.effectiveSchemaId,
        schema: contract.schema,
        builtAt,
    });
}

function normalizePackagePolicies(
    packages: readonly BuiltWorkflowCatalogPackage[],
    inputs: readonly WorkflowCatalogPackagePolicy[],
): WorkflowCatalogPackagePolicy[] {
    const policies = inputs.map((input) => WorkflowCatalogPackagePolicySchema.parse(input));
    const byName = new Map<string, WorkflowCatalogPackagePolicy>();
    for (const policy of policies) {
        if (byName.has(policy.packageName)) {
            throw new Error(`Duplicate runtime policy for package "${policy.packageName}".`);
        }
        byName.set(policy.packageName, policy);
    }
    const packageNames = new Set(packages.map((entry) => entry.name));
    for (const policy of policies) {
        if (!packageNames.has(policy.packageName)) {
            throw new Error(`Runtime policy references unknown package "${policy.packageName}".`);
        }
    }
    return packages.map((entry) => {
        const policy = byName.get(entry.name);
        if (policy === undefined) throw new Error(`Missing runtime policy for package "${entry.name}".`);
        return policy;
    });
}

function normalizePackageModuleSnapshots(
    packages: readonly BuiltWorkflowCatalogPackage[],
    modules: readonly LoadedPackageModule[],
): readonly PackageModuleArtifactSnapshot[] {
    const packagesByName = new Map(packages.map((entry) => [entry.name, entry]));
    const snapshots = modules.map(snapshotPackageModuleArtifact);
    const seen = new Set<string>();
    for (const snapshot of snapshots) {
        const owner = packagesByName.get(snapshot.packageName);
        if (owner === undefined || owner.version !== snapshot.packageVersion) {
            throw new Error(
                `Package module "${snapshot.packageName}@${snapshot.packageVersion}" `
                + 'does not belong to the live catalog.',
            );
        }
        if (seen.has(snapshot.packageName)) {
            throw new Error(`Duplicate package module for "${snapshot.packageName}".`);
        }
        seen.add(snapshot.packageName);
    }
    return Object.freeze(snapshots.sort((left, right) =>
        left.packageName.localeCompare(right.packageName)
    ));
}

function requiredContract(
    contracts: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
    contractId: string,
    workflowName: string,
): Readonly<Record<string, unknown>> {
    const contract = contracts.get(contractId);
    if (contract === undefined) {
        throw new Error(`Workflow "${workflowName}" references missing contract "${contractId}".`);
    }
    return contract;
}

function normalizeDigest(value: string): string {
    return /^[a-f0-9]{64}$/u.test(value) ? `sha256:${value}` : value;
}
