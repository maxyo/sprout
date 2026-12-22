import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    CompiledWorkflowGraphSchema,
    compileWorkflowDsl,
    COMPILED_WORKFLOW_GRAPH_VERSION,
    isCurrentCompiledWorkflowGraph,
    WorkflowCompilationError,
} from '../../../src/features/workflows/engine/compiler';
import {
    stableJson,
} from '../../../src/features/workflows/engine/common';
import {
    validateWorkflowCatalogContractCompatibility,
} from '../../../src/features/workflows/engine/contract-compatibility';
import {
    buildWorkflowStepInputAsync,
    resolveWorkflowReturnsAsync,
    resolveWorkflowValue,
    resolveWorkflowValueSelectAsync,
    WorkflowDataTransferError,
    WorkflowValueSelectError,
} from '../../../src/features/workflows/engine/data-transfer';
import {
    parseWorkflowDslYaml,
    WorkflowDslSchema,
    type WorkflowValueSelectRow,
} from '../../../src/features/workflows/engine/dsl';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';

const INPUT_CONTRACT = 'sprout://contracts/value-select-input';
const OUTPUT_CONTRACT = 'sprout://contracts/value-select-output';
const APPROVAL_CONTRACT = 'sprout://contracts/value-select-approval';

const inputSchema = {
    $id: INPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        enabled: {type: 'boolean'},
        mode: {type: 'string'},
    },
    required: ['enabled', 'mode'],
} as const;

const outputSchema = {
    $id: OUTPUT_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        actions: {
            type: 'array',
            items: {type: 'string'},
        },
    },
    required: ['actions'],
} as const;

const approvalSchema = {
    $id: APPROVAL_CONTRACT,
    type: 'object',
    additionalProperties: false,
    properties: {
        outcome: {type: 'string'},
        actions: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    operation: {type: 'string'},
                    evidence: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {status: {type: 'string'}},
                    },
                },
                required: ['operation', 'evidence'],
            },
        },
    },
    required: ['outcome', 'actions'],
} as const;

function baseWorkflow(): Record<string, unknown> {
    return {
        dslVersion: 3,
        name: 'value-select',
        inputSchema: INPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: [{
            id: 'result',
            value: {actions: []},
        }],
        returns: '${steps.result.output}',
    };
}

function testScriptEnvironment() {
    return createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [],
        variables: [
            {name: 'context', type: '{}'},
            {name: 'index', type: 'number'},
            {name: 'inputs', type: '{action: string; alsoUnselected: string; defaultValue: string; delta: number; enabled: boolean; fallbackAction: string; firstCondition: boolean; firstValue: string; first: string; full: string; mode: string; report: string; secondCondition: boolean; secondValue: string; second: string; selectedValue: string; unselectedValue: string; unselected: string; useAction: boolean; useFull: boolean; useReport: boolean}'},
            {name: 'item', type: '{id: string}'},
            {name: 'session', type: '{id: string}'},
            {name: 'steps', type: '{approval: {output: {outcome: string; actions: {operation: string; evidence: {status?: string}}[]} | null}; call: {output: unknown}; first: {output: string}; maybe: {output: {actions: string[]} | null}; missing: {output: {enabled: boolean}}; result: {output: unknown}; second: {output: string}; source: {output: {actions: string[]}}}'},
        ],
    });
}

function sourceSteps(steps: unknown): Readonly<Record<string, unknown>> {
    assert.ok(Array.isArray(steps));
    return Object.fromEntries(steps.map((step) => {
        assert.ok(typeof step === 'object' && step !== null && !Array.isArray(step));
        const {id, ...definition} = step as Record<string, unknown>;
        assert.equal(typeof id, 'string');
        return [id, definition];
    }));
}

function compileValueSelectWorkflow(workflow: Record<string, unknown>, deferExpressionTypeCheckingToContractValidation = false) {
    return compileWorkflowDsl({
        ...workflow,
        steps: sourceSteps(workflow.steps),
    }, {resolveZodEnvironment: testScriptEnvironment, deferExpressionTypeCheckingToContractValidation});
}

