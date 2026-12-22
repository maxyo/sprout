import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    compileWorkflowDsl,
    type WorkflowResolvedToolDescriptor,
} from '../../../src/features/workflows/engine/compiler';
import {
    stableJson,
    stableSha256,
} from '../../../src/features/workflows/engine/common';
import {
    buildWorkflowStepInputAsync,
    resolveWorkflowObjectExpressionAsync,
    WorkflowDataTransferError,
    type AsyncWorkflowExpressionEvaluator,
} from '../../../src/features/workflows/engine/data-transfer';
import {
    WorkflowDslSourceSchema,
} from '../../../src/features/workflows/engine/dsl';
import {
    validateWorkflowCatalogContractCompatibility,
} from '../../../src/features/workflows/engine/contract-compatibility';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';

const INPUT_CONTRACT = 'sprout://contracts/action-expression-input';
const OUTPUT_CONTRACT = 'sprout://contracts/action-expression-output';
const REQUEST_CONTRACT = 'sprout://contracts/action-expression-request';
const PRODUCER_REQUEST_CONTRACT =
    'sprout://contracts/action-expression-producer-request';
const INVALID_REQUEST_CONTRACT =
    'sprout://contracts/action-expression-invalid-request';

const requestSchema = {
    $id: REQUEST_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        name: {
            type: 'string',
            minLength: 1,
            pattern: '^[a-z]+$',
        },
        payload: {
            type: 'object',
            additionalProperties: false,
            properties: {
                enabled: {type: 'boolean'},
            },
            required: ['enabled'],
        },
    },
    required: ['name', 'payload'],
} as const;

const producerRequestSchema = {
    ...requestSchema,
    $id: PRODUCER_REQUEST_CONTRACT,
    properties: {
        ...requestSchema.properties,
        name: {type: 'string'},
    },
} as const;

const invalidRequestSchema = {
    $id: INVALID_REQUEST_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        name: {type: 'boolean'},
        payload: {
            type: 'object',
            additionalProperties: false,
            properties: {
                enabled: {type: 'boolean'},
            },
            required: ['enabled'],
        },
    },
    required: ['name', 'payload'],
} as const;

const inputSchema = {
    $id: INPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        request: {
            type: 'object',
            additionalProperties: false,
            properties: {
                name: {type: 'string'},
                payload: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        enabled: {type: 'boolean'},
                    },
                    required: ['enabled'],
                },
            },
            required: ['name', 'payload'],
        },
        invalidRequest: {
            type: 'object',
            additionalProperties: false,
            properties: {
                name: {type: 'boolean'},
                payload: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        enabled: {type: 'boolean'},
                    },
                    required: ['enabled'],
                },
            },
            required: ['name', 'payload'],
        },
        scalar: {type: 'string'},
    },
    required: ['request', 'invalidRequest', 'scalar'],
} as const;

const outputSchema = {
    $id: OUTPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        outcome: {const: 'ok'},
    },
    required: ['outcome'],
} as const;

void test('Tool with accepts only an object map or a whole expression', () => {
    const definition = workflowSource(
        'action-request-schema',
        '${inputs.request}',
    );
    const parsed = WorkflowDslSourceSchema.parse(definition);
    const tool = parsed.steps[0];
    assert.ok(tool && 'tool' in tool);
    assert.equal(tool.with, '${inputs.request}');

    const mapped = WorkflowDslSourceSchema.parse(workflowSource(
        'action-request-map-schema',
        {
            name: '${inputs.request.name}',
            payload: '${inputs.request.payload}',
        },
    ));
    const mappedTool = mapped.steps[0];
    assert.ok(mappedTool && 'tool' in mappedTool);
    assert.deepEqual(mappedTool.with, {
        name: '${inputs.request.name}',
        payload: '${inputs.request.payload}',
    });

    for (const request of ['literal request', 42, true, null, []]) {
        const candidate = workflowSource(
            'action-request-invalid-literal',
            request,
        );
        assert.equal(WorkflowDslSourceSchema.safeParse(candidate).success, false);
    }

    const compiled = compileWorkflowDsl(definition, {
        resolveToolDescriptor: toolDescriptor,
        resolveZodEnvironment: testScriptEnvironment,
    });
    assert.ok(
        compiled.expressionPrograms.some(({source}) =>
            source === '${inputs.request}'
        ),
    );
    assert.throws(
        () => compileWorkflowDsl(
            workflowSource(
                'action-request-unsafe-key',
                "${({\"constructor\": ({\"polluted\": true})})}",
            ),
            {
                resolveToolDescriptor: toolDescriptor,
                resolveZodEnvironment: testScriptEnvironment,
            },
        ),
        /constructor/u,
    );
});

