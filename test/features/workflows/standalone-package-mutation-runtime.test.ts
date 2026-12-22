import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {ModuleRef} from '@nestjs/core';
import {DataSource, type Repository} from 'typeorm';
import {
    DEFAULT_APPROVAL_POLICY_CONFIG,
} from '../../../src/features/approvals/approval-policy';
import {
    materializePackageModules,
    type LoadedPackageModule,
    type PackageModuleRegistries,
    type PackageRuntimeBinding,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    PackageRuntimeRegistryService,
} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import {
    discoverWorkflowPackage,
    type DiscoveredWorkflowPackage,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {stableJson, stableSha256} from '../../../src/features/workflows/engine/common';
import {
    WorkflowEngineExecutableSnapshotSchema,
    WorkflowEngineLaunchService,
    WorkflowEngineStandalonePackageMutationRunLaunchRequestSchema,
    type WorkflowEngineStandalonePackageMutationRunLaunchRequest,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import {
    WorkflowEngineExecutorService,
} from '../../../src/features/workflows/engine/runtime/workflow-engine-executor.service';
import {
    WorkflowResultOutboxService,
    type WorkflowRunRelationService,
} from '../../../src/features/workflows/engine/state';
import {
    WorkflowResultOutboxEntity,
    WorkflowRunRelationEntity,
} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {
    WorkflowBudgetAccountEntity,
} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {WorkflowStepStateEntity} from '../../../src/features/workflows/entities/workflow-step-state.entity';
import type {ToolRegistryService} from '../../../src/features/mcp/tools/tool-registry.service';
import type {TeamModulePolicyService} from '../../../src/features/modules';
import type {CredentialManagerService} from '../../../src/features/identity/auth/credential-manager.service';
import type {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {UserIdentityService} from '../../../src/features/identity/users/user-identity.service';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {WorkflowActionAdapterRegistry} from '../../../src/features/workflows/engine/actions';
import type {WorkflowEngineBudgetHooksService} from '../../../src/features/workflows/engine/runtime/workflow-engine-budget-hooks.service';
import type {WorkflowCatalogRegistryService} from '../../../src/features/workflows/catalog';

import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {databaseMigrationGlob} from '../../../src/platform/persistence/migration-source';

const SDK_IMPORT = `const {defineSproutPackage, z} = require('@sprout/sdk/package');`;
const TOOL_ID = 'standalone_write_tool';

type PackageFixture = Readonly<{
    discovered: DiscoveredWorkflowPackage;
    cleanup(): void;
}>;

type PackageFixtureOptions = Readonly<{
    dependencies?: readonly string[];
    moduleSource?: string;
}>;
class TestCipher {
    isReady(): boolean {
        return true;
    }

    encrypt(plaintext: string): string {
        return plaintext;
    }

    decrypt(value: string): string {
        return value;
    }
}

void test('launchStandalonePackageMutation registers an exact one-step executable and reuses the durable idempotent run', async () => {
    const dataSource = await createDataSource();
    const cipher = new TestCipher();
    const source = packageFixture('@sprout/standalone-launch');
    try {
        const registries = liveNestRegistries(
            materializePackageModules([source.discovered]).registries,
        );
        const runtime = new PackageRuntimeRegistryService();
        runtime.activate(registries);
        const tool = registries.tools.get(TOOL_ID);
        assert.ok(tool);

        const service = createStandaloneLaunchService(
            dataSource,
            dataSource.getRepository(WorkflowRunEntity),
            cipher,
            runtime,
        );
        const request = standaloneLaunchRequest(
            standaloneToolBinding(tool.binding),
            tool.descriptorDigest,
        );

        const first = await service.launchStandalonePackageMutation(request);
        const duplicate = await service.launchStandalonePackageMutation(request);

        assert.equal(duplicate.envelope.runId, first.envelope.runId);
        assert.equal(await dataSource.getRepository(WorkflowRunEntity).count(), 1);
        assert.equal(first.workflowName, 'package-mutation-dispatch');

        const stored = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: first.envelope.runId});
        assert.equal(stored.workflowConfigId, first.workflowConfigId);
        assert.equal(stored.dynamicWorkflowDefinitionDigest, null);
        assert.equal(stored.catalogSnapshotId, first.catalogSnapshotId);
        assert.equal(stored.workflowDisplayName, 'package-mutation-dispatch');
        assert.equal(stored.workflowDescription, null);
        assert.equal(stored.callerContextJson, stableJson({
            agentName: 'standalone',
            packageMutation: {
                toolBinding: tool.binding,
                toolCapabilityDigest: tool.descriptorDigest,
            },
        }));
        const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(
            JSON.parse(cipher.decrypt(stored.executableSnapshotJson)) as unknown,
        );

        assert.equal(snapshot.workflowDisplayName, 'package-mutation-dispatch');
        assert.equal(snapshot.dynamicWorkflowSource, null);
        assert.equal(snapshot.dynamicWorkflowSourceDigest, null);
        assert.equal(snapshot.graph.nodes.length, 1);
        const dispatch = snapshot.graph.nodes.find((node) => node.id === 'dispatch');
        if (dispatch === undefined) {
            assert.fail('Standalone package mutation snapshot must contain one dispatch step.');
        }
        assert.equal(dispatch.kind, 'tool');
        if (!('tool' in dispatch.definition)) {
            assert.fail('Standalone package mutation snapshot must contain one Tool step.');
        }
        assert.equal(dispatch.definition.tool, TOOL_ID);
        assert.equal(
            typeof dispatch.definition.with,
            'string',
            'Standalone package mutation dispatch step must contain a request expression.',
        );
        assert.equal(dispatch.definition.with, '${inputs}');
        assert.equal(dispatch.definition.mutation?.actionId, 'invoke');
        assert.equal(dispatch.definition.mutation?.executionApproval, 'critical');
        assert.equal(dispatch.definition.mutation?.onFailure, 'fail');
        assert.equal(dispatch.definition.mutation?.maxApprovalSetStages, 1);
        assert.equal(dispatch.definition.mutation?.maxKnownContinuationAttemptsPerStage, 1);
        assert.equal(snapshot.packageModuleArtifacts.length, 1);
        assert.equal(snapshot.packageModuleArtifacts[0]?.artifactDigest, tool.artifactDigest);
        assert.deepEqual(snapshot.standalonePackageMutation, {
            toolBinding: tool.binding,
            toolCapabilityDigest: tool.descriptorDigest,
        });
        assert.equal(snapshot.actionBindings.length, 1);
        assert.deepEqual(
            snapshot.actionBindings[0]?.packageRuntimeBinding,
            tool.binding,
        );
        assert.equal(snapshot.actionBindings[0]?.requiredApproval, 'critical');
        assert.equal(snapshot.definitions.length, 1);
        assert.equal(snapshot.definitions[0]?.graph.nodes[0]?.id, 'dispatch');
    } finally {
        source.cleanup();
        await dataSource.destroy();
    }
});

void test('launchStandalonePackageMutation persists the transitive package dependency closure', async () => {
    const dataSource = await createDataSource();
    const cipher = new TestCipher();
    const leaf = packageFixture('@sprout/standalone-leaf', {
        moduleSource: emptyPackageModule(),
    });
    const dependency = packageFixture('@sprout/standalone-dependency', {
        dependencies: ['@sprout/standalone-leaf'],
        moduleSource: emptyPackageModule(),
    });
    const consumer = packageFixture('@sprout/standalone-consumer', {
        dependencies: ['@sprout/standalone-dependency'],
    });
    try {
        const registries = liveNestRegistries(materializePackageModules([
            consumer.discovered,
            dependency.discovered,
            leaf.discovered,
        ]).registries);
        const runtime = new PackageRuntimeRegistryService();
        runtime.activate(registries);
        const tool = registries.tools.get(TOOL_ID);
        assert.ok(tool);

        const service = createStandaloneLaunchService(
            dataSource,
            dataSource.getRepository(WorkflowRunEntity),
            cipher,
            runtime,
        );
        const launched = await service.launchStandalonePackageMutation(
            standaloneLaunchRequest(
                standaloneToolBinding(tool.binding),
                tool.descriptorDigest,
            ),
        );
        const stored = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: launched.envelope.runId});
        const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(
            JSON.parse(cipher.decrypt(stored.executableSnapshotJson)) as unknown,
        );

        assert.deepEqual(
            snapshot.packageModuleArtifacts.map(({packageName}) => packageName).sort(),
            [
                '@sprout/standalone-consumer',
                '@sprout/standalone-dependency',
                '@sprout/standalone-leaf',
            ],
        );
        assert.deepEqual(
            snapshot.packageModuleArtifacts
                .filter(({packageName}) => packageName !== '@sprout/standalone-consumer')
                .map(({runtime: packageRuntime}) => packageRuntime.descriptors.length),
            [0, 0],
        );
    } finally {
        consumer.cleanup();
        dependency.cleanup();
        leaf.cleanup();
        await dataSource.destroy();
    }
});