function validateWorkflows(...workflows: Record<string, unknown>[]): void {
    const graphs = workflows.map((workflow) => compileValueSelectWorkflow(workflow, true));
    validateWorkflowCatalogContractCompatibility({
        contracts: new Map<string, Readonly<Record<string, unknown>>>([
            [INPUT_CONTRACT, inputSchema],
            [OUTPUT_CONTRACT, outputSchema],
            [APPROVAL_CONTRACT, approvalSchema],
        ]),
        workflows: graphs.map((graph) => ({name: graph.name, graph})),
    });
}

function validateWorkflow(workflow: Record<string, unknown>): void {
    validateWorkflows(workflow);
}

/** A child whose input contract is the workflow output contract. */
function childWorkflow(): Record<string, unknown> {
    return {
        dslVersion: 3,
        name: 'value-select-child',
        entrypoint: false,
        inputSchema: OUTPUT_CONTRACT,
        outputSchema: OUTPUT_CONTRACT,
        steps: [{id: 'result', value: {actions: []}}],
        returns: '${steps.result.output}',
    };
}

function parentCalling(transfer: unknown): Record<string, unknown> {
    return {
        ...baseWorkflow(),
        steps: [{id: 'call', workflow: 'value-select-child', with: transfer}],
        returns: '${steps.call.output}',
    };
}

void test('value select schemas require an ordered final default for steps and returns', () => {
    const yaml = `
dslVersion: 3
name: value-select-yaml
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  result:
    select:
      - when: \${inputs.enabled}
        value:
          actions: [enabled]
      - value:
          actions: [default]
returns:
  select:
    - when: \${inputs.mode == "direct"}
      value: \${steps.result.output}
    - value:
        actions: [fallback]
`;
    const parsed = parseWorkflowDslYaml(yaml);
    assert.equal('select' in parsed.steps[0], true);
    assert.equal(
        typeof parsed.returns === 'object'
            && parsed.returns !== null
            && 'select' in parsed.returns,
        true,
    );

    const valid = baseWorkflow();
    valid.steps = [{
        id: 'result',
        select: [
            {when: '${inputs.enabled}', value: {actions: ['enabled']}},
            {value: {actions: ['default']}},
        ],
    }];
    assert.equal(WorkflowDslSchema.safeParse(valid).success, true);

    const invalidSteps = [
        {id: 'result'},
        {
            id: 'result',
            value: {actions: []},
            select: [{value: {actions: []}}],
        },
        {id: 'result', select: []},
        {
            id: 'result',
            select: [{when: '${inputs.enabled}', value: {actions: []}}],
        },
        {
            id: 'result',
            select: [
                {value: {actions: ['early-default']}},
                {when: '${inputs.enabled}', value: {actions: ['late']}},
            ],
        },
        {
            id: 'result',
            select: [
                {value: {actions: ['first-default']}},
                {value: {actions: ['second-default']}},
            ],
        },
        {
            id: 'result',
            select: [
                {when: 'inputs.enabled', value: {actions: ['invalid-when']}},
                {value: {actions: []}},
            ],
        },
        {
            id: 'result',
            select: Array.from({length: 257}, (_, index) => index === 256
                ? {value: {actions: []}}
                : {when: '${inputs.enabled}', value: {actions: [String(index)]}}),
        },
    ];
    for (const step of invalidSteps) {
        assert.equal(WorkflowDslSchema.safeParse({...baseWorkflow(), steps: [step]}).success, false);
    }

    for (const returns of [
        {select: []},
        {select: [{when: '${inputs.enabled}', value: {actions: []}}]},
        {
            select: [
                {value: {actions: []}},
                {when: '${inputs.enabled}', value: {actions: ['late']}},
            ],
        },
        {select: [{value: {actions: []}}], extra: true},
    ]) {
        assert.equal(WorkflowDslSchema.safeParse({...baseWorkflow(), returns}).success, false);
    }
    assert.equal(WorkflowDslSchema.safeParse({
        ...baseWorkflow(),
        returns: {actions: ['plain-return-remains-supported']},
    }).success, true);

    for (const returns of [
        {
            actions: {
                select: [{when: '${inputs.enabled}', value: ['missing-default']}],
            },
        },
        {
            actions: [{
                select: [
                    {value: 'early-default'},
                    {when: '${inputs.enabled}', value: 'late'},
                ],
            }],
        },
        {
            actions: {
                select: [{value: []}],
                extra: true,
            },
        },
    ]) {
        assert.equal(WorkflowDslSchema.safeParse({...baseWorkflow(), returns}).success, false);
    }
});

