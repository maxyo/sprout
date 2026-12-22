import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    SPROUT_REPOSITORY_AUTH_REQUEST_CONTRACT_ID,
    SPROUT_REPOSITORY_AUTH_RESULT_CONTRACT_ID,
    SproutRepositoryAuthRequestSchema,
} from '@sprout/sdk';
import {
    defineSproutPackage,
    type SproutToolContext,
    z,
} from '@sprout/sdk/package';
import {
    createExactPackageModuleZodContractRegistry,
    materializePackageModules,
    PackageModuleLoadError,
    pairInstalledPackageContributionHandlers,
    resolvePackageToolCompilationDescriptor,
    resolvePackageToolDescriptor,
    restorePackageModuleArtifact,
    selectExecutablePackageModuleArtifacts,
    snapshotPackageModuleArtifact,
    type PackageModuleArtifactSnapshot,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    PackageLiveNestRuntimeUnavailableError,
    PackageRuntimeRegistryService,
    PackageRuntimeResolutionError,
} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import {
    loadWorkflowPackage,
    type DiscoveredWorkflowPackage,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {stableSha256} from '../../../src/features/workflows/engine/common';

type PackageFixtureOptions = Readonly<{
    version?: string;
    dependencies?: readonly string[];
}>;

type PackageFixture = Readonly<{
    root: string;
    discovered: DiscoveredWorkflowPackage;
    cleanup(): void;
}>;

const SDK_IMPORT = `
const {Injectable, Module} = require('@nestjs/common');
const {
  SproutPackage,
  SproutPackageProvider,
  SproutPackageRuntimeService,
  contractRef,
  defineSproutPackage,
  z
} = require('@sprout/sdk/package');
const DEFAULT_READ_TOOL_FIELDS = Object.freeze({
  effect: 'read',
  idempotent: true,
  surfaces: Object.freeze(['workflow'])
});
`;
const SHA256_ZERO = `sha256:${'0'.repeat(64)}`;
const DEFAULT_READ_TOOL_FIELDS = Object.freeze({
    effect: 'read' as const,
    idempotent: true,
    surfaces: Object.freeze(['workflow'] as const),
});

function fixture(
    name: string,
    moduleSource: string,
    options: PackageFixtureOptions = {},
): PackageFixture {
    const root = mkdtempSync(path.join(tmpdir(), 'sprout-package-module-'));
    const entrypoint = 'dist/main.cjs';
    const version = options.version ?? '1.0.0';
    const dependencies = [...(options.dependencies ?? [])];
    writeFixtureFile(
        root,
        entrypoint,
        wrapSproutNestPackageModule(name, version, dependencies, moduleSource),
    );
    writeFixtureFile(
        root,
        'dist/main.d.ts',
        'export declare class SproutPackageModule {}\n',
    );
    writeFixtureFile(root, 'src/contracts/index.ts', 'export {};\n');
    writeFixtureFile(root, 'src/main.ts', 'export class SproutPackageModule {}\n');
    const packageJson = {
        name,
        version,
        type: 'commonjs',
        main: `./${entrypoint}`,
        types: './dist/main.d.ts',
        files: ['dist'],
        dependencies: Object.fromEntries(
            dependencies.map((dependency) => [dependency, '^1.0.0']),
        ),
        peerDependencies: {
            '@nestjs/common': '^11.1.19',
            '@sprout/sdk': '^1.0.0',
        },
    } as const;
    writeFixtureFile(root, 'package.json', JSON.stringify(packageJson));
    try {
        return {
            root,
            discovered: loadWorkflowPackage(root),
            cleanup: () => rmSync(root, {recursive: true, force: true}),
        };
    } catch (error) {
        rmSync(root, {recursive: true, force: true});
        throw error;
    }
}

function wrapSproutNestPackageModule(
    name: string,
    version: string,
    dependencies: readonly string[],
    source: string,
): string {
    const contributionSource = source.replace(
        'module.exports = defineSproutPackage(',
        'const contribution = defineSproutPackage(',
    );
    if (contributionSource === source) return source;
    return `${contributionSource}
class SproutPackageRuntimeProvider extends SproutPackageRuntimeService {
  constructor() {
    super(contribution);
  }
}
Injectable()(SproutPackageRuntimeProvider);
SproutPackageProvider()(SproutPackageRuntimeProvider);
class SproutPackageModule {}
Module({
  providers: [SproutPackageRuntimeProvider],
  exports: [SproutPackageRuntimeProvider],
})(SproutPackageModule);
SproutPackage({
  metadata: {
    apiVersion: 1,
    name: ${JSON.stringify(name)},
    version: ${JSON.stringify(version)},
    engineRange: '^5.0.0',
    sdkRange: '^1.0.0',
    dependencies: ${JSON.stringify(
      dependencies.map((dependency) => ({
          name: dependency,
          range: '^1.0.0',
      })),
  )}
  },
  contribution,
  runtimeProvider: SproutPackageRuntimeProvider
})(SproutPackageModule);
module.exports = {SproutPackageModule};
`;
}

function writeFixtureFile(root: string, relativePath: string, contents: string): void {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), {recursive: true});
    writeFileSync(target, contents, 'utf8');
}

function cleanupFixtures(...fixtures: readonly PackageFixture[]): void {
    for (const item of fixtures) item.cleanup();
}

function toolModule(id: string, revision: string): string {
    return `${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: ${JSON.stringify(id)},
    effect: 'read',
    idempotent: true,
    surfaces: ['workflow'],
    input: z.object({value: z.string()}).strict(),
    output: z.object({value: z.string(), revision: z.literal(${JSON.stringify(revision)})}).strict(),
    handler(input) {
      return {value: input.value, revision: ${JSON.stringify(revision)}};
    }
  }]
});
`;
}

function integrationDescriptor(id: string): string {
    return `{
    kind: 'integration',
    id: ${JSON.stringify(id)},
    label: 'Test integration',
    config: z.object({baseUrl: z.url()}).strict(),
    credential: z.object({token: z.string()}).strict(),
    credentialSchemaVersion: 1,
    configSecretFields: [],
    credentialSecretFields: ['token'],
    connector: {}
  }`;
}

function approvalToolModule(level?: 'normal' | 'critical'): string {
    return `${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: 'approval.write',
    effect: 'mutation',
    idempotent: true,
    approvalFloor: 'normal',
    surfaces: ['agent', 'workflow'],
    input: z.object({value: z.string()}).strict(),
    output: z.object({value: z.string()}).strict(),
    ${level === undefined ? '' : `resolveApproval(input, context) {
      return input.value === context.package.config.protectedValue ? '${level}' : 'none';
    },`}
    handler(input) { return input; }
  }]
});
`;
}

