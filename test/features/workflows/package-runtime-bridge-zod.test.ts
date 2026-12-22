import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    contractRef,
    defineContract,
    defineTool,
    getSchemas,
    type SproutContract,
    type SproutTool,
} from '@sprout/sdk';
import {z, type ZodType} from 'zod';
import {
    createExactPackageModuleZodContractRegistry,
    snapshotPackageModuleArtifact,
    type LoadedPackageDescriptor,
    type LoadedPackageModule,
    type PackageModuleRegistries,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    materializePackageZodSchema,
    syntheticPackageSchemaId,
} from '../../../src/features/workflows/catalog/package-schema-materialization';
import {PackageRuntimeRegistryService} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import type {NodeRunnerContext} from '../../../src/features/workflows/runtime/node-runner';
import {PackageHostCapabilityRegistry} from '../../../src/features/workflows/runtime/package-host-capability-registry.service';
import {PackageRuntimeBridgeService} from '../../../src/features/workflows/runtime/package-runtime-bridge.service';

const PACKAGE_NAME = '@sprout/zod-bridge-test';
const TOOL_ID = 'zod_bridge_normalize';
const NESTED_CONTRACT_ID = 'sprout://contracts/zod-bridge-nested';

type NestedValue = {
    value: string;
    label?: string;
};

type ToolValue = {
    nested: NestedValue;
};

void test(
    'package workflow Tool uses the exact retained Zod contracts and handler',
    async () => {
        const retiredInputs: unknown[] = [];
        const activeInputs: unknown[] = [];
        const retired = generation({
            version: '1.0.0',
            prefix: 'retired:',
            defaultLabel: 'retired-default',
            capturedInputs: retiredInputs,
        });
        const active = generation({
            version: '2.0.0',
            prefix: 'active:',
            defaultLabel: 'active-default',
            capturedInputs: activeInputs,
        });
        const runtime = new PackageRuntimeRegistryService();
        runtime.activate(retired.registries);
        const retiredBinding = runtime.tool(TOOL_ID)?.binding;
        assert.ok(retiredBinding);
        runtime.activate(active.registries);
        assert.equal(runtime.tool(TOOL_ID)?.binding.packageVersion, '2.0.0');

        const result = await packageBridge(runtime).runReadTool(
            {...retiredBinding, kind: 'tool'},
            {nested: {value: 'retired:input'}},
            workflowContext(retired.module),
            new Map(),
        );

        assert.deepEqual(
            JSON.parse(JSON.stringify(retiredInputs)) as unknown,
            [{
                nested: {
                    value: 'retired:input',
                    label: 'retired-default',
                },
            }],
        );
        assert.deepEqual(activeInputs, []);
        assert.deepEqual(
            JSON.parse(JSON.stringify(result)) as unknown,
            {
                nested: {
                    value: 'retired:output',
                    label: 'retired-default',
                },
            },
        );
    },
);

void test('package workflow Tool preserves empty values accepted by its contract', async () => {
    const capturedInputs: unknown[] = [];
    const generated = generation({
        version: '1.0.0',
        prefix: 'active:',
        defaultLabel: 'default',
        capturedInputs,
        acceptAnyValue: true,
    });
    const runtime = new PackageRuntimeRegistryService();
    runtime.activate(generated.registries);
    const binding = runtime.tool(TOOL_ID)?.binding;
    assert.ok(binding);

    await packageBridge(runtime).runReadTool(
        {...binding, kind: 'tool'},
        {nested: {value: []}},
        workflowContext(generated.module),
        new Map(),
    );
    assert.deepEqual(
        JSON.parse(JSON.stringify(capturedInputs)) as unknown,
        [{nested: {value: [], label: 'default'}}],
    );
});

void test('package workflow Tool resolves contractRef from its pinned package dependency', async () => {
    const dependency = generation({
        packageName: '@sprout/zod-bridge-dependency',
        version: '1.0.0',
        prefix: 'dependency:',
        defaultLabel: 'dependency-default',
        capturedInputs: [],
    });
    const consumer = generation({
        packageName: PACKAGE_NAME,
        version: '1.0.0',
        prefix: 'dependency:',
        defaultLabel: 'consumer-default',
        capturedInputs: [],
    });
    const dependencyModule = Object.freeze({
        ...dependency.module,
        descriptors: Object.freeze([dependency.contract]),
    });
    const consumerModule = Object.freeze({
        ...consumer.module,
        dependencies: Object.freeze([dependencyModule.packageName]),
        descriptors: Object.freeze([consumer.tool]),
    });
    const registries = registriesFor([dependencyModule, consumerModule], consumer.tool);
    const runtime = new PackageRuntimeRegistryService();
    runtime.activate(registries);

    const result = await packageBridge(runtime).runReadTool(
        {...consumer.tool.binding, kind: 'tool'},
        {nested: {value: 'dependency:input'}},
        workflowContext(consumerModule, dependencyModule),
        new Map(),
    );

    assert.deepEqual(JSON.parse(JSON.stringify(result)) as unknown, {
        nested: {value: 'dependency:output', label: 'dependency-default'},
    });
});

