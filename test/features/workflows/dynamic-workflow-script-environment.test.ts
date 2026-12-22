import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import {
    compileWorkflowDsl,
    type WorkflowResolvedToolDescriptor,
} from '../../../src/features/workflows/engine/compiler';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {
    checkWorkflowScriptExpression,
    WorkflowScriptTypeEnvironmentError,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';
import {
    compileDynamicWorkflowScriptEnvironment,
} from '../../../src/features/workflows/dynamic/dynamic-workflow-script-environment';

const INPUT_CONTRACT = 'sprout://contracts/dynamic-script-input';
const OUTPUT_CONTRACT = 'sprout://contracts/dynamic-script-output';
const REQUEST_CONTRACT = 'sprout://contracts/dynamic-script-request';

function contractIdentity(contractId: string) {
    return {
        contractId,
        schemaDigest: stableSha256({contractId}),
        effectiveSchemaId: `${contractId}#sha256=${stableSha256({contractId}).slice('sha256:'.length)}`,
    };
}

function mutationToolDescriptor(): WorkflowResolvedToolDescriptor {
    return {
        effect: 'mutation',
        idempotent: false,
        surfaces: ['workflow'],
        descriptorDigest: stableSha256({toolId: 'dynamic_publish'}),
        requiredApproval: 'normal',
        packageRuntimeBinding: null,
        input: contractIdentity(REQUEST_CONTRACT),
        inspection: contractIdentity(OUTPUT_CONTRACT),
        output: contractIdentity(OUTPUT_CONTRACT),
    };
}

void test('dynamic authoring reports the unsupported schema path without replacing exact types', () => {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'dynamic-unsupported-schema',
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: {prepare: {value: {dashboards: []}}},
        returns: {},
    });
    const registry = new ZodContractRegistry();
    registry.register(contractIdentity(INPUT_CONTRACT), z.object({}).strict());
    const sourceSchema = {
        type: 'object',
        properties: {
            dashboards: {
                type: 'array', items: {type: 'string'},
                allOf: [{contains: {const: 'required-dashboard'}}],
            },
        },
        required: ['dashboards'], additionalProperties: false,
    };
    const compile = () => compileDynamicWorkflowScriptEnvironment({
        request: {
            workflowName: graph.name,
            inputSchema: INPUT_CONTRACT,
            outputSchema: OUTPUT_CONTRACT,
            nodes: graph.nodes,
            expressionPrograms: [{source: '${steps.prepare.output}', stepReferences: ['prepare']}],
        },
        registry,
        contractIdentities: new Map([
            [INPUT_CONTRACT, contractIdentity(INPUT_CONTRACT)],
            [OUTPUT_CONTRACT, contractIdentity(OUTPUT_CONTRACT)],
        ]),
        contractSchemas: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, {type: 'object', properties: {}, additionalProperties: false}],
            [OUTPUT_CONTRACT, sourceSchema],
        ]),
        childOutputContracts: new Map(),
    });
    assert.throws(compile, (error: unknown) => error instanceof Error
        && error.message.includes('requires exact Zod backing for returns')
        && error.message.includes('/properties/dashboards')
        && error.message.includes('allOf composes schemas; declare the merged shape directly'));
    assert.equal(registry.get(contractIdentity(OUTPUT_CONTRACT)), undefined);
});

void test('dynamic workflow JavaScript environment exposes execution parity and outcome alias', () => {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'dynamic-script-outcome',
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: {
            prepare: {
                value: {message: 'ready'},
            },
            publish: {
                tool: 'dynamic_publish',
                approval: 'normal',
                onFailure: 'return',
                with: {payload: 'hello'},
            },
        },
        returns: {},
    }, {
        resolveToolDescriptor: ({toolId}) => toolId === 'dynamic_publish' ? mutationToolDescriptor() : undefined,
    });
    const registry = new ZodContractRegistry();
    const inputIdentity = contractIdentity(INPUT_CONTRACT);
    const outputIdentity = contractIdentity(OUTPUT_CONTRACT);
    const requestIdentity = contractIdentity(REQUEST_CONTRACT);
    registry.register(inputIdentity, z.object({topic: z.string()}).strict());
    registry.register(outputIdentity, z.object({message: z.string()}).strict());
    registry.register(requestIdentity, z.object({payload: z.string()}).strict());

    const descriptor = compileDynamicWorkflowScriptEnvironment({
        request: {
            workflowName: graph.name,
            inputSchema: INPUT_CONTRACT,
            outputSchema: OUTPUT_CONTRACT,
            nodes: graph.nodes,
            expressionPrograms: [{source: '${steps.publish.output}', stepReferences: ['publish']}],
        },
        registry,
        contractIdentities: new Map([
            [INPUT_CONTRACT, inputIdentity],
            [OUTPUT_CONTRACT, outputIdentity],
            [REQUEST_CONTRACT, requestIdentity],
        ]),
        contractSchemas: new Map([
            [INPUT_CONTRACT, {$id: INPUT_CONTRACT, type: 'object', properties: {topic: {type: 'string'}}, required: ['topic'], additionalProperties: false}],
            [OUTPUT_CONTRACT, {$id: OUTPUT_CONTRACT, type: 'object', properties: {message: {type: 'string'}}, required: ['message'], additionalProperties: false}],
            [REQUEST_CONTRACT, {$id: REQUEST_CONTRACT, type: 'object', properties: {payload: {type: 'string'}}, required: ['payload'], additionalProperties: false}],
        ]),
        childOutputContracts: new Map(),
    });

    assert.equal(
        checkWorkflowScriptExpression(
            '${steps.publish.execution.state}',
            descriptor,
        ).type,
        'string',
    );
    assert.equal(
        checkWorkflowScriptExpression(
            '${steps.publish.outcome.execution.state}',
            descriptor,
        ).type,
        'string',
    );
    assert.throws(() => checkWorkflowScriptExpression('${steps.publish.outcome.output.message}', descriptor), /null/u);
    assert.equal(
        checkWorkflowScriptExpression(
            '${steps.publish.output?.message ?? "skipped"}',
            descriptor,
        ).type,
        'string',
    );
    assert.equal(checkWorkflowScriptExpression('${steps.prepare.output.message}', descriptor).type, '"ready"');
    assert.equal(
        checkWorkflowScriptExpression(
            '${steps.prepare.execution}',
            descriptor,
        ).type,
        'null',
    );
    assert.equal(
        checkWorkflowScriptExpression(
            '${steps.prepare.outcome.execution}',
            descriptor,
        ).type,
        'null',
    );
    assert.throws(
        () => checkWorkflowScriptExpression(
            '${steps.prepare.outcome.execution.state}',
            descriptor,
        ),
        (error: unknown) =>
            error instanceof WorkflowScriptTypeEnvironmentError
            && /null/u.test(error.message),
    );
});
