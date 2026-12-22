import assert from 'node:assert/strict';
import {test} from 'node:test';
import ts from 'typescript';
import {
    stableSha256,
    type WorkflowValue,
} from '../../../src/features/workflows/engine/common';
import {
    buildWorkflowStepInput,
    buildWorkflowStepInputAsync,
    resolveWorkflowValue,
    resolveWorkflowValueAsync,
    WorkflowDataTransferError,
} from '../../../src/features/workflows/engine/data-transfer';
import {
    collectWorkflowExpressionPathRoots,
    collectWorkflowExpressionSessionSources,
    collectWorkflowExpressionStepReferences,
    evaluateWorkflowExpression,
    JS_RUNTIME_VERSION,
    extractWorkflowExpressions,
    parseWorkflowExpression,
    WorkflowExpressionError,
} from '../../../src/features/workflows/engine/expression';

const inputSchema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
        id: {type: 'string'},
        count: {type: 'integer', default: 3},
        nullable: {type: ['string', 'null'], default: 'fallback'},
    },
    required: ['id'],
} as const;

void test('workflow expressions evaluate only bounded paths, literals, and operators', () => {
    const scope = {
        inputs: {task: {id: 'TASK-1'}},
        steps: {
            research: {output: {questions: ['one', 'two']}},
        },
        context: {enabled: true},
        item: {score: 4},
        index: 0,
    };

    assert.equal(evaluateWorkflowExpression('${inputs.task.id}', scope), 'TASK-1');
    assert.equal(
        evaluateWorkflowExpression(
            "${(size(steps.research.output.questions) > 0)}",
            scope,
        ),
        true,
    );
    assert.equal(
        evaluateWorkflowExpression("${(context.enabled && (item.score >= 4))}", scope),
        true,
    );
    assert.equal(evaluateWorkflowExpression("${((!false) || (index === 2))}", scope), true);
    assert.deepEqual(
        [
            ...collectWorkflowExpressionStepReferences(
                "${(size(steps[\"research\"].output.questions) > 0)}",
            ),
        ],
        ['research'],
    );
    assert.deepEqual(
        [
            ...collectWorkflowExpressionStepReferences(
                "${workflowIndex(steps.research.output, inputs.field)}",
            ),
        ],
        ['research'],
    );
});

void test('session sources name only the steps whose session is actually taken', () => {
    const sources = (source: string): string[] =>
        [...collectWorkflowExpressionSessionSources(source)].sort();

    assert.deepEqual(sources('${steps.warmup.sessionRef}'), ['warmup']);
    assert.deepEqual(sources('${steps["check-out"].sessionRef}'), ['check-out']);
    // Both branches must be named: which one supplies the session is not
    // knowable here, and the guard step supplies nothing.
    assert.deepEqual(
        sources("${(steps.depth.output.primary ? steps.a.sessionRef : steps.b.sessionRef)}"),
        ['a', 'b'],
    );
    // Narrower than a step reference on purpose.
    assert.deepEqual(sources('${steps.warmup.output}'), []);
    assert.deepEqual(sources('${steps.warmup.output.sessionRef}'), []);
    // A session handed in from outside the graph names no step to compare with.
    assert.deepEqual(sources('${inputs.sessionRef}'), []);
    assert.deepEqual(
        sources("${inputs.groups.map((steps) => (steps.a.sessionRef))}"),
        [],
    );
});

void test('direct JavaScript AST analysis keeps macro binders lexical and free roots exact', () => {
    const nestedMacros = "${inputs.groups.map((steps) => (steps.items.filter((item) => (item.enabled)).map((item) => (item.name))))}";
    assert.deepEqual(
        [...collectWorkflowExpressionPathRoots(nestedMacros)],
        ['inputs'],
    );
    assert.deepEqual(
        [...collectWorkflowExpressionStepReferences(nestedMacros)],
        [],
    );
    for (const source of [
        "${call(workflow, \"fixture.read\", ({\"value\": inputs.value}))}",
        "${call(inputs.target, \"fixture.read\", ({}))}",
        "${call(workflow.target, \"fixture.read\", ({}))}",
        "${inputs.items.map((workflow) => (call(workflow, \"fixture.read\", ({}))))}",
    ]) {
        assert.throws(() => parseWorkflowExpression(source), WorkflowExpressionError);
    }
});