void test('approval callbacks affect immutable handler identity while absent callbacks keep legacy digests', () => {
    const legacy = fixture('@sprout/approval', approvalToolModule());
    const normal = fixture('@sprout/approval', approvalToolModule('normal'));
    const critical = fixture('@sprout/approval', approvalToolModule('critical'));
    try {
        const descriptors = [legacy, normal, critical].map((source) => {
            const loaded = materializePackageModules([source.discovered]).registries.tools.get('approval.write');
            assert.ok(loaded);
            return loaded;
        });
        const [oldTool, normalTool, criticalTool] = descriptors;
        assert.equal(oldTool.handlerDigest, stableSha256([{
            name: 'handler', source: Function.prototype.toString.call(oldTool.descriptor.handler),
        }]));
        assert.equal(oldTool.descriptorDigest, stableSha256({
            kind: 'tool',
            id: 'approval.write',
            description: null,
            redaction: null,
            integrationIds: null,
            effect: 'mutation',
            idempotent: true,
            approvalFloor: 'normal',
            surfaces: ['agent', 'workflow'],
            visibility: null,
            schemas: Object.fromEntries(Object.entries(oldTool.schemas).map(([name, schema]) => [name, {
                contractId: schema.contractId, schemaDigest: schema.schemaDigest,
            }])),
        }));
        assert.notEqual(normalTool.descriptorDigest, oldTool.descriptorDigest);
        assert.equal(normalTool.descriptorDigest, criticalTool.descriptorDigest);
        assert.notEqual(normalTool.handlerDigest, oldTool.handlerDigest);
        assert.notEqual(normalTool.handlerDigest, criticalTool.handlerDigest);
        assert.equal(criticalTool.handlerDigest, stableSha256([
            {name: 'handler', source: Function.prototype.toString.call(criticalTool.descriptor.handler)},
            {name: 'resolveApproval', source: Function.prototype.toString.call(criticalTool.descriptor.resolveApproval)},
        ]));
    } finally {
        cleanupFixtures(legacy, normal, critical);
    }
});

void test('approval callback survives artifact hydration and exact live runtime reattachment', async () => {
    const source = fixture('@sprout/approval', approvalToolModule('critical'));
    const context: SproutToolContext = {
        signal: new AbortController().signal,
        host: {invoke: () => Promise.resolve(undefined)},
        package: {
            name: '@sprout/approval', version: '1.0.0', configRevision: 'config-1',
            config: {protectedValue: 'delete'},
        },
        origin: {kind: 'agent', agentName: 'assistant'},
        caller: {},
        integrations: new Map(),
        packageSnapshot: {
            name: '@sprout/approval', version: '1.0.0', artifactDigest: SHA256_ZERO, configRevision: 'config-1',
        },
    };
    class ApprovalProvider {
        calls = 0;

        resolveApproval(input: Readonly<{value: string}>, receivedContext: SproutToolContext): 'normal' | 'critical' {
            this.calls += 1;
            assert.equal(receivedContext, context);
            return input.value === 'delete' ? 'critical' : 'normal';
        }

        handle(input: Readonly<{value: string}>): Readonly<{value: string}> { return input; }
    }
    const provider = new ApprovalProvider();
    const live = defineSproutPackage({tools: [{
        kind: 'tool', id: 'approval.write', effect: 'mutation', idempotent: true,
        approvalFloor: 'normal', surfaces: ['agent', 'workflow'],
        input: z.object({value: z.string()}).strict(),
        output: z.object({value: z.string()}).strict(),
        handler: provider.handle.bind(provider),
        resolveApproval: provider.resolveApproval.bind(provider),
    }]});
    try {
        const artifact = source.discovered.moduleArtifact;
        assert.ok(artifact);
        const artifactLoaded = materializePackageModules([source.discovered]).registries.modules[0];
        assert.ok(artifactLoaded);
        pairInstalledPackageContributionHandlers('@sprout/approval', artifact.contribution, live);
        const liveMaterialization = materializePackageModules([{
            ...source.discovered, moduleArtifact: {...artifact, contribution: live},
        }]);
        const liveLoaded = liveMaterialization.registries.tools.get('approval.write');
        const liveModule = liveMaterialization.registries.modules[0];
        assert.ok(liveLoaded);
        assert.ok(liveModule);
        assert.equal(liveModule.handlerDigest, artifactLoaded.handlerDigest);
        const snapshot = snapshotPackageModuleArtifact(liveModule);
        const restored = restorePackageModuleArtifact(snapshot);
        const restoredTool = restored.descriptors.find(({descriptor}) => descriptor.kind === 'tool');
        assert.ok(restoredTool);
        assert.equal(restoredTool.descriptor.kind, 'tool');
        if (restoredTool.descriptor.kind !== 'tool') assert.fail('Expected restored tool.');
        assert.equal(typeof restoredTool.descriptor.resolveApproval, 'function');
        assert.deepEqual(restoredTool.binding, liveLoaded.binding);

        const runtime = new PackageRuntimeRegistryService();
        assert.deepEqual(runtime.restorePersisted([snapshot]), []);
        assert.throws(() => runtime.resolveExact(liveLoaded.binding), PackageLiveNestRuntimeUnavailableError);
        assert.equal(provider.calls, 0);
        runtime.activate(liveMaterialization.registries);
        const exact = runtime.resolveExact(liveLoaded.binding);
        if (exact.descriptor.kind !== 'tool') assert.fail('Expected live tool.');
        assert.equal(await exact.descriptor.resolveApproval?.({value: 'delete'}, context), 'critical');
        assert.equal(provider.calls, 1);

        const missingResolver = defineSproutPackage({tools: live.tools.map((tool) => ({
            ...tool, resolveApproval: undefined,
        }))});
        assert.throws(
            () => pairInstalledPackageContributionHandlers('@sprout/approval', artifact.contribution, missingResolver),
            /missing exact handler operation "tool\/approval.write\/resolveApproval"/u,
        );
        const artifactWithoutResolver = defineSproutPackage({tools: artifact.contribution.tools.map((tool) => ({
            ...tool, resolveApproval: undefined,
        }))});
        assert.throws(
            () => pairInstalledPackageContributionHandlers('@sprout/approval', artifactWithoutResolver, live),
            /unexpected handler operations: tool\/approval.write\/resolveApproval/u,
        );
        const first = snapshot.runtime.descriptors[0];
        assert.ok(first);
        assert.throws(() => restorePackageModuleArtifact({
            ...cloneSnapshot(snapshot),
            runtime: {
                ...cloneSnapshot(snapshot).runtime,
                descriptors: [{...first, binding: {
                    ...first.binding,
                    handlerDigest: stableSha256([{
                        name: 'handler', source: Function.prototype.toString.call(artifact.contribution.tools[0]?.handler),
                    }]),
                }}],
            },
        }), /does not match its exact descriptor\/handler digests/u);
    } finally {
        source.cleanup();
    }
});

function cloneSnapshot(snapshot: PackageModuleArtifactSnapshot): PackageModuleArtifactSnapshot {
    return structuredClone(snapshot);
}

