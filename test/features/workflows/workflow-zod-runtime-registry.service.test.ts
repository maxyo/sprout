import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    contractRef,
    defineSproutPackage,
    defineTool,
    StorageInspectWorkspaceInputSchema,
    StorageInspectWorkspaceOutputSchema,
} from '@sprout/sdk';
import {z} from 'zod';
import {
    type LoadedPackageModule,
    type PackageModuleArtifactSnapshot,
} from '../../../src/features/workflows/catalog/package-module-loader';
import type {
    PackageRuntimeRegistryService,
} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import {
    materializePackageZodSchema,
} from '../../../src/features/workflows/catalog/package-schema-materialization';
import {
    stableSha256,
} from '../../../src/features/workflows/engine/common';
import {
    WorkflowZodRuntimeRegistryError,
    WorkflowZodRuntimeRegistryService,
    parseWorkflowZodContractValue,
} from '../../../src/features/workflows/engine/runtime/workflow-zod-runtime-registry.service';
import {
    ZodContractRegistry,
} from '../../../src/features/workflows/engine/zod-contract-registry';
import {
    resolveWorkflowEngineTool,
    STORAGE_INSPECT_WORKSPACE_TOOL,
} from '../../../src/features/workflows/catalog/workflow-engine-tool-catalog';

void test('exact Zod parsing resolves nested contract refs with defaults and refinements', () => {
    const childContractId = 'sprout://contracts/runtime-zod-child';
    const childSchema = z.object({
        code: z.string().refine(
            (value) => value.startsWith('ok-'),
            'must start with ok-',
        ),
        label: z.string().default('default-label'),
    }).strict();
    const childIdentity = materializePackageZodSchema(
        childSchema,
        childContractId,
        'output',
    );
    const childRef = contractRef<z.output<typeof childSchema>>(childContractId);
    const rootSchema = z.object({
        envelopes: z.array(z.object({
            payload: childRef,
        }).strict()),
        lookup: z.record(
            z.string(),
            z.union([childRef, z.literal('skip')]),
        ),
        tuple: z.tuple([childRef], childRef),
    }).strict();
    const rootIdentity = materializePackageZodSchema(
        rootSchema,
        'sprout://contracts/runtime-zod-root',
        'output',
    );
    const registry = new ZodContractRegistry();
    registry.register(childIdentity, childSchema);
    registry.register(rootIdentity, rootSchema);

    const parsed = requireRecord(parseWorkflowZodContractValue(
        registry,
        rootIdentity,
        {
            envelopes: [{payload: {code: 'ok-array'}}],
            lookup: {
                nested: {code: 'ok-record'},
                ignored: 'skip',
            },
            tuple: [
                {code: 'ok-tuple'},
                {code: 'ok-tuple-rest'},
            ],
        },
        'workflow tool output',
    ));
    assert.equal(Object.getPrototypeOf(parsed), null);
    const envelopes = requireArray(parsed.envelopes);
    const envelope = requireRecord(envelopes[0]);
    const arrayPayload = requireRecord(envelope.payload);
    assert.equal(arrayPayload.label, 'default-label');
    assert.equal(Object.getPrototypeOf(arrayPayload), null);
    const lookup = requireRecord(parsed.lookup);
    const recordPayload = requireRecord(lookup.nested);
    assert.equal(recordPayload.label, 'default-label');
    assert.equal(Object.getPrototypeOf(recordPayload), null);
    assert.equal(lookup.ignored, 'skip');
    const tuple = requireArray(parsed.tuple);
    const tuplePayload = requireRecord(tuple[0]);
    const tupleRestPayload = requireRecord(tuple[1]);
    assert.equal(tuplePayload.label, 'default-label');
    assert.equal(tupleRestPayload.label, 'default-label');
    assert.equal(Object.getPrototypeOf(tuplePayload), null);
    assert.equal(Object.getPrototypeOf(tupleRestPayload), null);

    assert.throws(
        () => parseWorkflowZodContractValue(
            registry,
            rootIdentity,
            {
                envelopes: [{payload: {code: 'ok-envelope'}}],
                lookup: {},
                tuple: [
                    {code: 'ok-tuple'},
                    {code: 'invalid'},
                ],
            },
            'workflow tool output',
        ),
        (error: unknown) =>
            error instanceof WorkflowZodRuntimeRegistryError
            && /workflow tool output/u.test(error.message)
            && /must start with ok-/u.test(error.message),
    );
});

