import {
    Injectable,
    Logger,
    type OnApplicationBootstrap,
} from '@nestjs/common';
import {
    IntegrationProviderMetadataSchema,
    type IntegrationProviderMetadata,
    type SproutIntegration,
} from '@sprout/sdk';
import {AppConfig} from '../../../platform/config/app.config';
import {AgentMetricsService} from '../../../platform/metrics/agent-metrics.service';
import {AgentConfigService} from '../../agent-configs/agent-config.service';
import {
    InstalledSproutPackageRegistry,
    type InstalledSproutPackageMetadata,
    type InstalledSproutPackage,
} from '../../integrations/packages/installed-sprout-package-registry.service';
import {stableSha256} from '../engine/common';
import {buildWorkflowCatalog} from './workflow-catalog-builder';
import {
    createWorkflowCatalogPackagePolicySnapshot,
    WorkflowCatalogPackageRuntimePolicyBindingListSchema,
    workflowCatalogPackagePolicyKey,
} from './workflow-catalog-package-policy';
import {
    WorkflowCatalogRegistryService,
    type WorkflowCatalogPackagePolicy,
} from './workflow-catalog-registry.service';
import {
    loadWorkflowPackage,
    type DiscoveredWorkflowPackage,
} from './workflow-package-discovery';
import {PACKAGE_JSON_FILE} from './package-manifest';
import {
    type LoadedPackageDescriptor,
    materializePackageModules,
    pairInstalledPackageContributionHandlers,
    resolvePackageToolCompilationDescriptor,
    resolvePackageAgentToolIntegrationIds,
    type PackageModuleMaterialization,
} from './package-module-loader';
import {PackageRuntimeRegistryService} from './package-runtime-registry.service';
import {PackageRuntimeBridgeService} from '../runtime/package-runtime-bridge.service';

@Injectable()
export class WorkflowCatalogBootstrapService implements OnApplicationBootstrap {
    private readonly logger = new Logger(WorkflowCatalogBootstrapService.name);

    public constructor(
        private readonly config: AppConfig,
        private readonly registry: WorkflowCatalogRegistryService,
        private readonly agents: AgentConfigService,
        private readonly packageRuntime: PackageRuntimeRegistryService,
        private readonly packageBridge: PackageRuntimeBridgeService,
        private readonly installedPackages: InstalledSproutPackageRegistry,
        private readonly metrics: AgentMetricsService,
    ) {}