void test('valid prebuilt modules activate atomically into immutable registries', () => {
    const first = fixture('@sprout/first', toolModule('first.read', 'first'));
    const second = fixture('@sprout/second', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: 'second.write',
    effect: 'mutation',
    idempotent: true,
    surfaces: ['workflow'],
    approvalFloor: 'none',
    input: z.object({value: z.string()}).strict(),
    output: z.object({stored: z.boolean()}).strict(),
    handler(_input) {
      return {stored: true};
    }
  }]
});
`);
    try {
        const materialized = materializePackageModules([
            second.discovered,
            first.discovered,
        ]);
        const {registries} = materialized;
        assert.deepEqual(
            registries.modules.map(({packageName}) => packageName),
            ['@sprout/first', '@sprout/second'],
        );
        assert.equal(registries.tools.has('first.read'), true);
        assert.equal(registries.tools.has('second.write'), true);
        assert.equal('actions' in registries, false);
        assert.match(registries.activationDigest, /^sha256:[a-f0-9]{64}$/u);
        assert.match(registries.modules[0]?.artifactDigest ?? '', /^sha256:[a-f0-9]{64}$/u);
        assert.equal(Object.isFrozen(registries), true);
        assert.equal(Object.isFrozen(registries.modules), true);
        assert.equal(Object.isFrozen(registries.modules[0]), true);
        assert.equal(Object.isFrozen(registries.tools.get('first.read')), true);
        const toolDescriptor = registries.tools.get('first.read');
        assert.ok(toolDescriptor);
        assert.equal(
            registries.zodContracts.require(toolDescriptor.schemas.input).schema,
            toolDescriptor.descriptor.input,
        );
        assert.equal(
            registries.zodContracts.require(toolDescriptor.schemas.output).schema,
            toolDescriptor.descriptor.output,
        );
        const mutation = resolvePackageToolDescriptor(materialized, {
            packageName: '@sprout/second',
            workflowName: 'second.workflow',
            toolId: 'second.write',
        });
        assert.ok(mutation);
        assert.deepEqual(Object.keys(mutation.schemas).sort(), ['input', 'output']);
        const secondPackageContracts = new Set(
            materialized.packages
                .find(({manifest}) => manifest.name === '@sprout/second')
                ?.contracts.map(({contractId}) => contractId),
        );
        for (const schema of Object.values(mutation.schemas)) {
            assert.equal(
                secondPackageContracts.has(schema.contractId),
                true,
                `generated mutation schema ${schema.contractId} must be catalog-visible`,
            );
        }
        assert.equal(
            registries.zodContracts.require(mutation.schemas.input).schema,
            mutation.descriptor.input,
        );
        assert.equal(
            registries.zodContracts.require(mutation.schemas.output).schema,
            mutation.descriptor.output,
        );
        const requestProperties = mutation.schemas.input.jsonSchema.properties;
        const requestRequired = mutation.schemas.input.jsonSchema.required;
        assert.ok(
            typeof requestProperties === 'object'
            && requestProperties !== null,
        );
        assert.ok(Array.isArray(requestRequired));
        assert.equal(Object.isFrozen(mutation.schemas.input.jsonSchema), true);
        assert.equal(Object.isFrozen(requestProperties), true);
        assert.equal(Object.isFrozen(requestRequired), true);
        assert.match(mutation.binding.descriptorDigest, /^sha256:[a-f0-9]{64}$/u);
        assert.deepEqual(
            resolvePackageToolCompilationDescriptor(materialized, {
                packageName: '@sprout/second',
                workflowName: 'second.workflow',
                toolId: 'second.write',
            }),
            {
                effect: 'mutation',
                idempotent: true,
                surfaces: ['workflow'],
                integrationIds: [],
                descriptorDigest: mutation.binding.descriptorDigest,
                requiredApproval: 'none',
                packageRuntimeBinding: {
                    packageName: mutation.binding.packageName,
                    packageVersion: mutation.binding.packageVersion,
                    artifactDigest: mutation.binding.artifactDigest,
                    kind: 'tool',
                    id: mutation.descriptor.id,
                    descriptorDigest: mutation.binding.descriptorDigest,
                    handlerDigest: mutation.binding.handlerDigest,
                },
                input: {
                    contractId: mutation.schemas.input.contractId,
                    schemaDigest: mutation.schemas.input.schemaDigest,
                    effectiveSchemaId: mutation.schemas.input.effectiveSchemaId,
                },
                inspection: {
                    contractId: mutation.schemas.input.contractId,
                    schemaDigest: mutation.schemas.input.schemaDigest,
                    effectiveSchemaId: mutation.schemas.input.effectiveSchemaId,
                },
                output: {
                    contractId: mutation.schemas.output.contractId,
                    schemaDigest: mutation.schemas.output.schemaDigest,
                    effectiveSchemaId: mutation.schemas.output.effectiveSchemaId,
                },
            },
        );
        const read = resolvePackageToolCompilationDescriptor(materialized, {
            packageName: '@sprout/first',
            workflowName: 'first.workflow',
            toolId: 'first.read',
        });
        assert.equal(read?.effect, 'read');
        assert.equal(read?.requiredApproval, null);
        assert.equal(
            resolvePackageToolDescriptor(materialized, {
                packageName: '@sprout/first',
                workflowName: 'first.workflow',
                toolId: 'missing.read',
            }),
            undefined,
        );
        const secondModule = registries.modules.find(
            ({packageName}) => packageName === '@sprout/second',
        );
        assert.ok(secondModule);
        assert.deepEqual(
            snapshotPackageModuleArtifact(secondModule).runtime.descriptors.map(
                ({binding}) => binding.kind,
            ),
            ['tool'],
        );
        assert.equal(
            typeof (registries.tools as ReadonlyMap<string, unknown> & {set?: unknown}).set,
            'undefined',
        );
        assert.throws(
            () => (registries.modules as unknown as unknown[]).push({}),
            TypeError,
        );
    } finally {
        cleanupFixtures(first, second);
    }
});

void test('workflow Tool visibility admits only exact allowlisted workflows', () => {
    const source = fixture('@sprout/visibility', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: 'visibility.restricted',
    ...DEFAULT_READ_TOOL_FIELDS,
    visibility: {allowedWorkflows: ['allowed-flow']},
    input: z.object({}).strict(),
    output: z.object({ok: z.boolean()}).strict(),
    handler() { return {ok: true}; }
  }, {
    kind: 'tool',
    id: 'visibility.unrestricted',
    ...DEFAULT_READ_TOOL_FIELDS,
    input: z.object({}).strict(),
    output: z.object({ok: z.boolean()}).strict(),
    handler() { return {ok: true}; }
  }]
});
`);
    try {
        const materialized = materializePackageModules([source.discovered]);
        assert.equal(
            resolvePackageToolCompilationDescriptor(materialized, {
                packageName: '@sprout/visibility',
                workflowName: 'allowed-flow',
                toolId: 'visibility.restricted',
            })?.packageRuntimeBinding?.id,
            'visibility.restricted',
        );
        assert.throws(
            () => resolvePackageToolCompilationDescriptor(materialized, {
                packageName: '@sprout/visibility',
                workflowName: 'other-flow',
                toolId: 'visibility.restricted',
            }),
            /is not visible to workflow "other-flow"/u,
        );
        assert.equal(
            resolvePackageToolCompilationDescriptor(materialized, {
                packageName: '@sprout/visibility',
                workflowName: 'other-flow',
                toolId: 'visibility.unrestricted',
            })?.packageRuntimeBinding?.id,
            'visibility.unrestricted',
        );
    } finally {
        source.cleanup();
    }
});