void test('returns accepts nested select tables in object fields and array elements', () => {
    const nestedObject = {
        ...baseWorkflow(),
        returns: {
            actions: {
                select: [
                    {when: '${inputs.enabled}', value: ['enabled']},
                    {value: []},
                ],
            },
        },
    };
    const nestedArray = {
        ...baseWorkflow(),
        returns: {
            actions: [{
                select: [
                    {when: "${(inputs.mode === \"direct\")}", value: 'direct'},
                    {value: 'fallback'},
                ],
            }],
        },
    };

    assert.equal(WorkflowDslSchema.safeParse(nestedObject).success, true);
    assert.equal(WorkflowDslSchema.safeParse(nestedArray).success, true);
    assert.doesNotThrow(() => validateWorkflow(nestedObject));
    assert.doesNotThrow(() => validateWorkflow(nestedArray));

    const parsed = parseWorkflowDslYaml(`
dslVersion: 3
name: nested-return-select-yaml
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  result:
    value: {actions: []}
returns:
  actions:
    select:
      - when: \${inputs.enabled}
        value: [enabled]
      - value: []
`);
    assert.deepEqual(parsed.returns, nestedObject.returns);
});

void test('compiler discovers every select expression and round-trips current graphs', () => {
    const workflow = {
        ...baseWorkflow(),
        steps: [
            {id: 'first', value: 'first'},
            {id: 'second', value: 'second'},
            {
                id: 'result',
                select: [
                    {
                        when: "${(steps.first.output === \"match\")}",
                        value: {
                            actions: ['${steps.second.output}'],
                        },
                    },
                    {
                        value: {
                            actions: ['${steps.first.output}'],
                        },
                    },
                ],
            },
        ],
        returns: {
            select: [
                {
                    when: "${(steps.second.output === \"return\")}",
                    value: '${steps.result.output}',
                },
                {value: {actions: ['${steps.first.output}']}},
            ],
        },
    };
    const graph = compileValueSelectWorkflow(workflow);
    const result = graph.nodes.find(({id}) => id === 'result');
    assert.deepEqual(result?.dependencies, ['first', 'second']);
    assert.deepEqual(
        graph.edges.filter(({to, kind}) => to === 'result' && kind === 'data'),
        [
            {from: 'first', to: 'result', kind: 'data'},
            {from: 'second', to: 'result', kind: 'data'},
        ],
    );
    const sources = graph.expressionPrograms.map(({source}) => source);
    for (const source of [
        "${(steps.first.output === \"match\")}",
        '${steps.second.output}',
        '${steps.first.output}',
        "${(steps.second.output === \"return\")}",
        '${steps.result.output}',
    ]) {
        assert.equal(sources.includes(source), true, source);
    }

    const serialized = JSON.parse(stableJson(graph)) as unknown;
    assert.deepEqual(CompiledWorkflowGraphSchema.parse(serialized), graph);

    assert.equal(graph.compiledVersion, COMPILED_WORKFLOW_GRAPH_VERSION);
    assert.equal(isCurrentCompiledWorkflowGraph(graph), true);
    const missingCompiledVersion = structuredClone(graph) as Record<string, unknown>;
    delete missingCompiledVersion.compiledVersion;
    assert.equal(CompiledWorkflowGraphSchema.safeParse(missingCompiledVersion).success, false);

    const unknownDormantReference = {
        ...baseWorkflow(),
        steps: [{
            id: 'result',
            select: [
                {
                    when: '${inputs.enabled}',
                    value: {actions: ['${steps.missing.output}']},
                },
                {value: {actions: []}},
            ],
        }],
    };
    assert.throws(
        () => compileValueSelectWorkflow(unknownDormantReference),
        (error: unknown) => error instanceof WorkflowCompilationError
            && /unknown step "missing"/u.test(error.message),
    );
});