void test('package workflow Tool rejects an incomplete pinned package dependency closure', async () => {
    const dependency = generation({
        packageName: '@sprout/zod-bridge-dependency',
        version: '1.0.0',
        prefix: 'dependency:',
        defaultLabel: 'dependency-default',
        capturedInputs: [],
    });
    const consumer = generation({
        packageName: PACKAGE_NAME,
        version: '1.0.0',
        prefix: 'dependency:',
        defaultLabel: 'consumer-default',
        capturedInputs: [],
    });
    const dependencyModule = Object.freeze({
        ...dependency.module,
        descriptors: Object.freeze([dependency.contract]),
    });
    const consumerModule = Object.freeze({
        ...consumer.module,
        dependencies: Object.freeze([dependencyModule.packageName]),
        descriptors: Object.freeze([consumer.tool]),
    });
    const runtime = new PackageRuntimeRegistryService();
    runtime.activate(registriesFor([dependencyModule, consumerModule], consumer.tool));

    await assert.rejects(
        () => packageBridge(runtime).runReadTool(
            {...consumer.tool.binding, kind: 'tool'},
            {nested: {value: 'dependency:input'}},
            workflowContext(consumerModule),
            new Map(),
        ),
        /missing dependency "@sprout\/zod-bridge-dependency" from its package artifact closure/u,
    );
});

function generation(input: Readonly<{
    packageName?: string;
    version: string;
    prefix: string;
    defaultLabel: string;
    capturedInputs: unknown[];
    acceptAnyValue?: boolean;
}>): Readonly<{
    module: LoadedPackageModule;
    contract: LoadedPackageDescriptor<SproutContract>;
    tool: LoadedPackageDescriptor<SproutTool>;
    registries: PackageModuleRegistries;
}> {
    const packageName = input.packageName ?? PACKAGE_NAME;
    const nestedSchema = z.object({
        value: input.acceptAnyValue === true
            ? z.unknown()
            : z.string().refine(
                (value) => value.startsWith(input.prefix),
                `must start with ${input.prefix}`,
            ),
        label: z.string().default(input.defaultLabel),
    }).strict();
    defineContract(NESTED_CONTRACT_ID, nestedSchema);
    const nestedContract = getSchemas({nestedSchema})[0];
    assert.ok(nestedContract);
    const toolSchema = z.object({
        nested: contractRef<NestedValue>(NESTED_CONTRACT_ID),
    }).strict();
    const descriptor = defineTool({
        id: TOOL_ID,
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        input: toolSchema,
        output: toolSchema,
        handler(value) {
            input.capturedInputs.push(value);
            return {nested: {value: `${input.prefix}output`}};
        },
    });
    const digest = stableSha256({
        packageName,
        version: input.version,
    });
    const loadedContract = contractDescriptor(nestedContract, packageName, input.version, digest);
    const loadedTool = toolDescriptor(descriptor, packageName, input.version, digest);
    const module = Object.freeze({
        packageName,
        packageVersion: input.version,
        dependencies: Object.freeze([]),
        artifactDigest: digest,
        artifactBase64: Buffer.from(
            `${PACKAGE_NAME}:${input.version}`,
            'utf8',
        ).toString('base64'),
        descriptorDigest: digest,
        handlerDigest: digest,
        handlerRuntime: 'live_nest',
        definition: Object.freeze({requiredHostCapabilities: Object.freeze([])}),
        descriptors: Object.freeze([loadedContract, loadedTool]),
    }) as unknown as LoadedPackageModule;
    return {
        module,
        contract: loadedContract,
        tool: loadedTool,
        registries: Object.freeze({
            modules: Object.freeze([module]),
            contracts: new Map([[nestedContract.id, loadedContract]]),
            entities: new Map(),
            relations: new Map(),
            validators: new Map(),
            integrations: new Map(),
            tools: new Map([[descriptor.id, loadedTool]]),
            webhooks: new Map(),
            triggers: new Map(),
            zodContracts: createExactPackageModuleZodContractRegistry([module]),
            activationDigest: digest,
        }),
    };
}