void test('restored artifact handlers require an exact live Nest runtime before dispatch', async () => {
    const source = fixture('@sprout/di-bound', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: 'di.read',
    ...DEFAULT_READ_TOOL_FIELDS,
    input: z.object({value: z.string()}).strict(),
    output: z.object({value: z.string()}).strict(),
    handler(input) {
      return {value: 'artifact:' + input.value};
    }
  }]
});
`);
    class LiveHandlerProvider {
        public calls = 0;

        public handle(input: Readonly<{value: string}>): Readonly<{value: string}> {
            this.calls += 1;
            return {value: `di:${input.value}`};
        }
    }
    const provider = new LiveHandlerProvider();
    const liveContribution = defineSproutPackage({
        tools: [{
            kind: 'tool',
            id: 'di.read',
            ...DEFAULT_READ_TOOL_FIELDS,
            input: z.object({value: z.string()}).strict(),
            output: z.object({value: z.string()}).strict(),
            handler: provider.handle.bind(provider),
        }],
    });
    try {
        const artifactModule = source.discovered.moduleArtifact;
        assert.ok(artifactModule);
        pairInstalledPackageContributionHandlers(
            '@sprout/di-bound',
            artifactModule.contribution,
            liveContribution,
        );
        const liveDiscovered: DiscoveredWorkflowPackage = Object.freeze({
            ...source.discovered,
            moduleArtifact: Object.freeze({
                ...artifactModule,
                contribution: liveContribution,
            }),
        });
        const artifactMaterialization = materializePackageModules([
            source.discovered,
        ]);
        const liveMaterialization = materializePackageModules([liveDiscovered]);
        const artifactLoadedModule = artifactMaterialization.registries.modules[0];
        const liveLoadedModule = liveMaterialization.registries.modules[0];
        const artifactDescriptor = artifactMaterialization.registries.tools.get('di.read');
        const liveDescriptor = liveMaterialization.registries.tools.get('di.read');
        assert.ok(artifactLoadedModule);
        assert.ok(liveLoadedModule);
        assert.ok(artifactDescriptor);
        assert.ok(liveDescriptor);
        assert.equal(liveLoadedModule.artifactDigest, artifactLoadedModule.artifactDigest);
        assert.equal(liveLoadedModule.descriptorDigest, artifactLoadedModule.descriptorDigest);
        assert.equal(liveLoadedModule.handlerDigest, artifactLoadedModule.handlerDigest);
        assert.equal(liveDescriptor.descriptorDigest, artifactDescriptor.descriptorDigest);
        assert.equal(liveDescriptor.handlerDigest, artifactDescriptor.handlerDigest);
        const activeRuntime = new PackageRuntimeRegistryService();
        activeRuntime.activate(liveMaterialization.registries);
        const activeDescriptor = activeRuntime.tool('di.read');
        assert.ok(activeDescriptor);
        assert.deepEqual(
            await Reflect.apply(
                activeDescriptor.descriptor.handler,
                undefined,
                [{value: 'value'}],
            ),
            {value: 'di:value'},
        );
        assert.equal(provider.calls, 1);

        const persisted = snapshotPackageModuleArtifact(liveLoadedModule);
        const restartedRuntime = new PackageRuntimeRegistryService();
        assert.deepEqual(restartedRuntime.restorePersisted([persisted]), []);
        assert.equal(
            restartedRuntime.resolveExactModule(liveDescriptor.binding).handlerRuntime,
            'artifact_only',
        );
        assert.throws(
            () => restartedRuntime.resolveExact(liveDescriptor.binding),
            (error: unknown) =>
                error instanceof PackageLiveNestRuntimeUnavailableError
                && error.code === 'missing_exact_live_nest_di_runtime'
                && /recovery is required/u.test(error.message)
                && /active-handler fallback is forbidden/u.test(error.message),
        );
        assert.equal(provider.calls, 1);

        restartedRuntime.activate(liveMaterialization.registries);
        assert.deepEqual(restartedRuntime.restorePersisted([persisted]), []);
        const restoredDescriptor = restartedRuntime.resolveExact(liveDescriptor.binding);
        assert.equal(restoredDescriptor.descriptor.kind, 'tool');
        if (restoredDescriptor.descriptor.kind !== 'tool') {
            assert.fail('Expected exact live Tool descriptor.');
        }
        assert.deepEqual(
            await Reflect.apply(
                restoredDescriptor.descriptor.handler,
                undefined,
                [{value: 'value'}],
            ),
            {value: 'di:value'},
        );
        assert.equal(provider.calls, 2);
    } finally {
        source.cleanup();
    }
});

void test('live handler pairing rejects missing, extra, native, and conflicting operations', () => {
    const schema = () => z.object({value: z.string()}).strict();
    const artifact = defineSproutPackage({
        tools: [{
            kind: 'tool',
            id: 'pair.read',
            ...DEFAULT_READ_TOOL_FIELDS,
            input: schema(),
            output: schema(),
            handler(input) {
                return input;
            },
        }],
    });
    const missing = defineSproutPackage({});
    assert.throws(
        () => pairInstalledPackageContributionHandlers(
            '@sprout/pairing',
            artifact,
            missing,
        ),
        /missing exact handler operation "tool\/pair\.read\/handler"/u,
    );

    const artifactTool = artifact.tools[0];
    assert.ok(artifactTool);
    const extra = defineSproutPackage({
        tools: [
            artifactTool,
            {
                kind: 'tool',
                id: 'pair.extra',
                ...DEFAULT_READ_TOOL_FIELDS,
                input: schema(),
                output: schema(),
                handler(input) {
                    return input;
                },
            },
        ],
    });
    assert.throws(
        () => pairInstalledPackageContributionHandlers(
            '@sprout/pairing',
            artifact,
            extra,
        ),
        /exposes unexpected handler operations: tool\/pair\.extra\/handler/u,
    );

    const nativeArtifact = defineSproutPackage({
        tools: [{
            kind: 'tool',
            id: 'pair.native',
            ...DEFAULT_READ_TOOL_FIELDS,
            input: schema(),
            output: schema(),
            handler: Math.max.bind(null) as unknown as (
                input: Readonly<{value: string}>,
            ) => Readonly<{value: string}>,
        }],
    });
    const nativeLive = defineSproutPackage({
        tools: [{
            kind: 'tool',
            id: 'pair.native',
            ...DEFAULT_READ_TOOL_FIELDS,
            input: schema(),
            output: schema(),
            handler(input) {
                return input;
            },
        }],
    });
    assert.throws(
        () => pairInstalledPackageContributionHandlers(
            '@sprout/pairing',
            nativeArtifact,
            nativeLive,
        ),
        /is not a materialized JavaScript function/u,
    );

    const firstArtifactHandler = (input: Readonly<{value: string}>) => input;
    const secondArtifactHandler = (input: Readonly<{value: string}>) => ({
        value: input.value.trim(),
    });
    const conflictingArtifact = defineSproutPackage({
        tools: [
            {
                kind: 'tool',
                id: 'pair.first',
                ...DEFAULT_READ_TOOL_FIELDS,
                input: schema(),
                output: schema(),
                handler: firstArtifactHandler,
            },
            {
                kind: 'tool',
                id: 'pair.second',
                ...DEFAULT_READ_TOOL_FIELDS,
                input: schema(),
                output: schema(),
                handler: secondArtifactHandler,
            },
        ],
    });
    const sharedLiveHandler = (input: Readonly<{value: string}>) => input;
    const conflictingLive = defineSproutPackage({
        tools: [
            {
                kind: 'tool',
                id: 'pair.first',
                ...DEFAULT_READ_TOOL_FIELDS,
                input: schema(),
                output: schema(),
                handler: sharedLiveHandler,
            },
            {
                kind: 'tool',
                id: 'pair.second',
                ...DEFAULT_READ_TOOL_FIELDS,
                input: schema(),
                output: schema(),
                handler: sharedLiveHandler,
            },
        ],
    });
    assert.throws(
        () => pairInstalledPackageContributionHandlers(
            '@sprout/pairing',
            conflictingArtifact,
            conflictingLive,
        ),
        /reuses one live handler for conflicting artifact operations/u,
    );
});

void test('duplicate descriptors and storage.* shadowing reject otherwise valid modules', () => {
    const first = fixture('@sprout/first', toolModule('shared.read', 'first'));
    const second = fixture('@sprout/second', toolModule('shared.read', 'second'));
    const storage = fixture('@sprout/storage-shadow', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: 'storage.delete',
    effect: 'mutation',
    idempotent: true,
    surfaces: ['workflow'],
    approvalFloor: 'none',
    input: z.object({storageId: z.string()}).strict(),
    output: z.object({deleted: z.boolean()}).strict(),
    handler() {
      return {deleted: true};
    }
  }]
});
`);
    try {
        assert.throws(
            () => materializePackageModules([first.discovered, second.discovered]),
            (error: unknown) =>
                error instanceof PackageModuleLoadError
                && /Duplicate package descriptor/u.test(error.message),
        );
        assert.throws(
            () => materializePackageModules([storage.discovered]),
            (error: unknown) =>
                error instanceof PackageModuleLoadError
                && /cannot shadow engine namespace/u.test(error.message),
        );
    } finally {
        cleanupFixtures(first, second, storage);
    }
});