void test('executor acquireById keeps the active lease for a standalone package mutation run', async () => {
    const dataSource = await createDataSource();
    const launchCipher = new TestCipher();
    const source = packageFixture('@sprout/standalone-executor');
    try {
        const registries = liveNestRegistries(
            materializePackageModules([source.discovered]).registries,
        );
        const launchRuntime = new PackageRuntimeRegistryService();
        launchRuntime.activate(registries);
        const tool = registries.tools.get(TOOL_ID);
        assert.ok(tool);

        const launchService = createStandaloneLaunchService(
            dataSource,
            dataSource.getRepository(WorkflowRunEntity),
            launchCipher,
            launchRuntime,
        );
        const launched = await launchService.launchStandalonePackageMutation(
            standaloneLaunchRequest(
                standaloneToolBinding(tool.binding),
                tool.descriptorDigest,
            ),
        );

        const executor = new WorkflowEngineExecutorService(
            dataSource,
            new WorkflowResultOutboxService(dataSource),
            {} as unknown as ModuleRef,
            {
                async adoptChildExecutionEpochWithManager() {},
            } as unknown as WorkflowRunRelationService,
            {} as AppConfig,
            {} as WorkflowEngineBudgetHooksService,
        );

        const acquired = await executor.acquireById(launched.envelope.runId, 'worker-1', new Date());
        assert.notEqual(acquired, null);
        assert.equal(acquired?.run.status, 'running');

        const second = await executor.acquireById(launched.envelope.runId, 'worker-2', new Date());
        assert.equal(second, null);

    } finally {
        source.cleanup();
        await dataSource.destroy();
    }
});

