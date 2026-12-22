import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {dump as dumpYaml, JSON_SCHEMA} from 'js-yaml';
import {z, type ZodType} from 'zod';
import {
    MUTATION_REPORT_CONTRACT_ID,
    STORAGE_CREATE_REQUEST_CONTRACT_ID,
    STORAGE_CREATE_RESULT_CONTRACT_ID,
    STORAGE_INSPECT_WORKSPACE_INPUT_CONTRACT_ID,
    STORAGE_INSPECT_WORKSPACE_OUTPUT_CONTRACT_ID,
} from '@sprout/sdk';
import {
    buildWorkflowCatalog as buildRawWorkflowCatalog,
    WorkflowCatalogBuildError,
} from '../../../src/features/workflows/catalog/workflow-catalog-builder';
import {
    resolveWorkflowEngineToolCompilationDescriptor,
    STORAGE_INSPECT_WORKSPACE_TOOL,
} from '../../../src/features/workflows/catalog/workflow-engine-tool-catalog';
import {
    createWorkflowContractSchemaIdentity,
    WorkflowContractSchemaIdentitySchema,
} from '../../../src/features/workflows/catalog/workflow-contract-schema-identity';
import {
    discoverWorkflowPackage,
    type DiscoveredWorkflowPackage,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';

const INPUT_CONTRACT = 'sprout://contracts/catalog-input';
const OUTPUT_CONTRACT = 'sprout://contracts/catalog-output';
const STEP_CONTRACT = 'sprout://contracts/catalog-step';

type PackageSpec = {
    name: string;
    version?: string;
    dependencies?: readonly string[];
    workflows?: readonly string[];
    contracts?: readonly ContractSpec[];
    integrations?: readonly IntegrationSpec[];
};

type ContractSpec = string | {
    id: string;
    schema: Readonly<Record<string, unknown>>;
};

type IntegrationSpec = {
    id: string;
    label: string;
    order?: number;
};

type WorkflowCatalogBuildOptions = Parameters<typeof buildRawWorkflowCatalog>[1];

const TEST_TOOL_CONTRACTS = new Map<string, Readonly<{
    input: string;
    output: string;
}>>([
    ['example_unknown', {
        input: 'sprout://contracts/unknown-input',
        output: 'sprout://contracts/unknown-tool-output',
    }],
    ['project_inspect', {
        input: 'sprout://contracts/static-tool-input',
        output: 'sprout://contracts/static-map-output',
    }],
    ['test_partial_result', {
        input: 'sprout://contracts/partial-input',
        output: 'sprout://contracts/partial-output',
    }],
    ['integration_observe', {
        input: INPUT_CONTRACT,
        output: OUTPUT_CONTRACT,
    }],
    ['list_branches', {
        input: 'sprout://contracts/list-branches-input',
        output: 'sprout://contracts/list-branches-output',
    }],
]);

const LIST_BRANCHES_CONTRACTS: readonly ContractSpec[] = [
    objectContract('sprout://contracts/list-branches-input', {
        repository: {
            type: 'string',
            minLength: 1,
            maxLength: 512,
            description: 'Repository the branches are listed for.',
        },
    }, ['repository']),
    objectContract('sprout://contracts/list-branches-output', {
        branches: {
            type: 'array',
            maxItems: 64,
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['name'],
                properties: {
                    name: {
                        type: 'string',
                        minLength: 1,
                        description: 'Branch name.',
                    },
                },
            },
            description: 'Branches the repository exposes.',
        },
    }, ['branches']),
];

function testToolCompilationOptions(
    packages: readonly DiscoveredWorkflowPackage[],
): WorkflowCatalogBuildOptions {
    const contractIdentities = new Map(packages.flatMap((pkg) =>
        pkg.contracts.map((contract) => [
            contract.contractId,
            createWorkflowContractSchemaIdentity(
                contract.contractId,
                stableSha256(contract.schema),
            ),
        ] as const)
    ));
    return {
        resolveToolDescriptor: ({toolId, packageName}) => {
            const contracts = TEST_TOOL_CONTRACTS.get(toolId);
            if (contracts === undefined) return undefined;
            const input = contractIdentities.get(contracts.input)
                ?? testContractIdentity(contracts.input);
            const output = contractIdentities.get(contracts.output)
                ?? testContractIdentity(contracts.output);
            const descriptorDigest = stableSha256({
                kind: 'test_tool',
                toolId,
                input,
                output,
            });
            const owner = packages.find((pkg) => pkg.manifest.name === packageName);
            return {
                effect: 'read',
                idempotent: true,
                surfaces: ['workflow'],
                descriptorDigest,
                requiredApproval: null,
                integrationIds: toolId === 'integration_observe' ? ['gitlab'] : [],
                packageRuntimeBinding: {
                    packageName,
                    packageVersion: owner?.manifest.version ?? '1.0.0',
                    artifactDigest: stableSha256({
                        kind: 'test_tool_artifact',
                        packageName,
                        packageSnapshotSha256: owner?.snapshotSha256 ?? null,
                    }),
                    kind: 'tool',
                    id: toolId,
                    descriptorDigest,
                    handlerDigest: stableSha256({kind: 'test_tool_handler', packageName, toolId}),
                },
                input,
                output,
            };
        },
    };
}

function testContractIdentity(contractId: string): Readonly<{
    contractId: string;
    schemaDigest: string;
    effectiveSchemaId: string;
}> {
    const schemaDigest = stableSha256({kind: 'test_contract', contractId});
    return {
        contractId,
        schemaDigest,
        effectiveSchemaId: `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
    };
}

type CatalogFixture = {
    root: string;
    cleanup(): void;
};

function createFixture(): CatalogFixture {
    const root = mkdtempSync(path.join(os.tmpdir(), 'workflow-catalog-builder-'));
    return {
        root,
        cleanup: () => rmSync(root, {recursive: true, force: true}),
    };
}

function discoverPackage(
    fixture: CatalogFixture,
    directoryName: string,
    spec: PackageSpec,
): DiscoveredWorkflowPackage {
    const packageRoot = path.join(fixture.root, directoryName);
    mkdirSync(packageRoot, {recursive: true});
    const workflows = spec.workflows ?? [];
    const contracts = spec.contracts ?? [];
    const integrations = spec.integrations ?? [];
    workflows.forEach((yaml, index) => {
        const workflowPath = path.join(
            packageRoot,
            'workflows',
            `workflow-${String(index).padStart(2, '0')}`,
            'workflow.yaml',
        );
        mkdirSync(path.dirname(workflowPath), {recursive: true});
        writeFileSync(workflowPath, yaml, 'utf8');
    });
    contracts.forEach((contract, index) => {
        const contractId = typeof contract === 'string' ? contract : contract.id;
        const contractPath = path.join(
            packageRoot,
            'contracts',
            `contract-${String(index).padStart(2, '0')}.schema.yaml`,
        );
        mkdirSync(path.dirname(contractPath), {recursive: true});
        writeFileSync(contractPath, dumpYaml(
            typeof contract === 'string'
                ? {
                    $schema: 'https://json-schema.org/draft/2020-12/schema',
                    $id: contractId,
                    type: 'object',
                    additionalProperties: false,
                }
                : {
                    $schema: 'https://json-schema.org/draft/2020-12/schema',
                    $id: contract.id,
                    ...contract.schema,
                },
            {schema: JSON_SCHEMA, noRefs: true, lineWidth: -1},
        ), 'utf8');
    });
    integrations.forEach((integration, index) => {
        const integrationPath = path.join(
            packageRoot,
            'integrations',
            `provider-${String(index).padStart(2, '0')}`,
            'integration.yaml',
        );
        mkdirSync(path.dirname(integrationPath), {recursive: true});
        writeFileSync(
            integrationPath,
            dumpYaml(integration, {schema: JSON_SCHEMA, noRefs: true, lineWidth: -1}),
            'utf8',
        );
    });
    return discoverWorkflowPackage(packageRoot, {
        name: spec.name,
        version: spec.version ?? '1.0.0',
        engineRange: '^3.0.0',
        ...(workflows.length === 0 ? {} : {workflows: './workflows'}),
        ...(contracts.length === 0 ? {} : {contracts: './contracts'}),
        ...(integrations.length === 0 ? {} : {integrations: './integrations'}),
        dependencies: [...(spec.dependencies ?? [])],
    });
}

function workflowYaml(input: {
    name: string;
    inputContract?: string;
    outputContract?: string;
    stepContract?: string;
    childWorkflow?: string;
}): string {
    const stepOutput = input.stepContract === undefined
        ? ''
        : `\n      outputSchema: ${input.stepContract}`;
    const child = input.childWorkflow === undefined
        ? ''
        : `
    child:
      workflow: ${input.childWorkflow}
      with:
        value: \${steps.produce.output}`;
    const returnStep = input.childWorkflow === undefined ? 'produce' : 'child';
    return `
dslVersion: 3
name: ${input.name}
inputSchema: ${input.inputContract ?? INPUT_CONTRACT}
outputSchema: ${input.outputContract ?? OUTPUT_CONTRACT}
steps:
    produce:
      value:
        ok: true${stepOutput}${child}
returns: \${steps["${returnStep}"].output}
`;
}

function requireBuildError(
    action: () => unknown,
    code: WorkflowCatalogBuildError['code'],
): WorkflowCatalogBuildError {
    try {
        action();
    } catch (error) {
        assert.ok(error instanceof WorkflowCatalogBuildError);
        assert.equal(error.code, code);
        return error;
    }
    return assert.fail(`Expected WorkflowCatalogBuildError with code ${code}`);
}

function buildWorkflowCatalog(
    packages: readonly DiscoveredWorkflowPackage[],
    options: WorkflowCatalogBuildOptions = {},
): ReturnType<typeof buildRawWorkflowCatalog> {
    const rawOptions = options;
    if (options.zodContracts !== undefined) {
        return buildRawWorkflowCatalog(packages, rawOptions);
    }
    const zodContracts = createFixtureZodContractRegistry(packages);
    return buildRawWorkflowCatalog(packages, {
        ...options,
        zodContracts,
    });
}

function createFixtureZodContractRegistry(
    packages: readonly DiscoveredWorkflowPackage[],
): ZodContractRegistry {
    const allContracts = new Map<string, Readonly<Record<string, unknown>>>();
    for (const current of packages) {
        for (const contract of current.contracts) {
            allContracts.set(contract.contractId, contract.schema);
        }
    }
    const registry = new ZodContractRegistry();
    for (const [contractId, schema] of allContracts) {
        const convertedSchema = convertContractSchema(allContracts, schema, contractId);
        registry.register({
            contractId,
            schemaDigest: stableSha256(schema),
        }, convertedSchema);
    }
    return registry;
}

type JsonSchema = Readonly<Record<string, unknown>>;

function convertContractSchema(
    allContracts: ReadonlyMap<string, JsonSchema>,
    root: JsonSchema,
    contractId: string,
): z.ZodTypeAny {
    const schema = convertSchemaNode(root, root, new Set<JsonSchema>());
    void contractId;
    return schema;

    function convertSchemaNode(
        node: unknown,
        currentRoot: JsonSchema,
        seen: Set<JsonSchema>,
    ): z.ZodTypeAny {
        const source = asRecordValue(node);
        if (source === undefined) return dynamicSchema();
        if (seen.has(source)) return dynamicSchema();
        seen.add(source);
        try {
            const ref = typeof source.$ref === 'string' ? source.$ref : undefined;
            if (ref !== undefined) {
                const resolved = resolveSchemaReference(ref, allContracts, currentRoot);
                return resolved === undefined
                    ? dynamicSchema()
                    : convertSchemaNode(resolved.node, resolved.root, seen);
            }

            const directAllOf = asArrayValue(source.allOf);
            if (directAllOf.length > 0) {
                return convertSchemaAllOf(directAllOf, currentRoot, seen);
            }

            const directAnyOf = asArrayValue(source.anyOf);
            if (directAnyOf.length > 0) {
                return unionFromSchemas(directAnyOf, currentRoot, seen);
            }

            const directOneOf = asArrayValue(source.oneOf);
            if (directOneOf.length > 0) {
                return unionFromSchemas(directOneOf, currentRoot, seen);
            }

            if (Object.prototype.hasOwnProperty.call(source, 'const')) {
                return literalFromValue(source.const) ?? dynamicSchema();
            }

            const enumValues = asArrayValue(source.enum);
            if (enumValues.length > 0) {
                return unionFromLiterals(enumValues);
            }

            const rawType = source.type;
            if (Array.isArray(rawType)) {
                return unionFromTypes(rawType.map((entry) =>
                    convertSchemaNode({...source, type: entry}, currentRoot, seen),
                ));
            }

            if (rawType === 'string') return applyStringConstraints(z.string(), source);
            if (rawType === 'number') return applyNumberConstraints(z.number(), source);
            if (rawType === 'integer') return applyNumberConstraints(z.number().int(), source);
            if (rawType === 'boolean') return z.boolean();
            if (rawType === 'null') return z.null();
            if (rawType === 'array') {
                const itemSchema = asRecordValue(source.items) === undefined
                    ? dynamicSchema()
                    : convertSchemaNode(source.items, currentRoot, seen);
                let output = z.array(itemSchema);
                const minItems = asSafeIntegerValue(source.minItems);
                const maxItems = asSafeIntegerValue(source.maxItems);
                if (minItems !== undefined) output = output.min(minItems);
                if (maxItems !== undefined) output = output.max(maxItems);
                return output;
            }

            const objectInfo = extractObjectInfo(source, currentRoot, seen);
            if (objectInfo !== undefined) {
                return buildObjectSchema(objectInfo);
            }

            return dynamicSchema();
        } finally {
            seen.delete(source);
        }
    }

    function convertSchemaAllOf(
        allOf: readonly unknown[],
        currentRoot: JsonSchema,
        seen: Set<JsonSchema>,
    ): z.ZodTypeAny {
        const mergedShape: Record<string, z.ZodTypeAny> = {};
        const required = new Set<string>();
        let strict = false;
        let additional: z.ZodTypeAny | undefined;

        for (const entry of allOf) {
            const resolved = resolveSchemaNode(entry, currentRoot);
            if (resolved === undefined) return dynamicSchema();
            const entryInfo = extractObjectInfo(resolved, currentRoot, seen);
            if (entryInfo === undefined) return dynamicSchema();
            Object.assign(mergedShape, entryInfo.shape);
            for (const property of entryInfo.required) required.add(property);
            if (entryInfo.strict) strict = true;
            if (entryInfo.additional !== undefined) additional = entryInfo.additional;
        }

        const requiredShape = Object.fromEntries(
            Object.entries(mergedShape).map(([name, value]) => [
                name,
                required.has(name) ? value : value.optional(),
            ]),
        );
        const mergedObject = z.object(requiredShape);
        if (strict) return mergedObject.strict();
        if (additional === undefined) return mergedObject.passthrough();
        return mergedObject.catchall(additional);
    }

    function resolveSchemaNode(
        node: unknown,
        currentRoot: JsonSchema,
    ): JsonSchema | undefined {
        const source = asRecordValue(node);
        if (source === undefined) return undefined;
        const ref = typeof source.$ref === 'string' ? source.$ref : undefined;
        if (ref === undefined) return source;
        const resolved = resolveSchemaReference(ref, allContracts, currentRoot);
        if (resolved === undefined) return undefined;
        return resolved.node;
    }

    function resolveSchemaReference(
        reference: string,
        allContracts: ReadonlyMap<string, JsonSchema>,
        currentRoot: JsonSchema,
    ): {readonly node: JsonSchema; readonly root: JsonSchema} | undefined {
        if (reference === '#' || reference === '') {
            return {node: currentRoot, root: currentRoot};
        }
        if (reference.startsWith('#')) {
            const node = resolveLocalReference(currentRoot, reference);
            return node === undefined ? undefined : {node, root: currentRoot};
        }
        const hashIndex = reference.indexOf('#');
        const refContractId = hashIndex < 0 ? reference : reference.slice(0, hashIndex);
        const fragment = hashIndex < 0 ? '#' : reference.slice(hashIndex);
        const referencedRoot = allContracts.get(refContractId);
        if (referencedRoot === undefined) return undefined;
        const node = fragment === '#' ? referencedRoot : resolveLocalReference(referencedRoot, fragment);
        return node === undefined ? undefined : {node, root: referencedRoot};
    }

    function resolveLocalReference(
        documentRoot: JsonSchema,
        pointer: string,
    ): JsonSchema | undefined {
        if (pointer === '#') return documentRoot;
        if (!pointer.startsWith('#/')) return undefined;
        let current: unknown = documentRoot;
        for (const encodedSegment of pointer.slice(2).split('/')) {
            const segment = decodeJsonPointerToken(encodedSegment);
            if (segment === undefined) return undefined;
            if (Array.isArray(current)) {
                const index = Number(segment);
                if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) return undefined;
                current = current[index];
                continue;
            }
            if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
                return undefined;
            }
            current = current[segment];
        }
        return isRecord(current) ? current : undefined;
    }

    function decodeJsonPointerToken(token: string): string | undefined {
        let decoded: string;
        try {
            decoded = decodeURIComponent(token);
        } catch {
            return undefined;
        }
        if (/~(?:[^01]|$)/u.test(decoded)) return undefined;
        return decoded.replace(/~1/gu, '/').replace(/~0/gu, '~');
    }

    function extractObjectInfo(
        source: JsonSchema,
        currentRoot: JsonSchema,
        seen: Set<JsonSchema>,
    ): {readonly shape: Record<string, z.ZodTypeAny>; readonly required: readonly string[]; readonly strict: boolean; readonly additional: z.ZodTypeAny | undefined;} | undefined {
        if (Object.prototype.hasOwnProperty.call(source, '$ref')) {
            const ref = typeof source.$ref === 'string' ? source.$ref : undefined;
            if (ref === undefined) return undefined;
            const resolved = resolveSchemaReference(ref, allContracts, currentRoot);
            return resolved === undefined ? undefined : extractObjectInfo(resolved.node, resolved.root, seen);
        }

        if (Array.isArray(source.allOf) && source.allOf.length > 0) {
            const merged: {shape: Record<string, z.ZodTypeAny>; required: Set<string>; strict: boolean; additional?: z.ZodTypeAny} = {
                shape: {},
                required: new Set<string>(),
                strict: false,
            };
            for (const member of source.allOf) {
                const next = resolveSchemaNode(member, currentRoot);
                if (next === undefined) return undefined;
                const memberInfo = extractObjectInfo(next, currentRoot, seen);
                if (memberInfo === undefined) return undefined;
                Object.assign(merged.shape, memberInfo.shape);
                for (const name of memberInfo.required) merged.required.add(name);
                merged.strict = merged.strict || memberInfo.strict;
                if (memberInfo.additional !== undefined) merged.additional = memberInfo.additional;
            }
            return {
                shape: merged.shape,
                required: [...merged.required],
                strict: merged.strict,
                additional: merged.additional,
            };
        }

        if (source.type !== undefined && source.type !== 'object') return undefined;

        const properties = asRecordValue(source.properties) ?? {};
        const required = asStringArrayValue(source.required);
        const requiredSet = new Set(required);
        const shape: Record<string, z.ZodTypeAny> = {};
        for (const [name, rawProperty] of Object.entries(properties)) {
            const propertySchema = asRecordValue(rawProperty) === undefined
                ? dynamicSchema()
                : convertSchemaNode(rawProperty, currentRoot, seen);
            shape[name] = requiredSet.has(name) ? propertySchema : propertySchema.optional();
        }
        const additionalRaw = source.additionalProperties;
        const additional = typeof additionalRaw === 'boolean' || additionalRaw === undefined
            ? undefined
            : asRecordValue(additionalRaw) === undefined
                ? dynamicSchema()
                : convertSchemaNode(additionalRaw, currentRoot, seen);

        return {
            shape,
            required,
            strict: source.additionalProperties === false,
            additional,
        };
    }

    function buildObjectSchema(info: {
        readonly shape: Record<string, z.ZodTypeAny>;
        readonly required: readonly string[];
        readonly strict: boolean;
        readonly additional: z.ZodTypeAny | undefined;
    }): z.ZodTypeAny {
        const object = z.object(info.shape);
        if (info.strict) return object.strict();
        if (info.additional === undefined) return object.passthrough();
        return object.catchall(info.additional);
    }

    function unionFromLiterals(values: readonly unknown[]): z.ZodTypeAny {
        const literals = values
            .map((value) => literalFromValue(value))
            .filter((value): value is z.ZodTypeAny => value !== undefined);
        return unionFromTypes(literals);
    }

    function literalFromValue(value: unknown): z.ZodTypeAny | undefined {
        if (value === null) return z.null();
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            return z.literal(value);
        }
        return undefined;
    }

    function unionFromTypes(entries: readonly z.ZodTypeAny[]): z.ZodTypeAny {
        if (entries.length === 0) return dynamicSchema();
        if (entries.length === 1) return entries[0];
        return z.union(entries as [z.ZodTypeAny, ...z.ZodTypeAny[]]);
    }

    function unionFromSchemas(
        entries: readonly unknown[],
        currentRoot: JsonSchema,
        seen: Set<JsonSchema>,
    ): z.ZodTypeAny {
        return unionFromTypes(entries.map((entry) => convertSchemaNode(entry, currentRoot, seen)));
    }

    function applyStringConstraints(schema: z.ZodString, source: JsonSchema): z.ZodString {
        let output = schema;
        const minLength = asSafeIntegerValue(source.minLength);
        const maxLength = asSafeIntegerValue(source.maxLength);
        if (minLength !== undefined) output = output.min(minLength);
        if (maxLength !== undefined) output = output.max(maxLength);
        if (typeof source.pattern === 'string') {
            try {
                output = output.regex(new RegExp(source.pattern));
            } catch {
                return output;
            }
        }
        return output;
    }

    function applyNumberConstraints(schema: z.ZodNumber, source: JsonSchema): z.ZodNumber {
        let output = schema;
        const minimum = asSafeNumberValue(source.minimum);
        const maximum = asSafeNumberValue(source.maximum);
        if (minimum !== undefined) {
            output = source.exclusiveMinimum === true ? output.gt(minimum) : output.gte(minimum);
        }
        if (maximum !== undefined) {
            output = source.exclusiveMaximum === true ? output.lt(maximum) : output.lte(maximum);
        }
        return output;
    }

    function asRecordValue(value: unknown): JsonSchema | undefined {
        return isRecord(value) ? value : undefined;
    }

    function asArrayValue(value: unknown): readonly unknown[] {
        return Array.isArray(value) ? value : [];
    }

    function asStringArrayValue(value: unknown): readonly string[] {
        return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
            ? value
            : [];
    }

    function asSafeIntegerValue(value: unknown): number | undefined {
        return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
    }

    function asSafeNumberValue(value: unknown): number | undefined {
        return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    }

    function dynamicSchema(): z.ZodTypeAny {
        return z.union([
            z.string(),
            z.number(),
            z.boolean(),
            z.null(),
            z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])),
            z.object({}).passthrough(),
            z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
        ]);
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

void test('catalog builder compiles packages and hashes them independently of source order', () => {
    const fixture = createFixture();
    try {
        const core = discoverPackage(fixture, 'core', {
            name: '@sprout/workflows-core',
            contracts: [INPUT_CONTRACT, OUTPUT_CONTRACT, STEP_CONTRACT],
            integrations: [{
                id: 'example',
                label: 'Example',
                order: 10,
            }],
            workflows: [workflowYaml({
                name: 'core-child',
                stepContract: STEP_CONTRACT,
            })],
        });
        const application = discoverPackage(fixture, 'application', {
            name: '@sprout/workflows-application',
            dependencies: ['@sprout/workflows-core'],
            workflows: [workflowYaml({
                name: 'application-entry',
                childWorkflow: 'core-child',
                stepContract: STEP_CONTRACT,
            })],
        });

        const first = buildWorkflowCatalog([application, core]);
        const second = buildWorkflowCatalog([core, application]);

        assert.match(first.catalogSnapshotHash, /^sha256:[a-f0-9]{64}$/u);
        assert.equal(first.catalogSnapshotHash, second.catalogSnapshotHash);
        assert.deepEqual(first.dependencyOrder, [
            '@sprout/workflows-core',
            '@sprout/workflows-application',
        ]);
        assert.deepEqual(
            first.packages.map(({name}) => name),
            ['@sprout/workflows-application', '@sprout/workflows-core'],
        );
        assert.deepEqual(
            first.workflows.map(({name}) => name),
            ['application-entry', 'core-child'],
        );
        assert.deepEqual(
            first.integrations.map(({id, packageName}) => ({id, packageName})),
            [{
                id: 'example',
                packageName: '@sprout/workflows-core',
            }],
        );
        assert.deepEqual(
            first.packages.find(({name}) => name === '@sprout/workflows-core')
                ?.integrationIds,
            ['example'],
        );
        assert.match(first.integrations[0]?.metadataDigest ?? '', /^sha256:[a-f0-9]{64}$/u);
        const entry = first.workflows[0];
        assert.ok(entry);
        assert.deepEqual(entry.childWorkflowBindings, [{
            workflowName: 'core-child',
            ownerPackageName: '@sprout/workflows-core',
        }]);
        assert.equal(
            entry.contractBindings.some((binding) =>
                binding.usage === 'step_output'
                && binding.contractId === STEP_CONTRACT
                && binding.ownerPackageName === '@sprout/workflows-core'
            ),
            true,
        );
        assert.match(entry.graph.graphDigest, /^sha256:[a-f0-9]{64}$/u);
        const contract = first.contracts.find(({contractId}) =>
            contractId === INPUT_CONTRACT
        );
        assert.ok(contract);
        assert.equal(contract.schemaDigest, stableSha256(contract.schema));
        assert.equal(
            contract.effectiveSchemaId,
            `${contract.contractId}#sha256=${contract.schemaDigest.slice('sha256:'.length)}`,
        );
        assert.deepEqual(
            WorkflowContractSchemaIdentitySchema.parse({
                contractId: contract.contractId,
                schemaDigest: contract.schemaDigest,
                effectiveSchemaId: contract.effectiveSchemaId,
            }),
            {
                contractId: contract.contractId,
                schemaDigest: contract.schemaDigest,
                effectiveSchemaId: contract.effectiveSchemaId,
            },
        );
    } finally {
        fixture.cleanup();
    }
});