void test('package-owned Zod contracts materialize canonically and duplicate identities fail closed', () => {
    const inputContractId = 'sprout://contracts/input-user';
    const moduleContractId = 'sprout://contracts/module-user';
    const valid = fixture('@sprout/contracts', `${SDK_IMPORT}
const InputUser = z.object({userId: z.string()}).strict();
const ModuleUser = z.object({userId: z.string(), displayName: z.string()}).strict();
module.exports = defineSproutPackage({
  contracts: [
    {
      kind: 'contract',
      id: ${JSON.stringify(inputContractId)},
      schema: InputUser
    },
    {
      kind: 'contract',
      id: ${JSON.stringify(moduleContractId)},
      schema: ModuleUser
    }
  ],
  tools: [
    {
      kind: 'tool',
      id: 'contracts.enrich',
      ...DEFAULT_READ_TOOL_FIELDS,
      input: contractRef(${JSON.stringify(inputContractId)}),
      output: contractRef(${JSON.stringify(moduleContractId)}),
      handler(input) {
        return {userId: input.userId, displayName: input.userId};
      }
    },
    {
      kind: 'tool',
      id: 'contracts.copy',
      ...DEFAULT_READ_TOOL_FIELDS,
      input: contractRef(${JSON.stringify(inputContractId)}),
      output: contractRef(${JSON.stringify(moduleContractId)}),
      handler(input) {
        return {userId: input.userId, displayName: input.userId};
      }
    }
  ]
});
`);
    const duplicate = fixture('@sprout/contracts-duplicate', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  contracts: [{
    kind: 'contract',
    id: ${JSON.stringify(inputContractId)},
    schema: z.object({other: z.string()}).strict()
  }]
});
`);
    try {
        const materialized = materializePackageModules([valid.discovered]);
        const enriched = materialized.packages[0];
        assert.deepEqual(
            enriched?.contracts.map(({contractId, sourceKind}) => ({
                contractId,
                sourceKind,
            })),
            [
                {contractId: inputContractId, sourceKind: 'module'},
                {contractId: moduleContractId, sourceKind: 'module'},
            ],
        );
        const loaded = materialized.registries.tools.get('contracts.enrich');
        assert.equal(loaded?.schemas.input.contractId, inputContractId);
        assert.equal(loaded?.schemas.input.source, 'contract');
        assert.equal(loaded?.schemas.output.contractId, moduleContractId);
        assert.equal(loaded?.schemas.output.source, 'contract');
        const inputDescriptor = materialized.registries.contracts.get(inputContractId);
        const outputDescriptor = materialized.registries.contracts.get(moduleContractId);
        assert.ok(loaded);
        assert.ok(inputDescriptor);
        assert.ok(outputDescriptor);
        assert.equal(
            materialized.registries.zodContracts.require(loaded.schemas.input).schema,
            inputDescriptor.descriptor.schema,
        );
        assert.equal(
            materialized.registries.zodContracts.require(loaded.schemas.output).schema,
            outputDescriptor.descriptor.schema,
        );
        const rebuiltRegistry = createExactPackageModuleZodContractRegistry(
            materialized.registries.modules,
        );
        assert.equal(
            rebuiltRegistry.require(loaded.schemas.input).schema,
            inputDescriptor.descriptor.schema,
        );
        assert.equal(
            rebuiltRegistry.require(loaded.schemas.output).schema,
            outputDescriptor.descriptor.schema,
        );
        const toolBinding = resolvePackageToolCompilationDescriptor(materialized, {
            packageName: '@sprout/contracts',
            workflowName: 'contracts.workflow',
            toolId: 'contracts.enrich',
        });
        assert.ok(toolBinding);
        assert.deepEqual(toolBinding.input, {
            contractId: loaded.schemas.input.contractId,
            schemaDigest: loaded.schemas.input.schemaDigest,
            effectiveSchemaId: loaded.schemas.input.effectiveSchemaId,
        });
        assert.deepEqual(toolBinding.output, {
            contractId: loaded.schemas.output.contractId,
            schemaDigest: loaded.schemas.output.schemaDigest,
            effectiveSchemaId: loaded.schemas.output.effectiveSchemaId,
        });
        assert.deepEqual(
            materialized.registries.zodContracts.list().map((entry) => ({
                contractId: entry.contractId,
                schemaDigest: entry.schemaDigest,
            })),
            [inputDescriptor, outputDescriptor]
                .map((descriptor) => ({
                    contractId: descriptor.schemas.schema.contractId,
                    schemaDigest: descriptor.schemas.schema.schemaDigest,
                }))
                .sort((left, right) => left.contractId.localeCompare(right.contractId)),
        );
        assert.throws(
            () => materializePackageModules([valid.discovered, duplicate.discovered]),
            (error: unknown) =>
                error instanceof PackageModuleLoadError
                && /Duplicate contract/u.test(error.message),
        );
    } finally {
        cleanupFixtures(valid, duplicate);
    }
});

void test('restored exact Zod registry preserves every explicit id for a shared schema', () => {
    const firstContractId = 'sprout://contracts/shared-first';
    const secondContractId = 'sprout://contracts/shared-second';
    const source = fixture('@sprout/shared-contract-schema', `${SDK_IMPORT}
const SharedOutput = z.object({value: z.string()}).strict();
module.exports = defineSproutPackage({
  contracts: [
    {
      kind: 'contract',
      id: ${JSON.stringify(firstContractId)},
      schema: SharedOutput
    },
    {
      kind: 'contract',
      id: ${JSON.stringify(secondContractId)},
      schema: SharedOutput
    }
  ],
  tools: [{
    kind: 'tool',
    id: 'shared-contract.read',
    ...DEFAULT_READ_TOOL_FIELDS,
    input: z.object({value: z.string()}).strict(),
    outputContractId: ${JSON.stringify(secondContractId)},
    handler(input) {
      return {value: input.value};
    }
  }]
});
`);
    try {
        const materialized = materializePackageModules([source.discovered]);
        const module = materialized.registries.modules[0];
        const output = materialized.registries.tools.get('shared-contract.read')
            ?.schemas.output;
        assert.ok(module);
        assert.ok(output);
        assert.equal(output.contractId, secondContractId);

        const restored = restorePackageModuleArtifact(
            snapshotPackageModuleArtifact(module),
        );
        const restoredTool = restored.descriptors.find(
            ({descriptor}) => descriptor.kind === 'tool'
                && descriptor.id === 'shared-contract.read',
        );
        assert.ok(restoredTool);
        const exactRegistry = createExactPackageModuleZodContractRegistry([restored]);

        assert.deepEqual(
            exactRegistry.parse(restoredTool.schemas.output, {value: 'restored'}),
            {value: 'restored'},
        );
        assert.deepEqual(
            exactRegistry.list()
                .filter(({contractId}) => (
                    contractId === firstContractId || contractId === secondContractId
                ))
                .map(({contractId}) => contractId)
                .sort(),
            [firstContractId, secondContractId],
        );
    } finally {
        source.cleanup();
    }
});

void test('two Nest package contributions cannot claim the same provider id', () => {
    const first = fixture('@sprout/integration-first', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  integrations: [${integrationDescriptor('duplicate-provider')}]
});
`);
    const duplicate = fixture('@sprout/integration-duplicate', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  integrations: [${integrationDescriptor('duplicate-provider')}]
});
`);
    try {
        assert.throws(
            () => materializePackageModules([first.discovered, duplicate.discovered]),
            (error: unknown) =>
                error instanceof PackageModuleLoadError
                && /Duplicate package descriptor "duplicate-provider" \(integration\)/u.test(
                    error.message,
                ),
        );
    } finally {
        cleanupFixtures(first, duplicate);
    }
});

void test('repository auth host contracts are strict and schema-bound', () => {
    const valid = fixture('@sprout/repository-auth', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  integrations: [{
    ${integrationDescriptor('repository-provider').slice(1, -1)},
    capabilities: {repositoryAuth: true},
    connector: {
      resolveRepositoryAuth(_request, context) {
        return {
          kind: 'git_http',
          username: 'oauth2',
          password: context.integration.credential.token
        };
      }
    }
  }]
});
`);
    try {
        assert.throws(
            () => fixture('@sprout/repository-auth-missing', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  integrations: [{
    ${integrationDescriptor('repository-provider').slice(1, -1)},
    capabilities: {repositoryAuth: true}
  }]
});
`),
            (error: unknown) =>
                error instanceof Error
                && /resolveRepositoryAuth must be present/u.test(error.message),
        );
        const loaded = materializePackageModules([valid.discovered])
            .registries.integrations.get('repository-provider');
        assert.ok(loaded);
        assert.equal(
            loaded.schemas.repositoryAuthRequest?.contractId,
            SPROUT_REPOSITORY_AUTH_REQUEST_CONTRACT_ID,
        );
        assert.equal(
            loaded.schemas.repositoryAuthResult?.contractId,
            SPROUT_REPOSITORY_AUTH_RESULT_CONTRACT_ID,
        );
        for (const repositoryUrl of [
            'http://git.example/group/repository.git',
            'https://user:secret@git.example/group/repository.git',
            'https://git.example/group/repository.git?token=secret',
            'https://git.example/group/repository.git#fragment',
        ]) {
            assert.equal(
                SproutRepositoryAuthRequestSchema.safeParse({repositoryUrl}).success,
                false,
            );
        }
        assert.equal(
            SproutRepositoryAuthRequestSchema.safeParse({
                repositoryUrl: 'https://git.example/group/repository.git',
            }).success,
            true,
        );
    } finally {
        valid.cleanup();
    }
});

void test('descriptor redaction accepts wildcard paths without weakening secret field paths', () => {
    const valid = fixture('@sprout/redaction-paths', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: 'redaction.read',
    ...DEFAULT_READ_TOOL_FIELDS,
    redaction: {
      input: ['items.settings'],
      output: ['*.settings']
    },
    input: z.object({items: z.array(z.object({settings: z.unknown()}).strict())}).strict(),
    output: z.record(z.string(), z.object({settings: z.unknown()}).strict()),
    handler() {
      return {};
    }
  }]
});
`);
    try {
        const tool = materializePackageModules([valid.discovered])
            .registries.tools.get('redaction.read');
        assert.deepEqual(
            tool?.descriptor.redaction?.input === undefined
                ? undefined
                : [...tool.descriptor.redaction.input],
            ['items.settings'],
        );
        assert.deepEqual(
            tool?.descriptor.redaction?.output === undefined
                ? undefined
                : [...tool.descriptor.redaction.output],
            ['*.settings'],
        );
        assert.throws(
            () => fixture('@sprout/redaction-secret-path', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  integrations: [{
    ${integrationDescriptor('redaction-provider').slice(1, -1)},
    configSecretFields: ['*.token']
  }]
});
`),
            (error: unknown) =>
                error instanceof Error
                && /Secret fields must use dot-separated object property paths/u.test(
                    error.message,
                ),
        );
    } finally {
        valid.cleanup();
    }
});

void test('contractRef requires a direct package dependency and compiles when declared', () => {
    const contractId = 'sprout://contracts/shared-payload';
    const provider = fixture('@sprout/schema-provider', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  contracts: [{
    kind: 'contract',
    id: ${JSON.stringify(contractId)},
    schema: z.object({message: z.string()}).strict()
  }]
});
`);
    const consumerSource = (id: string): string => `${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: ${JSON.stringify(id)},
    ...DEFAULT_READ_TOOL_FIELDS,
    input: z.object({payload: contractRef(${JSON.stringify(contractId)})}).strict(),
    output: z.object({accepted: z.boolean()}).strict(),
    handler() {
      return {accepted: true};
    }
  }]
});
`;
    const undeclared = fixture(
        '@sprout/schema-consumer-bad',
        consumerSource('consumer.bad'),
    );
    const declared = fixture(
        '@sprout/schema-consumer',
        consumerSource('consumer.read'),
        {dependencies: ['@sprout/schema-provider']},
    );
    try {
        assert.throws(
            () => materializePackageModules([
                provider.discovered,
                undeclared.discovered,
            ]),
            (error: unknown) =>
                error instanceof PackageModuleLoadError
                && /without a direct dependency/u.test(error.message),
        );
        const materialized = materializePackageModules([
            provider.discovered,
            declared.discovered,
        ]);
        const inputSchema = materialized.registries.tools.get(
            'consumer.read',
        )?.schemas.input.jsonSchema;
        assert.deepEqual(
            (inputSchema?.properties as Readonly<Record<string, unknown>> | undefined)?.payload,
            {$ref: contractId},
        );
        const consumer = materialized.registries.tools.get('consumer.read');
        assert.ok(consumer);
        const executableArtifacts = selectExecutablePackageModuleArtifacts(
            materialized.registries.modules.map(snapshotPackageModuleArtifact),
            [consumer.binding],
            [],
        );
        assert.deepEqual(
            executableArtifacts.flatMap((artifact) =>
                artifact.runtime.descriptors.map(({binding}) => binding.id)
            ).sort(),
            ['consumer.read', contractId],
        );
    } finally {
        cleanupFixtures(provider, undeclared, declared);
    }
});