void test('exact Zod parsing rejects ambiguous refs and prototype keys', () => {
    const referencedId = 'sprout://contracts/runtime-zod-ambiguous';
    const referencedSchema = z.object({value: z.string()}).strict();
    const referencedIdentity = materializePackageZodSchema(
        referencedSchema,
        referencedId,
        'output',
    );
    const rootSchema = z.object({
        value: contractRef<z.output<typeof referencedSchema>>(referencedId),
    }).strict();
    const rootIdentity = materializePackageZodSchema(
        rootSchema,
        'sprout://contracts/runtime-zod-ambiguous-root',
        'output',
    );
    const ambiguous = new ZodContractRegistry();
    ambiguous.register(rootIdentity, rootSchema);
    ambiguous.register(referencedIdentity, referencedSchema);
    ambiguous.register({
        contractId: referencedId,
        schemaDigest: stableSha256({schema: 'other'}),
    }, referencedSchema);
    assert.throws(
        () => parseWorkflowZodContractValue(
            ambiguous,
            rootIdentity,
            {value: {value: 'accepted'}},
            'ambiguous input',
        ),
        /ambiguous digests/u,
    );

    const intersectionRegistry = new ZodContractRegistry();
    intersectionRegistry.register(referencedIdentity, referencedSchema);
    const intersectionSchema = z.intersection(
        z.object({
            value: contractRef<z.output<typeof referencedSchema>>(referencedId),
        }),
        z.object({tag: z.string()}),
    );
    const intersectionIdentity = {
        contractId: 'sprout://contracts/runtime-zod-intersection',
        schemaDigest: stableSha256({schema: 'intersection'}),
    };
    intersectionRegistry.register(intersectionIdentity, intersectionSchema);
    const intersection = requireRecord(parseWorkflowZodContractValue(
        intersectionRegistry,
        intersectionIdentity,
        {
            value: {value: 'accepted'},
            tag: 'test',
        },
        'intersection output',
    ));
    assert.deepEqual(
        JSON.parse(JSON.stringify(intersection)),
        {
            value: {value: 'accepted'},
            tag: 'test',
        },
    );
    assert.throws(
        () => parseWorkflowZodContractValue(
            intersectionRegistry,
            intersectionIdentity,
            {value: {value: 1}, tag: 'test'},
            'invalid intersection output',
        ),
        (error: unknown) =>
            error instanceof WorkflowZodRuntimeRegistryError
            && /expected string/u.test(error.message),
    );

    const recordSchema = z.record(z.string(), z.unknown());
    const recordIdentity = materializePackageZodSchema(
        recordSchema,
        'sprout://contracts/runtime-zod-record',
        'input',
    );
    const recordRegistry = new ZodContractRegistry();
    recordRegistry.register(recordIdentity, recordSchema);
    for (const key of ['__proto__', 'prototype', 'constructor']) {
        const unsafe = JSON.parse(`{"${key}":{"polluted":true}}`) as unknown;
        assert.throws(
            () => parseWorkflowZodContractValue(
                recordRegistry,
                recordIdentity,
                unsafe,
                'unsafe record',
            ),
            (error: unknown) =>
                error instanceof WorkflowZodRuntimeRegistryError
                && /Unsafe workflow object key/u.test(error.message),
        );
    }
});

