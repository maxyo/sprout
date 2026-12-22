import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkWorkflowScriptExpression, createWorkflowScriptTypeEnvironmentDescriptor} from '../../../src/features/workflows/engine/workflow-script-type-environment';
import {contractRef} from '@sprout/sdk';
import {z} from 'zod';
import {
    stableSha256,
} from '../../../src/features/workflows/engine/common';
import {
    compileZodScriptType,
    ZodScriptBridgeError,
    type ZodScriptObjectMetadata,
} from '../../../src/features/workflows/engine/zod-script-bridge';
import {
    ZodContractRegistry,
    ZodContractRegistryError,
} from '../../../src/features/workflows/engine/zod-contract-registry';

const ROOT_CONTRACT_ID = 'sprout://contracts/test/zod-script-root';

void test('Zod JavaScript bridge preserves object presence, strictness, refinements, and JavaScript types', () => {
    const schema = z.object({
        name: z.string().min(2).max(64).refine((value) => value !== 'blocked'),
        enabled: z.boolean().default(true),
        count: z.number().int().min(0),
        nickname: z.string().optional(),
        note: z.string().nullable(),
        tags: z.array(z.enum(['one', 'two'])).min(1),
        scores: z.record(z.string(), z.number()),
    }).strict().superRefine((value, context) => {
        if (value.count === 13) {
            context.addIssue({
                code: 'custom',
                message: 'unlucky',
            });
        }
    });
    const registry = new ZodContractRegistry();
    const compilation = compile(schema, registry);
    const root = requireObject(compilation.metadata);

    assert.equal(root.strictness, 'strict');
    assert.equal(root.fields.name.type.scriptType, 'string');
    assert.equal(root.fields.count.type.scriptType, 'number');
    assert.equal(root.fields.enabled.inputRequired, false);
    assert.equal(root.fields.enabled.outputRequired, true);
    assert.equal(root.fields.nickname.inputRequired, false);
    assert.equal(root.fields.nickname.outputRequired, false);
    assert.equal(root.fields.nickname.type.scriptType, '(string) | undefined');
    assert.equal(root.fields.note.type.kind, 'nullable');
    assert.equal(root.fields.note.type.scriptType, '(string) | null');
    assert.equal(root.fields.tags.type.scriptType, 'Array<"one" | "two">');
    assert.equal(root.fields.scores.type.scriptType, 'Record<string, number>');
    assert.ok(root.refinements.some((refinement) => refinement.custom));
    assert.ok(
        root.fields.name.type.refinements.some((refinement) =>
            refinement.kind === 'min_length'
        ),
    );
    assert.ok(
        root.fields.name.type.refinements.some((refinement) =>
            refinement.kind === 'custom'
        ),
    );

    const parsed = registry.parse({
        contractId: compilation.contractId,
        schemaDigest: compilation.schemaDigest,
    }, {
        name: 'valid',
        count: 2,
        note: null,
        tags: ['one'],
        scores: {quality: 4.5},
    });
    assert.deepEqual(parsed, {
        name: 'valid',
        enabled: true,
        count: 2,
        note: null,
        tags: ['one'],
        scores: {quality: 4.5},
    });
    assert.equal(registry.safeParse({
        contractId: compilation.contractId,
        schemaDigest: compilation.schemaDigest,
    }, {
        name: 'blocked',
        count: 2,
        note: null,
        tags: ['one'],
        scores: {},
    }).success, false);

    const environment = createWorkflowScriptTypeEnvironmentDescriptor({namedTypes: compilation.namedTypes, variables: [{name: 'inputs', type: compilation.scriptType}]});
    assert.equal(checkWorkflowScriptExpression('${inputs.count + 1 === 3 && inputs.tags.length === 1}', environment).type, 'boolean');
    assert.throws(() => checkWorkflowScriptExpression('${inputs.note.length}', environment), /null/u);

    const repeated = compileZodScriptType(schema, {
        registry,
        contractId: compilation.contractId,
        schemaDigest: compilation.schemaDigest,
    });
    assert.equal(repeated.environmentDigest, compilation.environmentDigest);
});