void test('direct JavaScript AST preserves source ranges and parser errors', () => {
    const ast = parseWorkflowExpression('${inputs.task.id}');
    assert.equal(ts.isPropertyAccessExpression(ast), true);
    assert.equal(ast.getText(), 'inputs.task.id');
    assert.equal(ast.getEnd() - ast.getStart(), 14);

    assert.throws(
        () => parseWorkflowExpression('inputs.task.id'),
        /must be wrapped in \$\{\.\.\.\}/u,
    );
    assert.throws(
        () => parseWorkflowExpression('${inputs.}'),
        (error: unknown) =>
            error instanceof WorkflowExpressionError
            && error.cause instanceof Error
            && error.cause.name === 'WorkflowScriptSyntaxError'
            && /Identifier expected/u.test(error.message),
    );
    assert.throws(
        () => extractWorkflowExpressions('prefix ${inputs.value'),
        /Unterminated workflow expression at offset 7/u,
    );
});

void test('workflow expressions support JavaScript methods, dynamic matches, and double semantics', () => {
    const scope = {
        inputs: {
            value: 'sprout-42',
            pattern: '^sprout-[0-9]+$',
            items: [1, 2, 3],
        },
    };

    assert.equal(
        evaluateWorkflowExpression("${matches(inputs.value, inputs.pattern)}", scope),
        true,
    );
    assert.equal(
        evaluateWorkflowExpression("${double(size(inputs.items.filter((item) => ((item > 1)))))}", scope),
        2,
    );
    assert.equal(
        evaluateWorkflowExpression("${size(inputs.items.filter((item) => ((item > 1))))}", scope),
        2,
    );
    assert.equal(evaluateWorkflowExpression("${(1 + 2)}", scope), 3);
    assert.equal(evaluateWorkflowExpression("${(1 + 2)}", scope), 3);
    assert.equal(evaluateWorkflowExpression("${(1 / 2)}", scope), 0.5);
    assert.equal(evaluateWorkflowExpression("${workflowIndex(inputs.items, 1)}", scope), 2);
    assert.throws(
        () => evaluateWorkflowExpression("${matches(inputs.value, \"[\")}", scope),
        WorkflowExpressionError,
    );
});

void test('runtime JavaScript cache identity must match source and exact QuickJS version', () => {
    const source = "${(1 + 2)}";
    const scope = {inputs: {}, steps: {}, context: {}};
    const identity = {
        graphDigest: stableSha256({graph: 'fixture'}),
        expressionDigest: stableSha256(source.slice(2, -1)),
        zodEnvironmentDigest: stableSha256({environment: 'fixture'}),
        jsRuntimeVersion: JS_RUNTIME_VERSION,
    };

    assert.equal(evaluateWorkflowExpression(source, scope, identity), 3);
    assert.throws(
        () => evaluateWorkflowExpression(source, scope, {
            ...identity,
            expressionDigest: stableSha256('different source'),
        }),
        /does not match its source or runtime/u,
    );
    assert.throws(
        () => evaluateWorkflowExpression(source, scope, {
            ...identity,
            jsRuntimeVersion: '8.0.1',
        }),
        /does not match its source or runtime/u,
    );
});

void test('workflow expressions reject calls, computed paths, unsafe roots, and prototypes', () => {
    for (const source of [
        '${process.env}',
        "${task(inputs)}",
        "${workflowIndex(steps, inputs.step)}",
        '${inputs.constructor}',
        '${inputs.prototype}',
        '${inputs["__proto__"]}',
        '${inputs["constructor"]}',
        "${({\"__proto__\": 1})}",
        "${({\"prototype\": 1})}",
        "${({\"constructor\": 1})}",
    ]) {
        assert.throws(() => parseWorkflowExpression(source), WorkflowExpressionError);
    }
});

void test('expression extraction respects JavaScript quoted-string and object boundaries', () => {
    const source = "prefix ${({\"raw\": \"raw } text\", \"triple\": \"triple } text\", \"nested\": ({\"value\": 1})})} suffix ${\"raw triple } text\"}";
    const expressions = extractWorkflowExpressions(source);

    assert.equal(expressions.length, 2);
    assertJsonEqual(
        evaluateWorkflowExpression(expressions[0], {
            inputs: {},
            steps: {},
            context: {},
        }),
        {
            raw: 'raw } text',
            triple: 'triple } text',
            nested: {value: 1},
        },
    );
    assert.equal(
        evaluateWorkflowExpression(expressions[1], {
            inputs: {},
            steps: {},
            context: {},
        }),
        'raw triple } text',
    );
});