void test('snapshot registry requires active exact Tool modules without catalog fallback', async () => {
    const old = exactToolModule('old');
    const current = exactToolModule('current');
    let activeModules: readonly LoadedPackageModule[] | null = null;
    const packageRuntime = {
        activeSnapshot: () => activeModules === null
            ? null
            : {modules: activeModules},
    } as unknown as PackageRuntimeRegistryService;
    const service = new WorkflowZodRuntimeRegistryService(packageRuntime);

    await assert.rejects(
        service.forExecutableSnapshot({
            catalogSnapshotId: 'shared',
            packageModuleArtifacts: [],
            contracts: {},
        }),
        /live package runtime is unavailable/u,
    );

    const packageFreeRegistry = await service.forExecutableSnapshot({
        catalogSnapshotId: 'dynamic-package-free',
        packageModuleArtifacts: [],
        contracts: {
            'sprout://inline-contracts/dynamic-input': {
                type: 'object',
                properties: {message: {type: 'string'}},
                required: ['message'],
                additionalProperties: false,
            },
        },
        allowPackageFreeSnapshot: true,
    });
    assert.deepEqual(
        packageFreeRegistry.parse({
            contractId: 'sprout://inline-contracts/dynamic-input',
            schemaDigest: stableSha256({
                type: 'object',
                properties: {message: {type: 'string'}},
                required: ['message'],
                additionalProperties: false,
            }),
        }, {message: 'ok'}),
        {message: 'ok'},
    );

    activeModules = [old.module];
    const activeOldRegistry = await service.forExecutableSnapshot({
        catalogSnapshotId: 'shared',
        packageModuleArtifacts: [old.artifact],
        contracts: {},
    });
    assert.equal(
        requireRecord(parseWorkflowZodContractValue(
            activeOldRegistry,
            old.outputIdentity,
            {value: 'retired', revision: 'old'},
            'active exact Tool output',
        )).revision,
        'old',
    );

    assert.throws(
        () => parseWorkflowZodContractValue(
            activeOldRegistry,
            current.outputIdentity,
            {value: 'current', revision: 'current'},
            'inactive Tool output',
        ),
        /No live Zod schema/u,
    );
    const storageInspectWorkspace = resolveWorkflowEngineTool(
        STORAGE_INSPECT_WORKSPACE_TOOL,
    );
    assert.ok(storageInspectWorkspace);
    assert.equal(
        activeOldRegistry.require(storageInspectWorkspace.input).schema,
        StorageInspectWorkspaceInputSchema,
    );
    assert.equal(
        activeOldRegistry.require(storageInspectWorkspace.output).schema,
        StorageInspectWorkspaceOutputSchema,
    );
});

function exactToolModule(revision: string): Readonly<{
    module: LoadedPackageModule;
    artifact: PackageModuleArtifactSnapshot;
    outputIdentity: Readonly<{contractId: string; schemaDigest: string}>;
}> {
    const packageName = '@sprout/runtime-zod-test';
    const packageVersion = '1.0.0';
    const input = z.object({value: z.string()}).strict();
    const output = z.object({
        value: z.string(),
        revision: z.literal(revision),
    }).strict();
    const descriptor = defineTool({
        id: 'runtime_zod_read',
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        input,
        output,
        handler(value) {
            return {value: value.value, revision};
        },
    });
    const inputIdentity = materializePackageZodSchema(
        input,
        'sprout://package-modules/schemas/runtime-zod-input',
        'input',
    );
    const outputIdentity = materializePackageZodSchema(
        output,
        'sprout://package-modules/schemas/runtime-zod-output',
        'output',
    );
    const artifactDigest = stableSha256({packageName, revision, artifact: true});
    const descriptorDigest = stableSha256({packageName, revision, descriptor: true});
    const handlerDigest = stableSha256({packageName, revision, handler: true});
    const binding = Object.freeze({
        packageName,
        packageVersion,
        artifactDigest,
        kind: 'tool' as const,
        id: descriptor.id,
        descriptorDigest,
        handlerDigest,
    });
    const loaded = Object.freeze({
        packageName,
        packageVersion,
        artifactDigest,
        descriptorDigest,
        handlerDigest,
        binding,
        descriptor,
        schemas: Object.freeze({
            input: inputIdentity,
            output: outputIdentity,
        }),
    });
    const module = Object.freeze({
        packageName,
        packageVersion,
        dependencies: Object.freeze([]),
        artifactDigest,
        artifactBase64: Buffer.from(`runtime-zod-${revision}`, 'utf8').toString('base64'),
        descriptorDigest,
        handlerDigest,
        handlerRuntime: 'artifact_only',
        definition: defineSproutPackage({tools: [descriptor]}),
        descriptors: Object.freeze([loaded]),
    }) satisfies LoadedPackageModule;
    const artifact = Object.freeze({
        packageName,
        packageVersion,
        artifactDigest,
        artifactBase64: module.artifactBase64,
        descriptorDigest,
        handlerDigest,
        runtime: Object.freeze({
            dependencies: Object.freeze([]),
            descriptors: Object.freeze([Object.freeze({
                binding,
                schemas: loaded.schemas,
            })]),
        }),
    }) satisfies PackageModuleArtifactSnapshot;
    return Object.freeze({
        module,
        artifact,
        outputIdentity,
    });
}

