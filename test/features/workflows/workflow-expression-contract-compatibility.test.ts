import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    compileWorkflowDsl,
    type WorkflowCompilationOptions,
    type WorkflowResolvedToolDescriptor,
} from '../../../src/features/workflows/engine/compiler';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {
    inferWorkflowScriptOutputTypes,
    validateWorkflowCatalogContractCompatibility,
} from '../../../src/features/workflows/engine/contract-compatibility';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';
import {MUTATION_REPORT_CONTRACT_ID} from '@sprout/sdk';
import {
    workflowEngineContractArtifact,
} from '../../../src/features/workflows/catalog/workflow-engine-tool-catalog';

const INPUT_CONTRACT = 'sprout://contracts/expression-inference-input';
const OUTPUT_CONTRACT = 'sprout://contracts/expression-inference-output';
const ACTION_REQUEST_CONTRACT =
    'sprout://contracts/expression-inference-action-request';
const FUNCTION_INPUT_CONTRACT =
    'sprout://contracts/expression-inference-function-input';
const FUNCTION_OUTPUT_CONTRACT =
    'sprout://contracts/expression-inference-function-output';
const FUNCTION_RESULT_CONTRACT =
    'sprout://contracts/expression-inference-function-result';
const ACTION_SET_PROJECTION_CONTRACT =
    'sprout://contracts/expression-inference-action-set-projection';
const NULLABLE_ACTION_SET_PROJECTION_CONTRACT =
    'sprout://contracts/expression-inference-nullable-action-set-projection';
const COMPLETED_ACTION_SET_OUTPUT_CONTRACT =
    'sprout://contracts/expression-inference-completed-action-set-output';
const TERMINAL_ACTION_SET_OUTPUT_CONTRACT =
    'sprout://contracts/expression-inference-terminal-action-set-output';
const TOOL_EXECUTION_CONTRACT =
    'sprout://contracts/expression-inference-tool-execution';
const IMPOSSIBLE_TOOL_EXECUTION_CONTRACT =
    'sprout://contracts/expression-inference-impossible-tool-execution';
const TOOL_OUTCOME_CONTRACT =
    'sprout://contracts/expression-inference-tool-outcome';

function namedStepSource(input: unknown): Readonly<Record<string, unknown>> {
    assert.ok(typeof input === 'object' && input !== null && !Array.isArray(input));
    const source = input as Readonly<Record<string, unknown>>;
    assert.ok(Array.isArray(source.steps));
    const steps = Object.fromEntries(source.steps.map((step) => {
        assert.ok(typeof step === 'object' && step !== null && !Array.isArray(step));
        const {id, ...definition} = step as Record<string, unknown>;
        assert.equal(typeof id, 'string');
        return [id, definition];
    }));
    return {...source, steps};
}

function compileCompatibilityWorkflow(
    input: unknown,
    options: WorkflowCompilationOptions = {},
) {
    return compileWorkflowDsl(namedStepSource(input), {
        ...options,
        deferExpressionTypeCheckingToContractValidation: true,
        resolveZodEnvironment: () => createWorkflowScriptTypeEnvironmentDescriptor({
            namedTypes: [],
            variables: [
                {name: 'context', type: 'unknown'},
                {name: 'index', type: 'unknown'},
                {name: 'inputs', type: 'unknown'},
                {name: 'item', type: 'unknown'},
                {name: 'session', type: 'unknown'},
                {name: 'steps', type: 'unknown'},
                {name: 'run', type: 'unknown'},
            ],
        }),
    });
}