void test('Zod JavaScript bridge retains literal, enum, union, and discriminator metadata', () => {
    const schema = z.object({
        mode: z.enum(['fast', 'safe']),
        state: z.literal(['queued', 'running']),
        result: z.discriminatedUnion('kind', [
            z.object({
                kind: z.literal('success'),
                value: z.number(),
            }).strict(),
            z.object({
                kind: z.literal('failure'),
                message: z.string(),
            }).strict(),
        ]),
    }).strip();
    const root = requireObject(compile(schema, new ZodContractRegistry()).metadata);

    assert.equal(root.strictness, 'strip');
    assert.equal(root.fields.mode.type.kind, 'enum');
    assert.equal(root.fields.mode.type.scriptType, '"fast" | "safe"');
    assert.equal(root.fields.state.type.kind, 'literal');
    assert.equal(root.fields.state.type.scriptType, '"queued" | "running"');
    const result = root.fields.result.type;
    assert.equal(result.kind, 'union');
    if (result.kind !== 'union') return;
    assert.equal(result.discriminator, 'kind');
    assert.equal(result.alternatives.length, 2);
    assert.equal(result.scriptType, result.alternatives.map((alternative) => alternative.scriptType).join(' | '));
    assert.ok(result.alternatives.every((alternative) => alternative.kind === 'object'));
});

void test('Zod JavaScript bridge emits JavaScript null declarations for null schemas and literals', () => {
    const schema = z.object({
        empty: z.null(),
        literalEmpty: z.literal(null),
    }).strict();
    const compilation = compile(schema, new ZodContractRegistry());
    const root = requireObject(compilation.metadata);

    assert.equal(root.fields.empty.type.scriptType, 'null');
    assert.equal(root.fields.literalEmpty.type.scriptType, 'null');

    const environment = createWorkflowScriptTypeEnvironmentDescriptor({namedTypes: compilation.namedTypes, variables: [{name: 'inputs', type: compilation.scriptType}]});
    assert.equal(checkWorkflowScriptExpression('${inputs.empty === null && inputs.literalEmpty === null}', environment).type, 'boolean');

});

void test('Zod JavaScript bridge resolves contractRef through exact live Zod registry entries', () => {
    const childContractId = 'sprout://contracts/test/zod-script-child';
    const childSchema = z.object({
        value: z.string(),
    }).strict();
    const registry = new ZodContractRegistry();
    const childIdentity = {
        contractId: childContractId,
        schemaDigest: stableSha256({schema: 'child'}),
    };
    registry.register(childIdentity, childSchema);
    const rootSchema = z.object({
        child: contractRef<{value: string}>(childContractId),
    }).strict();
    assert.throws(
        () => compile(rootSchema, registry),
        /no exact schema digest binding/u,
    );
    const compilation = compileZodScriptType(rootSchema, {
        registry,
        contractId: ROOT_CONTRACT_ID,
        schemaDigest: stableSha256({contract: ROOT_CONTRACT_ID}),
        contractRefDigests: new Map([
            [childContractId, childIdentity.schemaDigest],
        ]),
    });
    const root = requireObject(compilation.metadata);
    const child = root.fields.child.type;

    assert.equal(child.kind, 'contract_ref');
    if (child.kind !== 'contract_ref') return;
    assert.equal(child.contractId, childContractId);
    assert.equal(child.target.kind, 'object');
    assert.equal(child.scriptType, child.target.scriptType);
    assert.equal(compilation.namedTypes.length, 2);

    const environment = createWorkflowScriptTypeEnvironmentDescriptor({namedTypes: compilation.namedTypes, variables: [{name: 'inputs', type: compilation.scriptType}]});
    assert.equal(checkWorkflowScriptExpression('${inputs.child.value === "ready"}', environment).type, 'boolean');

});