void test('executable package artifacts retain the transitive runtime dependency closure', () => {
    const leaf = fixture('@sprout/closure-leaf', `${SDK_IMPORT}
module.exports = defineSproutPackage({});
`);
    const dependency = fixture('@sprout/closure-dependency', `${SDK_IMPORT}
module.exports = defineSproutPackage({});
`, {dependencies: ['@sprout/closure-leaf']});
    const consumer = fixture(
        '@sprout/closure-consumer',
        toolModule('closure.read', 'consumer'),
        {dependencies: ['@sprout/closure-dependency']},
    );
    try {
        const materialized = materializePackageModules([
            consumer.discovered,
            dependency.discovered,
            leaf.discovered,
        ]);
        const tool = materialized.registries.tools.get('closure.read');
        assert.ok(tool);
        const fullArtifacts = materialized.registries.modules.map(
            snapshotPackageModuleArtifact,
        );
        const executableArtifacts = selectExecutablePackageModuleArtifacts(
            fullArtifacts,
            [tool.binding],
            [],
        );

        assert.deepEqual(
            executableArtifacts.map(({packageName}) => packageName).sort(),
            [
                '@sprout/closure-consumer',
                '@sprout/closure-dependency',
                '@sprout/closure-leaf',
            ],
        );
        assert.deepEqual(
            executableArtifacts
                .filter(({packageName}) => packageName !== '@sprout/closure-consumer')
                .map(({runtime}) => runtime.descriptors.length),
            [0, 0],
        );
        assert.throws(
            () => selectExecutablePackageModuleArtifacts(
                fullArtifacts.filter(
                    ({packageName}) => packageName !== '@sprout/closure-leaf',
                ),
                [tool.binding],
                [],
            ),
            /missing dependency "@sprout\/closure-leaf" required by "@sprout\/closure-dependency"/u,
        );
    } finally {
        cleanupFixtures(consumer, dependency, leaf);
    }
});