void test('compiler discovers expressions and rejects unknown references in nested returns selects', () => {
    const graph = compileValueSelectWorkflow({
        ...baseWorkflow(),
        steps: [
            {id: 'first', value: 'first'},
            {id: 'second', value: 'second'},
        ],
        returns: {
            actions: [{
                select: [
                    {
                        when: "${(steps.first.output === \"first\")}",
                        value: '${steps.second.output}',
                    },
                    {value: '${steps.first.output}'},
                ],
            }],
        },
    });
    const sources = graph.expressionPrograms.map(({source}) => source);
    assert.equal(sources.includes("${(steps.first.output === \"first\")}"), true);
    assert.equal(sources.includes('${steps.second.output}'), true);
    assert.equal(sources.includes('${steps.first.output}'), true);
    assert.deepEqual(CompiledWorkflowGraphSchema.parse(
        JSON.parse(stableJson(graph)) as unknown,
    ), graph);

    assert.throws(
        () => compileValueSelectWorkflow({
            ...baseWorkflow(),
            returns: {
                actions: {
                    select: [
                        {when: '${inputs.enabled}', value: '${steps.missing.output}'},
                        {value: []},
                    ],
                },
            },
        }),
        (error: unknown) => error instanceof WorkflowCompilationError
            && /unknown step "missing"/u.test(error.message),
    );
});

void test('contract compatibility checks boolean guards and every selectable branch', () => {
    const compatible = {
        ...baseWorkflow(),
        steps: [{
            id: 'result',
            outputSchema: OUTPUT_CONTRACT,
            select: [
                {
                    when: '${inputs.enabled}',
                    value: {actions: ['enabled']},
                },
                {value: {actions: []}},
            ],
        }],
    };
    assert.doesNotThrow(() => validateWorkflow(compatible));

    const invalidCondition = structuredClone(compatible);
    invalidCondition.steps[0].select[0].when = '${inputs.mode}';
    assert.throws(
        () => validateWorkflow(invalidCondition),
        /select\[0\]\.when.*string is incompatible with boolean/iu,
    );

    const invalidDormantStepBranch = {
        ...baseWorkflow(),
        steps: [{
            id: 'result',
            outputSchema: OUTPUT_CONTRACT,
            select: [
                {when: '${false}', value: {}},
                {value: {actions: []}},
            ],
        }],
    };
    assert.throws(
        () => validateWorkflow(invalidDormantStepBranch),
        /select\[0\]\.value\.actions.*cannot exist but is required/iu,
    );

    const invalidRootBranch = {
        ...baseWorkflow(),
        returns: {
            select: [
                {when: '${false}', value: {}},
                {value: {actions: []}},
            ],
        },
    };
    assert.throws(
        () => validateWorkflow(invalidRootBranch),
        /returns\.select\[0\]\.value\.actions.*cannot exist but is required/iu,
    );

    const invalidInferredStepBranch = {
        ...baseWorkflow(),
        steps: [{
            id: 'result',
            select: [
                {when: '${false}', value: {actions: 1}},
                {value: {actions: []}},
            ],
        }],
    };
    assert.throws(
        () => validateWorkflow(invalidInferredStepBranch),
        /returns\.actions.*incompatible type for array/iu,
    );
});

void test('contract compatibility checks every nested returns select alternative', () => {
    assert.throws(
        () => validateWorkflow({
            ...baseWorkflow(),
            returns: {
                actions: {
                    select: [
                        {when: '${false}', value: 1},
                        {value: []},
                    ],
                },
            },
        }),
        /returns\.actions\.select\[0\]\.value.*incompatible type for array/iu,
    );

    assert.throws(
        () => validateWorkflow({
            ...baseWorkflow(),
            returns: {
                actions: [{
                    select: [
                        {when: '${false}', value: 1},
                        {value: 'fallback'},
                    ],
                }],
            },
        }),
        /returns\.actions\[0\]\.select\[0\]\.value.*incompatible type for string/iu,
    );

    assert.throws(
        () => validateWorkflow({
            ...baseWorkflow(),
            returns: {
                actions: {
                    select: [
                        {when: '${inputs.mode}', value: []},
                        {value: []},
                    ],
                },
            },
        }),
        /returns\.actions\.select\[0\]\.when.*string is incompatible with boolean/iu,
    );
});

void test('select row true-facts narrow guarded optional step output for row values', () => {
    assert.doesNotThrow(() => validateWorkflow({
        ...baseWorkflow(),
        steps: [
            {
                id: 'maybe',
                when: '${inputs.enabled}',
                value: {actions: ['available']},
                outputSchema: OUTPUT_CONTRACT,
            },
            {
                id: 'result',
                outputSchema: OUTPUT_CONTRACT,
                select: [
                    {
                        when: '${steps.maybe.output != null}',
                        value: {actions: '${steps.maybe.output.actions}'},
                    },
                    {value: {actions: []}},
                ],
            },
        ],
    }));
});