    async onApplicationBootstrap(): Promise<void> {
        const packageRuntimePolicies = WorkflowCatalogPackageRuntimePolicyBindingListSchema.parse(
            this.config.workflowCatalogPackageRuntimePolicies,
        );
        const unconsumedPackageRuntimePolicies = new Map(packageRuntimePolicies.map((binding) => [
            workflowCatalogPackagePolicyKey(binding),
            binding,
        ]));
        const discoveredPackages: DiscoveredWorkflowPackage[] = [];
        const runtimeBoundPackages: DiscoveredWorkflowPackage[] = [];
        const packagePolicies: WorkflowCatalogPackagePolicy[] = [];
        const installedSnapshot = this.installedPackages.getSnapshot();
        for (const installed of installedSnapshot) {
            const discovered = loadWorkflowPackage(installed.packageRoot, PACKAGE_JSON_FILE);
            const exactInstalled = this.installedPackages.require(
                discovered.manifest.name,
                discovered.manifest.version,
            );
            assertInstalledPackageMetadata(discovered, exactInstalled);
            const runtimeBound = bindInstalledPackage(discovered, exactInstalled);
            discoveredPackages.push(discovered);
            runtimeBoundPackages.push(runtimeBound);
            const packagePolicyKey = workflowCatalogPackagePolicyKey({
                packageName: discovered.manifest.name,
                packageVersion: discovered.manifest.version,
                contentDigest: installedPackageContentDigest(discovered),
            });
            const packageRuntimePolicy =
                unconsumedPackageRuntimePolicies.get(packagePolicyKey);
            unconsumedPackageRuntimePolicies.delete(packagePolicyKey);
            packagePolicies.push({
                packageName: discovered.manifest.name,
                ...createWorkflowCatalogPackagePolicySnapshot(
                    packageRuntimePolicy?.runtimePolicy,
                ),
            });
        }
        if (unconsumedPackageRuntimePolicies.size > 0) {
            throw new Error(
                'Workflow catalog package runtime-policy configuration does not match an exact '
                + 'loaded package name, version, and content digest.',
            );
        }

        const artifactMaterialization = materializePackageModules(discoveredPackages);
        const packageMaterialization = materializePackageModules(runtimeBoundPackages);
        assertInstalledContributionsMatchArtifacts(
            artifactMaterialization,
            packageMaterialization,
        );
        const catalog = buildWorkflowCatalog(packageMaterialization.packages, {
            resolveAgentConfig: (agentName) => this.agents.byName(agentName),
            resolveToolDescriptor: (request) =>
                resolvePackageToolCompilationDescriptor(
                    packageMaterialization,
                    request,
                ),
            resolveAgentToolIntegrationIds: (input) =>
                resolvePackageAgentToolIntegrationIds(packageMaterialization, input),
            zodContracts: packageMaterialization.registries.zodContracts,
            contractSynthesisFailures: packageMaterialization.synthesisFailures,
        });
        assertCatalogIntegrationsBound(
            catalog.integrations,
            packageMaterialization.registries.integrations,
        );
        assertCatalogWorkflowIntegrationsBound(
            catalog.workflows,
            packageMaterialization.registries.integrations,
        );
        const workflowModuleCapabilities = Object.freeze(
            catalog.workflows
                .map(({name, packageName}) => Object.freeze({
                    packageName,
                    workflowName: name,
                }))
                .sort((left, right) =>
                    left.packageName.localeCompare(right.packageName)
                    || left.workflowName.localeCompare(right.workflowName)
                ),
        );
        const preparedPackageRuntime = this.packageBridge.preflight(
            packageMaterialization.registries,
            this.config.workflowCatalogPackageConfigs.reveal(),
        );
        const activateCatalog = () => this.registry.activate({
            catalog,
            packagePolicies,
            packageModules: packageMaterialization.registries.modules,
            sourceConfigDigest: stableSha256({
                installedPackages: packageMaterialization.registries.modules.map((module) => ({
                    packageName: module.packageName,
                    packageVersion: module.packageVersion,
                    artifactDigest: module.artifactDigest,
                    descriptorDigest: module.descriptorDigest,
                    handlerDigest: module.handlerDigest,
                })),
                packageRuntimePolicies,
            }),
        });
        const snapshot = await this.packageRuntime.publishPrepared(
            preparedPackageRuntime,
            activateCatalog,
            (registries) => {
                this.packageBridge.commitPublishedCapabilities(
                    registries,
                    workflowModuleCapabilities,
                    preparedPackageRuntime.packageInvocationConfigs,
                );
            },
        );
        this.logger.log(
            `Activated workflow catalog ${snapshot.catalogSnapshotHash} `
            + `with ${catalog.packages.length} packages, ${catalog.workflows.length} workflows, `
            + `${catalog.contracts.length} contracts, and `
            + `${catalog.integrations.length} integrations.`,
        );
        this.metrics.configureWorkflowNames(
            catalog.workflows.map(({name}) => name),
            this.config.metricsWorkflowNameLabelLimit,
        );
    }
}

function assertInstalledPackageMetadata(
    discovered: DiscoveredWorkflowPackage,
    installed: InstalledSproutPackage,
): void {
    const artifact = discovered.moduleArtifact;
    if (artifact === undefined) {
        throw new Error(
            `Installed Sprout package "${installed.identity}" has no module-first artifact.`,
        );
    }
    const packageJson = discovered.inventory.find(
        (entry) => entry.relativePath === PACKAGE_JSON_FILE,
    );
    const discoveredMetadata = discoveredPackageMetadata(discovered);
    if (
        stableSha256(discoveredMetadata) !== stableSha256(installed.metadata)
        || artifact.realPath !== installed.mainPath
        || discovered.packageRoot !== installed.packageRoot
        || packageJson?.realPath !== installed.packageJsonPath
    ) {
        throw new Error(
            `Installed Sprout package "${installed.identity}" metadata does not exactly match `
            + 'its inventoried CommonJS artifact.',
        );
    }
}

function bindInstalledPackage(
    discovered: DiscoveredWorkflowPackage,
    installed: InstalledSproutPackage,
): DiscoveredWorkflowPackage {
    const artifact = discovered.moduleArtifact;
    if (artifact === undefined) {
        throw new Error(
            `Installed Sprout package "${installed.identity}" has no module-first artifact.`,
        );
    }
    pairInstalledPackageContributionHandlers(
        installed.metadata.name,
        artifact.contribution,
        installed.contribution,
    );
    return Object.freeze({
        ...discovered,
        moduleArtifact: Object.freeze({
            ...artifact,
            moduleType: installed.moduleType,
            definition: Object.freeze({
                metadata: artifact.definition.metadata,
                contribution: installed.contribution,
            }),
            ...(installed.metadata.workflows === undefined
                ? {}
                : {workflowsDirectory: installed.metadata.workflows.directory}),
            ...(installed.metadata.agents === undefined
                ? {}
                : {agentsDirectory: installed.metadata.agents.directory}),
            contribution: installed.contribution,
        }),
    });
}