void test('whole Tool inputs check base shapes and defer exact refinements to runtime', () => {
    const valid = compileActionWorkflow(
        'action-request-direct-output',
        '${steps.request.output}',
        '${inputs.request}',
        PRODUCER_REQUEST_CONTRACT,
    );
    assert.equal(valid.edges.some((edge) =>
        edge.from === 'request'
        && edge.to === 'publish'
        && edge.kind === 'data'
    ), true);
    assert.doesNotThrow(() => validateActionWorkflow(valid));

    const mismatched = compileActionWorkflow(
        'action-request-contract-mismatch',
        '${steps.request.output}',
        '${inputs.invalidRequest}',
        INVALID_REQUEST_CONTRACT,
    );
    assert.throws(
        () => validateActionWorkflow(mismatched),
        /example_publish\.inputs\.name.*boolean is incompatible with string/iu,
    );

    const scalar = compileActionWorkflow(
        'action-request-scalar',
        '${inputs.scalar}',
    );
    assert.throws(
        () => validateActionWorkflow(scalar),
        /with expression must be a statically known object, received string/iu,
    );
});

void test('whole and mapped Tool inputs materialize to identical bytes and digests', async () => {
    const scope = {
        inputs: {
            request: {
                name: 'report',
                payload: {enabled: true},
            },
        },
        steps: {},
        context: {},
    };
    const mapped = await buildWorkflowStepInputAsync({
        with: {
            name: '${inputs.request.name}',
            payload: '${inputs.request.payload}',
        },
    }, scope);
    const whole = await resolveWorkflowObjectExpressionAsync(
        '${inputs.request}',
        scope,
    );

    assert.deepEqual(whole, mapped);
    assert.equal(stableJson(whole), stableJson(mapped));
    assert.equal(stableSha256(whole), stableSha256(mapped));
    assertNullPrototypeObjects(whole);
    assertNullPrototypeObjects(mapped);
});

void test('whole Tool input expressions evaluate once and fail closed on unsafe roots', async () => {
    let evaluations = 0;
    const resolved = await resolveWorkflowObjectExpressionAsync(
        '${inputs.request}',
        {
            inputs: {
                request: {
                    name: 'report',
                    payload: {enabled: true},
                },
            },
            steps: {},
            context: {},
        },
        async (_source, scope) => {
            evaluations++;
            return (
                scope as Readonly<{
                    inputs: Readonly<Record<string, unknown>>;
                }>
            ).inputs.request;
        },
    );
    assert.equal(evaluations, 1);
    assert.deepEqual(
        JSON.parse(stableJson(resolved)) as unknown,
        {name: 'report', payload: {enabled: true}},
    );
    assertNullPrototypeObjects(resolved);

    for (const invalid of ['scalar', null, [{name: 'array'}]]) {
        await assert.rejects(
            resolveWorkflowObjectExpressionAsync(
                '${inputs.request}',
                {inputs: {request: invalid}, steps: {}, context: {}},
            ),
            WorkflowDataTransferError,
        );
    }

    const unsafe = JSON.parse(
        '{"payload":{"__proto__":{"polluted":true}}}',
    ) as Record<string, unknown>;
    let unsafeEvaluations = 0;
    await assert.rejects(
        resolveWorkflowObjectExpressionAsync(
            '${inputs.request}',
            {inputs: {}, steps: {}, context: {}},
            async () => {
                unsafeEvaluations++;
                return unsafe;
            },
        ),
        (error: unknown) =>
            error instanceof WorkflowDataTransferError
            && /Unsafe workflow object key "__proto__"/u.test(error.message),
    );
    assert.equal(unsafeEvaluations, 1);
    assert.equal(({} as {polluted?: boolean}).polluted, undefined);
});