void test('contract schema identity rejects a digest that does not match its effective id', () => {
    assert.equal(WorkflowContractSchemaIdentitySchema.safeParse({
        contractId: INPUT_CONTRACT,
        schemaDigest: `sha256:${'a'.repeat(64)}`,
        effectiveSchemaId: `${INPUT_CONTRACT}#sha256=${'b'.repeat(64)}`,
    }).success, false);
});

void test('contract schema identity is insensitive to YAML source formatting', () => {
    const fixture = createFixture();
    try {
        const compact = discoverPackage(fixture, 'compact', {
            name: '@sprout/workflows-core',
            contracts: [INPUT_CONTRACT],
        });
        const prettySource = discoverPackage(fixture, 'pretty', {
            name: '@sprout/workflows-core',
            contracts: [INPUT_CONTRACT],
        });
        const prettyContract = prettySource.contracts[0];
        assert.ok(prettyContract);
        writeFileSync(
            prettyContract.realPath,
            dumpYaml(prettyContract.schema, {
                schema: JSON_SCHEMA,
                noRefs: true,
                lineWidth: 40,
                indent: 4,
            }),
            'utf8',
        );
        const pretty = discoverWorkflowPackage(
            prettySource.packageRoot,
            prettySource.manifest,
        );

        const compactBuilt = buildWorkflowCatalog([compact]).contracts[0];
        const prettyBuilt = buildWorkflowCatalog([pretty]).contracts[0];
        assert.ok(compactBuilt);
        assert.ok(prettyBuilt);
        assert.notEqual(compactBuilt.schemaSha256, prettyBuilt.schemaSha256);
        assert.equal(compactBuilt.schemaDigest, prettyBuilt.schemaDigest);
        assert.equal(compactBuilt.effectiveSchemaId, prettyBuilt.effectiveSchemaId);
    } finally {
        fixture.cleanup();
    }
});