void test('select when propagates nested logical-and guards into exists collections', () => {
    assert.doesNotThrow(() => validateWorkflow({
        ...baseWorkflow(),
        steps: [
            {
                id: 'approval',
                when: '${inputs.enabled}',
                outputSchema: APPROVAL_CONTRACT,
                value: {
                    outcome: 'applied',
                    actions: [{
                        operation: 'scm.approveChange',
                        evidence: {status: 'already_applied'},
                    }],
                },
            },
            {
                id: 'result',
                outputSchema: OUTPUT_CONTRACT,
                select: [
                    {
                        when: '${has(steps.approval.output) '
                            + '&& steps.approval.output != null '
                            + '&& steps.approval.output.actions.some((action) => '
                            + 'action.operation === "scm.approveChange" '
                            + '&& has(action.evidence.status) '
                            + '&& action.evidence.status === "already_applied")}',
                        value: {actions: ['already-applied']},
                    },
                    {value: {actions: []}},
                ],
            },
        ],
    }));
});

void test('root returns select preserves the workflow.call fail-closed boundary', () => {
    assert.throws(
        () => compileValueSelectWorkflow({
            ...baseWorkflow(),
            returns: {
                select: [
                    {
                        when: '${true}',
                        value: "${call(workflow, \"fixture.read\", ({\"name\": \"x\"}))}",
                    },
                    {value: {actions: []}},
                ],
            },
        }),
        /Unknown JavaScript identifier "call"/iu,
    );
});

void test('runtime select resolution is ordered, lazy, async, and prototype-safe', async () => {
    const calls: string[] = [];
    const evaluator = async (source: string): Promise<unknown> => {
        calls.push(source);
        await Promise.resolve();
        if (source === '${inputs.firstCondition}') return false;
        if (source === '${inputs.secondCondition}') return true;
        if (source === '${inputs.selectedValue}') {
            return {actions: ['selected']};
        }
        throw new Error(`Unexpected evaluation of ${source}`);
    };
    const selected = await resolveWorkflowValueSelectAsync([
        {
            when: '${inputs.firstCondition}',
            value: '${inputs.unselectedValue}',
        },
        {
            when: '${inputs.secondCondition}',
            value: {
                result: '${inputs.selectedValue}',
            },
        },
        {
            value: '${inputs.defaultValue}',
        },
    ], {}, evaluator, 'Test select');
    assert.deepEqual(calls, [
        '${inputs.firstCondition}',
        '${inputs.secondCondition}',
        '${inputs.selectedValue}',
    ]);
    assert.equal(Object.getPrototypeOf(selected), null);
    assert.equal(
        Object.getPrototypeOf((selected as Record<string, unknown>).result),
        null,
    );
    assert.equal(stableJson(selected), '{"result":{"actions":["selected"]}}');

    const firstMatchCalls: string[] = [];
    const firstMatch = await resolveWorkflowValueSelectAsync([
        {when: '${inputs.first}', value: '${inputs.firstValue}'},
        {when: '${inputs.second}', value: '${inputs.secondValue}'},
        {value: '${inputs.defaultValue}'},
    ], {}, async (source) => {
        firstMatchCalls.push(source);
        if (source === '${inputs.first}') return true;
        if (source === '${inputs.firstValue}') return 'first';
        throw new Error(`Dormant expression evaluated: ${source}`);
    });
    assert.equal(firstMatch, 'first');
    assert.deepEqual(firstMatchCalls, ['${inputs.first}', '${inputs.firstValue}']);

    const defaultCalls: string[] = [];
    const fallback = await resolveWorkflowReturnsAsync({
        select: [
            {when: '${inputs.first}', value: '${inputs.unselected}'},
            {when: '${inputs.second}', value: '${inputs.alsoUnselected}'},
            {value: {actions: ['default']}},
        ],
    }, {}, async (source) => {
        defaultCalls.push(source);
        return false;
    });
    assert.equal(stableJson(fallback), '{"actions":["default"]}');
    assert.deepEqual(defaultCalls, ['${inputs.first}', '${inputs.second}']);
});