function contractIdentity(
    schema: Readonly<Record<string, unknown>>,
    contractId: string,
) {
    const schemaDigest = stableSha256(schema);
    return {
        contractId,
        schemaDigest,
        effectiveSchemaId:
            `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
    };
}

function mutationToolDescriptor(
    output: Readonly<Record<string, unknown>> = outputSchema,
    outputContractId: string = OUTPUT_CONTRACT,
): WorkflowResolvedToolDescriptor {
    return {
        effect: 'mutation',
        idempotent: false,
        surfaces: ['workflow'],
        descriptorDigest: stableSha256({toolId: 'example_publish'}),
        requiredApproval: 'normal',
        packageRuntimeBinding: null,
        input: contractIdentity(actionRequestSchema, ACTION_REQUEST_CONTRACT),
        inspection: contractIdentity(outputSchema, OUTPUT_CONTRACT),
        output: contractIdentity(output, outputContractId),
    };
}

const inputSchema = {
    $id: INPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        items: {
            type: 'array',
            minItems: 1,
            maxItems: 64,
            items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    name: {type: 'string'},
                    enabled: {type: 'boolean'},
                },
                required: ['name', 'enabled'],
            },
        },
        count: {type: ['number', 'null']},
        optionalName: {type: ['string', 'null']},
    },
    required: ['items'],
} as const;

const outputSchema = {
    $id: OUTPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        names: {
            type: 'array',
            items: {type: 'string'},
        },
        fallbackName: {type: 'string'},
    },
    required: ['names', 'fallbackName'],
} as const;

const actionRequestSchema = {
    $id: ACTION_REQUEST_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        name: {type: 'string'},
    },
    required: ['name'],
} as const;

const functionInputSchema = {
    $id: FUNCTION_INPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {name: {type: 'string'}},
    required: ['name'],
} as const;

const functionOutputSchema = {
    $id: FUNCTION_OUTPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {value: {type: 'string'}},
    required: ['value'],
} as const;

const functionResultSchema = {
    $id: FUNCTION_RESULT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {value: {type: 'string'}},
    required: ['value'],
} as const;

const actionSetProjectionSchema = {
    $id: ACTION_SET_PROJECTION_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        actionSetId: {
            type: 'string',
            pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
        },
        requestDigest: {
            type: 'string',
            pattern: '^sha256:[0-9a-f]{64}$',
        },
        actionId: {
            type: 'string',
            minLength: 1,
            maxLength: 256,
            pattern: '^[A-Za-z][A-Za-z0-9]*(?:[._/-][A-Za-z0-9_-]+)*$',
        },
        operation: {
            type: 'string',
            minLength: 1,
            maxLength: 256,
            pattern: '^[A-Za-z][A-Za-z0-9]*(?:[._/-][A-Za-z0-9_-]+)*$',
        },
    },
    required: ['actionSetId', 'requestDigest', 'actionId', 'operation'],
} as const;

const nullableActionSetProjectionSchema = {
    $id: NULLABLE_ACTION_SET_PROJECTION_CONTRACT,
    type: 'array',
    items: {type: 'string'},
} as const;

const completedActionSetOutputSchema = {
    $id: COMPLETED_ACTION_SET_OUTPUT_CONTRACT,
    type: 'object',
    properties: {
        status: {const: 'completed'},
        outcome: {enum: ['applied', 'not_applied']},
        actions: {
            type: 'array',
            minItems: 1,
            items: {
                type: 'object',
                properties: {
                    outcome: {enum: ['applied', 'not_applied']},
                    operation: {type: 'string'},
                },
                required: ['outcome', 'operation'],
            },
        },
    },
    required: ['status', 'outcome', 'actions'],
} as const;

const terminalActionSetOutputSchema = {
    $id: TERMINAL_ACTION_SET_OUTPUT_CONTRACT,
    oneOf: [
        {
            type: 'object',
            properties: {
                status: {const: 'completed'},
                outcome: {enum: ['applied', 'not_applied']},
                actions: {
                    type: 'array',
                    minItems: 1,
                    items: {
                        type: 'object',
                        properties: {
                            outcome: {enum: ['applied', 'not_applied']},
                        },
                        required: ['outcome'],
                    },
                },
            },
            required: ['status', 'outcome', 'actions'],
        },
        {type: 'null'},
    ],
} as const;

const toolExecutionActionRefSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
        actionSetId: {type: 'string'},
        actionId: {const: 'invoke'},
        toolId: {type: 'string'},
        requestDigest: {type: 'string'},
    },
    required: ['actionSetId', 'actionId', 'toolId', 'requestDigest'],
} as const;

const toolExecutionFailureSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
        code: {type: 'string'},
        message: {type: 'string'},
    },
    required: ['code', 'message'],
} as const;

const toolExecutionSchema = {
    $id: TOOL_EXECUTION_CONTRACT,
    oneOf: [
        {
            type: 'object',
            additionalProperties: false,
            properties: {
                state: {const: 'applied'},
                actionRef: toolExecutionActionRefSchema,
                failure: {type: 'null'},
                recovery: {type: 'null'},
            },
            required: ['state', 'actionRef', 'failure', 'recovery'],
        },
        {
            type: 'object',
            additionalProperties: false,
            properties: {
                state: {const: 'not_applied'},
                actionRef: {oneOf: [toolExecutionActionRefSchema, {type: 'null'}]},
                failure: toolExecutionFailureSchema,
                recovery: {type: 'null'},
            },
            required: ['state', 'actionRef', 'failure', 'recovery'],
        },
        {
            type: 'object',
            additionalProperties: false,
            properties: {
                state: {const: 'recovery_required'},
                actionRef: toolExecutionActionRefSchema,
                failure: {type: 'null'},
                recovery: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        authoritativeLookup: {type: ['string', 'null']},
                    },
                    required: ['authoritativeLookup'],
                },
            },
            required: ['state', 'actionRef', 'failure', 'recovery'],
        },
    ],
} as const;

const impossibleToolExecutionSchema = {
    $id: IMPOSSIBLE_TOOL_EXECUTION_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        state: {const: 'not_applied'},
        actionRef: {oneOf: [toolExecutionActionRefSchema, {type: 'null'}]},
        failure: {oneOf: [toolExecutionFailureSchema, {type: 'null'}]},
        recovery: {
            type: 'object',
            additionalProperties: false,
            properties: {authoritativeLookup: {type: ['string', 'null']}},
            required: ['authoritativeLookup'],
        },
    },
    required: ['state', 'actionRef', 'failure', 'recovery'],
} as const;

const embeddedToolExecutionSchema = {
    oneOf: [
        {
            type: 'object',
            additionalProperties: false,
            properties: {
                state: {const: 'applied'},
                actionRef: toolExecutionActionRefSchema,
                failure: {type: 'null'},
                recovery: {type: 'null'},
            },
            required: ['state', 'actionRef', 'failure', 'recovery'],
        },
        {
            type: 'object',
            additionalProperties: false,
            properties: {
                state: {const: 'not_applied'},
                actionRef: {oneOf: [toolExecutionActionRefSchema, {type: 'null'}]},
                failure: toolExecutionFailureSchema,
                recovery: {type: 'null'},
            },
            required: ['state', 'actionRef', 'failure', 'recovery'],
        },
        {
            type: 'object',
            additionalProperties: false,
            properties: {
                state: {const: 'recovery_required'},
                actionRef: toolExecutionActionRefSchema,
                failure: {type: 'null'},
                recovery: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        authoritativeLookup: {type: ['string', 'null']},
                    },
                    required: ['authoritativeLookup'],
                },
            },
            required: ['state', 'actionRef', 'failure', 'recovery'],
        },
    ],
} as const;

const toolOutcomeSchema = {
    $id: TOOL_OUTCOME_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        output: {
            oneOf: [
                {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        names: {
                            type: 'array',
                            items: {type: 'string'},
                        },
                        fallbackName: {type: 'string'},
                    },
                    required: ['names', 'fallbackName'],
                },
                {type: 'null'},
            ],
        },
        execution: embeddedToolExecutionSchema,
    },
    required: ['output', 'execution'],
} as const;

void test('contract compatibility infers JavaScript receiver macro result types', () => {
    assert.doesNotThrow(() => validateExpressionWorkflow(
        'typed-expression-macros',
        '${{"names": inputs.items.filter(row => row.enabled).map(row => row.name), '
        + '"fallbackName": inputs.items.filter('
        + 'row => row.enabled && row.name == "selected").length > 0.0 '
        + '? "selected" : "none"}}',
        outputSchema,
    ));
    assert.doesNotThrow(() => validateExpressionWorkflow(
        'typed-expression-filter-map',
        '${{"names": inputs.items.filter(row => row.enabled).map(row => row.name), '
        + '"fallbackName": "none"}}',
        outputSchema,
    ));

    assert.throws(
        () => validateExpressionWorkflow(
            'invalid-expression-property',
            '${{"names": inputs.items.map(row => row.missing), '
            + '"fallbackName": "none"}}',
            outputSchema,
        ),
        /missing/u,
    );
    assert.doesNotThrow(
        () => validateExpressionWorkflow(
            'native-filter-truthiness',
            '${{"names": inputs.items.filter(row => row.name).map(row => row.name), '
            + '"fallbackName": "none"}}',
            outputSchema,
        ),
    );
});

void test('contract compatibility preserves array maxima through JavaScript map and filter', () => {
    const boundedOutput = {
        ...outputSchema,
        properties: {
            ...outputSchema.properties,
            names: {
                type: 'array',
                maxItems: 128,
                items: {type: 'string'},
            },
        },
    } as const;
    const tooNarrowOutput = {
        ...boundedOutput,
        properties: {
            ...boundedOutput.properties,
            names: {
                ...boundedOutput.properties.names,
                maxItems: 32,
            },
        },
    } as const;
    const expression = '${{"names": inputs.items.filter(row => row.enabled)'
        + '.map(row => row.name), "fallbackName": "none"}}';

    assert.doesNotThrow(() => validateExpressionWorkflow(
        'bounded-expression-macros',
        expression,
        boundedOutput,
    ));
    assert.throws(
        () => validateExpressionWorkflow(
            'over-broad-expression-macros',
            expression,
            tooNarrowOutput,
        ),
        /compatibility with constrained consumer schema cannot be proven/iu,
    );
});

void test('native inferred empty arrays and tuples preserve sound cardinality bounds', () => {
    const result = (minItems: number, maxItems?: number) => ({
        ...outputSchema,
        properties: {...outputSchema.properties, names: {
            type: 'array', items: {type: 'string'}, minItems,
            ...(maxItems === undefined ? {} : {maxItems}),
        }},
    });
    assert.doesNotThrow(() => validateExpressionWorkflow(
        'native-frozen-empty-array',
        '${Object.freeze({names: [], fallbackName: "none"})}',
        result(0, 0),
    ));
    assert.throws(() => validateExpressionWorkflow(
        'native-frozen-nonempty-array',
        '${Object.freeze({names: ["one"], fallbackName: "none"})}',
        result(0, 0),
    ), /maxItems|constrained consumer/iu);
    const nonempty = '${(() => ({names: requireNonEmpty(inputs.items.map(row => row.name)), fallbackName: "none"}))()}';
    assert.doesNotThrow(() => validateExpressionWorkflow('native-nonempty-tuple', nonempty, result(1)));
    assert.throws(() => validateExpressionWorkflow('native-nonempty-tuple-is-not-two', nonempty, result(2)), /array may contain fewer than 2 item/iu);
});

void test('contract compatibility bounds integer take before distinctBy', () => {
    const boundedItemsOutput = {
        $id: OUTPUT_CONTRACT,
        type: 'array',
        maxItems: 20,
        items: {
            type: 'object',
            additionalProperties: false,
            properties: {
                name: {type: 'string'},
                enabled: {type: 'boolean'},
            },
            required: ['name', 'enabled'],
        },
    } as const;

    assert.doesNotThrow(() => validateExpressionWorkflow(
        'bounded-integer-take-distinct',
        '${distinctBy(take(inputs.items, 20), item => item.name)}',
        boundedItemsOutput,
    ));
});

void test('contract compatibility projects associateBy values under string keys', () => {
    const indexedFlagsOutput = {
        $id: OUTPUT_CONTRACT,
        type: 'object',
        additionalProperties: {type: 'boolean'},
    } as const;

    assert.doesNotThrow(() => validateExpressionWorkflow(
        'typed-associate-by',
        '${associateBy(inputs.items, item => item.name, item => item.enabled)}',
        indexedFlagsOutput,
    ));
    assert.throws(
        () => validateExpressionWorkflow(
            'invalid-associate-by-key',
            '${associateBy(inputs.items, item => item.enabled, item => item.name)}',
            indexedFlagsOutput,
        ),
        /boolean.*not assignable.*string/u,
    );
});

void test('contract compatibility requires a fallback before arithmetic on optional data', () => {
    const numericOutput = {
        $id: OUTPUT_CONTRACT,
        type: 'object',
        additionalProperties: false,
        properties: {
            score: {type: 'number'},
        },
        required: ['score'],
    } as const;

    assert.doesNotThrow(() => validateExpressionWorkflow(
        'safe-optional-arithmetic',
        '${{"score": (has(inputs.count) && inputs.count != null '
        + '? inputs.count : 0.0) + 1.0}}',
        numericOutput,
    ));
    assert.throws(
        () => validateExpressionWorkflow(
            'unsafe-optional-arithmetic',
            '${{"score": inputs.count + 1.0}}',
            numericOutput,
        ),
        /possibly.*null.*undefined/u,
    );

    assert.throws(
        () => validateExpressionWorkflow(
            'unrelated-has-guard',
            '${{"score": has(inputs.count) ? inputs.items[1].name : "none"}}',
            {
                $id: OUTPUT_CONTRACT,
                type: 'object',
                additionalProperties: false,
                properties: {score: {type: 'string'}},
                required: ['score'],
            },
        ),
        /possibly.*undefined/u,
    );

    assert.doesNotThrow(() => validateExpressionWorkflow(
        'logical-boolean-result',
        '${{"ready": has(inputs.count) && inputs.count != null}}',
        {
            $id: OUTPUT_CONTRACT,
            type: 'object',
            additionalProperties: false,
            properties: {ready: {type: 'boolean'}},
            required: ['ready'],
        },
    ));
});

void test('active session bindings must be present and non-null', () => {
    const graph = (name: string, bindTo: string) => compileCompatibilityWorkflow({
        dslVersion: 3,
        name,
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: [{
            id: 'agent',
            agent: 'reviewer',
            session: {policy: 'required', strategy: 'fresh', bindTo},
            outputSchema: OUTPUT_CONTRACT,
        }],
        returns: '${steps.agent.output}',
    });
    const validate = (
        compiled: ReturnType<typeof compileWorkflowDsl>,
        schema: Readonly<Record<string, unknown>>,
    ) => validateWorkflowCatalogContractCompatibility({
        contracts: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, schema],
            [OUTPUT_CONTRACT, outputSchema],
        ]),
        workflows: [{name: compiled.name, graph: compiled}],
    });

    assert.doesNotThrow(() => validate(
        graph('session-binding-valid', '${inputs.items}'),
        inputSchema,
    ));
    assert.throws(
        () => validate(
            graph('session-binding-missing', '${inputs.count}'),
            inputSchema,
        ),
        /session\.bindTo[\s\S]*may be missing/u,
    );
    assert.throws(
        () => validate(
            graph('session-binding-nullable', '${inputs.count}'),
            {...inputSchema, required: ['items', 'count']},
        ),
        /session\.bindTo[\s\S]*may be null/u,
    );
});

void test('contract compatibility keeps empty JavaScript lists bottom-typed and minItems-safe', () => {
    const stringArrayOutput = {
        $id: OUTPUT_CONTRACT,
        type: 'array',
        items: {type: 'string'},
    } as const;

    assert.doesNotThrow(() => validateExpressionWorkflow(
        'typed-macro-or-empty-list',
        '${inputs.items[0].enabled '
            + '? inputs.items.filter(row => row.enabled).map(row => row.name) : []}',
        stringArrayOutput,
    ));
    assert.throws(
        () => validateExpressionWorkflow(
            'empty-list-min-items',
            '${[]}',
            {
                ...stringArrayOutput,
                minItems: 1,
            },
        ),
        /array may contain fewer than 1 item|constrained consumer schema/iu,
    );
});

void test('contract compatibility proves literal bounds and explicit non-empty lists', () => {
    const boundedOutput = {
        $id: OUTPUT_CONTRACT,
        type: 'array',
        minItems: 1,
        maxItems: 2,
        items: {type: 'string'},
    } as const;
    assert.doesNotThrow(() => validateExpressionWorkflow(
        'literal-list-bounds',
        '${["first", "second"]}',
        boundedOutput,
    ));
    assert.doesNotThrow(() => validateExpressionWorkflow(
        'filtered-required-value',
        '${requireNonEmpty(inputs.rows.filter(row => row.value != null)'
            + '.map(row => row.value))}',
        boundedOutput,
        {
            $id: INPUT_CONTRACT,
            type: 'object',
            additionalProperties: false,
            properties: {
                rows: {
                    type: 'array',
                    maxItems: 2,
                    items: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {value: {type: ['string', 'null']}},
                        required: ['value'],
                    },
                },
            },
            required: ['rows'],
        },
    ));
});

void test('requirePresent narrows nullable values without weakening their contract', () => {
    const input = {
        $id: INPUT_CONTRACT,
        type: 'object',
        additionalProperties: false,
        properties: {value: {type: ['string', 'null']}},
        required: ['value'],
    } as const;
    assert.doesNotThrow(() => validateExpressionWorkflow(
        'required-nullable-string',
        '${requirePresent(inputs.value, "Missing value")}',
        {$id: OUTPUT_CONTRACT, type: 'string'},
        input,
    ));
    assert.throws(() => validateExpressionWorkflow(
        'required-value-wrong-type',
        '${requirePresent(inputs.value, "Missing value")}',
        {$id: OUTPUT_CONTRACT, type: 'boolean'},
        input,
    ));
    assert.throws(() => validateExpressionWorkflow(
        'required-value-wrong-message',
        '${requirePresent(inputs.value, 1)}',
        {$id: OUTPUT_CONTRACT, type: 'string'},
        input,
    ));
});

void test('membership guards prove matching dynamic index access', () => {
    assert.doesNotThrow(() => validateExpressionWorkflow(
        'guarded-dynamic-index',
        '${{"names": [], "fallbackName": inputs.key in inputs.labels '
            + '? inputs.labels[inputs.key] : "standard"}}',
        outputSchema,
        {
            $id: INPUT_CONTRACT,
            type: 'object',
            additionalProperties: false,
            properties: {
                key: {type: 'string'},
                labels: {
                    type: 'object',
                    additionalProperties: {type: 'string'},
                },
            },
            required: ['key', 'labels'],
        },
    ));
});

void test('contract compatibility accepts constrained literal unions but not generic strings', () => {
    const constrainedStatusOutput = {
        $id: OUTPUT_CONTRACT,
        type: 'object',
        additionalProperties: false,
        properties: {
            status: {type: 'string', minLength: 7, maxLength: 11},
        },
        required: ['status'],
    } as const;

    assert.doesNotThrow(() => validateExpressionWorkflow(
        'constrained-status-literal-union',
        '${{"status": inputs.items[0].enabled ? "applied" : "not_applied"}}',
        constrainedStatusOutput,
    ));
    assert.throws(
        () => validateExpressionWorkflow(
            'constrained-status-generic-string',
            '${{"status": inputs.items[0].name}}',
            constrainedStatusOutput,
        ),
        /compatibility with constrained consumer schema cannot be proven/iu,
    );
});

void test('contract compatibility accepts stronger producer string bounds', () => {
    const boundedInput = {
        $id: INPUT_CONTRACT,
        type: 'object',
        additionalProperties: false,
        properties: {
            value: {
                type: 'string',
                minLength: 2,
                maxLength: 64,
                pattern: '^[a-z]+$',
            },
        },
        required: ['value'],
    } as const;
    const boundedOutput = {
        $id: OUTPUT_CONTRACT,
        type: 'string',
        minLength: 1,
        maxLength: 128,
    } as const;

    assert.doesNotThrow(() => validateExpressionWorkflow(
        'stronger-string-bounds',
        '${inputs.value}',
        boundedOutput,
        boundedInput,
    ));
});

void test('contract compatibility narrows null checks in the alternate branch', () => {
    assert.doesNotThrow(() => validateExpressionWorkflow(
        'alternate-null-narrowing',
        '${inputs.count == null ? 0.0 : inputs.count}',
        {$id: OUTPUT_CONTRACT, type: 'number'},
        {...inputSchema, required: ['items', 'count']},
    ));
});

void test('contract compatibility applies successful step assertions to value inference', () => {
    const assertedInput = {
        $id: INPUT_CONTRACT,
        type: 'object',
        additionalProperties: false,
        properties: {value: {type: 'string'}},
    } as const;
    const assertedOutput = {$id: OUTPUT_CONTRACT, type: 'string'} as const;
    const graph = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'assertion-narrowed-value',
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: [{
            id: 'result',
            assert: [{
                message: 'A value is required.',
                items: ['${has(inputs.value)}'],
            }],
            value: '${inputs.value}',
            outputSchema: OUTPUT_CONTRACT,
        }],
        returns: '${steps.result.output}',
    });

    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, assertedInput],
            [OUTPUT_CONTRACT, assertedOutput],
        ]),
        workflows: [{name: graph.name, graph}],
    }));
});

void test('contract compatibility uses exact Tool input and output bindings', () => {
    const descriptor: WorkflowResolvedToolDescriptor = {
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        descriptorDigest: stableSha256({toolId: 'fixture_read'}),
        requiredApproval: null,
        packageRuntimeBinding: null,
        input: contractIdentity(functionInputSchema, FUNCTION_INPUT_CONTRACT),
        inspection: null,
        output: contractIdentity(functionOutputSchema, FUNCTION_OUTPUT_CONTRACT),
    };
    const compile = (name: string, argument: string) => compileCompatibilityWorkflow({
        dslVersion: 3,
        name,
        inputSchema: INPUT_CONTRACT,
        outputSchema: FUNCTION_RESULT_CONTRACT,
        steps: [
            {
                id: 'read',
                tool: 'fixture_read',
                with: {name: `\${${argument}}`},
            },
            {
                id: 'result',
                value: {value: '${steps.read.output.value}'},
            },
        ],
        returns: '${steps.result.output}',
    }, {
        resolveToolDescriptor: ({toolId}) =>
            toolId === 'fixture_read' ? descriptor : undefined,
    });
    const validate = (graph: ReturnType<typeof compileWorkflowDsl>) =>
        validateWorkflowCatalogContractCompatibility({
            contracts: new Map<string, Readonly<Record<string, unknown>>>([
                [INPUT_CONTRACT, inputSchema],
                [FUNCTION_INPUT_CONTRACT, functionInputSchema],
                [FUNCTION_OUTPUT_CONTRACT, functionOutputSchema],
                [FUNCTION_RESULT_CONTRACT, functionResultSchema],
            ]),
            workflows: [{name: graph.name, graph}],
        });

    assert.doesNotThrow(() =>
        validate(compile('compatible-tool-call', 'inputs.items[0].name'))
    );
    assert.throws(
        () => validate(
            compile('incompatible-tool-call', 'inputs.items[0].enabled'),
        ),
        /fixture_read\.inputs.*boolean is incompatible with string/iu,
    );
});

void test('contract compatibility checks statically representable action requests', () => {
    const compile = (name: string, value: string) => compileCompatibilityWorkflow({
        dslVersion: 3,
        name,
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: [{
            id: 'publish',
            tool: 'example_publish',
            with: {name: value},
        }],
        returns: {
            names: ['published'],
            fallbackName: 'none',
        },
    }, {
        resolveToolDescriptor: ({toolId}) =>
            toolId === 'example_publish' ? mutationToolDescriptor() : undefined,
    });
    const validate = (graph: ReturnType<typeof compileWorkflowDsl>) =>
        validateWorkflowCatalogContractCompatibility({
            contracts: new Map<string, Readonly<Record<string, unknown>>>([
                [INPUT_CONTRACT, inputSchema],
                [OUTPUT_CONTRACT, outputSchema],
                [ACTION_REQUEST_CONTRACT, actionRequestSchema],
            ]),
            workflows: [{name: graph.name, graph}],
        });

    assert.doesNotThrow(() =>
        validate(compile('compatible-action-request', '${inputs.items[0].name}'))
    );
    assert.throws(
        () => validate(
            compile('incompatible-action-request', '${inputs.items[0].enabled}'),
        ),
        /example_publish\.inputs\.name.*boolean is incompatible with string/iu,
    );
});

void test('step when narrows nullable and optional transfer values', () => {
    const compile = (name: string, when?: string) => compileCompatibilityWorkflow({
        dslVersion: 3,
        name,
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: [{
            id: 'publish',
            tool: 'example_publish',
            ...(when === undefined ? {} : {when}),
            with: {name: '${inputs.optionalName}'},
        }],
        returns: {names: [], fallbackName: 'none'},
    }, {
        resolveToolDescriptor: ({toolId}) =>
            toolId === 'example_publish' ? mutationToolDescriptor() : undefined,
    });
    const validate = (graph: ReturnType<typeof compileWorkflowDsl>) =>
        validateWorkflowCatalogContractCompatibility({
            contracts: new Map<string, Readonly<Record<string, unknown>>>([
                [INPUT_CONTRACT, inputSchema],
                [OUTPUT_CONTRACT, outputSchema],
                [ACTION_REQUEST_CONTRACT, actionRequestSchema],
            ]),
            workflows: [{name: graph.name, graph}],
        });

    assert.doesNotThrow(() => validate(compile(
        'guarded-optional-action-request',
        '${has(inputs.optionalName) && inputs.optionalName != null}',
    )));
    assert.throws(
        () => validate(compile('unguarded-optional-action-request')),
        /may be missing|may be null/iu,
    );
});

void test('contract compatibility exposes nullable mutation Tool output only for return policy', () => {
    const compile = (
        name: string,
        onFailure: 'fail' | 'return',
        outputContract: string,
    ) => compileCompatibilityWorkflow({
        dslVersion: 3,
        name,
        inputSchema: INPUT_CONTRACT,
        outputSchema: outputContract,
        steps: [{
            id: 'publish',
            tool: 'example_publish',
            with: {name: 'published'},
            onFailure,
        }],
        returns: '${steps.publish.output}',
    }, {
        resolveToolDescriptor: ({toolId}) => toolId === 'example_publish'
            ? mutationToolDescriptor(
                completedActionSetOutputSchema,
                COMPLETED_ACTION_SET_OUTPUT_CONTRACT,
            )
            : undefined,
    });
    const contracts = new Map<string, Readonly<Record<string, unknown>>>([
        [INPUT_CONTRACT, inputSchema],
        [OUTPUT_CONTRACT, outputSchema],
        [ACTION_REQUEST_CONTRACT, actionRequestSchema],
        [COMPLETED_ACTION_SET_OUTPUT_CONTRACT, completedActionSetOutputSchema],
        [TERMINAL_ACTION_SET_OUTPUT_CONTRACT, terminalActionSetOutputSchema],
    ]);
    const validate = (graph: ReturnType<typeof compileWorkflowDsl>) =>
        validateWorkflowCatalogContractCompatibility({
            contracts,
            workflows: [{name: graph.name, graph}],
        });

    assert.doesNotThrow(() => validate(compile(
        'fail-policy-completed-action-set',
        'fail',
        COMPLETED_ACTION_SET_OUTPUT_CONTRACT,
    )));
    assert.throws(
        () => validate(compile(
            'return-policy-completed-action-set',
            'return',
            COMPLETED_ACTION_SET_OUTPUT_CONTRACT,
        )),
        /may be null/iu,
    );
    assert.doesNotThrow(() => validate(compile(
        'return-policy-terminal-action-set',
        'return',
        TERMINAL_ACTION_SET_OUTPUT_CONTRACT,
    )));
});

void test('contract compatibility preserves mutation Tool action reference constraints', () => {
    const actionSetProjection = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'action-set-projection',
        inputSchema: INPUT_CONTRACT,
        outputSchema: ACTION_SET_PROJECTION_CONTRACT,
        steps: [{
            id: 'publish',
            tool: 'example_publish',
            with: {name: 'published'},
        }],
        returns: {
            actionSetId: '${has(steps.publish.execution.actionRef) '
                + '&& steps.publish.execution.actionRef != null '
                + '? steps.publish.execution.actionRef.actionSetId '
                + ': "00000000-0000-4000-8000-000000000000"}',
            requestDigest: '${has(steps.publish.execution.actionRef) '
                + '&& steps.publish.execution.actionRef != null '
                + '? steps.publish.execution.actionRef.requestDigest '
                + `: "sha256:${'0'.repeat(64)}"}`,
            actionId: '${has(steps.publish.execution.actionRef) '
                + '&& steps.publish.execution.actionRef != null '
                + '? steps.publish.execution.actionRef.actionId : "invoke"}',
            operation: '${has(steps.publish.execution.actionRef) '
                + '&& steps.publish.execution.actionRef != null '
                + '? steps.publish.execution.actionRef.toolId : "example_publish"}',
        },
    }, {
        resolveToolDescriptor: ({toolId}) =>
            toolId === 'example_publish' ? mutationToolDescriptor() : undefined,
    });
    const genericStringProjection = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'generic-string-projection',
        inputSchema: INPUT_CONTRACT,
        outputSchema: ACTION_SET_PROJECTION_CONTRACT,
        steps: [{
            id: 'result',
            value: {
                actionSetId: '${inputs.items[0].name}',
                requestDigest: '${inputs.items[0].name}',
                actionId: '${inputs.items[0].name}',
                operation: '${inputs.items[0].name}',
            },
        }],
        returns: '${steps.result.output}',
    });
    const genericDigestProjection = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'generic-digest-projection',
        inputSchema: INPUT_CONTRACT,
        outputSchema: ACTION_SET_PROJECTION_CONTRACT,
        steps: [{
            id: 'result',
            value: {
                actionSetId: '00000000-0000-4000-8000-000000000000',
                requestDigest: '${inputs.items[0].name}',
                actionId: 'publish',
                operation: 'example.publish',
            },
        }],
        returns: '${steps.result.output}',
    });
    const genericActionReferenceProjection = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'generic-action-reference-projection',
        inputSchema: INPUT_CONTRACT,
        outputSchema: ACTION_SET_PROJECTION_CONTRACT,
        steps: [{
            id: 'result',
            value: {
                actionSetId: '00000000-0000-4000-8000-000000000000',
                requestDigest: `sha256:${'0'.repeat(64)}`,
                actionId: '${inputs.items[0].name}',
                operation: 'example.publish',
            },
        }],
        returns: '${steps.result.output}',
    });
    const validate = (graph: ReturnType<typeof compileWorkflowDsl>) =>
        validateWorkflowCatalogContractCompatibility({
            contracts: new Map<string, Readonly<Record<string, unknown>>>([
                [INPUT_CONTRACT, inputSchema],
                [OUTPUT_CONTRACT, outputSchema],
                [ACTION_REQUEST_CONTRACT, actionRequestSchema],
                [ACTION_SET_PROJECTION_CONTRACT, actionSetProjectionSchema],
            ]),
            workflows: [{name: graph.name, graph}],
        });

    assert.doesNotThrow(() => validate(actionSetProjection));
    assert.throws(
        () => validate(genericStringProjection),
        /compatibility with constrained consumer schema cannot be proven/iu,
    );
    assert.throws(
        () => validate(genericDigestProjection),
        /compatibility with constrained consumer schema cannot be proven/iu,
    );
    assert.throws(
        () => validate(genericActionReferenceProjection),
        /outputs\.actionId.*compatibility with constrained consumer schema cannot be proven/iu,
    );
});

void test('mutation Tool execution is an exact discriminated union', () => {
    const compile = (
        name: string,
        outputSchema: string,
        returns: unknown,
    ) => compileCompatibilityWorkflow({
        dslVersion: 3,
        name,
        inputSchema: INPUT_CONTRACT,
        outputSchema,
        steps: [{
            id: 'publish',
            tool: 'example_publish',
            with: {name: 'published'},
            onFailure: 'return',
        }],
        returns,
    }, {
        resolveToolDescriptor: ({toolId}) =>
            toolId === 'example_publish' ? mutationToolDescriptor() : undefined,
    });
    const exact = compile(
        'exact-tool-execution',
        TOOL_EXECUTION_CONTRACT,
        '${steps.publish.execution}',
    );
    const impossible = compile(
        'impossible-tool-execution',
        IMPOSSIBLE_TOOL_EXECUTION_CONTRACT,
        {
            state: 'not_applied',
            actionRef: null,
            failure: '${steps.publish.execution.failure}',
            recovery: '${steps.publish.execution.recovery}',
        },
    );
    const contracts = new Map<string, Readonly<Record<string, unknown>>>([
        [INPUT_CONTRACT, inputSchema],
        [OUTPUT_CONTRACT, outputSchema],
        [ACTION_REQUEST_CONTRACT, actionRequestSchema],
        [TOOL_EXECUTION_CONTRACT, toolExecutionSchema],
        [IMPOSSIBLE_TOOL_EXECUTION_CONTRACT, impossibleToolExecutionSchema],
    ]);
    const validate = (graph: ReturnType<typeof compileWorkflowDsl>) =>
        validateWorkflowCatalogContractCompatibility({
            contracts,
            workflows: [{name: graph.name, graph}],
        });

    assert.doesNotThrow(() => validate(exact));
    assert.throws(
        () => validate(impossible),
        /recovery.*may be null/iu,
    );
});

void test('mutation Tool outcome alias preserves exact output and execution types', () => {
    const graph = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'exact-tool-outcome',
        inputSchema: INPUT_CONTRACT,
        outputSchema: TOOL_OUTCOME_CONTRACT,
        steps: [{
            id: 'publish',
            tool: 'example_publish',
            with: {name: 'published'},
            onFailure: 'return',
        }],
        returns: '${steps.publish.outcome}',
    }, {
        resolveToolDescriptor: ({toolId}) =>
            toolId === 'example_publish' ? mutationToolDescriptor() : undefined,
    });

    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, inputSchema],
            [OUTPUT_CONTRACT, outputSchema],
            [ACTION_REQUEST_CONTRACT, actionRequestSchema],
            [TOOL_EXECUTION_CONTRACT, toolExecutionSchema],
            [TOOL_OUTCOME_CONTRACT, toolOutcomeSchema],
        ]),
        workflows: [{name: graph.name, graph}],
    }));
});

void test('mutation outcome guards narrow select values and short-circuit expressions', () => {
    const resultContract = 'sprout://contracts/guarded-outcome-string';
    const validate = (returns: unknown) => {
        const graph = compileCompatibilityWorkflow({
            dslVersion: 3,
            name: 'guarded-mutation-outcome',
            inputSchema: INPUT_CONTRACT,
            outputSchema: resultContract,
            steps: [{
                id: 'publish',
                tool: 'example_publish',
                with: {name: 'published'},
                onFailure: 'return',
            }],
            returns,
        }, {
            resolveToolDescriptor: () => mutationToolDescriptor(),
        });
        validateWorkflowCatalogContractCompatibility({
            contracts: new Map<string, Readonly<Record<string, unknown>>>([
                [INPUT_CONTRACT, inputSchema],
                [OUTPUT_CONTRACT, outputSchema],
                [ACTION_REQUEST_CONTRACT, actionRequestSchema],
                [resultContract, {$id: resultContract, type: 'string'}],
            ]),
            workflows: [{name: graph.name, graph}],
        });
    };
    assert.doesNotThrow(() => validate({select: [
        {
            when: '${steps.publish.outcome.execution.state === "recovery_required"}',
            value: '${steps.publish.outcome.execution.actionRef.actionSetId.toUpperCase()}',
        },
        {
            when: '${steps.publish.outcome.output != null && steps.publish.outcome.output.names.length > 0}',
            value: '${steps.publish.outcome.output.names.join(",")}',
        },
        {value: 'unavailable'},
    ]}));
    assert.throws(() => validate('${steps.publish.outcome.output.names.join(",")}'), /possibly.*null|may be null/iu);
    assert.throws(() => validate({select: [
        {
            when: '${steps.publish.outcome.execution.state === "not_applied"}',
            value: '${steps.publish.outcome.execution.actionRef.actionSetId.toUpperCase()}',
        },
        {value: 'unavailable'},
    ]}), /possibly.*null|may be null/iu);
});

void test('mutation Tool report is exactly the engine-owned mutation-report shape', () => {
    const artifact = workflowEngineContractArtifact(MUTATION_REPORT_CONTRACT_ID);
    assert.notEqual(artifact, null);
    const graph = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'exact-tool-report',
        inputSchema: INPUT_CONTRACT,
        outputSchema: MUTATION_REPORT_CONTRACT_ID,
        steps: [{
            id: 'publish',
            tool: 'example_publish',
            with: {name: 'published'},
            onFailure: 'return',
        }],
        returns: '${steps.publish.report}',
    }, {
        resolveToolDescriptor: ({toolId}) =>
            toolId === 'example_publish' ? mutationToolDescriptor() : undefined,
    });

    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, inputSchema],
            [OUTPUT_CONTRACT, outputSchema],
            [ACTION_REQUEST_CONTRACT, actionRequestSchema],
            [MUTATION_REPORT_CONTRACT_ID, artifact?.jsonSchema ?? {}],
        ]),
        workflows: [{name: graph.name, graph}],
    }));
});

void test('step completion metadata is nullable and preserves the RFC3339 contract after a presence guard', () => {
    const outputId = 'sprout://contracts/completion-time';
    const validate = (expression: string) => {
        const graph = compileCompatibilityWorkflow({
            dslVersion: 3, name: 'step-time', inputSchema: INPUT_CONTRACT, outputSchema: outputId,
            steps: [{id: 'review', value: 'approved'}], returns: expression,
        });
        return validateWorkflowCatalogContractCompatibility({
            contracts: new Map<string, Readonly<Record<string, unknown>>>([
                [INPUT_CONTRACT, inputSchema], [outputId, {$id: outputId, type: 'string', format: 'date-time'}],
            ]),
            workflows: [{name: graph.name, graph}],
        });
    };
    assert.doesNotThrow(() => validate('${requirePresent(steps.review.runtime.finishedAt, "Completion is missing.")}'));
    assert.throws(() => validate('${steps.review.runtime.finishedAt}'), /null/iu);
    assert.throws(() => validate('${steps.review.runtime.authorTimestamp}'), /authorTimestamp/iu);
});

void test('a read step has no report to read', () => {
    const graph = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'read-step-report',
        inputSchema: INPUT_CONTRACT,
        outputSchema: FUNCTION_RESULT_CONTRACT,
        steps: [{id: 'first', value: 'ready'}],
        returns: '${{"value": steps.first.report.status}}',
    });

    assert.throws(
        () => validateWorkflowCatalogContractCompatibility({
            contracts: new Map<string, Readonly<Record<string, unknown>>>([
                [INPUT_CONTRACT, inputSchema],
                [FUNCTION_RESULT_CONTRACT, functionResultSchema],
            ]),
            workflows: [{name: graph.name, graph}],
        }),
        /Property 'report' does not exist/iu,
    );
});

void test('after is ordering only and does not make a step output nullable', () => {
    const graph = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'ordered-non-null-output',
        inputSchema: INPUT_CONTRACT,
        outputSchema: FUNCTION_RESULT_CONTRACT,
        steps: [
            {id: 'first', value: 'ready'},
            {id: 'second', after: ['first'], value: {value: 'done'}},
        ],
        returns: '${steps.second.output}',
    });

    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, inputSchema],
            [FUNCTION_RESULT_CONTRACT, functionResultSchema],
        ]),
        workflows: [{name: graph.name, graph}],
    }));
});

void test('contract compatibility narrows nullable mutation Tool output for JavaScript macros', () => {
    const graph = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'nullable-action-set-projection',
        inputSchema: INPUT_CONTRACT,
        outputSchema: NULLABLE_ACTION_SET_PROJECTION_CONTRACT,
        steps: [{
            id: 'publication',
            tool: 'example_publish',
            when: '${inputs.items[0].enabled}',
            with: {name: 'published'},
        }],
        returns: '${has(steps.publication.output) && steps.publication.output != null '
            + '? steps.publication.output.actions.filter(action => action.outcome == "applied")'
            + '.map(action => action.operation) : []}',
    }, {
        resolveToolDescriptor: ({toolId}) => toolId === 'example_publish'
            ? mutationToolDescriptor(
                completedActionSetOutputSchema,
                COMPLETED_ACTION_SET_OUTPUT_CONTRACT,
            )
            : undefined,
    });

    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, inputSchema],
            [OUTPUT_CONTRACT, outputSchema],
            [ACTION_REQUEST_CONTRACT, actionRequestSchema],
            [COMPLETED_ACTION_SET_OUTPUT_CONTRACT, completedActionSetOutputSchema],
            [NULLABLE_ACTION_SET_PROJECTION_CONTRACT, nullableActionSetProjectionSchema],
        ]),
        workflows: [{name: graph.name, graph}],
    }));
});

function validateExpressionWorkflow(
    name: string,
    expression: string,
    resultSchema: Readonly<Record<string, unknown>>,
    sourceSchema: Readonly<Record<string, unknown>> = inputSchema,
): void {
    const graph = compileCompatibilityWorkflow({
        dslVersion: 3,
        name,
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: [{
            id: 'result',
            value: expression,
        }],
        returns: '${steps.result.output}',
    });
    validateWorkflowCatalogContractCompatibility({
        contracts: new Map([
            [INPUT_CONTRACT, sourceSchema],
            [OUTPUT_CONTRACT, resultSchema],
        ]),
        workflows: [{name, graph}],
    });
}

const LOOP_PARENT_INPUT_CONTRACT = 'sprout://contracts/expression-loop-parent-input';
const LOOP_PARENT_OUTPUT_CONTRACT = 'sprout://contracts/expression-loop-parent-output';
const LOOP_CHILD_INPUT_CONTRACT = 'sprout://contracts/expression-loop-child-input';
const LOOP_CHILD_OUTPUT_CONTRACT = 'sprout://contracts/expression-loop-child-output';

const loopParentInputSchema = {
    $id: LOOP_PARENT_INPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {names: {type: 'array', items: {type: 'string'}}},
    required: ['names'],
} as const;

const loopParentOutputSchema = {
    $id: LOOP_PARENT_OUTPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {count: {type: 'number'}},
    required: ['count'],
} as const;

const loopChildInputSchema = {
    $id: LOOP_CHILD_INPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {name: {type: 'string', minLength: 1, maxLength: 64}},
    required: ['name'],
} as const;

const loopChildOutputSchema = {
    $id: LOOP_CHILD_OUTPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {ok: {type: 'boolean'}},
    required: ['ok'],
} as const;

function compileLoopCalleeWorkflows() {
    const parent = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'loop-callee-parent',
        inputSchema: LOOP_PARENT_INPUT_CONTRACT,
        outputSchema: LOOP_PARENT_OUTPUT_CONTRACT,
        steps: [{
            id: 'each',
            forEach: {
                items: '${inputs.names}',
                key: '${item}',
                maxItems: 4,
                execution: 'nested',
                workflow: 'loop-callee-child',
                with: {name: '${item}'},
            },
        }],
        returns: {count: '${steps.each.output.completed.length}'},
    });
    const child = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'loop-callee-child',
        inputSchema: LOOP_CHILD_INPUT_CONTRACT,
        outputSchema: LOOP_CHILD_OUTPUT_CONTRACT,
        steps: [{
            id: 'result',
            value: {ok: true},
            outputSchema: LOOP_CHILD_OUTPUT_CONTRACT,
        }],
        returns: '${steps.result.output}',
    });
    return {parent, child};
}

const loopCalleeContracts = new Map<string, Readonly<Record<string, unknown>>>([
    [LOOP_PARENT_INPUT_CONTRACT, loopParentInputSchema],
    [LOOP_PARENT_OUTPUT_CONTRACT, loopParentOutputSchema],
    [LOOP_CHILD_INPUT_CONTRACT, loopChildInputSchema],
    [LOOP_CHILD_OUTPUT_CONTRACT, loopChildOutputSchema],
]);

void test('a lowered single-callee loop child is checked like a plain step of that kind', () => {
    const {parent, child} = compileLoopCalleeWorkflows();
    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts: loopCalleeContracts,
        workflows: [
            {name: parent.name, graph: parent},
            {name: child.name, graph: child, loopCalleeKind: 'tool'},
        ],
    }));
});

void test('an authored child workflow keeps its runtime refinements at the caller', () => {
    const {parent, child} = compileLoopCalleeWorkflows();
    assert.throws(() => validateWorkflowCatalogContractCompatibility({
        contracts: loopCalleeContracts,
        workflows: [
            {name: parent.name, graph: parent},
            {name: child.name, graph: child, loopCalleeKind: null},
        ],
    }), /minLength/u);
});

function compileAssertionMessageWorkflow(message: string) {
    return compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'assertion-message-expression',
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: [{
            id: 'result',
            assert: [{message, items: ['${inputs.items.length > 0}']}],
            value: {
                names: '${inputs.items.map(entry => entry.name)}',
                fallbackName: '${inputs.optionalName ?? ""}',
            },
            outputSchema: OUTPUT_CONTRACT,
        }],
        returns: '${steps.result.output}',
    });
}

void test('contract compatibility accepts a string assertion message expression', () => {
    const graph = compileAssertionMessageWorkflow(
        '${"Expected at least one item, received " + string(inputs.items.length)}',
    );
    assert.ok(graph.expressionPrograms.some(({source}) =>
        source.includes('Expected at least one item')
    ));
    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, inputSchema],
            [OUTPUT_CONTRACT, outputSchema],
        ]),
        workflows: [{name: graph.name, graph}],
    }));
});

void test('contract compatibility rejects a non-string assertion message expression', () => {
    const graph = compileAssertionMessageWorkflow('${inputs.items.length}');
    assert.throws(() => validateWorkflowCatalogContractCompatibility({
        contracts: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, inputSchema],
            [OUTPUT_CONTRACT, outputSchema],
        ]),
        workflows: [{name: graph.name, graph}],
    }), /assert\.message/u);
});

void test('a literal assertion message stays literal', () => {
    const graph = compileAssertionMessageWorkflow('At least one item is required.');
    assert.ok(!graph.expressionPrograms.some(({source}) =>
        source.includes('At least one item')
    ));
    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, inputSchema],
            [OUTPUT_CONTRACT, outputSchema],
        ]),
        workflows: [{name: graph.name, graph}],
    }));
});

void test('contract compatibility validates code inputs and declared output before publication', () => {
    const validate = (code: string): void => {
        const graph = compileCompatibilityWorkflow({
            dslVersion: 3,
            name: 'typed-code-result',
            inputSchema: INPUT_CONTRACT,
            outputSchema: OUTPUT_CONTRACT,
            steps: [{
                id: 'result',
                with: {items: '${inputs.items}'},
                code,
                outputSchema: OUTPUT_CONTRACT,
            }],
            returns: '${steps.result.output}',
        });
        validateWorkflowCatalogContractCompatibility({
            contracts: new Map<string, Readonly<Record<string, unknown>>>([[INPUT_CONTRACT, inputSchema], [OUTPUT_CONTRACT, outputSchema]]),
            workflows: [{name: graph.name, graph}],
        });
    };
    assert.doesNotThrow(() => validate('return {names: inputs.items.map(row => row.name), fallbackName: "none"};'));
    assert.throws(() => validate('return {names: inputs.items.map(row => row.enabled), fallbackName: "none"};'), /not assignable/u);
    assert.throws(() => validate('return {names: inputs.items.map(row => row.missing), fallbackName: "none"};'), /missing/u);
    assert.throws(() => validate('return inputs.count;'), /count/u);
});

void test('contract compatibility rejects unchecked nested JavaScript results', () => {
    assert.throws(() => validateExpressionWorkflow(
        'unchecked-json-result',
        '${{"names": [], "fallbackName": String(JSON.parse("{}").missing)}}',
        outputSchema,
    ), /unknown/u);
});

void test('development descriptors infer schema-less projections through step dependencies', () => {
    const graph = compileCompatibilityWorkflow({
        dslVersion: 3,
        name: 'typed-value-chain',
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: [
            {id: 'names', value: '${inputs.items.map(row => row.name)}'},
            {id: 'result', value: {names: '${steps.names.output}', fallbackName: 'none'}},
        ],
        returns: '${steps.result.output}',
    });
    const types = inferWorkflowScriptOutputTypes({
        workflowName: graph.name, inputSchema: INPUT_CONTRACT, nodes: graph.nodes,
        contracts: new Map<string, Readonly<Record<string, unknown>>>([[INPUT_CONTRACT, inputSchema], [OUTPUT_CONTRACT, outputSchema]]),
        childOutputContracts: new Map(),
    });
    assert.equal(types.get('names'), '[string, ...Array<string>]');
    assert.equal(types.get('result'), '{"names": [string, ...Array<string>]; "fallbackName": "none"}');
});

void test('integer conversion helpers preserve truncation and non-negative numeric bounds', () => {
    assert.doesNotThrow(() => validateExpressionWorkflow('integer-conversion', '${int("42.9")}', {$id: OUTPUT_CONTRACT, type: 'integer'}));
    assert.doesNotThrow(() => validateExpressionWorkflow('unsigned-conversion', '${uint("42.9")}', {$id: OUTPUT_CONTRACT, type: 'integer', minimum: 0}));
    assert.doesNotThrow(() => validateExpressionWorkflow('truncated-bound', '${int(-0.9)}', {$id: OUTPUT_CONTRACT, type: 'integer', minimum: 0, maximum: 0}));
    assert.throws(() => validateExpressionWorkflow('fractional-conversion', '${Number("42.9")}', {$id: OUTPUT_CONTRACT, type: 'integer'}), /number is incompatible with integer/u);
});

void test('agent memory delivery has an exact shape under deferred catalog expression validation', () => {
    const validate = (memoryDelivery: string): void => {
        const graph = compileCompatibilityWorkflow({
            dslVersion: 3, name: 'typed-agent-memory', inputSchema: INPUT_CONTRACT, outputSchema: OUTPUT_CONTRACT,
            steps: [{id: 'review', agent: 'reviewer', with: {task: 'Review'}, memoryDelivery, outputSchema: OUTPUT_CONTRACT}],
            returns: '${steps.review.output}',
        });
        validateWorkflowCatalogContractCompatibility({
            contracts: new Map<string, Readonly<Record<string, unknown>>>([[INPUT_CONTRACT, inputSchema], [OUTPUT_CONTRACT, outputSchema]]),
            workflows: [{name: graph.name, graph}],
        });
    };
    assert.doesNotThrow(() => validate('${[{text: "Recorded note", references: [{entity: "Note", id: "note-1"}]}]}'));
    assert.doesNotThrow(() => validate('${[]}'));
    assert.throws(() => validate('${inputs.optionalName}'), /memoryDelivery/u);
    assert.throws(() => validate('${[{text: 42, references: []}]}'), /memoryDelivery/u);
    assert.throws(() => validate('${[{text: "Recorded note", references: [{entity: "Note", id: 42}]}]}'), /memoryDelivery/u);
    assert.throws(() => validate('${inputs.unknownMemory}'), /memoryDelivery/u);
});
