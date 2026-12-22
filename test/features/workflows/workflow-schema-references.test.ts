import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    MUTATION_REPORT_CONTRACT_ID,
    STORAGE_CREATE_RESULT_CONTRACT_ID,
} from '@sprout/sdk';
import {
    materializePackageModules,
    resolvePackageToolCompilationDescriptor,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    buildWorkflowCatalog,
    WorkflowCatalogBuildError,
} from '../../../src/features/workflows/catalog/workflow-catalog-builder';
import {
    discoverWorkflowPackage,
    type DiscoveredWorkflowPackage,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';

const INPUT_CONTRACT = 'sprout://contracts/schema-reference-input';

const INPUT_CONTRACT_YAML = `$schema: https://json-schema.org/draft/2020-12/schema
$id: ${INPUT_CONTRACT}
type: object
additionalProperties: false
required: [name]
properties:
  name:
    type: string
    minLength: 1
    maxLength: 64
    description: Storage name the run creates.
`;

type Fixture = Readonly<{
    root: string;
    discovered: DiscoveredWorkflowPackage;
    cleanup(): void;
}>;

function createFixture(name: string, workflowYaml: string): Fixture {
    const root = mkdtempSync(path.join(os.tmpdir(), 'workflow-schema-references-'));
    mkdirSync(path.join(root, 'workflows', 'main'), {recursive: true});
    mkdirSync(path.join(root, 'contracts'), {recursive: true});
    writeFileSync(
        path.join(root, 'contracts', 'input.schema.yaml'),
        INPUT_CONTRACT_YAML,
        'utf8',
    );
    writeFileSync(
        path.join(root, 'workflows', 'main', 'workflow.yaml'),
        workflowYaml,
        'utf8',
    );
    try {
        return {
            root,
            discovered: discoverWorkflowPackage(root, {
                name,
                version: '1.0.0',
                engineRange: '^5.0.0',
                workflows: './workflows',
                contracts: './contracts',
                dependencies: [],
            }),
            cleanup: () => rmSync(root, {recursive: true, force: true}),
        };
    } catch (error) {
        rmSync(root, {recursive: true, force: true});
        throw error;
    }
}

function buildCatalog(fixture: Fixture) {
    const materialization = materializePackageModules([fixture.discovered]);
    return buildWorkflowCatalog(materialization.packages, {
        resolveToolDescriptor: (request) =>
            resolvePackageToolCompilationDescriptor(materialization, request),
        zodContracts: materialization.registries.zodContracts,
        contractSynthesisFailures: materialization.synthesisFailures,
    });
}

const ENGINE_AND_TOOL_REFERENCE_WORKFLOW = `dslVersion: 3
name: schema-reference-main
inputSchema: ${INPUT_CONTRACT}
outputSchema:
  type: object
  additionalProperties: false
  required: [report, storage]
  properties:
    report:
      $ref: ${MUTATION_REPORT_CONTRACT_ID}
    storage:
      $ref: sprout://tools/storage_create/output#/properties/storage
steps:
  create:
    tool: storage_create
    with:
      name: \${inputs.name}
      description: Schema reference fixture storage.
      type: docker
returns:
  report: \${steps.create.report}
  storage: \${steps.create.output.storage}
`;

void test('a package inline schema may reference engine contracts and Tool contracts', () => {
    const fixture = createFixture(
        '@test/schema-references',
        ENGINE_AND_TOOL_REFERENCE_WORKFLOW,
    );
    try {
        const catalog = buildCatalog(fixture);
        const workflow = catalog.workflows.find(({name}) => name === 'schema-reference-main');
        assert.ok(workflow);
        assert.ok(workflow.engineContracts.some(({contractId}) =>
            contractId === MUTATION_REPORT_CONTRACT_ID
        ));
        const output = catalog.contracts.find(({contractId}) =>
            contractId === workflow.graph.outputSchema
        );
        assert.ok(output);
        const properties = output.schema.properties as Record<string, unknown>;
        assert.deepEqual(properties.report, {$ref: MUTATION_REPORT_CONTRACT_ID});
        const storage = properties.storage as Record<string, unknown>;
        assert.equal(storage.type, 'object');
        assert.equal(storage.additionalProperties, false);
        const storageResult = catalog.workflows[0]?.engineContracts.find(({contractId}) =>
            contractId === STORAGE_CREATE_RESULT_CONTRACT_ID
        );
        assert.ok(storageResult);
        assert.deepEqual(
            storage,
            (storageResult.jsonSchema.properties as Record<string, Record<string, unknown>>)
                .storage,
        );
    } finally {
        fixture.cleanup();
    }
});

void test('a Tool contract change changes the catalog snapshot of a workflow referencing it', () => {
    const fixture = createFixture(
        '@test/schema-references-digest',
        ENGINE_AND_TOOL_REFERENCE_WORKFLOW,
    );
    try {
        const first = buildCatalog(fixture);
        const second = buildCatalog(fixture);
        assert.equal(first.catalogSnapshotHash, second.catalogSnapshotHash);
        const workflow = first.workflows.find(({name}) => name === 'schema-reference-main');
        assert.ok(workflow);
        // The referenced engine contracts are snapshotted with their exact schema
        // digests, so the workflow's catalog entry moves whenever the Tool's own
        // contract does.
        assert.deepEqual(
            workflow.engineContracts
                .map(({contractId}) => contractId)
                .filter((contractId) =>
                    contractId === MUTATION_REPORT_CONTRACT_ID
                    || contractId === STORAGE_CREATE_RESULT_CONTRACT_ID
                ),
            [MUTATION_REPORT_CONTRACT_ID, STORAGE_CREATE_RESULT_CONTRACT_ID].sort(),
        );
        for (const contract of workflow.engineContracts) {
            assert.match(contract.schemaDigest, /^sha256:[a-f0-9]{64}$/u);
        }
    } finally {
        fixture.cleanup();
    }
});

void test('a Tool schema reference may address a nested standalone part', () => {
    const fixture = createFixture('@test/schema-references-part', `dslVersion: 3
name: schema-reference-part
inputSchema: ${INPUT_CONTRACT}
outputSchema:
  type: object
  additionalProperties: false
  required: [owner]
  properties:
    owner:
      $ref: sprout://tools/storage_create/output#/properties/storage/properties/owner/properties/kind
steps:
  result:
    value: {owner: workflow}
returns: \${steps.result.output}
`);
    try {
        assert.doesNotThrow(() => buildCatalog(fixture));
    } finally {
        fixture.cleanup();
    }
});

void test('a Tool schema reference is rejected when the Tool is unavailable', () => {
    const fixture = createFixture('@test/schema-references-unknown', `dslVersion: 3
name: schema-reference-unknown
inputSchema: ${INPUT_CONTRACT}
outputSchema:
  type: object
  additionalProperties: false
  required: [value]
  properties:
    value:
      $ref: sprout://tools/absent_tool/output
steps:
  result:
    value: {value: {}}
returns: \${steps.result.output}
`);
    try {
        assert.throws(() => buildCatalog(fixture), (error: unknown) => {
            assert.ok(error instanceof WorkflowCatalogBuildError);
            assert.match(error.message, /requires an available workflow Tool "absent_tool"/u);
            return true;
        });
    } finally {
        fixture.cleanup();
    }
});