void test('executor prepares a lowered mutation Tool input once before action admission', async () => {
    const {
        WorkflowEngineExecutorService,
    } = await import(
        '../../../src/features/workflows/engine/runtime/workflow-engine-executor.service'
    );
    const graph = compileWorkflowDsl(workflowSource(
        'action-request-runtime',
        '${inputs.request}',
    ), {
        resolveToolDescriptor: toolDescriptor,
        resolveZodEnvironment: testScriptEnvironment,
    });
    const node = graph.nodes.find(({id}) => id === 'publish');
    assert.ok(
        node
        && node.kind === 'tool'
        && 'tool' in node.definition
        && node.definition.mutation !== null,
    );
    let evaluations = 0;
    const evaluate: AsyncWorkflowExpressionEvaluator = async (source, scope) => {
        evaluations++;
        assert.equal(source, '${inputs.request}');
        return (
            scope as Readonly<{
                inputs: Readonly<Record<string, unknown>>;
            }>
        ).inputs.request;
    };
    const executor = Object.create(
        WorkflowEngineExecutorService.prototype,
    ) as ActionPrepareHarness;
    const prepared = await executor.prepareStepInput(
        Object.create(null),
        node,
        {
            inputs: {
                request: {
                    name: 'report',
                    payload: {enabled: true},
                },
            },
            steps: {},
            context: {},
        },
        Object.create(null),
        evaluate,
    );

    assert.equal(evaluations, 1);
    assert.equal(prepared.kind, 'tool');
    assert.equal(
        stableJson(prepared.data),
        stableJson({name: 'report', payload: {enabled: true}}),
    );
    assertNullPrototypeObjects(prepared.data);
});

function workflowSource(name: string, request: unknown): unknown {
    return {
        dslVersion: 3,
        name,
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: {
            publish: {
                tool: 'example_publish',
                with: request,
            },
        },
        returns: {outcome: 'ok'},
    };
}

function compileActionWorkflow(
    name: string,
    request: string,
    producer?: string,
    producerContract?: string,
): ReturnType<typeof compileWorkflowDsl> {
    const producerStep = producer !== undefined && producerContract !== undefined
        ? {
            request: {
                value: producer,
                outputSchema: producerContract,
            },
        }
        : {};
    return compileWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: {
            ...producerStep,
            publish: {
                tool: 'example_publish',
                with: request,
            },
        },
        returns: {outcome: 'ok'},
    }, {
        resolveToolDescriptor: toolDescriptor,
        resolveZodEnvironment: testScriptEnvironment,
    });
}

function testScriptEnvironment() {
    return createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [],
        variables: [
            {name: 'context', type: 'unknown'},
            {name: 'index', type: 'number'},
            {name: 'inputs', type: '{request: {name: string; payload: unknown}; invalidRequest: unknown; scalar: number}'},
            {name: 'item', type: 'unknown'},
            {name: 'session', type: 'unknown'},
            {name: 'steps', type: '{request: {output: {name: string; payload: unknown}}}'},
        ],
    });
}

function validateActionWorkflow(
    graph: ReturnType<typeof compileWorkflowDsl>,
): void {
    validateWorkflowCatalogContractCompatibility({
        contracts: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, inputSchema],
            [OUTPUT_CONTRACT, outputSchema],
            [REQUEST_CONTRACT, requestSchema],
            [PRODUCER_REQUEST_CONTRACT, producerRequestSchema],
            [INVALID_REQUEST_CONTRACT, invalidRequestSchema],
        ]),
        workflows: [{name: graph.name, graph}],
    });
}

function contractIdentity(schema: Readonly<Record<string, unknown>>) {
    const contractId = String(schema.$id);
    const schemaDigest = stableSha256(schema);
    return {
        contractId,
        schemaDigest,
        effectiveSchemaId:
            `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
    };
}

function toolDescriptor(): WorkflowResolvedToolDescriptor {
    return {
        effect: 'mutation',
        idempotent: false,
        surfaces: ['workflow'],
        descriptorDigest: stableSha256({toolId: 'example_publish'}),
        requiredApproval: 'normal' as const,
        packageRuntimeBinding: null,
        input: contractIdentity(requestSchema),
        inspection: contractIdentity(outputSchema),
        output: contractIdentity(outputSchema),
    };
}

type ActionPrepareHarness = {
    prepareStepInput(
        definition: unknown,
        node: Readonly<{definition: unknown}>,
        expressionScope: Readonly<Record<string, unknown>>,
        context: unknown,
        evaluateExpression: AsyncWorkflowExpressionEvaluator,
    ): Promise<{
        kind: string;
        data: Readonly<Record<string, unknown>>;
    }>;
};

function assertNullPrototypeObjects(value: unknown): void {
    if (Array.isArray(value)) {
        value.forEach(assertNullPrototypeObjects);
        return;
    }
    if (typeof value !== 'object' || value === null) return;
    assert.equal(Object.getPrototypeOf(value), null);
    Object.values(value).forEach(assertNullPrototypeObjects);
}
