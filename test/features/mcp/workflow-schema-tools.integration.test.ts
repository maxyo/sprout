import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {UserEntity} from '../../../src/features/identity/users/user.entity';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {WorkflowToolGroup} from '../../../src/features/mcp/tools/groups/workflow-tools.group';
import {
    type ActiveWorkflowDefinition,
    type WorkflowCatalogRegistryService,
} from '../../../src/features/workflows/catalog/workflow-catalog-registry.service';
import {compileWorkflowDsl} from '../../../src/features/workflows/engine/compiler';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {createWorkflowScriptTypeEnvironmentDescriptor} from
    '../../../src/features/workflows/engine/workflow-script-type-environment';
import type {
    WorkflowEngineLaunchService,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import type {
    WorkflowQuestionSetService,
} from '../../../src/features/workflows/engine/state/workflow-question-set.service';

const WORKFLOW_NAME = 'schema-contract-example';
const SNAPSHOT_HASH = `sha256:${'a'.repeat(64)}`;
const YAML_DIGEST = `sha256:${'b'.repeat(64)}`;
const INPUT_CONTRACT = 'sprout://contracts/schema-tools-input';
const OUTPUT_CONTRACT = 'sprout://contracts/schema-tools-output';

void test('workflow tools expose complete schemas from the active package catalog', async () => {
    const workflow = activeWorkflowFixture();
    const catalog = {
        async listActiveWorkflows() {
            return [workflow];
        },
        async getActiveWorkflow(name: string) {
            return name === WORKFLOW_NAME ? workflow : null;
        },
    } as unknown as WorkflowCatalogRegistryService;
    const launcher = {
        async checkWorkflowAccess() {
            return {status: 'allowed'};
        },
        async checkAvailability() {
            return {
                canRun: true,
                reasonCode: null,
                modelDecisions: [],
                connectionBindings: [],
            };
        },
    } as unknown as WorkflowEngineLaunchService;
    const group = new WorkflowToolGroup(
        {
            async getOrCreateCanonical(userId: string) {
                return {userId: userId, teamId: ''} as UserEntity;
            },
        } as unknown as UserService,
        catalog,
        launcher,
        {} as unknown as WorkflowQuestionSetService,
    );
    const context: McpToolContext = {
        agentName: 'assistant',
        userId: 'schema-test-user',
        parentRunId: 1,
    };

    const catalogResponse = record(await group.listWorkflows({}, context));
    const catalogWorkflows = array(catalogResponse.workflows).map(record);
    assert.deepEqual(catalogWorkflows.map((item) => item.name), [WORKFLOW_NAME]);
    assert.deepEqual(catalogWorkflows[0], {
        ref: {type: 'catalog', name: WORKFLOW_NAME},
        id: workflow.id,
        name: WORKFLOW_NAME,
        description: 'Exposes complete schemas for a catalog workflow fixture.',
        goal: 'Provide a stable workflow metadata fixture for MCP schema tests.',
        packageName: '@sprout/workflows-schema-test',
        packageVersion: '1.0.0',
        catalogSnapshotHash: SNAPSHOT_HASH,
        yamlDigest: YAML_DIGEST,
        graphDigest: workflow.compiledGraph.graphDigest,
        inputSchemaDigest: stableSha256(workflow.inputSchema),
        outputSchemaDigest: stableSha256(workflow.outputSchema),
        inputSummary: {
            type: 'reference',
            fieldCount: 0,
            fields: [],
            fieldsTruncated: false,
        },
        outputSummary: {
            type: 'reference',
            fieldCount: 0,
            fields: [],
            fieldsTruncated: false,
        },
        canRun: true,
        integrations: {},
    });
    assert.equal('public' in catalogWorkflows[0], false);
    assert.equal('internal' in catalogWorkflows[0], false);
    assert.equal('visibility' in catalogWorkflows[0], false);

    const response = record(await group.getWorkflowInfo({
        ref: {type: 'catalog', name: WORKFLOW_NAME},
        include: ['assistantGuide', 'inputSchema', 'outputSchema'],
    }, context));
    assert.equal(response.success, true);
    const workflowInfo = record(response.workflow);
    assert.equal(workflowInfo.name, WORKFLOW_NAME);
    assert.equal(workflowInfo.description, 'Exposes complete schemas for a catalog workflow fixture.');
    assert.equal(workflowInfo.goal, 'Provide a stable workflow metadata fixture for MCP schema tests.');
    assert.deepEqual(workflowInfo.assistantGuide, {
        summary: 'Inspect the schema fixture workflow.',
        useWhen: ['A test needs to inspect a workflow schema.'],
        doNotUseWhen: ['A workflow must perform a real integration action.'],
        sideEffects: ['Does not perform external side effects.'],
        launchConditions: ['The fixture is available in the active catalog.'],
    });
    assert.equal(workflowInfo.packageName, '@sprout/workflows-schema-test');
    assert.equal(workflowInfo.packageVersion, '1.0.0');
    assert.equal(workflowInfo.sourcePath, 'workflows/schema-contract-example/workflow.yaml');
    assert.equal(workflowInfo.catalogSnapshotHash, SNAPSHOT_HASH);
    assert.equal(workflowInfo.yamlDigest, YAML_DIGEST);
    assert.equal(workflowInfo.graphDigest, workflow.compiledGraph.graphDigest);
    assert.equal(workflowInfo.canRun, true);
    assert.equal('public' in workflowInfo, false);
    assert.equal('internal' in workflowInfo, false);
    assert.equal('visibility' in workflowInfo, false);

    const inputSchema = record(workflowInfo.inputSchema);
    const outputSchema = record(workflowInfo.outputSchema);
    assert.deepEqual(inputSchema, workflow.inputSchema);
    assert.deepEqual(outputSchema, workflow.outputSchema);
    assert.match(string(inputSchema.$ref), /^#\/\$defs\//u);
    assert.match(string(outputSchema.$ref), /^#\/\$defs\//u);

    const inputRoot = resolveLocalSchema(inputSchema);
    assert.equal(inputRoot.type, 'object');
    assert.equal(inputRoot.additionalProperties, false);
    assert.deepEqual(inputRoot.required, ['repository', 'targetBranch']);
    const inputProperties = record(inputRoot.properties);
    assert.deepEqual(Object.keys(inputProperties), [
        'repository',
        'targetBranch',
        'instructions',
        'runChecks',
    ]);
    assert.equal(
        record(inputProperties.repository).pattern,
        '^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+$',
    );
    assert.equal(record(inputProperties.repository).minLength, 3);
    assert.equal(
        record(inputProperties.repository).description,
        'Git repository in owner/name form to inspect without modifying it.',
    );
    assert.equal(record(inputProperties.targetBranch).minLength, 1);
    assert.equal(record(inputProperties.runChecks).default, false);

    const outputRoot = resolveLocalSchema(outputSchema);
    assert.equal(outputRoot.type, 'object');
    assert.equal(outputRoot.additionalProperties, false);
    assert.deepEqual(outputRoot.required, ['status', 'findingsCount']);
    const outputProperties = record(outputRoot.properties);
    assert.deepEqual(record(outputProperties.status).enum, ['passed', 'failed']);
    assert.equal(record(outputProperties.findingsCount).minimum, 0);
    assert.equal(
        record(outputProperties.findingsCount).description,
        'Number of findings retained in the final workflow result.',
    );

    assert.equal('steps' in workflowInfo, false);
    assert.equal('limits' in workflowInfo, false);
    assert.equal('runtimePolicy' in workflowInfo, false);
});

function activeWorkflowFixture(): ActiveWorkflowDefinition {
    const compiledGraph = compileWorkflowDsl({
        dslVersion: 3,
        name: WORKFLOW_NAME,
        description: 'Exposes complete schemas for a catalog workflow fixture.',
        goal: 'Provide a stable workflow metadata fixture for MCP schema tests.',
        assistantGuide: {
            summary: 'Inspect the schema fixture workflow.',
            useWhen: ['A test needs to inspect a workflow schema.'],
            doNotUseWhen: ['A workflow must perform a real integration action.'],
            sideEffects: ['Does not perform external side effects.'],
            launchConditions: ['The fixture is available in the active catalog.'],
        },
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: {
            done: {
                value: {
                    status: 'passed',
                    findingsCount: 0,
                },
            },
        },
        returns: '${steps.done.output}',
    }, {
        resolveZodEnvironment: () => createWorkflowScriptTypeEnvironmentDescriptor({
            namedTypes: [],
            variables: [
                {name: 'context', type: 'unknown'},
                {name: 'inputs', type: 'unknown'},
                {name: 'steps', type: '{ done: { output: { status: string; findingsCount: number } } }'},
            ],
        }),
    });
    return {
        id: 'workflow-definition-id',
        catalogSnapshotId: 'catalog-snapshot-id',
        catalogSnapshotHash: SNAPSHOT_HASH,
        packageName: '@sprout/workflows-schema-test',
        packageVersion: '1.0.0',
        name: WORKFLOW_NAME,
        entrypoint: true,
        description: compiledGraph.description ?? null,
        goal: compiledGraph.goal ?? null,
        assistantGuide: compiledGraph.assistantGuide ?? null,
        sourcePath: 'workflows/schema-contract-example/workflow.yaml',
        yamlDigest: YAML_DIGEST,
        graphDigest: compiledGraph.graphDigest,
        inputSchema: schemaFixture(
            INPUT_CONTRACT,
            'input',
            {
                type: 'object',
                properties: {
                    repository: {
                        type: 'string',
                        pattern: '^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+$',
                        minLength: 3,
                        description: 'Git repository in owner/name form to inspect without modifying it.',
                    },
                    targetBranch: {
                        type: 'string',
                        minLength: 1,
                        description: 'Git target branch against which the workflow runs.',
                    },
                    instructions: {
                        type: 'string',
                        default: '',
                        description: 'Optional focus for the workflow execution.',
                    },
                    runChecks: {
                        type: 'boolean',
                        default: false,
                        description: 'Whether safe read-only verification checks may run.',
                    },
                },
                required: ['repository', 'targetBranch'],
                additionalProperties: false,
            },
        ),
        outputSchema: schemaFixture(
            OUTPUT_CONTRACT,
            'output',
            {
                type: 'object',
                properties: {
                    status: {
                        type: 'string',
                        enum: ['passed', 'failed'],
                        description: 'Terminal status of the workflow result.',
                    },
                    findingsCount: {
                        type: 'integer',
                        minimum: 0,
                        description: 'Number of findings retained in the final workflow result.',
                    },
                },
                required: ['status', 'findingsCount'],
                additionalProperties: false,
            },
        ),
        packageRuntimePolicy: {},
        packagePolicyDigest: stableSha256({}),
        builtAt: new Date('2026-07-28T00:00:00.000Z'),
        compiledGraph,
        engineContracts: [],
        agents: [],
        agentsDigest: stableSha256([]),
        agentBindings: [],
        agentBindingsDigest: stableSha256([]),
    };
}

function schemaFixture(
    contractId: string,
    definitionName: string,
    definition: Record<string, unknown>,
): Readonly<Record<string, unknown>> {
    return {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: contractId,
        $ref: `#/$defs/${definitionName}`,
        $defs: {[definitionName]: definition},
    };
}

function resolveLocalSchema(schema: Record<string, unknown>): Record<string, unknown> {
    const reference = string(schema.$ref);
    assert.match(reference, /^#\//u);
    let current: unknown = schema;
    for (const encodedSegment of reference.slice(2).split('/')) {
        current = record(current)[encodedSegment.replace(/~1/g, '/').replace(/~0/g, '~')];
    }
    return record(current);
}

function record(value: unknown): Record<string, unknown> {
    assert.equal(value !== null && typeof value === 'object' && !Array.isArray(value), true);
    return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
    assert.ok(Array.isArray(value));
    return value;
}

function string(value: unknown): string {
    assert.equal(typeof value, 'string');
    return value as string;
}