void test('JavaScript callbacks evaluate bounded maps, strings, and conditionals', () => {
    const value = evaluateWorkflowExpression(
        "${({\"names\": inputs.items.filter((item) => (item.enabled)).map((item) => (item.name)).join(\",\"), \"score\": (double(size(inputs.items.filter((item) => (item.enabled)))) * 2)})}",
        {
            inputs: {
                items: [
                    {name: 'first', enabled: true},
                    {name: 'ignored', enabled: false},
                    {name: 'second', enabled: true},
                ],
            },
            steps: {},
            context: {},
        },
    );

    assertJsonEqual(value, {
        names: 'first,second',
        score: 4,
    });
    assertJsonEqual(
        evaluateWorkflowExpression(
            "${inputs.items.filter((item) => (item.enabled)).map((item) => (item.name))}",
            {
                inputs: {
                    items: [
                        {name: 'first', enabled: true},
                        {name: 'ignored', enabled: false},
                    ],
                },
            },
        ),
        ['first'],
    );
    assert.equal(
        evaluateWorkflowExpression(
            "${workflowIndex(inputs.items, inputs.selectedIndex)}",
            {inputs: {items: ['first', 'second'], selectedIndex: 1}},
        ),
        'second',
    );
    assert.equal(
        evaluateWorkflowExpression(
            "${((has(inputs.missing) && (inputs.missing != null)) ? inputs.missing : (inputs.enabled ? (4 + 2) : 0))}",
            {
                inputs: {enabled: true},
                steps: {},
                context: {},
            },
        ),
        6,
    );
    for (const source of [
        "${reduce(inputs.items, item, item)}",
        "${now(Date)}",
        "${random(Math)}",
    ]) {
        assert.throws(() => parseWorkflowExpression(source), WorkflowExpressionError);
    }
});

void test('JavaScript callback locals remain lexical when nested macros shadow a binding', () => {
    assertJsonEqual(
        evaluateWorkflowExpression(
            "${({\"mapped\": inputs.groups.map((row) => (({\"names\": row.items.map((row) => (row.name)), \"group\": row.name}))), \"fallback\": inputs.fallback.name})}",
            {
                inputs: {
                    fallback: {name: 'fallback'},
                    groups: [
                        {
                            name: 'first-group',
                            items: [{name: 'first'}, {name: 'second'}],
                        },
                        {
                            name: 'second-group',
                            items: [{name: 'third'}],
                        },
                    ],
                },
                steps: {},
                context: {},
            },
        ),
        {
            mapped: [
                {names: ['first', 'second'], group: 'first-group'},
                {names: ['third'], group: 'second-group'},
            ],
            fallback: 'fallback',
        },
    );
});

void test('expression access and results reject inherited or prototype-polluting data', () => {
    assert.equal(
        evaluateWorkflowExpression('${has(inputs.toString)}', {
            inputs: {},
            steps: {},
            context: {},
        }),
        false,
    );
    assert.throws(
        () => evaluateWorkflowExpression('${inputs.toString}', {
            inputs: {},
            steps: {},
            context: {},
        }),
        WorkflowExpressionError,
    );
    const unsafe = JSON.parse(
        '{"__proto__":{"polluted":true}}',
    ) as Record<string, unknown>;
    assert.throws(
        () => evaluateWorkflowExpression('${inputs.value}', {
            inputs: {value: unsafe},
            steps: {},
            context: {},
        }),
        /Unsafe workflow object key "__proto__"/u,
    );
    assert.equal(({} as {polluted?: boolean}).polluted, undefined);
    assert.throws(
        () => parseWorkflowExpression('${objectMerge(inputs.value)}'),
        WorkflowExpressionError,
    );
    assert.doesNotThrow(
        () => parseWorkflowExpression("${sortBy(inputs.items, (item) => (item.key))}"),
    );
});