void test('nested returns selects resolve lazily and sequentially inside objects and arrays', async () => {
    const calls: string[] = [];
    const resolved = await resolveWorkflowReturnsAsync({
        report: {
            select: [
                {
                    when: '${inputs.useReport}',
                    value: '${inputs.report}',
                },
                {value: {status: 'skipped'}},
            ],
        },
        actions: [{
            select: [
                {
                    when: '${inputs.useAction}',
                    value: '${inputs.action}',
                },
                {value: '${inputs.fallbackAction}'},
            ],
        }],
    }, {}, async (source) => {
        calls.push(source);
        await Promise.resolve();
        if (source === '${inputs.useReport}') return false;
        if (source === '${inputs.useAction}') return true;
        if (source === '${inputs.action}') return 'published';
        throw new Error(`Dormant expression evaluated: ${source}`);
    });

    assert.deepEqual(calls, [
        '${inputs.useReport}',
        '${inputs.useAction}',
        '${inputs.action}',
    ]);
    assert.equal(stableJson(resolved), '{"actions":["published"],"report":{"status":"skipped"}}');
    assert.equal(Object.getPrototypeOf(resolved), null);
    assert.equal(
        Object.getPrototypeOf((resolved as Record<string, unknown>).report),
        null,
    );
});

void test('nested returns select materialization rejects prototype keys', async () => {
    for (const key of ['__proto__', 'prototype', 'constructor']) {
        const returns = JSON.parse(
            `{"report":{"select":[{"value":{"${key}":"blocked"}}]}}`,
        ) as Parameters<typeof resolveWorkflowReturnsAsync>[0];
        await assert.rejects(
            () => resolveWorkflowReturnsAsync(returns, {}),
            (error: unknown) => error instanceof WorkflowDataTransferError
                && error.message.includes(key),
        );
    }
});

void test('nested returns select preserves the workflow.call fail-closed boundary', () => {
    assert.throws(
        () => compileValueSelectWorkflow({
            ...baseWorkflow(),
            returns: {
                actions: {
                    select: [
                        {
                            when: '${true}',
                            value: "${call(workflow, \"fixture.read\", ({\"name\": \"x\"}))}",
                        },
                        {value: []},
                    ],
                },
            },
        }),
        /Unknown JavaScript identifier "call"/iu,
    );
});

void test('runtime select resolution rejects non-boolean conditions and broken invariants', async () => {
    await assert.rejects(
        () => resolveWorkflowValueSelectAsync([
            {when: '${condition}', value: 'selected'},
            {value: 'default'},
        ], {}, async () => 'not-a-boolean', 'Invalid condition select'),
        (error: unknown) => error instanceof WorkflowValueSelectError
            && error.kind === 'condition'
            && /row 1 when must resolve to a boolean/u.test(error.message),
    );

    const missingDefault: WorkflowValueSelectRow[] = [
        {when: '${false}', value: 'never'},
    ];
    await assert.rejects(
        () => resolveWorkflowValueSelectAsync(
            missingDefault,
            {},
            async () => false,
            'Broken select',
        ),
        (error: unknown) => error instanceof WorkflowValueSelectError
            && error.kind === 'invariant'
            && /exactly one unconditional row/u.test(error.message),
    );
});

void test('value step fields accept select tables at any depth', () => {
    const nested = {
        ...baseWorkflow(),
        steps: [{
            id: 'result',
            outputSchema: OUTPUT_CONTRACT,
            value: {
                actions: {
                    select: [
                        {when: '${inputs.enabled}', value: ['enabled']},
                        {value: []},
                    ],
                },
            },
        }],
    };
    assert.equal(WorkflowDslSchema.safeParse(nested).success, true);
    assert.doesNotThrow(() => validateWorkflow(nested));

    assert.throws(
        () => validateWorkflow({
            ...baseWorkflow(),
            steps: [{
                id: 'result',
                outputSchema: OUTPUT_CONTRACT,
                value: {
                    actions: {
                        select: [
                            {when: '${false}', value: 1},
                            {value: []},
                        ],
                    },
                },
            }],
        }),
        /steps\[0\]\.value\.actions\.select\[0\]\.value.*incompatible type for array/iu,
    );

    assert.throws(
        () => validateWorkflow({
            ...baseWorkflow(),
            steps: [{
                id: 'result',
                outputSchema: OUTPUT_CONTRACT,
                value: {
                    actions: [{
                        select: [
                            {when: '${false}', value: 1},
                            {value: 'fallback'},
                        ],
                    }],
                },
            }],
        }),
        /steps\[0\]\.value\.actions\[0\]\.select\[0\]\.value.*incompatible type for string/iu,
    );
});