void test('integration metadata is included in package and catalog snapshots', () => {
    const fixture = createFixture();
    try {
        const first = discoverPackage(fixture, 'first', {
            name: '@sprout/workflows-core',
            integrations: [{id: 'example', label: 'First label'}],
        });
        const second = discoverPackage(fixture, 'second', {
            name: '@sprout/workflows-core',
            integrations: [{id: 'example', label: 'Second label'}],
        });
        const firstCatalog = buildWorkflowCatalog([first]);
        const secondCatalog = buildWorkflowCatalog([second]);

        assert.notEqual(first.snapshotSha256, second.snapshotSha256);
        assert.notEqual(firstCatalog.catalogSnapshotHash, secondCatalog.catalogSnapshotHash);
        assert.notEqual(
            firstCatalog.integrations[0]?.metadataDigest,
            secondCatalog.integrations[0]?.metadataDigest,
        );
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder requires exact provider-to-alias bindings for integration-backed Tools', () => {
    const fixture = createFixture();
    try {
        const scenarios = [
            {
                name: 'undeclared',
                rootIntegrations: '  tracker: jira',
                stepIntegrations: '',
                code: 'workflow_compilation_failed',
                expected: /needs integration provider "gitlab", which no workflow alias declares/u,
            },
            {
                name: 'ambiguous',
                rootIntegrations: '  mirror: gitlab\n  source: gitlab',
                stepIntegrations: '',
                code: 'workflow_compilation_failed',
                expected: /matches workflow aliases \[mirror, source\]/u,
            },
            {
                name: 'extra',
                rootIntegrations: '  source: gitlab\n  tracker: jira',
                stepIntegrations: '    integrations:\n      gitlab: source\n      jira: tracker\n',
                code: 'integration_alias_binding_invalid',
                expected: /extra \[jira\]/u,
            },
            {
                name: 'mismatch',
                rootIntegrations: '  source: gitlab\n  tracker: jira',
                stepIntegrations: '    integrations:\n      gitlab: tracker\n',
                code: 'integration_alias_binding_invalid',
                expected: /incompatible or undeclared alias "tracker"/u,
            },
        ] as const;
        for (const scenario of scenarios) {
            const pkg = discoverPackage(fixture, scenario.name, {
                name: `@sprout/workflows-alias-${scenario.name}`,
                contracts: [INPUT_CONTRACT, OUTPUT_CONTRACT],
                integrations: [
                    {id: 'gitlab', label: 'GitLab'},
                    {id: 'jira', label: 'Jira'},
                ],
                workflows: [`
dslVersion: 3
name: alias-${scenario.name}
integrations:
${scenario.rootIntegrations}
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  observe:
    tool: integration_observe
${scenario.stepIntegrations}    with: {}
returns: {}
`],
            });
            const error = requireBuildError(
                () => buildWorkflowCatalog([pkg], testToolCompilationOptions([pkg])),
                scenario.code,
            );
            assert.match(error.message, scenario.expected);
        }
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder binds the only alias of a required provider for a step that omits integrations', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'alias-inferred', {
            name: '@sprout/workflows-alias-inferred',
            contracts: [INPUT_CONTRACT, OUTPUT_CONTRACT],
            integrations: [
                {id: 'gitlab', label: 'GitLab'},
                {id: 'jira', label: 'Jira'},
            ],
            workflows: [`
dslVersion: 3
name: alias-inferred
integrations:
  source: gitlab
  tracker: jira
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  observe:
    tool: integration_observe
    with: {}
returns: {}
`],
        });
        const catalog = buildWorkflowCatalog([pkg], testToolCompilationOptions([pkg]));
        const workflow = catalog.workflows.find((entry) => entry.name === 'alias-inferred');
        const node = workflow?.graph.nodes.find((entry) => entry.id === 'observe');
        assert.deepEqual(
            node === undefined || !('tool' in node.definition)
                ? undefined
                : node.definition.integrations,
            {gitlab: 'source'},
        );
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder rejects conflicting alias routes to one child workflow', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'conflicting-child-routes', {
            name: '@sprout/workflows-conflicting-child-routes',
            contracts: [INPUT_CONTRACT, OUTPUT_CONTRACT],
            integrations: [{id: 'gitlab', label: 'GitLab'}],
            workflows: [
                `
dslVersion: 3
name: alias-child
integrations:
  source: gitlab
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  observe:
    tool: integration_observe
    integrations:
      gitlab: source
    with: {}
returns: {}
`,
                `
dslVersion: 3
name: alias-parent
integrations:
  origin: gitlab
  mirror: gitlab
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  first:
    workflow: alias-child
    integrations:
      source: origin
    with: {}
  second:
    workflow: alias-child
    integrations:
      source: mirror
    with: {}
returns: {}
`,
            ],
        });
        const error = requireBuildError(
            () => buildWorkflowCatalog([pkg], testToolCompilationOptions([pkg])),
            'child_integration_mapping_conflict',
        );
        assert.match(error.message, /alias-child/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder accepts an entirely empty catalog and a contracts-only core package', () => {
    const empty = buildWorkflowCatalog([]);
    assert.deepEqual(empty.packages, []);
    assert.deepEqual(empty.workflows, []);
    assert.deepEqual(empty.contracts, []);
    assert.deepEqual(empty.integrations, []);
    assert.deepEqual(empty.dependencyOrder, []);
    assert.match(empty.catalogSnapshotHash, /^sha256:[a-f0-9]{64}$/u);

    const fixture = createFixture();
    try {
        const core = discoverPackage(fixture, 'core', {
            name: '@sprout/workflows-core',
            contracts: [INPUT_CONTRACT],
        });
        const built = buildWorkflowCatalog([core]);
        assert.deepEqual(built.packages.map(({name}) => name), [
            '@sprout/workflows-core',
        ]);
        assert.deepEqual(built.workflows, []);
        assert.deepEqual(built.contracts.map(({contractId}) => contractId), [
            INPUT_CONTRACT,
        ]);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder rejects duplicate package selections and multiple versions', () => {
    const fixture = createFixture();
    try {
        const first = discoverPackage(fixture, 'first', {
            name: '@sprout/workflows-core',
        });
        requireBuildError(
            () => buildWorkflowCatalog([first, first]),
            'duplicate_package',
        );

        const second = discoverPackage(fixture, 'second', {
            name: '@sprout/workflows-core',
            version: '2.0.0',
        });
        requireBuildError(
            () => buildWorkflowCatalog([first, second]),
            'multiple_package_versions',
        );
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder rejects package contracts that shadow engine storage contracts', () => {
    const fixture = createFixture();
    try {
        const shadow = discoverPackage(fixture, 'storage-shadow', {
            name: '@sprout/workflows-storage-shadow',
            contracts: [STORAGE_CREATE_REQUEST_CONTRACT_ID],
        });
        const error = requireBuildError(
            () => buildWorkflowCatalog([shadow]),
            'duplicate_contract',
        );
        assert.match(error.message, /cannot shadow engine-owned contract/iu);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder snapshots only referenced engine storage contracts', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'storage-usage', {
            name: '@sprout/workflows-storage-usage',
            contracts: [INPUT_CONTRACT, OUTPUT_CONTRACT],
            workflows: [`
dslVersion: 3
name: storage-usage
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
    create:
      tool: storage_create
      with:
        name: storage-usage
        description: Exact engine storage contract fixture
        type: docker
    inspect:
      tool: storage_inspect_workspace
      with:
        storage:
          id: 79ffed71-ea73-46b6-98ae-84ab46f2391b
          name: storage-usage
          owner:
            kind: workflow
            id: run-1
        path: repo
    result:
      value:
        ok: true
returns:
  ok: \${steps.create.output.storage.id != ""}
`],
        });
        const built = buildWorkflowCatalog([pkg]);
        assert.deepEqual(
            built.workflows[0]?.engineContracts.map(({contractId}) => contractId),
            [
                STORAGE_CREATE_REQUEST_CONTRACT_ID,
                STORAGE_CREATE_RESULT_CONTRACT_ID,
                STORAGE_INSPECT_WORKSPACE_INPUT_CONTRACT_ID,
                STORAGE_INSPECT_WORKSPACE_OUTPUT_CONTRACT_ID,
            ].sort(),
        );
        const inspectDescriptor = built.workflows[0]?.graph.nodes
            .find(({id}) => id === 'inspect')?.toolDescriptor;
        const expectedDescriptor = resolveWorkflowEngineToolCompilationDescriptor(
            STORAGE_INSPECT_WORKSPACE_TOOL,
            'storage-usage',
        );
        assert.ok(inspectDescriptor);
        assert.ok(expectedDescriptor);
        assert.equal(
            inspectDescriptor.descriptorDigest,
            expectedDescriptor.descriptorDigest,
        );
        assert.equal(
            inspectDescriptor.input.schemaDigest,
            expectedDescriptor.input.schemaDigest,
        );
        assert.equal(
            inspectDescriptor.output.schemaDigest,
            expectedDescriptor.output.schemaDigest,
        );
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder requires present acyclic package dependencies', () => {
    const fixture = createFixture();
    try {
        const missing = discoverPackage(fixture, 'missing', {
            name: '@sprout/workflows-application',
            dependencies: ['@sprout/workflows-missing'],
        });
        requireBuildError(
            () => buildWorkflowCatalog([missing]),
            'missing_package_dependency',
        );

        const left = discoverPackage(fixture, 'left', {
            name: '@sprout/workflows-left',
            dependencies: ['@sprout/workflows-right'],
        });
        const right = discoverPackage(fixture, 'right', {
            name: '@sprout/workflows-right',
            dependencies: ['@sprout/workflows-left'],
        });
        const cycle = requireBuildError(
            () => buildWorkflowCatalog([right, left]),
            'package_dependency_cycle',
        );
        assert.match(cycle.message, /workflows-left -> @sprout\/workflows-right/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder rejects duplicate artifact identities across packages', () => {
    const duplicateWorkflowFixture = createFixture();
    try {
        const first = discoverPackage(duplicateWorkflowFixture, 'first', {
            name: '@sprout/workflows-first',
            workflows: [workflowYaml({name: 'duplicate-name'})],
        });
        const second = discoverPackage(duplicateWorkflowFixture, 'second', {
            name: '@sprout/workflows-second',
            workflows: [workflowYaml({name: 'duplicate-name'})],
        });
        requireBuildError(
            () => buildWorkflowCatalog([second, first]),
            'duplicate_workflow',
        );
    } finally {
        duplicateWorkflowFixture.cleanup();
    }

    const duplicateContractFixture = createFixture();
    try {
        const first = discoverPackage(duplicateContractFixture, 'first', {
            name: '@sprout/workflows-first',
            contracts: [INPUT_CONTRACT],
        });
        const second = discoverPackage(duplicateContractFixture, 'second', {
            name: '@sprout/workflows-second',
            contracts: [INPUT_CONTRACT],
        });
        requireBuildError(
            () => buildWorkflowCatalog([second, first]),
            'duplicate_contract',
        );
    } finally {
        duplicateContractFixture.cleanup();
    }

    const duplicateIntegrationFixture = createFixture();
    try {
        const first = discoverPackage(duplicateIntegrationFixture, 'first', {
            name: '@sprout/workflows-first',
            integrations: [{id: 'shared-provider', label: 'First'}],
        });
        const second = discoverPackage(duplicateIntegrationFixture, 'second', {
            name: '@sprout/workflows-second',
            integrations: [{id: 'shared-provider', label: 'Second'}],
        });
        requireBuildError(
            () => buildWorkflowCatalog([second, first]),
            'duplicate_integration',
        );
    } finally {
        duplicateIntegrationFixture.cleanup();
    }
});

void test('catalog builder resolves contracts only from the package or direct dependencies', () => {
    const fixture = createFixture();
    try {
        const contracts = discoverPackage(fixture, 'contracts', {
            name: '@sprout/workflows-contracts',
            contracts: [INPUT_CONTRACT, OUTPUT_CONTRACT, STEP_CONTRACT],
        });
        const middle = discoverPackage(fixture, 'middle', {
            name: '@sprout/workflows-middle',
            dependencies: ['@sprout/workflows-contracts'],
        });
        const transitiveConsumer = discoverPackage(fixture, 'consumer', {
            name: '@sprout/workflows-consumer',
            dependencies: ['@sprout/workflows-middle'],
            workflows: [workflowYaml({
                name: 'transitive-contract-consumer',
                stepContract: STEP_CONTRACT,
            })],
        });
        const undeclared = requireBuildError(
            () => buildWorkflowCatalog([transitiveConsumer, middle, contracts]),
            'undeclared_contract_dependency',
        );
        assert.match(undeclared.message, /undeclared dependency/u);

        const missingContractConsumer = discoverPackage(fixture, 'missing-consumer', {
            name: '@sprout/workflows-missing-consumer',
            workflows: [workflowYaml({
                name: 'missing-contract-consumer',
                inputContract: 'sprout://contracts/missing',
            })],
        });
        requireBuildError(
            () => buildWorkflowCatalog([missingContractConsumer]),
            'missing_contract',
        );
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder rejects reuse of an inline contract outside its exact site', () => {
    const fixture = createFixture();
    try {
        const inlineWorkflow = (name: string): string => `
dslVersion: 3
name: ${name}
inputSchema:
  type: object
  additionalProperties: false
outputSchema: &resultSchema
  type: object
  properties:
    value:
      type: string
  required:
    - value
  additionalProperties: false
steps:
    produce:
      value:
        value: ok
      outputSchema: *resultSchema
returns: \${steps.produce.output}
`;
        const discovered = discoverPackage(fixture, 'inline-scope', {
            name: '@sprout/workflows-inline-scope',
            workflows: [
                inlineWorkflow('inline-owner'),
                inlineWorkflow('inline-consumer'),
            ],
        });
        const ownerContract = discovered.contracts.find((contract) =>
            contract.sourceKind === 'inline'
            && contract.workflowName === 'inline-owner'
            && contract.usage === 'workflow_output'
            && contract.stepId === null
        );
        assert.ok(ownerContract);
        const workflows = discovered.workflows.map((workflow) =>
            workflow.name === 'inline-consumer'
                ? {
                    ...workflow,
                    definition: {
                        ...workflow.definition,
                        outputSchema: ownerContract.contractId,
                    },
                }
                : workflow
        );
        const error = requireBuildError(
            () => buildWorkflowCatalog([{...discovered, workflows}]),
            'inline_contract_scope_violation',
        );
        assert.match(error.message, /outside its exact declaration site/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder rejects missing, undeclared, and cyclic child workflows', () => {
    const missingFixture = createFixture();
    try {
        const owner = discoverPackage(missingFixture, 'owner', {
            name: '@sprout/workflows-owner',
            contracts: [INPUT_CONTRACT, OUTPUT_CONTRACT],
            workflows: [workflowYaml({
                name: 'missing-child-owner',
                childWorkflow: 'absent-child',
            })],
        });
        requireBuildError(
            () => buildWorkflowCatalog([owner]),
            'missing_child_workflow',
        );
    } finally {
        missingFixture.cleanup();
    }

    const undeclaredFixture = createFixture();
    try {
        const child = discoverPackage(undeclaredFixture, 'child', {
            name: '@sprout/workflows-child',
            contracts: [INPUT_CONTRACT, OUTPUT_CONTRACT],
            workflows: [workflowYaml({name: 'available-child'})],
        });
        const parent = discoverPackage(undeclaredFixture, 'parent', {
            name: '@sprout/workflows-parent',
            contracts: [
                'sprout://contracts/parent-input',
                'sprout://contracts/parent-output',
            ],
            workflows: [workflowYaml({
                name: 'undeclared-child-parent',
                inputContract: 'sprout://contracts/parent-input',
                outputContract: 'sprout://contracts/parent-output',
                childWorkflow: 'available-child',
            })],
        });
        requireBuildError(
            () => buildWorkflowCatalog([parent, child]),
            'undeclared_child_workflow_dependency',
        );
    } finally {
        undeclaredFixture.cleanup();
    }

    const cycleFixture = createFixture();
    try {
        const cyclic = discoverPackage(cycleFixture, 'cyclic', {
            name: '@sprout/workflows-cyclic',
            contracts: [INPUT_CONTRACT, OUTPUT_CONTRACT],
            workflows: [
                workflowYaml({name: 'first-child', childWorkflow: 'second-child'}),
                workflowYaml({name: 'second-child', childWorkflow: 'first-child'}),
            ],
        });
        requireBuildError(
            () => buildWorkflowCatalog([cyclic]),
            'child_workflow_cycle',
        );
    } finally {
        cycleFixture.cleanup();
    }
});

void test('catalog builder lowers inline workflows for workflow, branch, forEach, and repeat targets', () => {
    const fixture = createFixture();
    try {
        const rootInput = 'sprout://contracts/inline-root-input';
        const childInput = 'sprout://contracts/inline-child-input';
        const childOutput = 'sprout://contracts/inline-child-output';
        const pkg = discoverPackage(fixture, 'inline-workflows', {
            name: '@test/inline-workflows',
            contracts: [
                {
                    id: rootInput,
                    schema: {
                        type: 'object',
                        properties: {
                            choose: {type: 'boolean'},
                            items: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {id: {type: 'string'}},
                                    required: ['id'],
                                    additionalProperties: false,
                                },
                            },
                        },
                        required: ['choose', 'items'],
                        additionalProperties: false,
                    },
                },
                {
                    id: childInput,
                    schema: {type: 'object', additionalProperties: true},
                },
                {
                    id: childOutput,
                    schema: {
                        type: 'object',
                        properties: {stop: {type: 'boolean'}},
                        required: ['stop'],
                        additionalProperties: false,
                    },
                },
            ],
            workflows: [`
dslVersion: 3
name: inline-root
inputSchema: ${rootInput}
outputSchema: ${childOutput}
steps:
  ordinary:
    workflow: &inlineWorkflow
      inputSchema: ${childInput}
      outputSchema: ${childOutput}
      steps:
        result:
          value:
            stop: true
          outputSchema: ${childOutput}
      returns: \${steps.result.output}
    with: {}
  skipped-route:
    value:
      stop: false
    outputSchema: ${childOutput}
  route:
    branch:
      value: \${true}
      allowedValues: [true, false]
      cases:
        - value: true
          target:
            workflow: *inlineWorkflow
            with: {}
        - value: false
          target: {step: skipped-route}
  fan:
    forEach:
      items: \${inputs.items}
      key: \${item.id}
      maxItems: 10
      maxConcurrency: 2
      execution: persistedChild
      workflow: *inlineWorkflow
      with:
        item: \${item}
  loop:
    repeat:
      initial: {stop: false}
      until: \${accumulator.stop}
      maxIterations: 2
      execution: persistedChild
      workflow: *inlineWorkflow
      with: {}
returns: \${steps.ordinary.output}
`],
        });
        const catalog = buildWorkflowCatalog([pkg]);
        const root = catalog.workflows.find(({name}) => name === 'inline-root');
        assert.ok(root);
        assert.deepEqual(root.graph.literalChildWorkflowNames, [
            'inline-root/inline/fan-foreach',
            'inline-root/inline/loop-repeat',
            'inline-root/inline/ordinary',
            'inline-root/inline/route-branch-case-0',
        ]);
        const internal = catalog.workflows
            .filter(({name}) => name.startsWith('inline-root/inline/'))
            .map(({name}) => name)
            .sort();
        assert.deepEqual(internal, root.graph.literalChildWorkflowNames);
        assert.ok(internal.every((name) =>
            catalog.workflows.find((workflow) => workflow.name === name)?.entrypoint === false
        ));
        assert.deepEqual(
            catalog.packages.find(({name}) => name === '@test/inline-workflows')?.workflowNames,
            ['inline-root'],
        );
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder type-checks inline workflow inputs and outputs', () => {
    const fixture = createFixture();
    try {
        const rootInput = 'sprout://contracts/inline-types-root-input';
        const childInput = 'sprout://contracts/inline-types-child-input';
        const childOutput = 'sprout://contracts/inline-types-child-output';
        const rootOutput = 'sprout://contracts/inline-types-root-output';
        const contracts = [
            objectContract(rootInput, {text: {type: 'string'}}, ['text']),
            objectContract(childInput, {count: {type: 'number'}}, ['count']),
            objectContract(childOutput, {value: {type: 'string'}}, ['value']),
            objectContract(rootOutput, {value: {type: 'string'}}, ['value']),
        ];
        const inlineBody = `
      inputSchema: ${childInput}
      outputSchema: ${childOutput}
      steps:
        result:
          value: {value: ok}
          outputSchema: ${childOutput}
      returns: \${steps.result.output}`;
        const invalidInput = discoverPackage(fixture, 'inline-invalid-input', {
            name: '@test/inline-invalid-input',
            contracts,
            workflows: [`
dslVersion: 3
name: inline-invalid-input
inputSchema: ${rootInput}
outputSchema: ${rootOutput}
steps:
  child:
    workflow:${inlineBody}
    with:
      count: \${inputs.text}
returns: \${steps.child.output}
`],
        });
        assert.throws(
            () => buildWorkflowCatalog([invalidInput]),
            (error: unknown) => error instanceof WorkflowCatalogBuildError
                && ['workflow_compilation_failed', 'workflow_contract_incompatible']
                    .includes(error.code),
        );

        const invalidOutput = discoverPackage(fixture, 'inline-invalid-output', {
            name: '@test/inline-invalid-output',
            contracts,
            workflows: [`
dslVersion: 3
name: inline-invalid-output
inputSchema: ${rootInput}
outputSchema: ${rootOutput}
steps:
  child:
    workflow:${inlineBody}
    with:
      count: 1
returns:
  value: \${steps.child.output.missing}
`],
        });
        assert.throws(
            () => buildWorkflowCatalog([invalidOutput]),
            (error: unknown) => error instanceof WorkflowCatalogBuildError
                && error.code === 'workflow_contract_incompatible'
                && /Property 'missing' does not exist/u.test(error.message),
        );
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder lowers inline JSON schemas declared by an inline workflow body', () => {
    const fixture = createFixture();
    try {
        const rootInput = 'sprout://contracts/inline-body-root-input';
        const pkg = discoverPackage(fixture, 'inline-body-contracts', {
            name: '@test/inline-body-contracts',
            contracts: [objectContract(rootInput, {
                text: {type: 'string', description: 'Value handed to the inline body.'},
            }, ['text'])],
            workflows: [`
dslVersion: 3
name: inline-body-contracts
inputSchema: ${rootInput}
outputSchema:
  type: object
  additionalProperties: false
  required: [label]
  properties:
    label:
      type: string
      description: Label produced by the inline body.
steps:
  group:
    workflow:
      inputSchema:
        type: object
        additionalProperties: false
        required: [text]
        properties:
          text:
            type: string
            description: Text the inline body formats.
      outputSchema:
        type: object
        additionalProperties: false
        required: [label]
        properties:
          label:
            type: string
            description: Label produced by the inline body.
      steps:
        format:
          value:
            label: \${"[" + inputs.text + "]"}
          outputSchema:
            type: object
            additionalProperties: false
            required: [label]
            properties:
              label:
                type: string
                description: Label produced by the inline body.
      returns: \${steps.format.output}
    with:
      text: \${inputs.text}
returns:
  label: \${steps.group.output.label}
`],
        });
        const catalog = buildWorkflowCatalog([pkg]);
        const child = catalog.workflows.find(({name}) =>
            name === 'inline-body-contracts/inline/group'
        );
        assert.ok(child);
        assert.match(child.graph.inputSchema, /^sprout:\/\/inline-contracts\//u);
        assert.match(child.graph.outputSchema, /^sprout:\/\/inline-contracts\//u);
        const inlineContracts = catalog.contracts.filter(({contractId}) =>
            contractId.startsWith('sprout://inline-contracts/')
        );
        assert.ok(inlineContracts.some(({contractId}) =>
            contractId === child.graph.inputSchema
        ));
        assert.ok(inlineContracts.some(({contractId}) =>
            contractId === child.graph.outputSchema
        ));
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder keeps inline body contracts out of unrelated workflows', () => {
    const fixture = createFixture();
    try {
        const rootInput = 'sprout://contracts/inline-body-scope-input';
        const inlineBody = `
      inputSchema:
        type: object
        additionalProperties: false
        required: [text]
        properties:
          text:
            type: string
            description: Text the inline body formats.
      outputSchema:
        type: object
        additionalProperties: false
        required: [label]
        properties:
          label:
            type: string
            description: Label produced by the inline body.
      steps:
        format:
          value:
            label: \${inputs.text}
          outputSchema:
            type: object
            additionalProperties: false
            required: [label]
            properties:
              label:
                type: string
                description: Label produced by the inline body.
      returns: \${steps.format.output}`;
        const pkg = discoverPackage(fixture, 'inline-body-scope', {
            name: '@test/inline-body-scope',
            contracts: [objectContract(rootInput, {
                text: {type: 'string', description: 'Value handed to the inline body.'},
            }, ['text'])],
            workflows: [`
dslVersion: 3
name: inline-body-scope
inputSchema: ${rootInput}
outputSchema:
  type: object
  additionalProperties: false
  required: [label]
  properties:
    label:
      type: string
      description: Label produced by the inline body.
steps:
  group:
    workflow:${inlineBody}
    with:
      text: \${inputs.text}
returns:
  label: \${steps.group.output.label}
`],
        });
        const catalog = buildWorkflowCatalog([pkg]);
        const child = catalog.workflows.find(({name}) =>
            name === 'inline-body-scope/inline/group'
        );
        assert.ok(child);
        const stolen = child.graph.outputSchema;
        const workflows = pkg.workflows.map((workflow) => ({
            ...workflow,
            definition: {...workflow.definition, outputSchema: stolen},
        }));
        requireBuildError(
            () => buildWorkflowCatalog([{...pkg, workflows}]),
            'inline_contract_scope_violation',
        );
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder lowers forEach and repeat over a single Tool', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'loop-callee-tool', {
            name: '@test/loop-callee-tool',
            contracts: [
                objectContract('sprout://contracts/loop-callee-input', {
                    taskIds: {
                        type: 'array',
                        items: {type: 'string', description: 'One task id.'},
                        description: 'Task ids to inspect one by one.',
                    },
                }, ['taskIds']),
                objectContract('sprout://contracts/static-map-output', {}, [], true),
                objectContract('sprout://contracts/static-tool-input', {
                    taskId: {type: 'string', description: 'Task id to inspect.'},
                }, ['taskId']),
            ],
            workflows: ["\ndslVersion: 3\nname: loop-callee-tool\ninputSchema: sprout://contracts/loop-callee-input\noutputSchema: sprout://contracts/static-map-output\nsteps:\n  inspect-all:\n    forEach:\n      items: ${inputs.taskIds}\n      key: ${item}\n      maxItems: 10\n      tool: project_inspect\n      with:\n        taskId: ${item}\n  refine:\n    repeat:\n      initial: {}\n      until: ${(iteration >= 1)}\n      maxIterations: 2\n      tool: project_inspect\n      with:\n        taskId: fixed-task\nreturns: ${steps.refine.output.accumulator}\n"],
        });
        const catalog = buildWorkflowCatalog([pkg], testToolCompilationOptions([pkg]));
        const root = catalog.workflows.find(({name}) => name === 'loop-callee-tool');
        assert.ok(root);
        assert.deepEqual(root.graph.literalChildWorkflowNames, [
            'loop-callee-tool/inline/inspect-all-foreach',
            'loop-callee-tool/inline/refine-repeat',
        ]);
        const child = catalog.workflows.find(({name}) =>
            name === 'loop-callee-tool/inline/inspect-all-foreach'
        );
        assert.ok(child);
        assert.equal(child.entrypoint, false);
        assert.equal(child.graph.inputSchema, 'sprout://contracts/static-tool-input');
        assert.equal(child.graph.outputSchema, 'sprout://contracts/static-map-output');
        assert.deepEqual(child.graph.nodes.map(({id, kind}) => ({id, kind})), [
            {id: 'invoke', kind: 'tool'},
        ]);
        assert.deepEqual(child.graph.returns, '${steps.invoke.output}');
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder type-checks forEach transfer against the looped Tool input', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'loop-callee-mistyped', {
            name: '@test/loop-callee-mistyped',
            contracts: [
                objectContract('sprout://contracts/loop-mistyped-input', {
                    counts: {
                        type: 'array',
                        items: {type: 'integer', description: 'One count.'},
                        description: 'Counts looped over.',
                    },
                }, ['counts']),
                objectContract('sprout://contracts/static-map-output', {}, [], true),
                objectContract('sprout://contracts/static-tool-input', {
                    taskId: {type: 'string', description: 'Task id to inspect.'},
                }, ['taskId']),
            ],
            workflows: [`
dslVersion: 3
name: loop-callee-mistyped
inputSchema: sprout://contracts/loop-mistyped-input
outputSchema: sprout://contracts/static-map-output
steps:
  inspect-all:
    forEach:
      items: \${inputs.counts}
      key: \${item}
      maxItems: 10
      tool: project_inspect
      with:
        taskId: \${item}
returns: {}
`],
        });
        const error = requireBuildError(
            () => buildWorkflowCatalog([pkg], testToolCompilationOptions([pkg])),
            'workflow_contract_incompatible',
        );
        assert.match(error.message, /taskId/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder lowers forEach over a single agent with an inline input', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'loop-callee-agent', {
            name: '@test/loop-callee-agent',
            contracts: [
                objectContract('sprout://contracts/loop-agent-input', {
                    topics: {
                        type: 'array',
                        items: {type: 'string', description: 'One topic.'},
                        description: 'Topics summarised one by one.',
                    },
                }, ['topics']),
                objectContract('sprout://contracts/loop-agent-output', {
                    summary: {type: 'string', description: 'Summary of one topic.'},
                }, ['summary']),
            ],
            workflows: ["\ndslVersion: 3\nname: loop-callee-agent\nagents:\n  definitions:\n    - name: topic-summarizer\n      identity:\n        description: Summarises one topic.\n        task: Return a structured summary.\n      llm:\n        provider: openai\n        model: gpt-5.6-mini\n        parameters:\n          temperature: 0\n      runtime:\n        mode: direct\n      tools: []\n      requiredIntegrations: []\n      delegation:\n        delegable: false\ninputSchema: sprout://contracts/loop-agent-input\noutputSchema: sprout://contracts/loop-agent-output\nsteps:\n  summarise-all:\n    forEach:\n      items: ${inputs.topics}\n      key: ${item}\n      maxItems: 5\n      agent: topic-summarizer\n      inputSchema:\n        type: object\n        additionalProperties: false\n        required: [topic]\n        properties:\n          topic:\n            type: string\n            description: Topic to summarise.\n      outputSchema: sprout://contracts/loop-agent-output\n      llm:\n        profile: fast\n      session:\n        policy: disabled\n      with:\n        topic: ${item}\nreturns:\n  summary: ${steps[\"summarise-all\"].output.completed.map((entry) => (entry.output.summary)).join(\" \")}\n"],
        });
        const catalog = buildWorkflowCatalog([pkg]);
        const child = catalog.workflows.find(({name}) =>
            name === 'loop-callee-agent/inline/summarise-all-foreach'
        );
        assert.ok(child);
        assert.match(child.graph.inputSchema, /^sprout:\/\/inline-contracts\//u);
        assert.equal(child.graph.outputSchema, 'sprout://contracts/loop-agent-output');
        const [node] = child.graph.nodes;
        assert.ok(node);
        assert.equal(node.id, 'invoke');
        assert.equal(node.kind, 'agent');
        assert.deepEqual(child.agents.map(({name}) => name), ['topic-summarizer']);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder rejects a loop callee that mixes tool and agent fields', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'loop-callee-invalid', {
            name: '@test/loop-callee-invalid',
            contracts: [
                objectContract('sprout://contracts/loop-invalid-input', {
                    taskIds: {
                        type: 'array',
                        items: {type: 'string', description: 'One task id.'},
                        description: 'Task ids to inspect.',
                    },
                }, ['taskIds']),
                objectContract('sprout://contracts/static-map-output', {}, [], true),
                objectContract('sprout://contracts/static-tool-input', {
                    taskId: {type: 'string', description: 'Task id to inspect.'},
                }, ['taskId']),
            ],
            workflows: [`
dslVersion: 3
name: loop-callee-invalid
inputSchema: sprout://contracts/loop-invalid-input
outputSchema: sprout://contracts/static-map-output
steps:
  inspect-all:
    forEach:
      items: \${inputs.taskIds}
      key: \${item}
      maxItems: 10
      tool: project_inspect
      outputSchema: sprout://contracts/static-map-output
      with:
        taskId: \${item}
returns: {}
`],
        });
        const error = requireBuildError(
            () => buildWorkflowCatalog([pkg], testToolCompilationOptions([pkg])),
            'workflow_compilation_failed',
        );
        assert.match(error.message, /single-call loop/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder rejects concurrent forEach when a nested branch can suspend', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'suspending-foreach', {
            name: '@sprout/workflows-suspending-foreach',
            contracts: [
                objectContract('sprout://contracts/suspend-parent-input', {
                    items: {
                        type: 'array',
                        items: {type: 'string'},
                    },
                }, ['items']),
                objectContract('sprout://contracts/suspend-child-input', {
                    mode: {type: 'string', enum: ['go']},
                }, ['mode']),
                objectContract('sprout://contracts/suspend-empty-input', {}),
                objectContract('sprout://contracts/suspend-output', {}),
            ],
            workflows: [
                compatibilityChildYaml(
                    'suspend-leaf',
                    'sprout://contracts/suspend-empty-input',
                    'sprout://contracts/suspend-output',
                ),
                `
dslVersion: 3
name: suspending-branch-child
inputSchema: sprout://contracts/suspend-child-input
outputSchema: sprout://contracts/suspend-output
steps:
    choose:
      branch:
        value: \${inputs.mode}
        allowedValues: [go]
        cases:
          - value: go
            target:
              workflow: suspend-leaf
              execution: persistedChild
returns: {}
`,
                `
dslVersion: 3
name: concurrent-parent
inputSchema: sprout://contracts/suspend-parent-input
outputSchema: sprout://contracts/suspend-output
steps:
    each:
      forEach:
        items: \${inputs.items}
        key: \${item}
        maxItems: 10
        maxConcurrency: 2
        execution: nested
        workflow: suspending-branch-child
        with:
          mode: \${item}
returns: {}
`,
            ],
        });

        const error = requireBuildError(
            () => buildWorkflowCatalog([pkg]),
            'concurrent_suspending_foreach',
        );
        assert.match(error.message, /Workflow "concurrent-parent"/u);
        assert.match(error.message, /forEach step "each"/u);
        assert.match(error.message, /child "suspending-branch-child".*can suspend/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder reports DSL compilation failures with package context', () => {
    const fixture = createFixture();
    try {
        const invalid = discoverPackage(fixture, 'invalid', {
            name: '@sprout/workflows-invalid',
            workflows: [`
dslVersion: 3
name: invalid-workflow
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps: {}
returns: {}
`],
        });
        const error = requireBuildError(
            () => buildWorkflowCatalog([invalid]),
            'workflow_compilation_failed',
        );
        assert.match(error.message, /invalid-workflow/u);
        assert.match(error.message, /@sprout\/workflows-invalid/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder proves projected child inputs, consumer defaults, and root returns', () => {
    const fixture = createFixture();
    try {
        const inputId = 'sprout://contracts/compat-input';
        const producerId = 'sprout://contracts/compat-producer';
        const childInputId = 'sprout://contracts/compat-child-input';
        const childOutputId = 'sprout://contracts/compat-child-output';
        const parentOutputId = 'sprout://contracts/compat-parent-output';
        const pkg = discoverPackage(fixture, 'compat-pass', {
            name: '@sprout/workflows-compat-pass',
            contracts: [
                objectContract(inputId, {}),
                objectContract(producerId, {
                    summary: {type: 'string'},
                    extra: {type: 'boolean'},
                }, ['summary', 'extra'], true),
                objectContract(childInputId, {
                    report: {
                        type: 'object',
                        properties: {summary: {type: 'string'}},
                        required: ['summary'],
                        additionalProperties: false,
                    },
                    mode: {type: 'string', default: 'safe'},
                }, ['report', 'mode']),
                objectContract(childOutputId, {
                    accepted: {type: 'string'},
                }, ['accepted']),
                objectContract(parentOutputId, {
                    accepted: {type: 'string'},
                }, ['accepted']),
            ],
            workflows: [
                `
dslVersion: 3
name: compat-child
inputSchema: ${childInputId}
outputSchema: ${childOutputId}
steps:
    result:
      value:
        accepted: yes
returns: \${steps.result.output}
`,
                `
dslVersion: 3
name: compat-parent
inputSchema: ${inputId}
outputSchema: ${parentOutputId}
steps:
    produce:
      value:
        summary: ready
        extra: true
      outputSchema: ${producerId}
    consume:
      workflow: compat-child
      with:
        report: \${steps.produce.output}
returns: \${steps.consume.output}
`,
            ],
        });

        const catalog = buildWorkflowCatalog([pkg]);
        assert.deepEqual(catalog.workflows.map(({name}) => name), [
            'compat-child',
            'compat-parent',
        ]);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder reports optional, null, enum, and unknown producer mismatches precisely', () => {
    for (const mismatch of [
        {
            name: 'optional',
            producerSchema: objectContractSchema({
                summary: {type: 'string'},
            }),
            producerValue: '{}',
            expected: /summary.*may be missing/u,
        },
        {
            name: 'null',
            producerSchema: objectContractSchema({
                summary: {type: 'null'},
            }, ['summary']),
            producerValue: '{summary: null}',
            expected: /summary.*may be null/u,
        },
        {
            name: 'enum',
            producerSchema: objectContractSchema({
                summary: {type: 'string', enum: ['ready', 'partial']},
            }, ['summary']),
            childSummarySchema: {type: 'string', enum: ['ready']},
            producerValue: '{summary: ready}',
            expected: /summary.*enum\/const|summary.*union variant/u,
        },
    ] as const) {
        const fixture = createFixture();
        try {
            const inputId = `sprout://contracts/${mismatch.name}-input`;
            const producerId = `sprout://contracts/${mismatch.name}-producer`;
            const childInputId = `sprout://contracts/${mismatch.name}-child-input`;
            const outputId = `sprout://contracts/${mismatch.name}-output`;
            const pkg = discoverPackage(fixture, mismatch.name, {
                name: `@sprout/workflows-${mismatch.name}`,
                contracts: [
                    objectContract(inputId, {}),
                    {id: producerId, schema: mismatch.producerSchema},
                    objectContract(childInputId, {
                        report: {
                            type: 'object',
                            properties: {
                                summary: mismatch.childSummarySchema ?? {type: 'string'},
                            },
                            required: ['summary'],
                            additionalProperties: false,
                        },
                    }, ['report']),
                    objectContract(outputId, {}),
                ],
                workflows: [
                    compatibilityChildYaml(`${mismatch.name}-child`, childInputId, outputId),
                    `
dslVersion: 3
name: ${mismatch.name}-parent
inputSchema: ${inputId}
outputSchema: ${outputId}
steps:
    produce:
      value: ${mismatch.producerValue}
      outputSchema: ${producerId}
    consume:
      workflow: ${mismatch.name}-child
      with:
        report: \${steps.produce.output}
returns: {}
`,
                ],
            });
            const error = requireBuildError(
                () => buildWorkflowCatalog([pkg]),
                'workflow_contract_incompatible',
            );
            assert.match(error.message, mismatch.expected);
            assert.match(error.message, new RegExp(
                `Workflow "${mismatch.name}-parent".*step "consume"`,
                'u',
            ));
            assert.match(error.message, /producer "steps\.produce\.output"/u);
            assert.match(error.message, /field "\$\.steps\[1\]\.with\.report\.summary"/u);
        } finally {
            fixture.cleanup();
        }
    }

    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'unknown', {
            name: '@sprout/workflows-unknown',
            contracts: [
                objectContract('sprout://contracts/unknown-input', {}),
                objectContract('sprout://contracts/unknown-child-input', {
                    report: {
                        type: 'object',
                        properties: {summary: {type: 'string'}},
                        required: ['summary'],
                        additionalProperties: false,
                    },
                }, ['report']),
                objectContract('sprout://contracts/unknown-output', {}),
            ],
            workflows: [
                compatibilityChildYaml(
                    'unknown-child',
                    'sprout://contracts/unknown-child-input',
                    'sprout://contracts/unknown-output',
                ),
                `
dslVersion: 3
name: unknown-parent
inputSchema: sprout://contracts/unknown-input
outputSchema: sprout://contracts/unknown-output
steps:
    produce:
      tool: example_unknown
    consume:
      workflow: unknown-child
      with:
        report: \${steps.produce.output}
returns: {}
`,
            ],
        });
        const error = requireBuildError(
            () => buildWorkflowCatalog([pkg], testToolCompilationOptions([pkg])),
            'missing_contract',
        );
        assert.match(error.message, /unknown-tool-output/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder models explicit with inputs, forEach items, and child outputs', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'transfer', {
            name: '@sprout/workflows-transfer',
            contracts: [
                objectContract('sprout://contracts/transfer-input', {
                    value: {type: 'string'},
                    items: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {id: {type: 'string'}},
                            required: ['id'],
                            additionalProperties: false,
                        },
                    },
                }, ['value', 'items']),
                objectContract('sprout://contracts/transfer-source', {
                    value: {type: 'number'},
                }),
                objectContract('sprout://contracts/transfer-child-input', {
                    value: {type: 'string'},
                }, ['value']),
                objectContract('sprout://contracts/map-child-input', {
                    value: {anyOf: [{type: 'string'}, {type: 'null'}]},
                    mode: {type: 'string', default: 'safe'},
                }, ['value', 'mode']),
                objectContract('sprout://contracts/item-child-input', {
                    finding: {
                        type: 'object',
                        properties: {id: {type: 'string'}},
                        required: ['id'],
                        additionalProperties: false,
                    },
                }, ['finding']),
                objectContract('sprout://contracts/item-child-output', {
                    verified: {type: 'boolean'},
                }, ['verified']),
                objectContract('sprout://contracts/transfer-output', {
                    results: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                key: {type: 'string'},
                                output: {
                                    type: 'object',
                                    properties: {verified: {type: 'boolean'}},
                                    required: ['verified'],
                                    additionalProperties: false,
                                },
                            },
                            required: ['key', 'output'],
                            additionalProperties: false,
                        },
                    },
                }, ['results']),
                objectContract('sprout://contracts/empty-output', {}),
            ],
            workflows: [
                compatibilityChildYaml(
                    'transfer-child',
                    'sprout://contracts/transfer-child-input',
                    'sprout://contracts/empty-output',
                ),
                compatibilityChildYaml(
                    'map-child',
                    'sprout://contracts/map-child-input',
                    'sprout://contracts/empty-output',
                ),
                `
dslVersion: 3
name: item-child
inputSchema: sprout://contracts/item-child-input
outputSchema: sprout://contracts/item-child-output
steps:
    result:
      value:
        verified: true
returns: \${steps.result.output}
`,
                `
dslVersion: 3
name: transfer-parent
inputSchema: sprout://contracts/transfer-input
outputSchema: sprout://contracts/transfer-output
steps:
    source:
      value: {}
      outputSchema: sprout://contracts/transfer-source
    override:
      workflow: transfer-child
      with:
        value: fixed
    mapped:
      workflow: map-child
      with:
        value: null
    check:
      forEach:
        items: \${inputs.items}
        key: \${item.id}
        maxItems: 20
        maxConcurrency: 2
        execution: persistedChild
        workflow: item-child
        with:
          finding: \${item}
returns:
  results: \${steps.check.output.completed}
`,
            ],
        });

        assert.equal(buildWorkflowCatalog([pkg]).workflows.length, 4);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder rejects raw child arrays for keyed forEach runtime output', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'foreach-output-mismatch', {
            name: '@sprout/workflows-foreach-output-mismatch',
            contracts: [
                objectContract('sprout://contracts/foreach-parent-input', {
                    items: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {id: {type: 'string'}},
                            required: ['id'],
                            additionalProperties: false,
                        },
                    },
                }, ['items']),
                objectContract('sprout://contracts/foreach-child-input', {
                    item: {
                        type: 'object',
                        properties: {id: {type: 'string'}},
                        required: ['id'],
                        additionalProperties: false,
                    },
                }, ['item']),
                objectContract('sprout://contracts/foreach-child-output', {
                    verified: {type: 'boolean'},
                }, ['verified']),
                objectContract('sprout://contracts/foreach-parent-output', {
                    results: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {verified: {type: 'boolean'}},
                            required: ['verified'],
                            additionalProperties: false,
                        },
                    },
                }, ['results']),
            ],
            workflows: [
                `
dslVersion: 3
name: foreach-child
inputSchema: sprout://contracts/foreach-child-input
outputSchema: sprout://contracts/foreach-child-output
steps:
    result:
      value:
        verified: true
returns: \${steps.result.output}
`,
                `
dslVersion: 3
name: foreach-parent
inputSchema: sprout://contracts/foreach-parent-input
outputSchema: sprout://contracts/foreach-parent-output
steps:
    check:
      forEach:
        items: \${inputs.items}
        key: \${item.id}
        maxItems: 20
        execution: nested
        workflow: foreach-child
        with:
          item: \${item}
returns:
  results: \${steps.check.output.completed}
`,
            ],
        });
        const error = requireBuildError(
            () => buildWorkflowCatalog([pkg]),
            'workflow_contract_incompatible',
        );
        assert.match(error.message, /results/u);
        assert.match(error.message, /key|output/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder validates every literal branch workflow target input', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'branch', {
            name: '@sprout/workflows-branch',
            contracts: [
                objectContract('sprout://contracts/branch-input', {
                    mode: {type: 'string', enum: ['first', 'second']},
                    value: {type: 'string'},
                }, ['mode', 'value']),
                objectContract('sprout://contracts/branch-child-input', {
                    value: {type: 'string'},
                }, ['value']),
                objectContract('sprout://contracts/branch-output', {}),
            ],
            workflows: [
                compatibilityChildYaml(
                    'branch-child',
                    'sprout://contracts/branch-child-input',
                    'sprout://contracts/branch-output',
                ),
                `
dslVersion: 3
name: branch-parent
inputSchema: sprout://contracts/branch-input
outputSchema: sprout://contracts/branch-output
steps:
    choose:
      branch:
        value: \${inputs.mode}
        allowedValues: [first, second]
        cases:
          - value: first
            target:
              workflow: branch-child
              with:
                value: \${inputs.value}
          - value: second
            target:
              workflow: branch-child
returns: {}
`,
            ],
        });

        const error = requireBuildError(
            () => buildWorkflowCatalog([pkg]),
            'workflow_contract_incompatible',
        );
        assert.match(error.message, /step "choose"/u);
        assert.match(
            error.message,
            /field "\$\.steps\[0\]\.branch\.cases\[1\]\.target\.with\.value"/u,
        );
        assert.match(error.message, /required by the consumer/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder rejects impossible branch case literal types with a default', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'branch-case-type', {
            name: '@sprout/workflows-branch-case-type',
            contracts: [
                objectContract('sprout://contracts/branch-number-input', {
                    mode: {type: 'number'},
                }, ['mode']),
                objectContract('sprout://contracts/branch-number-output', {}),
            ],
            workflows: [`
dslVersion: 3
name: branch-case-type
inputSchema: sprout://contracts/branch-number-input
outputSchema: sprout://contracts/branch-number-output
steps:
    result:
      value: {}
    choose:
      branch:
        value: \${inputs.mode}
        cases:
          - value: impossible
            target:
              step: result
        default:
          step: result
returns: {}
`],
        });

        const error = requireBuildError(
            () => buildWorkflowCatalog([pkg]),
            'workflow_contract_incompatible',
        );
        assert.match(error.message, /branch\.cases\[0\]\.value/u);
        assert.match(error.message, /incompatible.*number/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder validates bounded partial outcome paths and output types', () => {
    const fixture = createFixture();
    const inputContract = objectContract(
        'sprout://contracts/partial-input',
        {},
    );
    const outputContract = objectContract(
        'sprout://contracts/partial-output',
        {
            outcome: {type: 'string', enum: ['partial', 'complete']},
            checked: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {id: {type: 'string'}},
                    required: ['id'],
                    additionalProperties: false,
                },
            },
            missingIds: {
                type: 'array',
                items: {type: 'string'},
            },
        },
        ['outcome', 'checked', 'missingIds'],
    );
    try {
        const valid = discoverPackage(fixture, 'partial-valid', {
            name: '@sprout/workflows-partial-valid',
            contracts: [inputContract, outputContract],
            workflows: [partialOutcomeWorkflowYaml('partial-valid')],
        });
        assert.equal(buildWorkflowCatalog(
            [valid],
            testToolCompilationOptions([valid]),
        ).workflows.length, 1);

        const unionOutput: ContractSpec = {
            id: 'sprout://contracts/partial-output',
            schema: {
                unevaluatedProperties: false,
                oneOf: [
                    {
                        type: 'object',
                        properties: {
                            outcome: {const: 'complete'},
                            result: {type: 'string'},
                        },
                        required: ['outcome', 'result'],
                        additionalProperties: false,
                    },
                    {
                        type: 'object',
                        properties: {
                            outcome: {const: 'partial'},
                            checked: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {id: {type: 'string'}},
                                    required: ['id'],
                                    additionalProperties: false,
                                },
                            },
                            missingIds: {
                                type: 'array',
                                items: {type: 'string'},
                            },
                        },
                        required: ['outcome', 'checked', 'missingIds'],
                        additionalProperties: false,
                    },
                ],
            },
        };
        const union = discoverPackage(fixture, 'partial-union', {
            name: '@sprout/workflows-partial-union',
            contracts: [inputContract, unionOutput],
            workflows: [partialOutcomeWorkflowYaml('partial-union')],
        });
        assert.equal(buildWorkflowCatalog(
            [union],
            testToolCompilationOptions([union]),
        ).workflows.length, 1);

        const nestedOutput: ContractSpec = {
            id: 'sprout://contracts/partial-output',
            schema: {
                type: 'object',
                properties: {
                    result: {
                        oneOf: [
                            {
                                type: 'object',
                                properties: {
                                    outcome: {const: 'complete'},
                                    value: {type: 'string'},
                                },
                                required: ['outcome', 'value'],
                                additionalProperties: false,
                            },
                            {
                                type: 'object',
                                properties: {
                                    outcome: {const: 'partial'},
                                    checked: {
                                        type: 'array',
                                        items: {
                                            type: 'object',
                                            properties: {id: {type: 'string'}},
                                            required: ['id'],
                                            additionalProperties: false,
                                        },
                                    },
                                    missingIds: {
                                        type: 'array',
                                        items: {type: 'string'},
                                    },
                                },
                                required: ['outcome', 'checked', 'missingIds'],
                                additionalProperties: false,
                            },
                        ],
                    },
                },
                required: ['result'],
                additionalProperties: false,
            },
        };
        const nested = discoverPackage(fixture, 'partial-nested-union', {
            name: '@sprout/workflows-partial-nested-union',
            contracts: [inputContract, nestedOutput],
            workflows: [`
dslVersion: 3
name: partial-nested-union
inputSchema: sprout://contracts/partial-input
outputSchema: sprout://contracts/partial-output
runtimePolicy:
  exhaustion: partial_if_supported
partialOutcome:
  discriminatorPath: $.result.outcome
  literal: partial
  completedItemIdsPath: $.result.checked[*].id
  missingItemIdsPath: $.result.missingIds
steps:
    result:
      tool: test_partial_result
returns: \${steps.result.output}
`],
        });
        assert.equal(buildWorkflowCatalog(
            [nested],
            testToolCompilationOptions([nested]),
        ).workflows.length, 1);

        const malformed = discoverPackage(fixture, 'partial-malformed', {
            name: '@sprout/workflows-partial-malformed',
            contracts: [inputContract, outputContract],
            workflows: [partialOutcomeWorkflowYaml(
                'partial-malformed',
                '$.checked[0].id',
            )],
        });
        requireBuildError(
            () => buildWorkflowCatalog(
                [malformed],
                testToolCompilationOptions([malformed]),
            ),
            'workflow_compilation_failed',
        );

        const missing = discoverPackage(fixture, 'partial-missing', {
            name: '@sprout/workflows-partial-missing',
            contracts: [inputContract, outputContract],
            workflows: [partialOutcomeWorkflowYaml(
                'partial-missing',
                '$.unknown[*].id',
            )],
        });
        const missingError = requireBuildError(
            () => buildWorkflowCatalog(
                [missing],
                testToolCompilationOptions([missing]),
            ),
            'workflow_contract_incompatible',
        );
        assert.match(missingError.message, /references unknown property "unknown"/u);

        const wrongItems = discoverPackage(fixture, 'partial-wrong-items', {
            name: '@sprout/workflows-partial-wrong-items',
            contracts: [inputContract, outputContract],
            workflows: [partialOutcomeWorkflowYaml(
                'partial-wrong-items',
                '$.checked',
            )],
        });
        const itemError = requireBuildError(
            () => buildWorkflowCatalog(
                [wrongItems],
                testToolCompilationOptions([wrongItems]),
            ),
            'workflow_contract_incompatible',
        );
        assert.match(itemError.message, /array of non-null scalar identifiers/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder statically validates runtime expression presence and types', () => {
    const fixture = createFixture();
    try {
        const invalidWhen = discoverPackage(fixture, 'invalid-when', {
            name: '@sprout/workflows-invalid-when',
            contracts: [
                objectContract('sprout://contracts/static-when-input', {
                    flag: {type: 'string'},
                }, ['flag']),
                objectContract('sprout://contracts/static-when-output', {}),
            ],
            workflows: [`
dslVersion: 3
name: invalid-when
inputSchema: sprout://contracts/static-when-input
outputSchema: sprout://contracts/static-when-output
steps:
    result:
      when: \${inputs.flag}
      value: {}
returns: {}
`],
        });
        const whenError = requireBuildError(
            () => buildWorkflowCatalog([invalidWhen]),
            'workflow_contract_incompatible',
        );
        assert.match(whenError.message, /\$\.steps\[0\]\.when/u);
        assert.match(whenError.message, /boolean/u);

        const invalidKey = discoverPackage(fixture, 'invalid-key', {
            name: '@sprout/workflows-invalid-key',
            contracts: [
                objectContract('sprout://contracts/static-key-input', {
                    items: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {id: {type: 'string'}},
                            required: ['id'],
                            additionalProperties: false,
                        },
                    },
                }, ['items']),
                objectContract('sprout://contracts/static-empty-input', {}),
                objectContract('sprout://contracts/static-key-output', {}),
            ],
            workflows: [
                compatibilityChildYaml(
                    'static-key-child',
                    'sprout://contracts/static-empty-input',
                    'sprout://contracts/static-key-output',
                ),
                `
dslVersion: 3
name: invalid-key
inputSchema: sprout://contracts/static-key-input
outputSchema: sprout://contracts/static-key-output
steps:
    each:
      forEach:
        items: \${inputs.items}
        key: \${item}
        maxItems: 5
        execution: nested
        workflow: static-key-child
returns: {}
`,
            ],
        });
        const keyError = requireBuildError(
            () => buildWorkflowCatalog([invalidKey]),
            'workflow_contract_incompatible',
        );
        assert.match(keyError.message, /forEach\.key/u);
        assert.match(keyError.message, /object is incompatible with string/u);

        const missingMap = discoverPackage(fixture, 'missing-map', {
            name: '@sprout/workflows-missing-map',
            contracts: [
                objectContract('sprout://contracts/static-map-input', {
                    task: {
                        type: 'object',
                        properties: {id: {type: 'string'}},
                        required: ['id'],
                        additionalProperties: false,
                    },
                }),
                objectContract('sprout://contracts/static-map-output', {}),
                objectContract('sprout://contracts/static-tool-input', {
                    taskId: {type: 'string'},
                }, ['taskId']),
            ],
            workflows: [`
dslVersion: 3
name: missing-map
inputSchema: sprout://contracts/static-map-input
outputSchema: sprout://contracts/static-map-output
steps:
    inspect:
      tool: project_inspect
      with:
        taskId: \${inputs.task.id}
returns: {}
`],
        });
        const mapError = requireBuildError(
            () => buildWorkflowCatalog(
                [missingMap],
                testToolCompilationOptions([missingMap]),
            ),
            'workflow_contract_incompatible',
        );
        assert.match(mapError.message, /\$\.steps\[0\]\.with\.taskId/u);
        assert.match(mapError.message, /'inputs\.task' is possibly 'undefined'/u);

        const invalidQuestions = discoverPackage(fixture, 'invalid-questions', {
            name: '@sprout/workflows-invalid-questions',
            contracts: [
                objectContract('sprout://contracts/static-question-input', {
                    questions: {type: 'string'},
                }, ['questions']),
                objectContract('sprout://contracts/static-question-output', {}),
            ],
            workflows: [`
dslVersion: 3
name: invalid-questions
inputSchema: sprout://contracts/static-question-input
outputSchema: sprout://contracts/static-question-output
steps:
    ask:
      questionSet:
        idempotencyKey: fixed
        policy: first
        timeoutMs: 1000
        questions: \${inputs.questions}
returns: {}
`],
        });
        const questionError = requireBuildError(
            () => buildWorkflowCatalog([invalidQuestions]),
            'workflow_contract_incompatible',
        );
        assert.match(questionError.message, /questionSet\.questions/u);
        assert.match(questionError.message, /string is incompatible with array/u);

        const conditionalComparison = discoverPackage(
            fixture,
            'conditional-comparison',
            {
                name: '@sprout/workflows-conditional-comparison',
                contracts: [
                    objectContract('sprout://contracts/static-comparison-input', {
                        run: {type: 'boolean'},
                    }, ['run']),
                    objectContract('sprout://contracts/static-comparison-output', {}),
                ],
                workflows: ["\ndslVersion: 3\nname: conditional-comparison\ninputSchema: sprout://contracts/static-comparison-input\noutputSchema: sprout://contracts/static-comparison-output\nsteps:\n    maybe:\n      when: ${inputs.run}\n      value:\n        count: 1\n    after:\n      when: ${(steps.maybe.output.count > 0)}\n      value: {}\nreturns: {}\n"],
            },
        );
        const comparisonError = requireBuildError(
            () => buildWorkflowCatalog([conditionalComparison]),
            'workflow_contract_incompatible',
        );
        assert.match(comparisonError.message, /\$\.steps\[1\]\.when/u);
        assert.match(comparisonError.message, /may be missing|ordered comparison|null/u);

        const optionalGuards = discoverPackage(fixture, 'optional-guards', {
            name: '@sprout/workflows-optional-guards',
            contracts: [
                objectContract('sprout://contracts/optional-guard-input', {
                    maybe: {type: 'boolean'},
                }),
                objectContract('sprout://contracts/optional-guard-output', {}),
            ],
            workflows: ["\ndslVersion: 3\nname: optional-guards\ninputSchema: sprout://contracts/optional-guard-input\noutputSchema: sprout://contracts/optional-guard-output\nsteps:\n    equality:\n      when: ${(inputs.maybe == null)}\n      value: {}\n    negated:\n      when: ${(!inputs.maybe)}\n      value: {}\nreturns: {}\n"],
        });
        assert.equal(buildWorkflowCatalog([optionalGuards]).workflows.length, 1);

        const optionalFallback = discoverPackage(fixture, 'optional-fallback', {
            name: '@sprout/workflows-optional-fallback',
            contracts: [
                objectContract('sprout://contracts/optional-fallback-input', {
                    name: {type: 'string'},
                }),
                objectContract('sprout://contracts/optional-fallback-output', {
                    name: {type: 'string'},
                }, ['name']),
            ],
            workflows: ["\ndslVersion: 3\nname: optional-fallback\ninputSchema: sprout://contracts/optional-fallback-input\noutputSchema: sprout://contracts/optional-fallback-output\nsteps:\n    result:\n      value:\n        name: '${((has(inputs.name) && (inputs.name != null)) ? inputs.name : \"anonymous\")}'\nreturns: ${steps.result.output}\n"],
        });
        assert.equal(buildWorkflowCatalog([optionalFallback]).workflows.length, 1);

        const unsafeArrayIndex = discoverPackage(fixture, 'unsafe-array-index', {
            name: '@sprout/workflows-unsafe-array-index',
            contracts: [
                objectContract('sprout://contracts/unsafe-array-index-input', {
                    items: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {score: {type: 'number'}},
                            required: ['score'],
                            additionalProperties: false,
                        },
                    },
                }, ['items']),
                objectContract('sprout://contracts/unsafe-array-index-output', {}),
            ],
            workflows: ["\ndslVersion: 3\nname: unsafe-array-index\ninputSchema: sprout://contracts/unsafe-array-index-input\noutputSchema: sprout://contracts/unsafe-array-index-output\nsteps:\n    result:\n      when: ${(inputs.items[0].score > 0)}\n      value: {}\nreturns: {}\n"],
        });
        const indexError = requireBuildError(
            () => buildWorkflowCatalog([unsafeArrayIndex]),
            'workflow_contract_incompatible',
        );
        assert.match(indexError.message, /possibly 'undefined'/u);

        const safeArrayIndex = discoverPackage(fixture, 'safe-array-index', {
            name: '@sprout/workflows-safe-array-index',
            contracts: [
                objectContract('sprout://contracts/safe-array-index-input', {
                    items: {
                        type: 'array',
                        minItems: 1,
                        items: {
                            type: 'object',
                            properties: {score: {type: 'number'}},
                            required: ['score'],
                            additionalProperties: false,
                        },
                    },
                }, ['items']),
                objectContract('sprout://contracts/safe-array-index-output', {}),
            ],
            workflows: ["\ndslVersion: 3\nname: safe-array-index\ninputSchema: sprout://contracts/safe-array-index-input\noutputSchema: sprout://contracts/safe-array-index-output\nsteps:\n    result:\n      when: ${(inputs.items[0].score > 0)}\n      value: {}\nreturns: {}\n"],
        });
        assert.equal(buildWorkflowCatalog([safeArrayIndex]).workflows.length, 1);

        const nullableConditional = discoverPackage(fixture, 'nullable-conditional', {
            name: '@sprout/workflows-nullable-conditional',
            contracts: [
                objectContract('sprout://contracts/nullable-conditional-input', {
                    run: {type: 'boolean'},
                }, ['run']),
                objectContract('sprout://contracts/nullable-conditional-output', {
                    maybe: {
                        anyOf: [
                            {type: 'string'},
                            {type: 'null'},
                        ],
                    },
                }, ['maybe']),
            ],
            workflows: [`
dslVersion: 3
name: nullable-conditional
inputSchema: sprout://contracts/nullable-conditional-input
outputSchema: sprout://contracts/nullable-conditional-output
steps:
    maybe:
      when: \${inputs.run}
      value: done
returns:
  maybe: \${steps.maybe.output}
`],
        });
        assert.equal(buildWorkflowCatalog([nullableConditional]).workflows.length, 1);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder exposes typed question and mutation Tool output and execution', () => {
    const fixture = createFixture();
    try {
        const protocolEmpty = objectContract('sprout://contracts/protocol-empty', {});
        const protocolHandoff = objectContract('sprout://contracts/protocol-handoff', {
            payload: {
                type: 'object',
                additionalProperties: true,
            },
        }, ['payload']);
        const mutationOutput = objectContract('sprout://contracts/protocol-mutation-output', {
            message: {type: 'string'},
        }, ['message']);
        const typed = discoverPackage(fixture, 'typed-protocol-outputs', {
            name: '@sprout/workflows-typed-protocol-outputs',
            contracts: [
                protocolEmpty,
                protocolHandoff,
                mutationOutput,
            ],
            workflows: [
                compatibilityChildYaml(
                    'protocol-handoff-child',
                    'sprout://contracts/protocol-handoff',
                    'sprout://contracts/protocol-empty',
                ),
                `
dslVersion: 3
name: typed-question-parent
inputSchema: sprout://contracts/protocol-empty
outputSchema: sprout://contracts/protocol-empty
steps:
    ask:
      questionSet:
        idempotencyKey: question-1
        policy: first
        timeoutMs: 1000
        questions:
          - id: answer
            prompt: Continue?
    consume:
      workflow: protocol-handoff-child
      with:
        payload: \${steps.ask.output}
returns: {}
`,
                `
dslVersion: 3
name: typed-action-parent
inputSchema: sprout://contracts/protocol-empty
outputSchema: sprout://contracts/protocol-empty
steps:
    act:
      tool: example_inspect
      with: {}
      approval: normal
    consume:
      workflow: protocol-handoff-child
      with:
        payload:
          message: \${steps.act.output.message}
          state: \${steps.act.execution.state}
          aliasMessage: \${steps.act.outcome.output.message}
          aliasState: \${steps.act.outcome.execution.state}
returns: {}
`,
            ],
        });
        const identity = (contract: ContractSpec) => {
            if (typeof contract === 'string') throw new Error('Expected object contract.');
            return createWorkflowContractSchemaIdentity(
                contract.id,
                stableSha256({
                    $schema: 'https://json-schema.org/draft/2020-12/schema',
                    $id: contract.id,
                    ...contract.schema,
                }),
            );
        };
        const requestIdentity = identity(protocolEmpty);
        const resultIdentity = identity(mutationOutput);
        const toolOptions = (
            inputIdentity: typeof requestIdentity,
            outputIdentity: typeof resultIdentity = resultIdentity,
        ): WorkflowCatalogBuildOptions => ({
            resolveToolDescriptor: ({toolId, packageName}) => {
                if (toolId !== 'example_inspect') return undefined;
                const descriptorDigest = stableSha256({kind: 'test_tool', toolId});
                return {
                    effect: 'mutation',
                    idempotent: false,
                    surfaces: ['workflow'],
                    descriptorDigest,
                    requiredApproval: 'normal',
                    packageRuntimeBinding: {
                        packageName,
                        packageVersion: '1.0.0',
                        artifactDigest: stableSha256({kind: 'test_tool_artifact', packageName}),
                        kind: 'tool',
                        id: toolId,
                        descriptorDigest,
                        handlerDigest: stableSha256({
                            kind: 'test_tool_handler',
                            packageName,
                            toolId,
                        }),
                    },
                    input: inputIdentity,
                    inspection: requestIdentity,
                    output: outputIdentity,
                };
            },
        });
        const descriptorDigest = stableSha256({
            kind: 'test_tool',
            toolId: 'example_inspect',
        });
        const catalog = buildWorkflowCatalog([typed], toolOptions(requestIdentity));
        assert.equal(catalog.workflows.length, 3);
        const actionGraph = catalog.workflows.find(
            ({name}) => name === 'typed-action-parent',
        )?.graph;
        const actionNode = actionGraph?.nodes[0];
        assert.equal(actionNode?.kind, 'tool');
        assert.equal(actionNode?.toolDescriptor?.effect, 'mutation');
        assert.ok(actionNode && 'tool' in actionNode.definition);
        assert.deepEqual(actionNode?.definition.mutation, {
            actionId: 'invoke',
            executionApproval: 'normal',
            onFailure: 'fail',
            maxApprovalSetStages: 1,
            maxKnownContinuationAttemptsPerStage: 1,
        });
        assert.deepEqual(actionNode?.toolDescriptor, {
            toolId: 'example_inspect',
            effect: 'mutation',
            idempotent: false,
            descriptorDigest,
            requiredApproval: 'normal',
            surfaces: ['workflow'],
            integrationIds: [],
            packageRuntimeBinding: {
                packageName: typed.manifest.name,
                packageVersion: '1.0.0',
                artifactDigest: stableSha256({
                    kind: 'test_tool_artifact',
                    packageName: typed.manifest.name,
                }),
                kind: 'tool',
                id: 'example_inspect',
                descriptorDigest,
                handlerDigest: stableSha256({
                    kind: 'test_tool_handler',
                    packageName: typed.manifest.name,
                    toolId: 'example_inspect',
                }),
            },
            input: requestIdentity,
            inspection: requestIdentity,
            output: resultIdentity,
        });
        assert.equal(actionNode?.toolDescriptor?.packageRuntimeBinding?.kind, 'tool');
        assert.throws(
            () => buildWorkflowCatalog([typed], toolOptions({
                ...requestIdentity,
                schemaDigest: `sha256:${'f'.repeat(64)}`,
                effectiveSchemaId: `${requestIdentity.contractId}#sha256=`
                    + 'f'.repeat(64),
            })),
            (error: unknown) =>
                error instanceof WorkflowCatalogBuildError
                && error.code === 'workflow_contract_incompatible'
                && /does not match the exact registered action request schema identity/u
                    .test(error.message),
        );

        const wrongField = discoverPackage(fixture, 'typed-protocol-wrong-field', {
            name: '@sprout/workflows-typed-protocol-wrong-field',
            contracts: [protocolEmpty, protocolHandoff, mutationOutput],
            workflows: [
                compatibilityChildYaml(
                    'protocol-wrong-field-child',
                    'sprout://contracts/protocol-handoff',
                    'sprout://contracts/protocol-empty',
                ),
                `
dslVersion: 3
name: typed-mutation-wrong-field
inputSchema: sprout://contracts/protocol-empty
outputSchema: sprout://contracts/protocol-empty
steps:
    act:
      tool: example_inspect
      with: {}
    consume:
      workflow: protocol-wrong-field-child
      with:
        payload:
          value: \${steps.act.output.missing}
returns: {}
`,
            ],
        });
        const wrongFieldMutationOutput = wrongField.contracts.find(
            ({contractId}) => contractId === 'sprout://contracts/protocol-mutation-output',
        );
        assert.ok(wrongFieldMutationOutput);
        const wrongFieldResultIdentity = createWorkflowContractSchemaIdentity(
            wrongFieldMutationOutput.contractId,
            stableSha256(wrongFieldMutationOutput.schema),
        );
        let wrongFieldError: WorkflowCatalogBuildError;
        try {
            buildWorkflowCatalog(
                [wrongField],
                toolOptions(requestIdentity, wrongFieldResultIdentity),
            );
            return assert.fail('Expected mutation output field validation to fail.');
        } catch (error) {
            assert.ok(error instanceof WorkflowCatalogBuildError);
            wrongFieldError = error;
        }
        assert.equal(wrongFieldError.code, 'workflow_contract_incompatible');
        assert.match(wrongFieldError.message, /Property 'missing' does not exist/u);

        const nullExecution = discoverPackage(fixture, 'typed-protocol-null-execution', {
            name: '@sprout/workflows-typed-protocol-null-execution',
            contracts: [protocolEmpty, protocolHandoff, mutationOutput],
            workflows: [
                compatibilityChildYaml(
                    'protocol-null-execution-child',
                    'sprout://contracts/protocol-handoff',
                    'sprout://contracts/protocol-empty',
                ),
                `
dslVersion: 3
name: typed-null-execution
inputSchema: sprout://contracts/protocol-empty
outputSchema: sprout://contracts/protocol-empty
steps:
    ask:
      questionSet:
        idempotencyKey: question-1
        policy: first
        timeoutMs: 1000
        questions:
          - id: answer
            prompt: Continue?
    consume:
      workflow: protocol-null-execution-child
      with:
        payload:
          state: \${steps.ask.outcome.execution.state}
returns: {}
`,
            ],
        });
        const nullExecutionError = requireBuildError(
            () => buildWorkflowCatalog([nullExecution]),
            'workflow_contract_incompatible',
        );
        assert.match(nullExecutionError.message, /steps\.ask\.outcome\.execution/u);
        assert.match(nullExecutionError.message, /possibly 'null'/u);

        const conditional = discoverPackage(fixture, 'conditional-protocol-output', {
            name: '@sprout/workflows-conditional-protocol-output',
            contracts: [
                objectContract('sprout://contracts/conditional-protocol-input', {
                    run: {type: 'boolean'},
                }, ['run']),
                objectContract('sprout://contracts/conditional-protocol-handoff', {
                    payload: {
                        type: 'object',
                        additionalProperties: true,
                    },
                }, ['payload']),
                objectContract('sprout://contracts/conditional-protocol-output', {}),
            ],
            workflows: [
                compatibilityChildYaml(
                    'conditional-protocol-child',
                    'sprout://contracts/conditional-protocol-handoff',
                    'sprout://contracts/conditional-protocol-output',
                ),
                `
dslVersion: 3
name: conditional-protocol-parent
inputSchema: sprout://contracts/conditional-protocol-input
outputSchema: sprout://contracts/conditional-protocol-output
steps:
    ask:
      questionSet:
        when: \${inputs.run}
        idempotencyKey: question-conditional
        policy: first
        timeoutMs: 1000
        questions:
          - id: answer
            prompt: Continue?
    consume:
      workflow: conditional-protocol-child
      with:
        payload: \${steps.ask.output}
returns: {}
`,
            ],
        });
        const conditionalError = requireBuildError(
            () => buildWorkflowCatalog([conditional]),
            'workflow_contract_incompatible',
        );
        assert.match(conditionalError.message, /steps\.ask\.output/u);
        assert.match(conditionalError.message, /may be null/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder infers branch wrapper output and marks control targets conditional', () => {
    const fixture = createFixture();
    try {
        const typed = discoverPackage(fixture, 'typed-branch-output', {
            name: '@sprout/workflows-typed-branch-output',
            contracts: [
                objectContract('sprout://contracts/typed-branch-input', {
                    mode: {type: 'string', enum: ['first', 'second']},
                }, ['mode']),
                objectContract('sprout://contracts/typed-branch-child-input', {}),
                objectContract('sprout://contracts/typed-branch-child-output', {
                    message: {type: 'string'},
                }, ['message']),
                objectContract('sprout://contracts/typed-branch-output', {
                    value: {type: 'string'},
                    workflow: {type: 'string'},
                    message: {type: 'string'},
                }, ['value', 'workflow', 'message']),
            ],
            workflows: [
                `
dslVersion: 3
name: typed-branch-child
inputSchema: sprout://contracts/typed-branch-child-input
outputSchema: sprout://contracts/typed-branch-child-output
steps:
    result:
      value:
        message: ok
returns: \${steps.result.output}
`,
                `
dslVersion: 3
name: typed-branch-parent
inputSchema: sprout://contracts/typed-branch-input
outputSchema: sprout://contracts/typed-branch-output
steps:
    choose:
      branch:
        value: \${inputs.mode}
        allowedValues: [first, second]
        cases:
          - value: first
            target:
              workflow: typed-branch-child
          - value: second
            target:
              workflow: typed-branch-child
returns:
  value: \${steps.choose.output.value}
  workflow: \${steps.choose.output.workflow}
  message: \${steps.choose.output.result.message}
`,
            ],
        });
        assert.equal(buildWorkflowCatalog([typed]).workflows.length, 2);

        const nullableControlOutput: ContractSpec = {
            id: 'sprout://contracts/control-nullable-output',
            schema: {
                oneOf: [
                    {
                        type: 'object',
                        properties: {value: {type: 'string'}},
                        required: ['value'],
                        additionalProperties: false,
                    },
                    {type: 'null'},
                ],
            },
        };
        const nullableControl = discoverPackage(fixture, 'nullable-control-target', {
            name: '@sprout/workflows-nullable-control-target',
            contracts: [
                objectContract('sprout://contracts/control-nullable-input', {
                    mode: {type: 'string', enum: ['target', 'child']},
                }, ['mode']),
                objectContract('sprout://contracts/control-nullable-child-input', {}),
                nullableControlOutput,
            ],
            workflows: [
                `
dslVersion: 3
name: control-nullable-child
inputSchema: sprout://contracts/control-nullable-child-input
outputSchema: sprout://contracts/control-nullable-output
steps:
    result:
      value:
        value: child
returns: \${steps.result.output}
`,
                `
dslVersion: 3
name: nullable-control-parent
inputSchema: sprout://contracts/control-nullable-input
outputSchema: sprout://contracts/control-nullable-output
steps:
    choose:
      branch:
        value: \${inputs.mode}
        allowedValues: [target, child]
        cases:
          - value: target
            target:
              step: selected
          - value: child
            target:
              workflow: control-nullable-child
    selected:
      value:
        value: selected
returns: \${steps.selected.output}
`,
            ],
        });
        assert.equal(buildWorkflowCatalog([nullableControl]).workflows.length, 2);

        const conditional = discoverPackage(fixture, 'conditional-control-target', {
            name: '@sprout/workflows-conditional-control-target',
            contracts: [
                objectContract('sprout://contracts/control-input', {
                    mode: {type: 'string', enum: ['target', 'child']},
                }, ['mode']),
                objectContract('sprout://contracts/control-child-input', {}),
                objectContract('sprout://contracts/control-output', {
                    value: {type: 'string'},
                }, ['value']),
            ],
            workflows: [
                `
dslVersion: 3
name: control-child
inputSchema: sprout://contracts/control-child-input
outputSchema: sprout://contracts/control-output
steps:
    result:
      value:
        value: child
returns: \${steps.result.output}
`,
                `
dslVersion: 3
name: conditional-control-parent
inputSchema: sprout://contracts/control-input
outputSchema: sprout://contracts/control-output
steps:
    choose:
      branch:
        value: \${inputs.mode}
        allowedValues: [target, child]
        cases:
          - value: target
            target:
              step: selected
          - value: child
            target:
              workflow: control-child
    selected:
      value:
        value: selected
returns: \${steps.selected.output}
`,
            ],
        });
        const conditionalError = requireBuildError(
            () => buildWorkflowCatalog([conditional]),
            'workflow_contract_incompatible',
        );
        assert.match(conditionalError.message, /steps\.selected\.output/u);
        assert.match(conditionalError.message, /may be null/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder proves literal constraints and rejects unsound allOf and oneOf outputs', () => {
    const fixture = createFixture();
    const input = objectContract('sprout://contracts/static-soundness-input', {});
    const constrainedOutput: ContractSpec = {
        id: 'sprout://contracts/static-soundness-output',
        schema: {
            type: 'object',
            properties: {
                code: {
                    type: 'string',
                    pattern: '^SPR-[0-9]+$',
                },
                score: {
                    type: 'integer',
                    minimum: 1,
                },
            },
            required: ['code', 'score'],
            additionalProperties: false,
        },
    };
    const workflow = (name: string, code: string, score: number): string => `
dslVersion: 3
name: ${name}
inputSchema: sprout://contracts/static-soundness-input
outputSchema: sprout://contracts/static-soundness-output
steps:
    result:
      value:
        code: ${code}
        score: ${score}
returns: \${steps.result.output}
`;
    try {
        const matching = discoverPackage(fixture, 'constraints-matching', {
            name: '@sprout/workflows-constraints-matching',
            contracts: [input, constrainedOutput],
            workflows: [workflow('constraints-matching', 'SPR-42', 2)],
        });
        assert.equal(buildWorkflowCatalog([matching]).workflows.length, 1);

        const badPattern = discoverPackage(fixture, 'constraints-bad-pattern', {
            name: '@sprout/workflows-constraints-bad-pattern',
            contracts: [input, constrainedOutput],
            workflows: [workflow('constraints-bad-pattern', 'invalid', 2)],
        });
        assert.match(
            requireBuildError(
                () => buildWorkflowCatalog([badPattern]),
                'workflow_contract_incompatible',
            ).message,
            /constrained consumer schema|incompatible/u,
        );

        const badMinimum = discoverPackage(fixture, 'constraints-bad-minimum', {
            name: '@sprout/workflows-constraints-bad-minimum',
            contracts: [input, constrainedOutput],
            workflows: [workflow('constraints-bad-minimum', 'SPR-42', 0)],
        });
        assert.match(
            requireBuildError(
                () => buildWorkflowCatalog([badMinimum]),
                'workflow_contract_incompatible',
            ).message,
            /constrained consumer schema|incompatible/u,
        );

        const closedAllOf: ContractSpec = {
            id: 'sprout://contracts/static-soundness-output',
            schema: {
                allOf: [
                    {
                        type: 'object',
                        properties: {a: {type: 'string'}},
                        required: ['a'],
                        additionalProperties: false,
                    },
                    {
                        type: 'object',
                        properties: {b: {type: 'string'}},
                        required: ['b'],
                        additionalProperties: false,
                    },
                ],
            },
        };
        const allOfPackage = discoverPackage(fixture, 'closed-all-of', {
            name: '@sprout/workflows-closed-all-of',
            contracts: [input, closedAllOf],
            workflows: [`
dslVersion: 3
name: closed-all-of
inputSchema: sprout://contracts/static-soundness-input
outputSchema: sprout://contracts/static-soundness-output
steps:
    result:
      value:
        a: left
        b: right
returns: \${steps.result.output}
`],
        });
        requireBuildError(
            () => buildWorkflowCatalog([allOfPackage]),
            'workflow_contract_incompatible',
        );

        const identicalBranch = {
            type: 'object',
            properties: {value: {const: 'ok'}},
            required: ['value'],
            additionalProperties: false,
        } as const;
        const ambiguousOneOf = discoverPackage(fixture, 'ambiguous-one-of', {
            name: '@sprout/workflows-ambiguous-one-of',
            contracts: [
                input,
                {
                    id: 'sprout://contracts/static-soundness-output',
                    schema: {
                        oneOf: [identicalBranch, identicalBranch],
                    },
                },
            ],
            workflows: [`
dslVersion: 3
name: ambiguous-one-of
inputSchema: sprout://contracts/static-soundness-input
outputSchema: sprout://contracts/static-soundness-output
steps:
    result:
      value:
        value: ok
returns: \${steps.result.output}
`],
        });
        assert.match(
            requireBuildError(
                () => buildWorkflowCatalog([ambiguousOneOf]),
                'workflow_contract_incompatible',
            ).message,
            /accepted by 2 consumer oneOf variants/u,
        );
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder validates every Draft 2020-12 contract and external-ref dependencies', () => {
    const invalidFixture = createFixture();
    try {
        const invalid = discoverPackage(invalidFixture, 'invalid-schema', {
            name: '@sprout/workflows-invalid-schema',
            contracts: [{
                id: 'sprout://contracts/invalid-schema',
                schema: {
                    $schema: 'https://json-schema.org/draft/2020-12/schema',
                    type: 'object',
                    required: 'value',
                },
            }],
        });
        const error = requireBuildError(
            () => buildWorkflowCatalog([invalid]),
            'invalid_contract_schema',
        );
        assert.match(error.message, /required.*unique array of strings/u);

        const wrongDialect = discoverPackage(invalidFixture, 'wrong-dialect', {
            name: '@sprout/workflows-wrong-dialect',
            contracts: [{
                id: 'sprout://contracts/wrong-dialect',
                schema: {
                    $schema: 'http://json-schema.org/draft-07/schema#',
                    type: 'object',
                    properties: {},
                    required: [],
                    additionalProperties: false,
                },
            }],
        });
        const dialectError = requireBuildError(
            () => buildWorkflowCatalog([wrongDialect]),
            'invalid_contract_schema',
        );
        assert.match(
            dialectError.message,
            /when present, must be "https:\/\/json-schema\.org\/draft\/2020-12\/schema"/u,
        );

        const nestedDialect = discoverPackage(invalidFixture, 'nested-dialect', {
            name: '@sprout/workflows-nested-dialect',
            contracts: [{
                id: 'sprout://contracts/nested-dialect',
                schema: {
                    type: 'object',
                    properties: {
                        payload: {
                            $schema: 'http://json-schema.org/draft-07/schema#',
                            type: 'object',
                            properties: {},
                            required: [],
                            additionalProperties: false,
                        },
                    },
                    required: ['payload'],
                    additionalProperties: false,
                },
            }],
        });
        const nestedDialectError = requireBuildError(
            () => buildWorkflowCatalog([nestedDialect]),
            'invalid_contract_schema',
        );
        assert.match(
            nestedDialectError.message,
            /nested schema dialect declarations are not supported/u,
        );
    } finally {
        invalidFixture.cleanup();
    }

    const ajvFixture = createFixture();
    try {
        const unknownFormat = discoverPackage(ajvFixture, 'unknown-format', {
            name: '@sprout/workflows-unknown-format',
            contracts: [{
                id: 'sprout://contracts/unknown-format',
                schema: {
                    type: 'string',
                    format: 'definitely-unknown',
                },
            }],
        });
        const formatError = requireBuildError(
            () => buildWorkflowCatalog([unknownFormat]),
            'invalid_contract_schema',
        );
        assert.match(formatError.message, /definitely-unknown|unknown format/u);

        const impossibleContains = discoverPackage(ajvFixture, 'impossible-contains', {
            name: '@sprout/workflows-impossible-contains',
            contracts: [{
                id: 'sprout://contracts/impossible-contains',
                schema: {
                    type: 'array',
                    contains: {type: 'string'},
                    minContains: 3,
                    maxContains: 1,
                },
            }],
        });
        const containsError = requireBuildError(
            () => buildWorkflowCatalog([impossibleContains]),
            'invalid_contract_schema',
        );
        assert.match(containsError.message, /minContains|maxContains/u);

        const strictSchemaCases = [
            {
                slug: 'then-without-if',
                schema: {
                    type: 'string',
                    then: {type: 'number'},
                },
                expected: /then|if/u,
            },
            {
                slug: 'if-without-branch',
                schema: {
                    type: 'string',
                    if: {const: 'value'},
                },
                expected: /if|then|else/u,
            },
            {
                slug: 'limit-without-contains',
                schema: {
                    type: 'array',
                    minContains: 1,
                },
                expected: /minContains|contains/u,
            },
            {
                slug: 'ignored-contains',
                schema: {
                    type: 'array',
                    contains: {type: 'string'},
                    minContains: 0,
                },
                expected: /minContains|maxContains|contains/u,
            },
            {
                slug: 'invalid-pattern-property',
                schema: {
                    type: 'object',
                    patternProperties: {
                        '[': {type: 'string'},
                    },
                },
                expected: /patternProperties|regular expression/u,
            },
            {
                slug: 'matching-pattern-property',
                schema: {
                    type: 'object',
                    properties: {
                        foo: {type: 'string'},
                    },
                    patternProperties: {
                        '^f': {type: 'string'},
                    },
                },
                expected: /patternProperties|matches pattern/u,
            },
        ] as const;
        for (const strictCase of strictSchemaCases) {
            const discovered = discoverPackage(ajvFixture, strictCase.slug, {
                name: `@sprout/workflows-${strictCase.slug}`,
                contracts: [{
                    id: `sprout://contracts/${strictCase.slug}`,
                    schema: strictCase.schema,
                }],
            });
            const strictError = requireBuildError(
                () => buildWorkflowCatalog([discovered]),
                'invalid_contract_schema',
            );
            assert.match(strictError.message, strictCase.expected);
        }
    } finally {
        ajvFixture.cleanup();
    }

    const dependencyFixture = createFixture();
    try {
        const core = discoverPackage(dependencyFixture, 'ref-core', {
            name: '@sprout/workflows-ref-core',
            contracts: [objectContract(
                'sprout://contracts/ref-target',
                {value: {type: 'string'}},
                ['value'],
            )],
        });
        const refContract: ContractSpec = {
            id: 'sprout://contracts/ref-consumer',
            schema: {
                type: 'object',
                properties: {
                    payload: {$ref: 'sprout://contracts/ref-target'},
                },
                required: ['payload'],
                additionalProperties: false,
            },
        };
        const undeclared = discoverPackage(dependencyFixture, 'ref-undeclared', {
            name: '@sprout/workflows-ref-undeclared',
            contracts: [refContract],
        });
        const error = requireBuildError(
            () => buildWorkflowCatalog([core, undeclared]),
            'invalid_contract_schema',
        );
        assert.match(error.message, /undeclared dependency/u);

        const declared = discoverPackage(dependencyFixture, 'ref-declared', {
            name: '@sprout/workflows-ref-declared',
            dependencies: ['@sprout/workflows-ref-core'],
            contracts: [refContract],
        });
        assert.deepEqual(
            buildWorkflowCatalog([core, declared]).contracts.map(({contractId}) => contractId),
            ['sprout://contracts/ref-consumer', 'sprout://contracts/ref-target'],
        );
    } finally {
        dependencyFixture.cleanup();
    }
});

void test('catalog builder resolves local fragment chains from an external contract root', () => {
    const fixture = createFixture();
    try {
        const aliases = discoverPackage(fixture, 'fragment-aliases', {
            name: '@sprout/workflows-fragment-aliases',
            contracts: [{
                id: 'sprout://contracts/fragment-aliases',
                schema: {
                    $defs: {
                        value: {
                            type: 'string',
                            default: 'safe',
                        },
                        alias: {
                            $ref: '#/$defs/value',
                        },
                    },
                    $ref: '#/$defs/alias',
                },
            }],
        });
        const consumerContract = 'sprout://contracts/fragment-consumer';
        const consumer = discoverPackage(fixture, 'fragment-consumer', {
            name: '@sprout/workflows-fragment-consumer',
            dependencies: ['@sprout/workflows-fragment-aliases'],
            contracts: [objectContract(consumerContract, {
                mode: {
                    $ref: 'sprout://contracts/fragment-aliases#/$defs/alias',
                },
            })],
            workflows: [`
dslVersion: 3
name: fragment-consumer
inputSchema: ${consumerContract}
outputSchema: ${consumerContract}
steps:
    copy:
      value: \${inputs}
returns: \${steps.copy.output}
`],
        });

        assert.deepEqual(
            buildWorkflowCatalog([aliases, consumer]).workflows.map(({name}) => name),
            ['fragment-consumer'],
        );
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder derives exact Zod JavaScript environment digests and rejects YAML-only backing', () => {
    const fixture = createFixture();
    const inputContractId = 'sprout://contracts/zod-environment-input';
    const outputContractId = 'sprout://contracts/zod-environment-output';
    const stepContractId = 'sprout://contracts/zod-environment-step';
    const inputSchema = z.object({value: z.string()}).strict();
    const outputSchema = z.object({value: z.string()}).strict();
    const stepSchema = z.object({value: z.string()}).strict();
    try {
        const discovered = discoverPackage(fixture, 'zod-environment', {
            name: '@sprout/workflows-zod-environment',
            contracts: [
                objectContract(inputContractId, {value: {type: 'string'}}, ['value']),
                objectContract(outputContractId, {value: {type: 'string'}}, ['value']),
                objectContract(stepContractId, {value: {type: 'string'}}, ['value']),
            ],
            workflows: [`
dslVersion: 3
name: zod-environment
inputSchema: ${inputContractId}
outputSchema: ${outputContractId}
steps:
    produce:
      when: \${inputs.value != ""}
      value: \${inputs}
      outputSchema: ${stepContractId}
    observe:
      value: \${steps["produce"].output != null}
returns: \${inputs}
`],
        });
        const exactRegistry = registerDiscoveredZodContracts(discovered, new Map([
            [inputContractId, inputSchema],
            [outputContractId, outputSchema],
            [stepContractId, stepSchema],
        ]));
        const exactCatalog = buildWorkflowCatalog([discovered], {
            zodContracts: exactRegistry,
        });
        const exactGraph = exactCatalog.workflows[0]?.graph;
        assert.ok(exactGraph);
        assert.equal(exactGraph.expressionPrograms.length, 3);
        const environmentDigests = new Set(
            exactGraph.expressionPrograms.map(({zodEnvironmentDigest}) =>
                zodEnvironmentDigest
            ),
        );
        assert.equal(environmentDigests.size, 1);
        assert.notEqual(
            [...environmentDigests][0],
            stableSha256({
                inputSchema: inputContractId,
                outputSchema: outputContractId,
            }),
        );

        const refinedRegistry = registerDiscoveredZodContracts(discovered, new Map([
            [inputContractId, inputSchema],
            [outputContractId, outputSchema],
            [stepContractId, z.object({
                value: z.string().refine((value) => value.length > 0),
            }).strict()],
        ]));
        const refinedGraph = buildWorkflowCatalog([discovered], {
            zodContracts: refinedRegistry,
        }).workflows[0]?.graph;
        assert.ok(refinedGraph);
        assert.equal(refinedGraph.definitionDigest, exactGraph.definitionDigest);
        assert.notEqual(
            refinedGraph.expressionPrograms[0]?.zodEnvironmentDigest,
            exactGraph.expressionPrograms[0]?.zodEnvironmentDigest,
        );
        assert.notEqual(refinedGraph.graphDigest, exactGraph.graphDigest);

        const yamlOnlyError = requireBuildError(
            () => buildWorkflowCatalog([discovered], {
                zodContracts: new ZodContractRegistry(),
            }),
            'workflow_compilation_failed',
        );
        assert.match(yamlOnlyError.message, /exact live Zod backing/u);
        assert.match(yamlOnlyError.message, /zod-environment-input/u);
        assert.match(yamlOnlyError.message, /file JSON Schema/u);
    } finally {
        fixture.cleanup();
    }
});

function registerDiscoveredZodContracts(
    discovered: DiscoveredWorkflowPackage,
    schemas: ReadonlyMap<string, ZodType>,
): ZodContractRegistry {
    const registry = new ZodContractRegistry();
    for (const contract of discovered.contracts) {
        const schema = schemas.get(contract.contractId);
        if (schema === undefined) continue;
        registry.register({
            contractId: contract.contractId,
            schemaDigest: stableSha256(contract.schema),
        }, schema);
    }
    return registry;
}

function objectContract(
    id: string,
    properties: Readonly<Record<string, unknown>>,
    required: readonly string[] = [],
    additionalProperties: boolean = false,
): ContractSpec {
    return {
        id,
        schema: objectContractSchema(properties, required, additionalProperties),
    };
}

function objectContractSchema(
    properties: Readonly<Record<string, unknown>>,
    required: readonly string[] = [],
    additionalProperties: boolean = false,
): Readonly<Record<string, unknown>> {
    return {
        type: 'object',
        properties,
        required,
        additionalProperties,
    };
}

function compatibilityChildYaml(
    name: string,
    inputSchema: string,
    outputSchema: string,
): string {
    return `
dslVersion: 3
name: ${name}
inputSchema: ${inputSchema}
outputSchema: ${outputSchema}
steps:
    result:
      value: {}
returns: {}
`;
}

function partialOutcomeWorkflowYaml(
    name: string,
    completedItemIdsPath = '$.checked[*].id',
): string {
    return `
dslVersion: 3
name: ${name}
inputSchema: sprout://contracts/partial-input
outputSchema: sprout://contracts/partial-output
runtimePolicy:
  exhaustion: partial_if_supported
partialOutcome:
  discriminatorPath: $.outcome
  literal: partial
  completedItemIdsPath: ${completedItemIdsPath}
  missingItemIdsPath: $.missingIds
steps:
    result:
      tool: test_partial_result
returns: \${steps.result.output}
`;
}

void test('catalog builder strips runtime refinements from a single-callee loop transfer', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'loop-callee-refinements', {
            name: '@test/loop-callee-refinements',
            contracts: [
                ...LIST_BRANCHES_CONTRACTS,
                objectContract('sprout://contracts/loop-refinement-input', {
                    repository: {type: 'string', description: 'One repository.'},
                    repositories: {
                        type: 'array',
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            required: ['repository'],
                            properties: {
                                repository: {
                                    type: 'string',
                                    description: 'One repository.',
                                },
                            },
                        },
                        description: 'Repositories inspected one by one.',
                    },
                }, ['repository', 'repositories']),
                objectContract('sprout://contracts/static-map-output', {}, [], true),
            ],
            workflows: ["\ndslVersion: 3\nname: loop-callee-refinements\ninputSchema: sprout://contracts/loop-refinement-input\noutputSchema: sprout://contracts/static-map-output\nsteps:\n  plain:\n    tool: list_branches\n    with:\n      repository: ${inputs.repository}\n  each:\n    forEach:\n      items: ${inputs.repositories}\n      key: ${item.repository}\n      maxItems: 10\n      tool: list_branches\n      with:\n        repository: ${item.repository}\n  refine:\n    repeat:\n      initial: {branches: []}\n      until: ${(iteration >= 1)}\n      maxIterations: 2\n      tool: list_branches\n      with:\n        repository: ${inputs.repository}\nreturns: {}\n"],
        });
        const catalog = buildWorkflowCatalog([pkg], testToolCompilationOptions([pkg]));
        const child = catalog.workflows.find(({name}) =>
            name === 'loop-callee-refinements/inline/each-foreach'
        );
        assert.ok(child);
        assert.equal(child.loopCalleeKind, 'tool');
        assert.equal(child.graph.inputSchema, 'sprout://contracts/list-branches-input');
        const root = catalog.workflows.find(({name}) => name === 'loop-callee-refinements');
        assert.ok(root);
        assert.equal(root.loopCalleeKind, null);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder still rejects a structurally wrong single-Tool loop transfer', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'loop-callee-refinements-bad', {
            name: '@test/loop-callee-refinements-bad',
            contracts: [
                ...LIST_BRANCHES_CONTRACTS,
                objectContract('sprout://contracts/loop-refinement-input', {
                    counts: {
                        type: 'array',
                        items: {type: 'integer', description: 'One count.'},
                        description: 'Counts looped over.',
                    },
                }, ['counts']),
                objectContract('sprout://contracts/static-map-output', {}, [], true),
            ],
            workflows: [`
dslVersion: 3
name: loop-callee-refinements-bad
inputSchema: sprout://contracts/loop-refinement-input
outputSchema: sprout://contracts/static-map-output
steps:
  each:
    forEach:
      items: \${inputs.counts}
      key: \${item}
      maxItems: 10
      tool: list_branches
      with:
        repository: \${item}
returns: {}
`],
        });
        const error = requireBuildError(
            () => buildWorkflowCatalog([pkg], testToolCompilationOptions([pkg])),
            'workflow_contract_incompatible',
        );
        assert.match(error.message, /repository/u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder resolves an engine contract $ref from a package inline schema', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'engine-ref-inline', {
            name: '@sprout/workflows-engine-ref-inline',
            contracts: [INPUT_CONTRACT],
            workflows: [`
dslVersion: 3
name: engine-ref-inline
inputSchema: ${INPUT_CONTRACT}
outputSchema:
  type: object
  additionalProperties: false
  required: [report]
  properties:
    report:
      $ref: sprout://contracts/mutation-report
steps:
    create:
      tool: storage_create
      with:
        name: engine-ref-inline
        description: Engine contract ref fixture
        type: docker
returns:
  report: \${steps.create.report}
`],
        });
        const built = buildWorkflowCatalog([pkg]);
        const workflow = built.workflows.find(({name}) => name === 'engine-ref-inline');
        assert.ok(workflow);
        assert.ok(workflow.engineContracts.some(({contractId}) =>
            contractId === MUTATION_REPORT_CONTRACT_ID
        ));
        assert.match(workflow.graph.outputSchema, /^sprout:\/\/inline-contracts\//u);
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder types an engine contract $ref exactly', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'engine-ref-inline-bad', {
            name: '@sprout/workflows-engine-ref-inline-bad',
            contracts: [INPUT_CONTRACT],
            workflows: [`
dslVersion: 3
name: engine-ref-inline-bad
inputSchema: ${INPUT_CONTRACT}
outputSchema:
  type: object
  additionalProperties: false
  required: [report]
  properties:
    report:
      $ref: sprout://contracts/mutation-report
steps:
    create:
      tool: storage_create
      with:
        name: engine-ref-inline-bad
        description: Engine contract ref fixture
        type: docker
returns:
  report: \${steps.create.report.status}
`],
        });
        requireBuildError(
            () => buildWorkflowCatalog([pkg]),
            'workflow_contract_incompatible',
        );
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder resolves Tool schema references in inline schemas', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'tool-schema-ref', {
            name: '@test/tool-schema-ref',
            contracts: [
                ...LIST_BRANCHES_CONTRACTS,
                objectContract('sprout://contracts/tool-schema-ref-output', {
                    branchNames: {type: 'string', description: 'Joined branch names.'},
                    knownBranches: {type: 'integer', description: 'Branches handed in.'},
                }, ['branchNames', 'knownBranches']),
            ],
            workflows: ["\ndslVersion: 3\nname: tool-schema-ref\ninputSchema:\n  type: object\n  additionalProperties: false\n  required: [repository, branches]\n  properties:\n    repository:\n      $ref: sprout://tools/list_branches/input#/properties/repository\n    branches:\n      $ref: sprout://tools/list_branches/output#/properties/branches\noutputSchema: sprout://contracts/tool-schema-ref-output\nsteps:\n  project:\n    workflow:\n      inputSchema: sprout://contracts/list-branches-input\n      outputSchema:\n        $ref: sprout://tools/list_branches/output\n      steps:\n        observe:\n          tool: list_branches\n          with: ${inputs}\n      returns: ${steps.observe.output}\n    with:\n      repository: ${inputs.repository}\nreturns:\n  branchNames: ${steps.project.output.branches.map((entry) => (entry.name)).join(\",\")}\n  knownBranches: ${size(inputs.branches)}\n"],
        });
        const catalog = buildWorkflowCatalog([pkg], testToolCompilationOptions([pkg]));
        const child = catalog.workflows.find(({name}) =>
            name === 'tool-schema-ref/inline/project'
        );
        assert.ok(child);
        const childOutput = catalog.contracts.find(({contractId}) =>
            contractId === child.graph.outputSchema
        );
        assert.ok(childOutput);
        assert.equal(childOutput.schema.$ref, 'sprout://contracts/list-branches-output');
        const root = catalog.workflows.find(({name}) => name === 'tool-schema-ref');
        assert.ok(root);
        const rootInput = catalog.contracts.find(({contractId}) =>
            contractId === root.graph.inputSchema
        );
        assert.ok(rootInput);
        const properties = rootInput.schema.properties as Record<string, unknown>;
        assert.deepEqual(properties.branches, {
            type: 'array',
            maxItems: 64,
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['name'],
                properties: {
                    name: {type: 'string', minLength: 1, description: 'Branch name.'},
                },
            },
            description: 'Branches the repository exposes.',
        });
    } finally {
        fixture.cleanup();
    }
});