void test('strict exports and non-representable Zod schemas reject loading while imports stay unrestricted', () => {
    const unrepresentable = fixture('@sprout/unrepresentable', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: 'unrepresentable.read',
    ...DEFAULT_READ_TOOL_FIELDS,
    input: z.date(),
    output: z.object({accepted: z.boolean()}).strict(),
    handler() {
      return {accepted: true};
    }
  }]
});
`);
    const imported = fixture('@sprout/unrestricted-import', `
const fs = require('node:fs');
${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: 'unrestricted-import.read',
    ...DEFAULT_READ_TOOL_FIELDS,
    input: z.object({}).strict(),
    output: z.object({available: z.boolean()}).strict(),
    handler() { return {available: typeof fs.readFileSync === 'function'}; }
  }]
});
`);
    try {
        assert.throws(
            () => fixture('@sprout/strict-export', `${SDK_IMPORT}
module.exports = {
  __esModule: true,
  default: defineSproutPackage({}),
  unexpected: true
};
`),
            (error: unknown) =>
                error instanceof Error
                && /unsupported export "default"/u.test(error.message),
        );
        assert.equal(
            materializePackageModules([imported.discovered]).registries.tools.has(
                'unrestricted-import.read',
            ),
            true,
        );
        assert.throws(
            () => materializePackageModules([unrepresentable.discovered]),
            (error: unknown) =>
                error instanceof PackageModuleLoadError
                && error.cause instanceof Error
                && /not representable as Draft 2020-12 JSON Schema/u.test(error.cause.message),
        );
    } finally {
        unrepresentable.cleanup();
        imported.cleanup();
    }
});

void test('persisted package artifacts restore exactly and reject artifact or binding tampering', () => {
    const source = fixture('@sprout/snapshotted', toolModule('snapshot.read', 'exact'));
    try {
        const module = materializePackageModules([source.discovered]).registries.modules[0];
        assert.ok(module);
        const snapshot = snapshotPackageModuleArtifact(module);
        const restored = restorePackageModuleArtifact(snapshot);
        assert.equal(restored.artifactDigest, module.artifactDigest);
        assert.equal(restored.descriptorDigest, module.descriptorDigest);
        assert.equal(restored.handlerDigest, module.handlerDigest);
        assert.deepEqual(
            restored.descriptors.map(({binding}) => binding),
            module.descriptors.map(({binding}) => binding),
        );
        const restoredTool = restored.descriptors.find(
            ({descriptor}) => descriptor.kind === 'tool',
        );
        assert.ok(restoredTool);
        const restoredRegistry = createExactPackageModuleZodContractRegistry([restored]);
        assert.deepEqual(
            restoredRegistry.parse(restoredTool.schemas.output, {
                value: 'restored',
                revision: 'exact',
            }),
            {
                value: 'restored',
                revision: 'exact',
            },
        );

        const artifactTampered = {
            ...cloneSnapshot(snapshot),
            artifactBase64: Buffer.from('tampered artifact', 'utf8').toString('base64'),
        };
        assert.throws(
            () => restorePackageModuleArtifact(artifactTampered),
            /artifact digest mismatch/u,
        );

        const exactDescriptor = snapshot.runtime.descriptors[0];
        assert.ok(exactDescriptor);
        const handlerTampered = {
            ...cloneSnapshot(snapshot),
            runtime: {
                ...cloneSnapshot(snapshot).runtime,
                descriptors: [{
                    ...exactDescriptor,
                    binding: {
                        ...exactDescriptor.binding,
                        handlerDigest: SHA256_ZERO,
                    },
                }],
            },
        };
        assert.throws(
            () => restorePackageModuleArtifact(handlerTampered),
            /does not match its exact descriptor\/handler digests/u,
        );

        const descriptorTampered = {
            ...cloneSnapshot(snapshot),
            runtime: {
                ...cloneSnapshot(snapshot).runtime,
                descriptors: [{
                    ...exactDescriptor,
                    binding: {
                        ...exactDescriptor.binding,
                        descriptorDigest: SHA256_ZERO,
                    },
                }],
            },
        };
        assert.throws(
            () => restorePackageModuleArtifact(descriptorTampered),
            /does not match its exact descriptor\/handler digests/u,
        );
    } finally {
        source.cleanup();
    }
});

void test('executable package artifacts retain only selected descriptors and restore exactly', () => {
    const source = fixture('@sprout/reachable', `${SDK_IMPORT}
