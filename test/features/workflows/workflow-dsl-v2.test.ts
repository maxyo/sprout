import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    compileWorkflowDsl,
    WorkflowToolExecutionSchema,
    WorkflowCompilationError,
    type WorkflowResolvedToolDescriptor,
} from '../../../src/features/workflows/engine/compiler';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {buildWorkflowStepInput} from '../../../src/features/workflows/engine/data-transfer';
import {
    parseWorkflowDsl,
    WorkflowDslSchema,
} from '../../../src/features/workflows/engine/dsl';
import {createWorkflowScriptTypeEnvironmentDescriptor} from
    '../../../src/features/workflows/engine/workflow-script-type-environment';

const INPUT_SCHEMA = 'sprout://contracts/v2-input';
const READ_OUTPUT_SCHEMA = 'sprout://contracts/read-output';
const MUTATION_OUTPUT_SCHEMA = 'sprout://contracts/mutation-output';
const WORKFLOW_OUTPUT_SCHEMA = 'sprout://contracts/v2-output';

function contract(contractId: string) {
    const schemaDigest = stableSha256({contractId});
    return {
        contractId,
        schemaDigest,
        effectiveSchemaId: `${contractId}#sha256=${schemaDigest.slice(7)}`,
    };
}

function toolDescriptor(toolId: string): WorkflowResolvedToolDescriptor | undefined {
    if (toolId === 'fixture_read') {
        return {
            effect: 'read',
            idempotent: true,
            surfaces: ['agent', 'workflow'],
            descriptorDigest: stableSha256({toolId}),
            requiredApproval: null,
            packageRuntimeBinding: null,
            input: contract(INPUT_SCHEMA),
            inspection: null,
            output: contract(READ_OUTPUT_SCHEMA),
        };
    }
    if (toolId === 'fixture_write' || toolId === 'fixture_open_write') {
        return {
            effect: 'mutation',
            idempotent: true,
            surfaces: ['workflow'],
            descriptorDigest: stableSha256({toolId}),
            requiredApproval: toolId === 'fixture_open_write' ? 'none' : 'normal',
            packageRuntimeBinding: null,
            input: contract(INPUT_SCHEMA),
            inspection: contract('sprout://contracts/mutation-inspection'),
            output: contract(MUTATION_OUTPUT_SCHEMA),
        };
    }
    return undefined;
}

function compile(input: unknown) {
    return compileWorkflowDsl(input, {
        resolveToolDescriptor: ({toolId}) => toolDescriptor(toolId),
        resolveZodEnvironment: () => createWorkflowScriptTypeEnvironmentDescriptor({
            namedTypes: [],
            variables: [
                {name: 'context', type: '{}'},
                {name: 'inputs', type: '{value: string; keep: boolean}'},
                {name: 'run', type: '{id: string}'},
                {name: 'steps', type: '{read: {output: {value: string}}; write: {output: {value: string} | null}}'},
            ],
        }),
    });
}

function workflow(onFailure: 'fail' | 'return' = 'fail') {
    return {
        dslVersion: 3,
        name: 'tool-contract-v2',
        inputSchema: INPUT_SCHEMA,
        outputSchema: WORKFLOW_OUTPUT_SCHEMA,
        steps: {
            read: {
                tool: 'fixture_read',
                with: '${inputs}',
            },
            write: {
                tool: 'fixture_write',
                with: {
                    value: '${steps.read.output.value}',
                    explicitNull: null,
                },
                after: ['read'],
                approval: 'critical',
                onFailure,
            },
        },
        returns: '${steps.write.output}',
    };
}

void test('DSL v3 exposes direct read output and lowers mutation Tool durably', () => {
    const graph = compile(workflow());
    const read = graph.nodes.find(({id}) => id === 'read');
    const write = graph.nodes.find(({id}) => id === 'write');
    assert.ok(read);
    assert.ok(write);

    assert.equal(read.kind, 'tool');
    assert.equal(read.toolDescriptor?.output.contractId, READ_OUTPUT_SCHEMA);
    assert.equal(read.toolDescriptor?.inspection, null);
    assert.equal('tool' in read.definition && read.definition.outputSchema, READ_OUTPUT_SCHEMA);
    assert.equal('tool' in read.definition && read.definition.mutation, null);

    assert.equal(write.kind, 'tool');
    assert.equal(write.toolDescriptor?.output.contractId, MUTATION_OUTPUT_SCHEMA);
    assert.equal(write.toolDescriptor?.inspection?.contractId, 'sprout://contracts/mutation-inspection');
    assert.equal('tool' in write.definition, true);
    if (!('tool' in write.definition)) assert.fail('mutation Tool must compile as a Tool step');
    assert.equal(write.definition.tool, 'fixture_write');
    assert.equal(write.definition.mutation?.actionId, 'invoke');
    assert.equal(write.definition.mutation?.executionApproval, 'critical');
    assert.equal(write.definition.mutation?.onFailure, 'fail');
    assert.equal(
        graph.effects.some(({stepId, kind}) => stepId === 'write' && kind === 'external_action'),
        true,
    );
});

void test('internal report steps are limited to effect-free orchestration', () => {
    const source = workflow();
    const graph = compile({
        ...source,
        steps: {
            ...source.steps,
            read: {...source.steps.read, report: 'internal'},
            projection: {
                report: 'internal',
                value: {runId: '${run.id}'},
            },
        },
    });
    assert.equal(graph.nodes.find(({id}) => id === 'read')?.definition.report, 'internal');
    assert.equal(
        graph.nodes.find(({id}) => id === 'projection')?.definition.report,
        'internal',
    );

    assert.throws(
        () => compile({
            ...source,
            steps: {
                ...source.steps,
                write: {...source.steps.write, report: 'internal'},
            },
        }),
        /cannot use report: internal because it has runtime effects/u,
    );
});