void test('Zod JavaScript bridge bounds recursive schemas with explicit references', () => {
    type TreeNode = {
        name: string;
        children: TreeNode[];
    };
    const treeSchema: z.ZodType<TreeNode> = z.object({
        name: z.string(),
        children: z.array(z.lazy(() => treeSchema)),
    }).strict();

    const compilation = compile(treeSchema, new ZodContractRegistry());
    const root = requireObject(compilation.metadata);
    const children = root.fields.children.type;
    assert.equal(children.kind, 'array');
    if (children.kind !== 'array') return;
    const lazy = children.element;
    assert.equal(lazy.kind, 'lazy');
    if (lazy.kind !== 'lazy') return;
    assert.equal(lazy.inner.kind, 'reference');
    if (lazy.inner.kind !== 'reference') return;
    assert.equal(lazy.inner.recursive, true);
    assert.equal(lazy.inner.scriptType, root.name);
    assert.equal(compilation.namedTypes.length, 1);
    assert.equal(compilation.namedTypes[0]?.fields.children, `Array<${root.name}>`);

    const parsed = treeSchema.parse({
        name: 'root',
        children: [{name: 'leaf', children: []}],
    });
    assert.equal(parsed.children[0]?.name, 'leaf');
});

void test('Zod JavaScript bridge rejects transforms and indeterminate or non-JSON output types', () => {
    const unsupported = [
        z.string().transform((value) => value.length),
        z.preprocess((value) => value, z.string()),
        z.any(),
        z.date(),
        z.bigint(),
    ];
    for (const [index, schema] of unsupported.entries()) {
        assert.throws(
            () => compileZodScriptType(schema, {
                registry: new ZodContractRegistry(),
                contractId: `sprout://contracts/test/unsupported-${index}`,
                schemaDigest: stableSha256({index}),
            }),
            ZodScriptBridgeError,
        );
    }
});

void test('Zod contract registry is exact, idempotent, and retains digest-scoped entries', () => {
    const registry = new ZodContractRegistry();
    const schema = z.string().default('ready');
    const identity = {
        contractId: 'sprout://contracts/test/registry',
        schemaDigest: stableSha256({schema: 1}),
    };
    assert.equal(registry.register(identity, schema), registry.register(identity, schema));
    assert.equal(
        registry.resolveContractRef(identity.contractId, identity.schemaDigest).schema,
        schema,
    );
    assert.equal(registry.parse(identity, undefined), 'ready');
    assert.throws(
        () => registry.register(identity, z.string().default('other')),
        ZodContractRegistryError,
    );

    registry.register({
        ...identity,
        schemaDigest: stableSha256({schema: 2}),
    }, z.string());
    assert.equal(
        registry.resolveContractRef(
            identity.contractId,
            stableSha256({schema: 2}),
        ).schema._zod.def.type,
        'string',
    );
});

function compile(
    schema: z.ZodType,
    registry: ZodContractRegistry,
) {
    return compileZodScriptType(schema, {
        registry,
        contractId: ROOT_CONTRACT_ID,
        schemaDigest: stableSha256({contract: ROOT_CONTRACT_ID}),
    });
}

function requireObject(
    metadata: ReturnType<typeof compile>['metadata'],
): ZodScriptObjectMetadata {
    assert.equal(metadata.kind, 'object');
    return metadata;
}

void test('Zod unknown record values require narrowing before property access', () => {
    const compilation = compile(z.object({values: z.record(z.string(), z.unknown())}).strict(), new ZodContractRegistry());
    const environment = createWorkflowScriptTypeEnvironmentDescriptor({namedTypes: compilation.namedTypes, variables: [{name: 'inputs', type: compilation.scriptType}]});
    assert.equal(checkWorkflowScriptExpression('${typeof inputs.values.key === "string" ? inputs.values.key : ""}', environment).type, 'string');
    assert.throws(() => checkWorkflowScriptExpression('${inputs.values.key.missing}', environment), /unknown/u);
});