function registriesFor(
    modules: readonly LoadedPackageModule[],
    tool: LoadedPackageDescriptor<SproutTool>,
): PackageModuleRegistries {
    const contracts = modules
        .flatMap((module) => module.descriptors)
        .filter((loaded): loaded is LoadedPackageDescriptor<SproutContract> =>
            loaded.descriptor.kind === 'contract'
        );
    return Object.freeze({
        modules: Object.freeze([...modules]),
        contracts: new Map(contracts.map((contract) => [contract.descriptor.id, contract])),
        entities: new Map(),
        relations: new Map(),
        validators: new Map(),
        integrations: new Map(),
        tools: new Map([[tool.descriptor.id, tool]]),
        webhooks: new Map(),
        triggers: new Map(),
        zodContracts: createExactPackageModuleZodContractRegistry(modules),
        activationDigest: stableSha256(modules.map(({artifactDigest}) => artifactDigest)),
    });
}

function contractDescriptor(
    descriptor: SproutContract,
    packageName: string,
    packageVersion: string,
    digest: string,
): LoadedPackageDescriptor<SproutContract> {
    const binding = Object.freeze({
        packageName,
        packageVersion,
        artifactDigest: digest,
        kind: descriptor.kind,
        id: descriptor.id,
        descriptorDigest: digest,
        handlerDigest: digest,
    });
    return Object.freeze({
        packageName,
        packageVersion,
        artifactDigest: digest,
        descriptorDigest: digest,
        handlerDigest: digest,
        binding,
        descriptor,
        schemas: Object.freeze({
            schema: materializePackageZodSchema(
                descriptor.schema,
                descriptor.id,
                'input',
            ),
        }),
    });
}

function toolDescriptor(
    descriptor: SproutTool<ToolValue, ToolValue>,
    packageName: string,
    packageVersion: string,
    digest: string,
): LoadedPackageDescriptor<SproutTool> {
    const inputSchema = requiredDirectSchema(descriptor.input, 'input');
    const outputSchema = requiredDirectSchema(descriptor.output, 'output');
    const binding = Object.freeze({
        packageName,
        packageVersion,
        artifactDigest: digest,
        kind: descriptor.kind,
        id: descriptor.id,
        descriptorDigest: digest,
        handlerDigest: digest,
    });
    return Object.freeze({
        packageName,
        packageVersion,
        artifactDigest: digest,
        descriptorDigest: digest,
        handlerDigest: digest,
        binding,
        descriptor,
        schemas: Object.freeze({
            input: materializePackageZodSchema(
                inputSchema,
                syntheticPackageSchemaId(packageName, 'tool', TOOL_ID, 'input'),
                'input',
            ),
            output: materializePackageZodSchema(
                outputSchema,
                syntheticPackageSchemaId(packageName, 'tool', TOOL_ID, 'output'),
                'output',
            ),
        }),
    });
}

function requiredDirectSchema(schema: ZodType | undefined, slot: string): ZodType {
    if (schema !== undefined) return schema;
    throw new TypeError(`Tool "${TOOL_ID}" has no direct ${slot} schema.`);
}

function packageBridge(runtime: PackageRuntimeRegistryService): PackageRuntimeBridgeService {
    const unused = {} as never;
    return new PackageRuntimeBridgeService(
        runtime,
        new PackageHostCapabilityRegistry(),
        unused,
        unused,
        unused,
        unused,
        unused,
        unused,
        unused,
    );
}

function workflowContext(
    module: LoadedPackageModule,
    ...dependencies: readonly LoadedPackageModule[]
): NodeRunnerContext {
    return {
        runId: 'run-1',
        context: {userId: 'user-1'},
        signal: new AbortController().signal,
        nodeId: 'tool-step',
        runStartedAt: '2026-08-13T12:00:00.000Z',
        workflow: {
            agents: {},
            workflowName: 'zod-bridge-workflow',
            engineBinding: {
                catalogSnapshotId: 'catalog-retired',
                stepAttemptId: 1,
                packageModuleArtifacts: [
                    snapshotPackageModuleArtifact(module),
                    ...dependencies.map(snapshotPackageModuleArtifact),
                ],
                packageInvocationConfigs: [],
            },
        },
    };
}