void test('with accepts a select table as the whole input and inside its fields', () => {
    const wholeTransfer = parentCalling({
        select: [
            {when: '${inputs.enabled}', value: {actions: ['enabled']}},
            {value: {actions: []}},
        ],
    });
    assert.equal(WorkflowDslSchema.safeParse(wholeTransfer).success, true);
    assert.doesNotThrow(() => validateWorkflows(wholeTransfer, childWorkflow()));

    const nestedTransfer = parentCalling({
        actions: {
            select: [
                {when: '${inputs.enabled}', value: ['enabled']},
                {value: []},
            ],
        },
    });
    assert.equal(WorkflowDslSchema.safeParse(nestedTransfer).success, true);
    assert.doesNotThrow(() => validateWorkflows(nestedTransfer, childWorkflow()));
});

void test('every with select alternative is checked against the child input contract', () => {
    assert.throws(
        () => validateWorkflows(parentCalling({
            select: [
                {when: '${false}', value: {}},
                {value: {actions: []}},
            ],
        }), childWorkflow()),
        /steps\[0\]\.with\.select\[0\]\.value\.actions.*cannot exist but is required/iu,
    );

    assert.throws(
        () => validateWorkflows(parentCalling({
            actions: {
                select: [
                    {when: '${false}', value: 1},
                    {value: []},
                ],
            },
        }), childWorkflow()),
        /steps\[0\]\.with\.actions\.select\[0\]\.value.*incompatible type for array/iu,
    );

    assert.throws(
        () => validateWorkflows(parentCalling({
            actions: {
                select: [
                    {when: '${inputs.mode}', value: []},
                    {value: []},
                ],
            },
        }), childWorkflow()),
        /steps\[0\]\.with\.actions\.select\[0\]\.when.*string is incompatible with boolean/iu,
    );
});

void test('a select table anywhere requires its ordered final default row', () => {
    const positions: readonly Readonly<{
        workflow: Record<string, unknown>;
        path: readonly (string | number)[];
    }>[] = [
        {
            workflow: {
                ...baseWorkflow(),
                steps: [{
                    id: 'result',
                    value: {actions: {select: [{when: '${inputs.enabled}', value: []}]}},
                }],
            },
            path: ['steps', 0, 'value', 'actions', 'select'],
        },
        {
            workflow: parentCalling({
                actions: {
                    select: [
                        {value: []},
                        {when: '${inputs.enabled}', value: ['late']},
                    ],
                },
            }),
            path: ['steps', 0, 'with', 'actions', 'select', 0],
        },
    ];
    for (const position of positions) {
        const parsed = WorkflowDslSchema.safeParse(position.workflow);
        assert.equal(parsed.success, false);
        const located = flattenIssuePaths(parsed.error?.issues ?? []);
        assert.ok(located.some((issue) =>
            /select requires exactly one unconditional row|unconditional select row must be last/u
                .test(issue.message)
            && stableJson(issue.path) === stableJson(position.path)
        ), stableJson(located));
    }
});

type LocatedIssue = Readonly<{
    message: string;
    path: readonly (string | number)[];
}>;

/** Zod union issues nest; a select row position lives on the accumulated path. */
function flattenIssuePaths(
    issues: readonly unknown[],
    prefix: readonly (string | number)[] = [],
): readonly LocatedIssue[] {
    return issues.flatMap((issue) => {
        if (typeof issue !== 'object' || issue === null) return [];
        const record = issue as Readonly<Record<string, unknown>>;
        const segments = Array.isArray(record['path'])
            ? record['path'].filter((segment): segment is string | number =>
                typeof segment === 'string' || typeof segment === 'number'
            )
            : [];
        const path = [...prefix, ...segments];
        const nested = Array.isArray(record['errors'])
            ? record['errors'].flatMap((branch) => Array.isArray(branch) ? branch : [])
            : [];
        const message = typeof record['message'] === 'string' ? record['message'] : '';
        return [{message, path}, ...flattenIssuePaths(nested, path)];
    });
}