function requireRecord(value: unknown): Record<string, unknown> {
    assert.equal(typeof value, 'object');
    assert.notEqual(value, null);
    assert.equal(Array.isArray(value), false);
    return value as Record<string, unknown>;
}

function requireArray(value: unknown): unknown[] {
    assert.ok(Array.isArray(value));
    return value;
}

void test('snapshot registry keys on the contract closure, not only the catalog id', async () => {
    const module = exactToolModule('shared').module;
    const artifact = exactToolModule('shared').artifact;
    const packageRuntime = {
        activeSnapshot: () => ({modules: [module]}),
    } as unknown as PackageRuntimeRegistryService;
    const service = new WorkflowZodRuntimeRegistryService(packageRuntime);

    const inlineId = 'sprout://inline-contracts/runtime-closure';
    const inlineSchema = {
        $id: inlineId,
        type: 'object',
        additionalProperties: false,
        required: ['value'],
        properties: {value: {type: 'string'}},
    } as const;

    // Two runs share a catalog snapshot id but carry different contract
    // closures: only the second declares the JSON-Schema-authored contract, so
    // a cache keyed on the catalog id alone would hand it the first run's
    // registry and report the contract as unbacked.
    const withoutContract = await service.forExecutableSnapshot({
        catalogSnapshotId: 'shared-closure',
        packageModuleArtifacts: [artifact],
        contracts: {},
    });
    const withContract = await service.forExecutableSnapshot({
        catalogSnapshotId: 'shared-closure',
        packageModuleArtifacts: [artifact],
        contracts: {[inlineId]: inlineSchema},
    });
    assert.notEqual(withoutContract, withContract);

    const identity = {contractId: inlineId, schemaDigest: stableSha256(inlineSchema)};
    assert.equal(withoutContract.get(identity), undefined);
    assert.notEqual(withContract.get(identity), undefined);
    const parsed = requireRecord(
        parseWorkflowZodContractValue(withContract, identity, {value: 'x'}, 'closure value'),
    );
    assert.equal(parsed.value, 'x');
});

void test('a contract the synthesiser cannot project fails only when it is required', async () => {
    const module = exactToolModule('unsupported').module;
    const artifact = exactToolModule('unsupported').artifact;
    const packageRuntime = {
        activeSnapshot: () => ({modules: [module]}),
    } as unknown as PackageRuntimeRegistryService;
    const service = new WorkflowZodRuntimeRegistryService(packageRuntime);

    const unsupportedId = 'sprout://inline-contracts/runtime-unsupported';
    const unsupported = {$id: unsupportedId, allOf: [{type: 'string'}]} as const;
    const registry = await service.forExecutableSnapshot({
        catalogSnapshotId: 'unsupported-closure',
        packageModuleArtifacts: [artifact],
        contracts: {[unsupportedId]: unsupported},
    });

    assert.throws(
        () => registry.require({
            contractId: unsupportedId,
            schemaDigest: stableSha256(unsupported),
        }),
        /No live Zod schema is registered/u,
    );
});