async function createDataSource(): Promise<DataSource> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: false,
        migrationsRun: true,
        migrations: [databaseMigrationGlob()],
        entities: [
            UserEntity, TeamEntity,
            WorkflowBudgetAccountEntity,
            WorkflowResultOutboxEntity,
            WorkflowRunEntity,
            WorkflowRunRelationEntity,
            WorkflowStepStateEntity,
        ],
    });
    await dataSource.initialize();
    await dataSource.getRepository(TeamEntity).save({teamId: 'team-1', name: 'Test team'});
    await dataSource.getRepository(UserEntity).save({userId: 'user-1', teamId: 'team-1', active: true});
    return dataSource;
}

function createStandaloneLaunchService(
    dataSource: DataSource,
    runs: Repository<WorkflowRunEntity>,
    cipher: TestCipher,
    packageRuntime: PackageRuntimeRegistryService,
): WorkflowEngineLaunchService {
    return new WorkflowEngineLaunchService(
        {
            async getActiveWorkflow() {
                return null;
            },
            async getWorkflowFromSnapshot() {
                return null;
            },
            async getContractsFromSnapshot() {
                return [];
            },
        } as unknown as WorkflowCatalogRegistryService,
        dataSource,
        runs,
        {
            async findByUserId(userId: string) {
                return {
                    slackUserId: userId,
                    active: true,
                    role: 'user',
                    direction: null,
                };
            },
        } as unknown as UserService,
        {
            async findExternalIdForChannel(userId: string) {
                return userId;
            },
        } as unknown as UserIdentityService,
        {
            async getCredentialForUser() {
                return null;
            },
        } as unknown as CredentialManagerService,
        {
            async resolveCredentialBinding() {
                return null;
            },
        } as unknown as IntegrationCredentialService,
        {
            byName() {
                return undefined;
            },
            activePackageBinding() {
                return null;
            },
        } as unknown as ToolRegistryService,
        {
            listOperations() {
                return [];
            },
            getAdmission() {
                throw new Error('Unexpected direct action admission lookup.');
            },
        } as unknown as WorkflowActionAdapterRegistry,
        {
            approvalPolicyMode: 'approvals_for_all',
            approvalPolicyAllowedModes: [
                'full_auto',
                'critical_only',
                'approvals_for_all',
            ],
            approvalPolicyMinimumNoApprovalLevel: undefined,
        } as unknown as AppConfig,
        {
            checkAccess() {
                return {ok: true as const};
            },
        } as unknown as TeamModulePolicyService,
        {
            async findByParentStepItemWithManager() {
                return null;
            },
            async createWithManager() {
                throw new Error('Unexpected child relation creation.');
            },
        } as unknown as WorkflowRunRelationService,
        undefined,
        packageRuntime,
    );
}