void test('the object key "select" stays reserved in value and with positions', () => {
    for (const workflow of [
        {
            ...baseWorkflow(),
            steps: [{
                id: 'result',
                value: {actions: {select: [{value: []}], extra: true}},
            }],
        },
        parentCalling({select: [{value: {actions: []}}], extra: true}),
        parentCalling({actions: {select: [{value: []}], extra: true}}),
    ]) {
        assert.equal(WorkflowDslSchema.safeParse(workflow).success, false);
    }
});

void test('with select tables resolve lazily at runtime, whole or nested', async () => {
    const calls: string[] = [];
    const evaluate = async (source: string): Promise<unknown> => {
        calls.push(source);
        await Promise.resolve();
        if (source === '${inputs.useFull}') return false;
        if (source === '${inputs.delta}') return ['delta'];
        throw new Error(`Dormant expression evaluated: ${source}`);
    };

    const nested = await buildWorkflowStepInputAsync({
        with: {
            actions: {
                select: [
                    {when: '${inputs.useFull}', value: '${inputs.full}'},
                    {value: '${inputs.delta}'},
                ],
            },
        },
    }, {}, undefined, evaluate);
    assert.equal(stableJson(nested), '{"actions":["delta"]}');
    assert.deepEqual(calls, ['${inputs.useFull}', '${inputs.delta}']);
    assert.equal(Object.getPrototypeOf(nested), null);

    const whole = await buildWorkflowStepInputAsync({
        with: {
            select: [
                {when: '${inputs.useFull}', value: '${inputs.full}'},
                {value: {actions: '${inputs.delta}'}},
            ],
        },
    }, {}, undefined, evaluate);
    assert.equal(stableJson(whole), '{"actions":["delta"]}');
});

void test('a runtime with select reports the failing table by its authoring path', async () => {
    await assert.rejects(
        () => buildWorkflowStepInputAsync({
            with: {
                actions: {
                    select: [{when: '${inputs.enabled}', value: []}],
                },
            },
        }, {}, undefined, async () => false),
        (error: unknown) => error instanceof WorkflowValueSelectError
            && error.kind === 'invariant'
            && error.message.startsWith('Workflow with select at $["actions"]')
            && /exactly one unconditional row/u.test(error.message),
    );

    await assert.rejects(
        () => buildWorkflowStepInputAsync({
            with: {
                actions: {
                    select: [
                        {when: '${inputs.enabled}', value: []},
                        {value: []},
                    ],
                },
            },
        }, {}, undefined, async () => 'not-a-boolean'),
        (error: unknown) => error instanceof WorkflowValueSelectError
            && error.kind === 'condition'
            && /at \$\["actions"\] row 1 when must resolve to a boolean/u.test(error.message),
    );
});

void test('a with select row condition creates the same data dependency as any read', () => {
    const graph = compileValueSelectWorkflow({
        ...baseWorkflow(),
        steps: [
            {id: 'source', value: {actions: []}, outputSchema: OUTPUT_CONTRACT},
            {
                id: 'call',
                workflow: 'value-select-child',
                with: {
                    actions: {
                        select: [
                            {
                                when: "${(size(steps.source.output.actions) > 0)}",
                                value: '${steps.source.output.actions}',
                            },
                            {value: []},
                        ],
                    },
                },
            },
        ],
        returns: '${steps.call.output}',
    });
    assert.deepEqual(
        graph.edges.filter((edge) => edge.to === 'call'),
        [{from: 'source', to: 'call', kind: 'data'}],
    );

    assert.throws(
        () => compileValueSelectWorkflow({
            ...baseWorkflow(),
            steps: [{
                id: 'call',
                workflow: 'value-select-child',
                with: {
                    actions: {
                        select: [
                            {when: '${steps.missing.output.enabled}', value: []},
                            {value: []},
                        ],
                    },
                },
            }],
            returns: '${steps.call.output}',
        }),
        (error: unknown) => error instanceof WorkflowCompilationError
            && /unknown step "missing"/u.test(error.message),
    );
});

void test('synchronous value resolution selects nested tables the same way', () => {
    const resolved = resolveWorkflowValue({
        actions: {
            select: [
                {when: '${false}', value: ['never']},
                {value: ['default']},
            ],
        },
    }, {});
    assert.equal(stableJson(resolved), '{"actions":["default"]}');
});