void test('DSL v3 preserves fail versus handled mutation and infers with dependencies', () => {
    const failing = compile(workflow('fail'));
    const handled = compile(workflow('return'));
    const failingWrite = failing.nodes.find(({id}) => id === 'write');
    const handledWrite = handled.nodes.find(({id}) => id === 'write');
    assert.ok(failingWrite && 'tool' in failingWrite.definition);
    assert.ok(handledWrite && 'tool' in handledWrite.definition);
    assert.equal(failingWrite.definition.mutation?.onFailure, 'fail');
    assert.equal(handledWrite.definition.mutation?.onFailure, 'return');
    assert.deepEqual(handledWrite.dependencies, ['read']);
    assert.equal(
        handled.edges.some(({from, to, kind}) =>
            from === 'read' && to === 'write' && kind === 'data'
        ),
        true,
    );
    assert.equal(
        handled.edges.some(({from, to, kind}) =>
            from === 'read' && to === 'write' && kind === 'sequence'
        ),
        true,
    );
});

void test('authored approval raises execution without changing the canonical Tool floor', () => {
    const graph = compile({
        dslVersion: 3,
        name: 'raised-tool-approval-v2',
        inputSchema: INPUT_SCHEMA,
        outputSchema: WORKFLOW_OUTPUT_SCHEMA,
        steps: {
            remember: {
            tool: 'fixture_open_write',
            with: {value: 'remember'},
            approval: 'normal',
            },
        },
        returns: {},
    });
    const node = graph.nodes[0];
    assert.ok(node && 'tool' in node.definition);
    assert.equal(node.toolDescriptor?.requiredApproval, 'none');
    assert.equal(node.toolDescriptor?.inspection?.contractId, 'sprout://contracts/mutation-inspection');
    assert.equal(node.definition.mutation?.executionApproval, 'normal');
});

void test('universal with accepts a whole object or mapping and materializes exact input', () => {
    const scope = {
        inputs: {value: 'root', keep: true},
        steps: {read: {output: {value: 'from-tool'}}},
        context: {},
    };
    assert.deepEqual(
        JSON.parse(JSON.stringify(buildWorkflowStepInput({with: '${inputs}'}, scope))) as unknown,
        {value: 'root', keep: true},
    );
    assert.deepEqual(
        JSON.parse(JSON.stringify(buildWorkflowStepInput({
            with: {
                value: '${steps.read.output.value}',
                nested: {keep: '${inputs.keep}'},
                explicitNull: null,
            },
        }, scope))) as unknown,
        {
            value: 'from-tool',
            nested: {keep: true},
            explicitNull: null,
        },
    );
});

void test('DSL v3 rejects authored functions, action sets and legacy transfer fields', () => {
    for (const step of [
        {id: 'legacy', fn: 'fixture.read'},
        {id: 'legacy', actionSet: {ownerKey: 'x', actions: []}},
        {id: 'legacy', agent: 'worker', map: {}},
        {id: 'legacy', workflow: 'child', forward: ['${inputs}']},
        {id: 'legacy', tool: 'fixture_read', request: {}},
        {id: 'legacy', tool: 'fixture_read', needs: ['before']},
    ]) {
        assert.equal(WorkflowDslSchema.safeParse({
            dslVersion: 3,
            name: 'reject-legacy-v2',
            inputSchema: INPUT_SCHEMA,
            outputSchema: WORKFLOW_OUTPUT_SCHEMA,
            steps: [step],
            returns: {},
        }).success, false);
    }
    assert.throws(
        () => parseWorkflowDsl({...workflow(), dslVersion: 1}),
        /dslVersion/u,
    );
    assert.throws(
        () => compile({...workflow(), steps: {read: {tool: 'missing_tool'}}}),
        WorkflowCompilationError,
    );
});

void test('mutation execution metadata has one stable expression-facing contract', () => {
    const applied = {
        state: 'applied',
        actionRef: {
            actionSetId: '3d594650-3436-42fe-a8a2-254b0a9f3a91',
            actionId: 'invoke',
            toolId: 'fixture_write',
            requestDigest: `sha256:${'a'.repeat(64)}`,
        },
        recovery: null,
    };
    assert.deepEqual(WorkflowToolExecutionSchema.parse(applied), applied);
    assert.equal(WorkflowToolExecutionSchema.safeParse({
        ...applied,
        actionRef: null,
    }).success, false);
    assert.equal(WorkflowToolExecutionSchema.safeParse({
        ...applied,
        state: 'not_applied',
        recovery: {authoritativeLookup: 'provider:get-by-id'},
    }).success, false);
    assert.equal(WorkflowToolExecutionSchema.safeParse({
        state: 'recovery_required',
        actionRef: applied.actionRef,
        recovery: {authoritativeLookup: null},
    }).success, true);
    assert.equal(WorkflowToolExecutionSchema.safeParse({
        state: 'recovery_required',
        actionRef: null,
        recovery: {authoritativeLookup: null},
    }).success, false);
    assert.equal(WorkflowToolExecutionSchema.safeParse({
        state: 'recovery_required',
        actionRef: applied.actionRef,
        recovery: null,
    }).success, false);
    assert.equal(WorkflowToolExecutionSchema.safeParse({
        state: 'not_applied',
        actionRef: null,
        recovery: null,
    }).success, true);
});
