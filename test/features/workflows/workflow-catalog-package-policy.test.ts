import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {IntegrationProviderMetadata} from '@sprout/sdk';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';
import type {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';
import {AgentConfigSchema} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {WorkflowCatalogBootstrapService} from '../../../src/features/workflows/catalog/workflow-catalog-bootstrap.service';
import {PackageRuntimeRegistryService} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import type {PackageRuntimeBridgeService} from '../../../src/features/workflows/runtime/package-runtime-bridge.service';
import type {
    InstalledSproutPackage,
    InstalledSproutPackageRegistry,
} from '../../../src/features/integrations/packages';
import {
    createWorkflowCatalogPackagePolicySnapshot,
    WorkflowCatalogPackagePolicySnapshotSchema,
    WorkflowCatalogPackageRuntimePolicyBindingListSchema,
    workflowCatalogPackagePolicyKey,
} from '../../../src/features/workflows/catalog/workflow-catalog-package-policy';
import type {WorkflowCatalogRegistryService} from '../../../src/features/workflows/catalog/workflow-catalog-registry.service';
import {loadWorkflowPackage} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {writeSproutPackageFixture} from '../../helpers/sprout-package-fixture';

void test('catalog package policies are strict, exact-tuple keyed, and order independent', () => {
    const first = binding('@sprout/workflows-a', '1.0.0', 'a', 4);
    const second = binding('@sprout/workflows-b', '2.0.0', 'b', 8);
    const left = WorkflowCatalogPackageRuntimePolicyBindingListSchema.parse([
        second,
        first,
    ]);
    const right = WorkflowCatalogPackageRuntimePolicyBindingListSchema.parse([
        first,
        second,
    ]);

    assert.deepEqual(left, right);
    assert.equal(
        workflowCatalogPackagePolicyKey(first),
        workflowCatalogPackagePolicyKey({
            packageName: first.packageName,
            packageVersion: first.packageVersion,
            contentDigest: first.contentDigest,
        }),
    );
    assert.equal(WorkflowCatalogPackageRuntimePolicyBindingListSchema.safeParse([
        first,
        first,
    ]).success, false);
    assert.equal(WorkflowCatalogPackageRuntimePolicyBindingListSchema.safeParse([{
        ...first,
        connectionId: 'forbidden',
    }]).success, false);
    assert.equal(WorkflowCatalogPackagePolicySnapshotSchema.safeParse({
        ...createWorkflowCatalogPackagePolicySnapshot(first.runtimePolicy),
        packagePolicyDigest: `sha256:${'f'.repeat(64)}`,
    }).success, false);
});

void test('catalog bootstrap binds policy only to the exact loaded package content', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'workflow-package-policy-'));
    try {
        const packageRoot = path.join(root, 'core');
        writeEmptyPackage(packageRoot);
        const discovered = loadWorkflowPackage(packageRoot);
        const exactBinding = binding(
            discovered.manifest.name,
            discovered.manifest.version,
            discovered.inventorySha256,
            5,
        );
        let capturedPolicy: unknown;
        const registry = {
            listPackageModuleSnapshots: () => Promise.resolve([]),
            activate: (input: {
                packagePolicies: Array<{packageRuntimePolicy: unknown}>;
            }) => {
                capturedPolicy = input.packagePolicies[0]?.packageRuntimePolicy;
                return Promise.resolve({
                    catalogSnapshotHash: `sha256:${'d'.repeat(64)}`,
                });
            },
        } as unknown as WorkflowCatalogRegistryService;
        const config = catalogConfig(root, packageRoot, [exactBinding]);

        await new WorkflowCatalogBootstrapService(
            config,
            registry,
            emptyAgentConfigs(),
            new PackageRuntimeRegistryService(),
            emptyPackageBridge(),
            installedPackageRegistry([packageRoot]),
            noopMetrics(),
        )
            .onApplicationBootstrap();
        assert.deepEqual(capturedPolicy, {limits: {agentCalls: 5}});

        let activationCalls = 0;
        const rejectingRegistry = {
            listPackageModuleSnapshots: () => Promise.resolve([]),
            activate: () => {
                activationCalls += 1;
                return Promise.resolve({
                    catalogSnapshotHash: `sha256:${'e'.repeat(64)}`,
                });
            },
        } as unknown as WorkflowCatalogRegistryService;
        const staleConfig = catalogConfig(root, packageRoot, [{
            ...exactBinding,
            contentDigest: `sha256:${'0'.repeat(64)}`,
        }]);
        await assert.rejects(
            new WorkflowCatalogBootstrapService(
                staleConfig,
                rejectingRegistry,
                emptyAgentConfigs(),
                new PackageRuntimeRegistryService(),
                emptyPackageBridge(),
                installedPackageRegistry([packageRoot]),
                noopMetrics(),
            )
                .onApplicationBootstrap(),
            /does not match an exact loaded package name, version, and content digest/u,
        );
        assert.equal(activationCalls, 0);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('an installed empty package activates without resolving unused global agents', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'workflow-empty-installed-'));
    try {
        const packageRoot = path.join(root, 'core');
        writeEmptyPackage(packageRoot);
        let activatedCatalog:
            | {
                packages: readonly unknown[];
                workflows: readonly unknown[];
                integrations: readonly unknown[];
            }
            | undefined;
        const registry = {
            listPackageModuleSnapshots: () => Promise.resolve([]),
            activate: (input: {
                catalog: {
                    packages: readonly unknown[];
                    workflows: readonly unknown[];
                    integrations: readonly unknown[];
                };
            }) => {
                activatedCatalog = input.catalog;
                return Promise.resolve({
                    catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                });
            },
        } as unknown as WorkflowCatalogRegistryService;
        const agents = {
            byName: () => assert.fail('The empty catalog must not resolve global agents.'),
        } as unknown as AgentConfigService;

        await new WorkflowCatalogBootstrapService(
            catalogConfig(root, packageRoot, []),
            registry,
            agents,
            new PackageRuntimeRegistryService(),
            emptyPackageBridge(),
            installedPackageRegistry([packageRoot]),
            noopMetrics(),
        ).onApplicationBootstrap();

        assert.equal(activatedCatalog?.packages.length, 1);
        assert.equal(activatedCatalog?.workflows.length, 0);
        assert.equal(activatedCatalog?.integrations.length, 0);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('catalog bootstrap preserves installed package agent directory metadata', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'workflow-package-agents-'));
    try {
        const packageRoot = path.join(root, 'agents');
        writeAgentDirectoryPackage(packageRoot);
        let activationCalls = 0;
        const registry = {
            activate: () => {
                activationCalls += 1;
                return Promise.resolve({
                    catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                });
            },
        } as unknown as WorkflowCatalogRegistryService;

        await new WorkflowCatalogBootstrapService(
            catalogConfig(root, packageRoot, []),
            registry,
            emptyAgentConfigs(),
            new PackageRuntimeRegistryService(),
            emptyPackageBridge(),
            installedPackageRegistry([packageRoot]),
            noopMetrics(),
        ).onApplicationBootstrap();

        assert.equal(activationCalls, 1);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('catalog bootstrap rejects missing required integrations before publication', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'workflow-integration-preflight-'));
    try {
        const packageRoot = path.join(root, 'core');
        writeAgentWorkflowPackage(packageRoot);
        let activationCalls = 0;
        const registry = {
            listPackageModuleSnapshots: () => Promise.resolve([]),
            activate: () => {
                activationCalls += 1;
                return Promise.resolve({
                    catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                });
            },
        } as unknown as WorkflowCatalogRegistryService;
        const agents = {
            byName: () => AgentConfigSchema.parse({
                schemaVersion: 2,
                name: 'custom-agent',
                identity: {
                    description: 'Catalog integration preflight agent.',
                    task: 'Return a structured result.',
                },
                runtime: {mode: 'direct'},
                tools: [],
                requiredIntegrations: ['gitlab'],
            }),
        } as unknown as AgentConfigService;

        await assert.rejects(
            new WorkflowCatalogBootstrapService(
                catalogConfig(root, packageRoot, []),
                registry,
                agents,
                new PackageRuntimeRegistryService(),
                emptyPackageBridge(),
                installedPackageRegistry([packageRoot]),
                noopMetrics(),
            ).onApplicationBootstrap(),
            /agent step "invoke" needs integration provider "gitlab", which no workflow alias declares/u,
        );
        assert.equal(activationCalls, 0);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('catalog publication commits package-scoped workflow capabilities only after success', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'workflow-capability-publication-'));
    try {
        const packageRoot = path.join(root, 'core');
        writeAgentWorkflowPackage(packageRoot);
        const runtime = new PackageRuntimeRegistryService();
        const committed: unknown[] = [];
        const bridge = {
            preflight: (
                registries: Parameters<PackageRuntimeBridgeService['preflight']>[0],
            ) => runtime.prepare(registries),
            commitPublishedCapabilities: (
                _registries: unknown,
                workflows: readonly unknown[],
            ) => {
                committed.push(workflows);
            },
        } as unknown as PackageRuntimeBridgeService;
        const agents = {
            byName: () => AgentConfigSchema.parse({
                schemaVersion: 2,
                name: 'custom-agent',
                identity: {
                    description: 'Catalog capability test agent.',
                    task: 'Return a structured result.',
                },
                runtime: {mode: 'direct'},
                tools: [],
                requiredIntegrations: [],
            }),
        } as unknown as AgentConfigService;
        const failedRegistry = {
            listPackageModuleSnapshots: () => Promise.resolve([]),
            activate: () => Promise.reject(new Error('catalog activation failed')),
        } as unknown as WorkflowCatalogRegistryService;

        await assert.rejects(
            new WorkflowCatalogBootstrapService(
                catalogConfig(root, packageRoot, []),
                failedRegistry,
                agents,
                runtime,
                bridge,
                installedPackageRegistry([packageRoot]),
                noopMetrics(),
            ).onApplicationBootstrap(),
            /catalog activation failed/u,
        );
        assert.deepEqual(committed, []);

        const successfulRegistry = {
            listPackageModuleSnapshots: () => Promise.resolve([]),
            activate: () => Promise.resolve({
                catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
            }),
        } as unknown as WorkflowCatalogRegistryService;
        await new WorkflowCatalogBootstrapService(
            catalogConfig(root, packageRoot, []),
            successfulRegistry,
            agents,
            runtime,
            bridge,
            installedPackageRegistry([packageRoot]),
            noopMetrics(),
        ).onApplicationBootstrap();

        assert.deepEqual(committed, [[{
            packageName: '@sprout/workflows-integration-check',
            workflowName: 'integration-check',
        }]]);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('catalog bootstrap requires module-owned integration descriptors', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'workflow-integration-binding-'));
    try {
        const packageRoot = path.join(root, 'integrations');
        const metadata: IntegrationProviderMetadata = {
            id: 'gitlab',
            label: 'GitLab',
            order: 10,
            capabilities: {
                oauth: true,
                pat: true,
                repositoryAuth: true,
            },
        };
        writeIntegrationPackage(packageRoot, metadata, true);
        const config = catalogConfig(root, packageRoot, []);
        let activationCalls = 0;
        const registry = {
            listPackageModuleSnapshots: () => Promise.resolve([]),
            activate: () => {
                activationCalls += 1;
                return Promise.resolve({
                    catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                });
            },
        } as unknown as WorkflowCatalogRegistryService;
        const runtime = new PackageRuntimeRegistryService();
        const bridge = {
            preflight: (
                registries: Parameters<PackageRuntimeBridgeService['preflight']>[0],
            ) => runtime.prepare(registries),
            syncActivatedCapabilities: () => undefined,
            commitPublishedCapabilities: () => undefined,
        } as unknown as PackageRuntimeBridgeService;

        await new WorkflowCatalogBootstrapService(
            config,
            registry,
            emptyAgentConfigs(),
            runtime,
            bridge,
            installedPackageRegistry([packageRoot]),
            noopMetrics(),
        ).onApplicationBootstrap();
        assert.equal(activationCalls, 1);
        assert.ok(runtime.integration(metadata.id));

        const legacyPackageRoot = path.join(root, 'legacy-data-only');
        writeIntegrationPackage(legacyPackageRoot, metadata, false);
        const legacyInstalled = installedPackageRegistry([legacyPackageRoot]);
        writeLegacyIntegrationManifest(legacyPackageRoot);
        const legacyConfig = catalogConfig(root, legacyPackageRoot, []);
        activationCalls = 0;
        await assert.rejects(
            new WorkflowCatalogBootstrapService(
                legacyConfig,
                registry,
                emptyAgentConfigs(),
                new PackageRuntimeRegistryService(),
                emptyPackageBridge(),
                legacyInstalled,
                noopMetrics(),
            ).onApplicationBootstrap(),
            /must not contain legacy manifest\.json.*SproutPackageModule metadata is authoritative/u,
        );
        assert.equal(activationCalls, 0);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

function binding(
    packageName: string,
    packageVersion: string,
    digestCharacterOrHex: string,
    agentCalls: number,
) {
    const digest = digestCharacterOrHex.length === 1
        ? digestCharacterOrHex.repeat(64)
        : digestCharacterOrHex;
    return {
        packageName,
        packageVersion,
        contentDigest: `sha256:${digest}`,
        runtimePolicy: {
            limits: {agentCalls},
        },
    };
}

function catalogConfig(
    _root: string,
    _packageRoot: string,
    packageRuntimePolicies: ReturnType<typeof binding>[],
): AppConfig {
    return {
        workflowCatalogPackageRuntimePolicies:
            WorkflowCatalogPackageRuntimePolicyBindingListSchema.parse(
                packageRuntimePolicies,
            ),
        workflowCatalogPackageConfigs: {reveal: () => ({})},
    } as AppConfig;
}

function writeEmptyPackage(packageRoot: string): void {
    writeSproutPackageFixture({
        packageRoot,
        name: '@sprout/workflows-core',
    });
}

function writeAgentDirectoryPackage(packageRoot: string): void {
    writeSproutPackageFixture({
        packageRoot,
        name: '@sprout/workflows-agents',
    });
    writeFileSync(
        path.join(packageRoot, 'dist', 'main.cjs'),
        [
            "const {Module} = require('@nestjs/common');",
            "const {SproutPackage} = require('@sprout/sdk/package');",
            'class SproutPackageModule {}',
            'Module({providers: []})(SproutPackageModule);',
            'SproutPackage({',
            '  metadata: {',
            '    apiVersion: 1,',
            "    name: '@sprout/workflows-agents',",
            "    version: '1.0.0',",
            "    engineRange: '^5.0.0',",
            "    sdkRange: '^1.0.0',",
            '    dependencies: [],',
            "    agents: {directory: 'agents'},",
            '  },',
            '})(SproutPackageModule);',
            'module.exports = {SproutPackageModule};',
            '',
        ].join('\n'),
        'utf8',
    );
}

function writeAgentWorkflowPackage(packageRoot: string): void {
    const workflowRoot = path.join(packageRoot, 'workflows', 'integration-check');
    mkdirSync(workflowRoot, {recursive: true});
    writeSproutPackageFixture({
        packageRoot,
        name: '@sprout/workflows-integration-check',
        workflowsDirectory: 'workflows',
    });
    writeFileSync(
        path.join(workflowRoot, 'workflow.yaml'),
        [
            'dslVersion: 3',
            'name: integration-check',
            'inputSchema:',
            '  type: object',
            '  additionalProperties: false',
            'outputSchema:',
            '  type: object',
            '  additionalProperties: false',
            'steps:',
            '  invoke:',
            '    agent: custom-agent',
            '    llm:',
            '      provider: openai',
            '      model: gpt-5.6-mini',
            '    outputSchema:',
            '      type: object',
            '      additionalProperties: false',
            'returns: {}',
            '',
        ].join('\n'),
        'utf8',
    );
}

function writeIntegrationPackage(
    packageRoot: string,
    metadata: IntegrationProviderMetadata,
    withModule: boolean,
): void {
    const integrationRoot = path.join(packageRoot, 'integrations', metadata.id);
    mkdirSync(integrationRoot, {recursive: true});
    writeSproutPackageFixture({
        packageRoot,
        name: '@sprout/workflows-integrations',
        contributionExpression: withModule
            ? integrationContributionSource(metadata)
            : '{}',
    });
    if (withModule) {
        return;
    }
    writeFileSync(
        path.join(integrationRoot, 'integration.yaml'),
        [
            `id: ${metadata.id}`,
            `label: ${metadata.label}`,
            `order: ${metadata.order}`,
            'capabilities:',
            `  oauth: ${metadata.capabilities?.oauth ?? false}`,
            `  pat: ${metadata.capabilities?.pat ?? false}`,
            `  repositoryAuth: ${metadata.capabilities?.repositoryAuth ?? false}`,
            '',
        ].join('\n'),
        'utf8',
    );
}

function writeLegacyIntegrationManifest(packageRoot: string): void {
    writeFileSync(
        path.join(packageRoot, 'manifest.json'),
        JSON.stringify({
            name: '@sprout/workflows-integrations',
            version: '1.0.0',
            engineRange: '^3.0.0',
            integrations: './integrations',
            dependencies: [],
        }),
        'utf8',
    );
}

function integrationContributionSource(metadata: IntegrationProviderMetadata): string {
    return `{
      integrations: [
        defineIntegration({
          id: ${JSON.stringify(metadata.id)},
          label: ${JSON.stringify(metadata.label)},
          order: ${JSON.stringify(metadata.order)},
          capabilities: ${JSON.stringify(metadata.capabilities)},
          config: z.object({baseUrl: z.url()}).strict(),
          credential: z.object({accessToken: z.string()}).strict(),
          credentialSchemaVersion: 1,
          configSecretFields: [],
          credentialSecretFields: ['accessToken'],
          connector: {
            getOAuthConfig: () => ({
              provider: ${JSON.stringify(metadata.id)},
              clientId: 'client',
              clientSecret: 'secret',
              redirectUri: 'https://sprout.example/callback',
              authorizeUrl: 'https://provider.example/authorize',
              tokenUrl: 'https://provider.example/token',
              scopes: ['read'],
              tokenAuth: 'body',
            }),
            isPatAvailable: () => true,
            getPatHints: () => ({
              providerLabel: ${JSON.stringify(metadata.label)},
              instructions: 'Provide a token.',
              requiresEmail: false,
            }),
            validatePat: input => ({
              authType: 'pat_bearer',
              accessToken: input,
              refreshToken: null,
              expiresAt: null,
              scopes: null,
              accountId: null,
            }),
            resolveRepositoryAuth: (_request, context) => ({
              kind: 'git_http',
              username: 'oauth2',
              password: context.integration.credential.accessToken,
            }),
          },
        }),
      ],
    }`;
}

function emptyAgentConfigs(): AgentConfigService {
    return {byName: () => undefined} as unknown as AgentConfigService;
}

function emptyPackageBridge(): PackageRuntimeBridgeService {
    const runtime = new PackageRuntimeRegistryService();
    return {
        preflight: (
            registries: Parameters<PackageRuntimeBridgeService['preflight']>[0],
        ) => runtime.prepare(registries),
        syncActivatedCapabilities: () => undefined,
        commitPublishedCapabilities: () => undefined,
    } as unknown as PackageRuntimeBridgeService;
}

function noopMetrics(): AgentMetricsService {
    return {configureWorkflowNames(): void {}} as unknown as AgentMetricsService;
}

function installedPackageRegistry(
    packageRoots: readonly string[],
): InstalledSproutPackageRegistry {
    const packages = packageRoots.map((packageRoot): InstalledSproutPackage => {
        const discovered = loadWorkflowPackage(packageRoot);
        const artifact = discovered.moduleArtifact;
        assert.ok(artifact);
        const moduleTransport = discovered.manifest.module;
        assert.ok(moduleTransport);
        return Object.freeze({
            identity: `${discovered.manifest.name}@${discovered.manifest.version}`,
            packageSpecifier: discovered.manifest.name,
            packageRoot,
            packageJsonPath: path.join(packageRoot, 'package.json'),
            mainPath: artifact.realPath,
            metadata: Object.freeze({
                name: discovered.manifest.name,
                version: discovered.manifest.version,
                engineRange: discovered.manifest.engineRange,
                sdkRange: moduleTransport.sdkRange,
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
                ...(artifact.agentsDirectory === undefined
                    ? {}
                    : {
                        agents: Object.freeze({
                            directory: artifact.agentsDirectory,
                        }),
                    }),
            }),
            contribution: artifact.definition.contribution,
            moduleType: artifact.moduleType as InstalledSproutPackage['moduleType'],
        });
    });
    const packagesByName = new Map(packages.map((entry) => [
        entry.metadata.name,
        entry,
    ]));
    return {
        getSnapshot: () => packages,
        require: (packageName: string, packageVersion: string) => {
            const installed = packagesByName.get(packageName);
            if (
                installed === undefined
                || installed.metadata.version !== packageVersion
            ) {
                throw new Error(
                    `Sprout package "${packageName}@${packageVersion}" is not installed.`,
                );
            }
            return installed;
        },
    } as unknown as InstalledSproutPackageRegistry;
}