void test('JavaScript expression budgets bound source, syntax and explicit collection helpers', () => {
    const nestedList = (depth: number): string => '${' + '['.repeat(depth) + '0' + ']'.repeat(depth) + '}';
    assert.doesNotThrow(() => parseWorkflowExpression(nestedList(32)));
    assert.throws(() => parseWorkflowExpression(nestedList(256)), /depth|limit/u);
    assert.throws(() => parseWorkflowExpression('${"' + 'x'.repeat(262_144) + '"}'), /size|limit|large/u);
    const wide = '${[' + Array.from({length: 17_000}, () => '1').join(',') + ']}';
    assert.throws(() => parseWorkflowExpression(wide), /node|limit/u);
    const values = Array.from({length: 1_001}, (_, index) => index);
    assert.equal((evaluateWorkflowExpression('${inputs.items.map((item) => item)}', {inputs: {items: values}}) as unknown[]).length, 1_001);
    assert.throws(() => evaluateWorkflowExpression('${take(inputs.items, 1000)}', {inputs: {items: values}}), /collection|Collection/u);
});

void test('with accepts a whole object expression or a field mapping', () => {
    const scope = {
        inputs: {
            base: {id: 'left', count: 1, extra: 'drop-me'},
            override: {id: 'right'},
        },
        steps: {},
        context: {},
        item: null,
        index: 0,
    };
    const wholeObject = buildWorkflowStepInput({
        with: "${mergeShallow(inputs.base, inputs.override)}",
    }, scope, inputSchema);
    assertJsonEqual(wholeObject, {
        id: 'right',
        count: 1,
        nullable: 'fallback',
    });
    assertNullPrototypeObjects(wholeObject);

    const mapped = buildWorkflowStepInput({
        with: {
            id: 'final',
            nullable: null,
        },
    }, scope, inputSchema);
    assertJsonEqual(mapped, {
        id: 'final',
        count: 3,
        nullable: null,
    });
    assertNullPrototypeObjects(mapped);
});

void test('workflow values retain native exact-expression values and bound interpolation', () => {
    const scope = {
        inputs: {task: {id: 'TASK-1'}, flags: [true, false]},
        steps: {},
        context: {},
        item: null,
        index: 0,
    };
    const resolved = resolveWorkflowValue({
        task: '${inputs.task}',
        title: 'Report ${inputs.task.id}',
        composite: "${inputs.task.id}-${workflowIndex(inputs.flags, 0)}",
        enabled: "${workflowIndex(inputs.flags, 0)}",
    }, scope);
    assertJsonEqual(resolved, {
        task: {id: 'TASK-1'},
        title: 'Report TASK-1',
        composite: 'TASK-1-true',
        enabled: true,
    });
    assertNullPrototypeObjects(resolved);
});

void test('async data transfer resolves with and interpolation sequentially', async () => {
    const calls: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const evaluate = async (
        source: string,
        expressionScope: Readonly<Record<string, unknown>>,
    ): Promise<unknown> => {
        calls.push(source);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => setImmediate(resolve));
        inFlight--;
        return evaluateWorkflowExpression(source, expressionScope);
    };
    const scope = {
        inputs: {
            base: {id: 'TASK-1'},
        },
        steps: {},
        context: {},
    };

    const resolved = await buildWorkflowStepInputAsync({
        with: {
            id: '${inputs.base.id}',
            title: 'Task ${inputs.base.id}',
        },
    }, scope, undefined, evaluate);
    const mapped = await resolveWorkflowValueAsync({
        value: '${inputs.base.id}',
    }, scope, evaluate);

    assertJsonEqual(resolved, {
        id: 'TASK-1',
        title: 'Task TASK-1',
    });
    assertJsonEqual(mapped, {value: 'TASK-1'});
    assert.deepEqual(calls, [
        '${inputs.base.id}',
        '${inputs.base.id}',
        '${inputs.base.id}',
    ]);
    assert.equal(maxInFlight, 1);
});

void test('async data transfer stops after the first evaluator failure', async () => {
    const calls: string[] = [];
    const evaluate = (source: string): Promise<unknown> => {
        calls.push(source);
        return Promise.reject(new Error('first JavaScript evaluation failure'));
    };

    await assert.rejects(
        resolveWorkflowValueAsync(
            {
                first: '${inputs.first}',
                second: '${inputs.second}',
            },
            {inputs: {first: 1, second: 2}},
            evaluate,
        ),
        /first JavaScript evaluation failure/u,
    );
    assert.deepEqual(calls, ['${inputs.first}']);
});