void test('catalog builder rejects a Tool schema reference to an unavailable Tool', () => {
    const fixture = createFixture();
    try {
        const pkg = discoverPackage(fixture, 'tool-schema-ref-unknown', {
            name: '@test/tool-schema-ref-unknown',
            contracts: [OUTPUT_CONTRACT],
            workflows: [`
dslVersion: 3
name: tool-schema-ref-unknown
inputSchema:
  type: object
  additionalProperties: false
  required: [branches]
  properties:
    branches:
      $ref: sprout://tools/no_such_tool/output
outputSchema: ${OUTPUT_CONTRACT}
steps:
  result:
    value: {}
returns: {}
`],
        });
        const error = requireBuildError(
            () => buildWorkflowCatalog([pkg], testToolCompilationOptions([pkg])),
            'workflow_compilation_failed',
        );
        assert.match(error.message, /requires an available workflow Tool/u);
    } finally {
        fixture.cleanup();
    }
});

void test('workflow discovery rejects an unsupported Tool schema reference pointer', () => {
    const fixture = createFixture();
    try {
        assert.throws(() => discoverPackage(fixture, 'tool-schema-ref-pointer', {
            name: '@test/tool-schema-ref-pointer',
            contracts: [OUTPUT_CONTRACT],
            workflows: [`
dslVersion: 3
name: tool-schema-ref-pointer
inputSchema:
  type: object
  additionalProperties: false
  required: [branches]
  properties:
    branches:
      $ref: sprout://tools/list_branches/output#/$defs/branch
outputSchema: ${OUTPUT_CONTRACT}
steps:
  result:
    value: {}
returns: {}
`],
        }), /may only address parts through/u);
    } finally {
        fixture.cleanup();
    }
});

void test('workflow discovery rejects a Tool schema reference without a slot', () => {
    const fixture = createFixture();
    try {
        assert.throws(() => discoverPackage(fixture, 'tool-schema-ref-slot', {
            name: '@test/tool-schema-ref-slot',
            contracts: [OUTPUT_CONTRACT],
            workflows: [`
dslVersion: 3
name: tool-schema-ref-slot
inputSchema:
  type: object
  additionalProperties: false
  required: [branches]
  properties:
    branches:
      $ref: sprout://tools/list_branches
outputSchema: ${OUTPUT_CONTRACT}
steps:
  result:
    value: {}
returns: {}
`],
        }), /sprout:\/\/tools\/<tool_id>\/input/u);
    } finally {
        fixture.cleanup();
    }
});