function standaloneLaunchRequest(
    toolBinding: WorkflowEngineStandalonePackageMutationRunLaunchRequest['toolBinding'],
    toolCapabilityDigest: string,
): WorkflowEngineStandalonePackageMutationRunLaunchRequest {
    const approvalContext = {
        requester: {userId: 'user-1', teamId: 'team-1', roles: []},
        approverConstraints: {
            userIds: [],
            externalUserIds: [],
            channels: [],
            teamIds: [],
            roles: [],
            requireRequesterMatch: false,
        },
        deliveryReference: null,
    };
    return {
        userId: 'user-1',
        input: {value: 'change'},
        context: {agentName: 'standalone'},
        toolBinding,
        toolCapabilityDigest,
        requiredApproval: 'critical' as const,
        integrationBindings: [],
        connectionBindings: {},
        approvalAdmission: {
            policy: DEFAULT_APPROVAL_POLICY_CONFIG,
            policyDigest: stableSha256(DEFAULT_APPROVAL_POLICY_CONFIG),
            ...approvalContext,
            contextDigest: stableSha256(approvalContext),
        },
        idempotencyScope: 'package_mcp_mutation',
        idempotencyKey: 'standalone-request-1',
    };
}

function standaloneToolBinding(
    binding: PackageRuntimeBinding,
): WorkflowEngineStandalonePackageMutationRunLaunchRequest['toolBinding'] {
    return WorkflowEngineStandalonePackageMutationRunLaunchRequestSchema.shape.toolBinding.parse(
        binding,
    );
}

function liveNestRegistries(
    registries: PackageModuleRegistries,
): PackageModuleRegistries {
    const modules: readonly LoadedPackageModule[] = registries.modules.map((module) =>
        Object.freeze({
            ...module,
            handlerRuntime: 'live_nest' as const,
        }),
    );
    return Object.freeze({...registries, modules: Object.freeze(modules)});
}