void test('missing optional fields require presence guards and otherwise fail closed', () => {
    const scope = {
        inputs: {},
        steps: {},
        context: {},
        item: null,
        index: 0,
    };
    const guardedOptional = "${((has(inputs.missing) && (inputs.missing != null)) ? inputs.missing : \"fallback\")}";
    assert.throws(
        () => resolveWorkflowValue({optional: '${inputs.missing}'}, scope),
        WorkflowExpressionError,
    );
    assertJsonEqual(
        resolveWorkflowValue({optional: guardedOptional}, scope),
        {optional: 'fallback'},
    );
    assertJsonEqual(
        resolveWorkflowValue({
            outcome: 'complete',
            nested: {optional: guardedOptional},
        }, scope),
        {outcome: 'complete', nested: {optional: 'fallback'}},
    );
    assertJsonEqual(
        buildWorkflowStepInput(
            {with: {id: 'fallback', optional: guardedOptional}},
            scope,
        ),
        {id: 'fallback', optional: 'fallback'},
    );
    const actionRequest = buildWorkflowStepInput({
        with: {
            target: 'resource-1',
            optionalGuardValue: guardedOptional,
        },
    }, scope);
    assertJsonEqual(actionRequest, {
        target: 'resource-1',
        optionalGuardValue: 'fallback',
    });
    assertNullPrototypeObjects(actionRequest);
    assertJsonEqual(
        buildWorkflowStepInput(
            {with: {id: 'fallback', optional: guardedOptional}},
            scope,
        ),
        {id: 'fallback', optional: 'fallback'},
    );
    assertJsonEqual(
        buildWorkflowStepInput(
            {with: {optional: guardedOptional}},
            scope,
            {
                type: 'object',
                properties: {
                    optional: {type: 'string', default: 'defaulted'},
                },
                additionalProperties: false,
            },
        ),
        {optional: 'fallback'},
    );
    assert.throws(
        () => buildWorkflowStepInput(
            {with: {values: ['${inputs.missing}']}},
            scope,
            {
                type: 'object',
                properties: {
                    values: {
                        type: 'array',
                        items: {type: 'string'},
                    },
                },
                required: ['values'],
                additionalProperties: false,
            },
        ),
        WorkflowExpressionError,
    );
});

void test('with rejects prototype object keys recursively', () => {
    const scope = {
        inputs: {
            forwarded: JSON.parse(
                '{"safe":{"constructor":{"polluted":true}}}',
            ) as Record<string, unknown>,
        },
        steps: {},
        context: {},
        item: null,
        index: 0,
    };

    for (const key of ['__proto__', 'prototype', 'constructor']) {
        const unsafe = JSON.parse(
            `{"nested":{"${key}":{"polluted":true}}}`,
        ) as Record<string, WorkflowValue>;
        assert.throws(
            () => buildWorkflowStepInput({with: unsafe}, scope),
            /(?:Unsafe|Forbidden).*(?:workflow|JavaScript).*(?:key|result)/iu,
        );
        assert.throws(
            () => buildWorkflowStepInput({
                with: {payload: unsafe},
            }, scope),
            /(?:Unsafe|Forbidden).*(?:workflow|JavaScript).*(?:key|result)/iu,
        );
    }

    assert.throws(
        () => buildWorkflowStepInput(
            {with: '${inputs.forwarded}'},
            scope,
        ),
        /(?:Unsafe|Forbidden|non-JSON)/iu,
    );
    assert.equal(({} as {polluted?: boolean}).polluted, undefined);
});

void test('data transfer fails closed for a non-object with expression and incompatible values', () => {
    const scope = {
        inputs: {value: 'not-an-object'},
        steps: {},
        context: {},
        item: null,
        index: 0,
    };
    assert.throws(
        () => buildWorkflowStepInput({with: '${inputs.value}'}, scope),
        WorkflowDataTransferError,
    );
    assert.throws(
        () => buildWorkflowStepInput({with: {id: 42}}, scope, inputSchema),
        WorkflowDataTransferError,
    );
});

function assertJsonEqual(actual: unknown, expected: unknown): void {
    assert.deepEqual(
        JSON.parse(JSON.stringify(actual)) as unknown,
        expected,
    );
}

function assertNullPrototypeObjects(value: unknown): void {
    if (Array.isArray(value)) {
        value.forEach(assertNullPrototypeObjects);
        return;
    }
    if (typeof value !== 'object' || value === null) return;
    assert.equal(Object.getPrototypeOf(value), null);
    Object.values(value).forEach(assertNullPrototypeObjects);
}