function discoveredPackageMetadata(
    discovered: DiscoveredWorkflowPackage,
): InstalledSproutPackageMetadata {
    if (discovered.manifest.module === undefined) {
        throw new Error(
            `Installed Sprout package "${discovered.manifest.name}" has no module transport declaration.`,
        );
    }
    return Object.freeze({
        name: discovered.manifest.name,
        version: discovered.manifest.version,
        engineRange: discovered.manifest.engineRange,
        sdkRange: discovered.manifest.module.sdkRange,
        dependencies: Object.freeze(
            discovered.manifest.dependencies.map((name) => Object.freeze({
                name,
                range: discovered.manifest.dependencyRanges?.[name] ?? '',
            })),
        ),
        ...(discovered.manifest.workflows === undefined
            ? {}
            : {
                workflows: Object.freeze({
                    directory: discovered.manifest.workflows,
                }),
            }),
        ...(discovered.moduleArtifact?.agentsDirectory === undefined
            ? {}
            : {
                agents: Object.freeze({
                    directory: discovered.moduleArtifact.agentsDirectory,
                }),
            }),
    });
}

function installedPackageContentDigest(
    discovered: DiscoveredWorkflowPackage,
): string {
    return prefixedSha256(discovered.inventorySha256);
}

function assertInstalledContributionsMatchArtifacts(
    artifactMaterialization: PackageModuleMaterialization,
    installedMaterialization: PackageModuleMaterialization,
): void {
    const artifactsByName = new Map(
        artifactMaterialization.registries.modules.map((module) => [
            module.packageName,
            module,
        ]),
    );
    for (const installed of installedMaterialization.registries.modules) {
        const artifact = artifactsByName.get(installed.packageName);
        if (
            artifact === undefined
            || artifact.packageVersion !== installed.packageVersion
            || artifact.artifactDigest !== installed.artifactDigest
            || artifact.descriptorDigest !== installed.descriptorDigest
            || artifact.handlerDigest !== installed.handlerDigest
        ) {
            throw new Error(
                `Imported Nest contribution for "${installed.packageName}@`
                + `${installed.packageVersion}" does not exactly match its inventoried `
                + 'CommonJS artifact.',
            );
        }
        artifactsByName.delete(installed.packageName);
    }
    if (artifactsByName.size > 0) {
        throw new Error(
            'Inventoried Sprout package artifacts are missing from the imported Nest graph: '
            + [...artifactsByName.keys()].sort().join(', '),
        );
    }
    if (
        artifactMaterialization.registries.activationDigest
        !== installedMaterialization.registries.activationDigest
    ) {
        throw new Error(
            'Imported Nest package registry does not exactly match inventoried package '
            + 'descriptor activation.',
        );
    }
}

function assertCatalogIntegrationsBound(
    integrations: ReturnType<typeof buildWorkflowCatalog>['integrations'],
    runtimeIntegrations: ReadonlyMap<
        string,
        LoadedPackageDescriptor<SproutIntegration>
    >,
): void {
    for (const integration of integrations) {
        const descriptorMetadata = IntegrationProviderMetadataSchema.parse(
            integration.metadata,
        );
        const loaded = runtimeIntegrations.get(descriptorMetadata.id);
        if (loaded === undefined) {
            throw new Error(
                `Workflow catalog integration "${descriptorMetadata.id}" from package `
                + `"${integration.packageName}" has no package runtime connector.`,
            );
        }
        const registeredMetadata = IntegrationProviderMetadataSchema.safeParse({
            id: loaded.descriptor.id,
            label: loaded.descriptor.label,
            ...(loaded.descriptor.order === undefined
                ? {}
                : {order: loaded.descriptor.order}),
            ...(loaded.descriptor.capabilities === undefined
                ? {}
                : {capabilities: loaded.descriptor.capabilities}),
        } satisfies IntegrationProviderMetadata);
        if (
            !registeredMetadata.success
            || stableSha256(descriptorMetadata) !== integration.metadataDigest
            || stableSha256(registeredMetadata.data) !== integration.metadataDigest
        ) {
            throw new Error(
                `Workflow catalog integration "${descriptorMetadata.id}" from package `
                + `"${integration.packageName}" does not exactly match the registered connector `
                + 'metadata.',
            );
        }
    }
}

export function assertCatalogWorkflowIntegrationsBound(
    workflows: ReturnType<typeof buildWorkflowCatalog>['workflows'],
    runtimeIntegrations: ReadonlyMap<
        string,
        LoadedPackageDescriptor<SproutIntegration>
    >,
): void {
    for (const workflow of workflows) {
        for (const agent of workflow.agents) {
            for (const provider of agent.requiredIntegrations) {
                if (runtimeIntegrations.has(provider)) continue;
                throw new Error(
                    `Workflow "${workflow.name}" agent "${agent.name}" requires unavailable `
                    + `package integration "${provider}".`,
                );
            }
        }
    }
}

function prefixedSha256(value: string): string {
    if (!/^[a-f0-9]{64}$/u.test(value)) {
        throw new TypeError('Workflow package digest is not a lowercase SHA-256 digest.');
    }
    return `sha256:${value}`;
}