function packageFixture(
    name: string,
    options: PackageFixtureOptions = {},
): PackageFixture {
    const root = mkdtempSync(path.join(tmpdir(), 'sprout-standalone-package-'));
    const dependencies = [...(options.dependencies ?? [])];
    const manifest = {
        name,
        version: '1.0.0',
        engineRange: '^3.0.0',
        module: {
            entrypoint: './dist/main.cjs',
            format: 'commonjs',
            sdkRange: '^1.0.0',
        },
        dependencies,
    } as const;
    writeFixtureFile(
        root,
        'dist/main.cjs',
        options.moduleSource ?? standaloneMutationModule(),
    );
    return {
        discovered: discoverWorkflowPackage(root, manifest),
        cleanup: () => rmSync(root, {recursive: true, force: true}),
    };
}

function writeFixtureFile(root: string, relativePath: string, contents: string): void {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), {recursive: true});
    writeFileSync(target, contents, 'utf8');
}

function standaloneMutationModule(): string {
    return `${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: ${JSON.stringify(TOOL_ID)},
    effect: 'mutation',
    idempotent: true,
    surfaces: ['agent', 'workflow'],
    approvalFloor: 'critical',
    input: z.object({value: z.string()}).strict(),
    output: z.object({accepted: z.boolean()}).strict(),
    handler() {
      return {accepted: true};
    }
  }]
});
`;
}

function emptyPackageModule(): string {
    return `${SDK_IMPORT}
module.exports = defineSproutPackage({});
`;
}

for (const level of ['none', 'normal', 'critical'] as const) {
    void test(`standalone package mutation accepts resolved ${level} above static none floor`, async () => {
        const dataSource = await createDataSource();
        const cipher = new TestCipher();
        const source = packageFixture('@sprout/standalone-dynamic-approval', {
            moduleSource: standaloneMutationModule().replace("approvalFloor: 'critical'", "approvalFloor: 'none'"),
        });
        try {
            const registries = liveNestRegistries(materializePackageModules([source.discovered]).registries);
            const runtime = new PackageRuntimeRegistryService();
            runtime.activate(registries);
            const tool = registries.tools.get(TOOL_ID);
            assert.ok(tool);
            const service = createStandaloneLaunchService(dataSource, dataSource.getRepository(WorkflowRunEntity), cipher, runtime);
            const request = {...standaloneLaunchRequest(standaloneToolBinding(tool.binding), tool.descriptorDigest), requiredApproval: level};
            const launched = await service.launchStandalonePackageMutation(request);
            const stored = await dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({id: launched.envelope.runId});
            const snapshot = WorkflowEngineExecutableSnapshotSchema.parse(JSON.parse(cipher.decrypt(stored.executableSnapshotJson)) as unknown);
            const node = snapshot.graph.nodes[0];
            assert.ok(node && 'tool' in node.definition);
            assert.equal(node.definition.mutation?.executionApproval, level);
            assert.equal(snapshot.actionBindings[0]?.requiredApproval, level);
        } finally {
            source.cleanup();
            await dataSource.destroy();
        }
    });
}

void test('standalone package mutation cannot lower the static critical floor', async () => {
    const dataSource = await createDataSource();
    const source = packageFixture('@sprout/standalone-static-approval');
    try {
        const registries = liveNestRegistries(materializePackageModules([source.discovered]).registries);
        const runtime = new PackageRuntimeRegistryService();
        runtime.activate(registries);
        const tool = registries.tools.get(TOOL_ID);
        assert.ok(tool);
        const service = createStandaloneLaunchService(dataSource, dataSource.getRepository(WorkflowRunEntity), new TestCipher(), runtime);
        await assert.rejects(service.launchStandalonePackageMutation({
            ...standaloneLaunchRequest(standaloneToolBinding(tool.binding), tool.descriptorDigest), requiredApproval: 'normal',
        }), /binding no longer matches/);
        assert.equal(await dataSource.getRepository(WorkflowRunEntity).count(), 0);
    } finally {
        source.cleanup();
        await dataSource.destroy();
    }
});