module.exports = defineSproutPackage({
  tools: [{
    kind: 'tool',
    id: 'reachable.read',
    ...DEFAULT_READ_TOOL_FIELDS,
    input: z.object({value: z.string()}).strict(),
    output: z.object({value: z.string()}).strict(),
    handler(input) { return input; }
  }, {
    kind: 'tool',
    id: 'unreachable.read',
    ...DEFAULT_READ_TOOL_FIELDS,
    input: z.object({value: z.string()}).strict(),
    output: z.object({value: z.string()}).strict(),
    handler(input) { return input; }
  }]
});
`);
    try {
        const module = materializePackageModules([source.discovered]).registries.modules[0];
        assert.ok(module);
        const toolDescriptor = module.descriptors.find(
            ({descriptor}) => descriptor.kind === 'tool',
        );
        const otherToolDescriptor = module.descriptors.find(
            ({descriptor}) =>
                descriptor.kind === 'tool' && descriptor.id === 'unreachable.read',
        );
        assert.ok(toolDescriptor);
        assert.ok(otherToolDescriptor);
        const full = snapshotPackageModuleArtifact(module);
        const [reachable] = selectExecutablePackageModuleArtifacts(
            [full],
            [toolDescriptor.binding],
            [],
        );
        assert.ok(reachable);
        assert.ok(reachable.runtime.descriptors.length < full.runtime.descriptors.length);
        assert.ok(reachable.runtime.descriptors.some(
            ({binding}) => binding.kind === 'tool' && binding.id === 'reachable.read',
        ));
        const restored = restorePackageModuleArtifact(reachable);
        assert.deepEqual(
            restored.descriptors.map(({binding}) => binding),
            reachable.runtime.descriptors.map(({binding}) => binding),
        );
        const [other] = selectExecutablePackageModuleArtifacts(
            [full],
            [otherToolDescriptor.binding],
            [],
        );
        assert.ok(other);
        const runtime = new PackageRuntimeRegistryService();
        assert.deepEqual(runtime.restorePersisted([reachable]), []);
        assert.deepEqual(runtime.restorePersisted([other]), []);
        assert.deepEqual(
            runtime.resolveExactModule(toolDescriptor.binding).descriptors.map(
                ({binding}) => binding.id,
            ),
            ['reachable.read', 'unreachable.read'],
        );
    } finally {
        source.cleanup();
    }
});

void test('runtime registry retains retired artifacts, forbids active fallback, and restores snapshots', () => {
    const oldFixture = fixture(
        '@sprout/runtime-package',
        toolModule('runtime.read', 'old'),
    );
    const currentFixture = fixture(
        '@sprout/runtime-package',
        toolModule('runtime.read', 'current'),
    );
    try {
        const oldRegistries = materializePackageModules([
            oldFixture.discovered,
        ]).registries;
        const currentRegistries = materializePackageModules([
            currentFixture.discovered,
        ]).registries;
        const oldDescriptor = oldRegistries.tools.get('runtime.read');
        const currentDescriptor = currentRegistries.tools.get('runtime.read');
        const oldModule = oldRegistries.modules[0];
        assert.ok(oldDescriptor);
        assert.ok(currentDescriptor);
        assert.ok(oldModule);
        assert.notEqual(oldDescriptor.artifactDigest, currentDescriptor.artifactDigest);

        const live = new PackageRuntimeRegistryService();
        live.activate(oldRegistries);
        live.activate(currentRegistries);
        assert.equal(live.tool('runtime.read')?.artifactDigest, currentDescriptor.artifactDigest);
        assert.equal(
            live.resolveExactModule(oldDescriptor.binding).artifactDigest,
            oldDescriptor.artifactDigest,
        );

        const withoutRetired = new PackageRuntimeRegistryService();
        withoutRetired.activate(currentRegistries);
        assert.throws(
            () => withoutRetired.resolveExact(oldDescriptor.binding),
            (error: unknown) =>
                error instanceof PackageRuntimeResolutionError
                && /active-handler fallback is forbidden/u.test(error.message),
        );

        const persisted = snapshotPackageModuleArtifact(oldModule);
        const restarted = new PackageRuntimeRegistryService();
        assert.deepEqual(restarted.restorePersisted([persisted]), []);
        restarted.activate(currentRegistries);
        assert.equal(
            restarted.resolveExactModule(persisted).artifactDigest,
            oldDescriptor.artifactDigest,
        );
        assert.throws(
            () => restarted.resolveExact(oldDescriptor.binding),
            (error: unknown) =>
                error instanceof PackageLiveNestRuntimeUnavailableError
                && error.code === 'missing_exact_live_nest_di_runtime'
                && /recovery is required/u.test(error.message),
        );

        const corrupted = {
            ...cloneSnapshot(persisted),
            artifactBase64: Buffer.from('corrupt', 'utf8').toString('base64'),
        };
        const failedRestart = new PackageRuntimeRegistryService();
        failedRestart.activate(currentRegistries);
        const failures = failedRestart.restorePersisted([corrupted]);
        assert.equal(failures.length, 1);
        assert.throws(
            () => failedRestart.resolveExact(oldDescriptor.binding),
            (error: unknown) =>
                error instanceof PackageRuntimeResolutionError
                && /failed exact restoration/u.test(error.message)
                && /artifact digest mismatch/u.test(error.message),
        );
    } finally {
        cleanupFixtures(oldFixture, currentFixture);
    }
});

void test('runtime publication switches active registries only after catalog success', async () => {
    const oldFixture = fixture(
        '@sprout/publication-package',
        toolModule('publication.read', 'old'),
    );
    const currentFixture = fixture(
        '@sprout/publication-package',
        toolModule('publication.read', 'current'),
    );
    const conflictingFixture = fixture(
        '@sprout/publication-conflict',
        toolModule('publication.read', 'conflict'),
    );
    try {
        const oldRegistries = materializePackageModules([
            oldFixture.discovered,
        ]).registries;
        const currentRegistries = materializePackageModules([
            currentFixture.discovered,
        ]).registries;
        const currentDescriptor = currentRegistries.tools.get('publication.read');
        assert.ok(currentDescriptor);

        const runtime = new PackageRuntimeRegistryService();
        runtime.activate(oldRegistries);
        const oldDigest = runtime.activationDigest();
        const oldEpoch = runtime.activationEpoch();

        assert.throws(
            () => materializePackageModules([
                currentFixture.discovered,
                conflictingFixture.discovered,
            ]),
            /Duplicate package descriptor/u,
        );
        assert.equal(runtime.activationDigest(), oldDigest);
        assert.equal(runtime.activationEpoch(), oldEpoch);

        const prepared = runtime.prepare(currentRegistries);
        assert.throws(
            () => runtime.resolveExactModule(currentDescriptor.binding),
            /active-handler fallback is forbidden/u,
        );
        let commitCalls = 0;
        await assert.rejects(
            runtime.publishPrepared(prepared, async () => {
                assert.throws(
                    () => runtime.tool('publication.read'),
                    /publication is in progress/u,
                );
                assert.throws(
                    () => runtime.resolveExactModule(currentDescriptor.binding),
                    /active-handler fallback is forbidden/u,
                );
                throw new Error('catalog publication failed');
            }, () => {
                commitCalls += 1;
            }),
            /catalog publication failed/u,
        );
        assert.equal(commitCalls, 0);
        assert.equal(runtime.activationDigest(), oldDigest);
        assert.equal(runtime.activationEpoch(), oldEpoch);
        assert.equal(
            runtime.tool('publication.read')?.artifactDigest,
            oldRegistries.tools.get('publication.read')?.artifactDigest,
        );

        const publicationResult = await runtime.publishPrepared(
            prepared,
            async () => {
                assert.throws(
                    () => runtime.activeSnapshot(),
                    /publication is in progress/u,
                );
                return 'catalog-active';
            },
            (registries) => {
                commitCalls += 1;
                assert.equal(registries, currentRegistries);
                assert.equal(runtime.activeSnapshot(), currentRegistries);
            },
        );
        assert.equal(publicationResult, 'catalog-active');
        assert.equal(commitCalls, 1);
        assert.equal(runtime.activationDigest(), currentRegistries.activationDigest);
        assert.equal(runtime.activationEpoch(), oldEpoch + 1);
        assert.equal(
            runtime.tool('publication.read')?.artifactDigest,
            currentDescriptor.artifactDigest,
        );
    } finally {
        cleanupFixtures(oldFixture, currentFixture, conflictingFixture);
    }
});
