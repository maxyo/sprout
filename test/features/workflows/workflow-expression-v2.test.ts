import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    evaluateWorkflowExpression,
    parseWorkflowExpression,
    WorkflowExpressionError,
} from '../../../src/features/workflows/engine/expression';
import {
    checkWorkflowScriptExpression,
    createWorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';
import {stableSha256} from '../../../src/features/workflows/engine/common';

const scope = {
    inputs: {
        items: [
            {id: 'b', value: 2},
            {id: 'a', value: 1},
            {id: 'a', value: 3},
            null,
        ],
        nested: [[1, 2], [3]],
        left: {a: 1, b: 1},
        right: {b: 2, c: 3},
    },
    steps: {},
    context: {},
    run: {
        id: '11111111-1111-4111-8111-111111111111',
        workflowName: 'expression-fixture',
        startedAt: '2026-08-26T00:00:00.000Z',
    },
};

void test('requirePresent preserves falsy values and rejects only absent values', () => {
    for (const literal of ['false', '0', '""', '[]', '{}']) {
        assert.deepEqual(
            evaluateWorkflowExpression('${requirePresent(' + literal + ', "Missing plan")}', scope),
            evaluateWorkflowExpression('${' + literal + '}', scope),
        );
    }
    assert.throws(
        () => evaluateWorkflowExpression('${requirePresent(null, "Missing plan")}', scope),
        /Missing plan/u,
    );
    assert.throws(
        () => evaluateWorkflowExpression('${requirePresent(1, "")}', scope),
        /message/u,
    );
});

void test('workflow JavaScript helpers compose as bounded deterministic projections', () => {
    assert.deepEqual(
        JSON.parse(JSON.stringify(evaluateWorkflowExpression(
            "${distinctBy(take(inputs.items, 3), (item) => (item.id))}",
            scope,
        ))) as unknown,
        [
            {id: 'b', value: 2},
            {id: 'a', value: 1},
        ],
    );
    assert.deepEqual(
        JSON.parse(JSON.stringify(evaluateWorkflowExpression(
            "${sortBy(compact(inputs.items), (item) => (item.id))}",
            scope,
        ))) as unknown,
        [
            {id: 'a', value: 1},
            {id: 'a', value: 3},
            {id: 'b', value: 2},
        ],
    );
    assert.deepEqual(
        JSON.parse(JSON.stringify(evaluateWorkflowExpression(
            "${enumerate(flattenOne(inputs.nested).concat([4]))}",
            scope,
        ))) as unknown,
        [
            {index: 0, value: 1},
            {index: 1, value: 2},
            {index: 2, value: 3},
            {index: 3, value: 4},
        ],
    );
    assert.deepEqual(
        JSON.parse(JSON.stringify(evaluateWorkflowExpression(
            "${mergeShallow(inputs.left, inputs.right)}",
            scope,
        ))) as unknown,
        {a: 1, b: 2, c: 3},
    );
    assert.deepEqual(
        JSON.parse(JSON.stringify(evaluateWorkflowExpression(
            "${indexBy(take(inputs.items, 2), (item) => (item.id))}",
            scope,
        ))) as unknown,
        {
            b: {id: 'b', value: 2},
            a: {id: 'a', value: 1},
        },
    );
    assert.deepEqual(
        JSON.parse(JSON.stringify(evaluateWorkflowExpression(
            "${associateBy(take(inputs.items, 2), (item) => (item.id), (item) => (item.value))}",
            scope,
        ))) as unknown,
        {b: 2, a: 1},
    );
    assert.equal(
        evaluateWorkflowExpression(
            "${sumBy(compact(inputs.items), (item) => (item.value))}",
            scope,
        ),
        6,
    );
    assert.equal(
        evaluateWorkflowExpression('${canonicalSha256(inputs.left)}', scope),
        stableSha256({a: 1, b: 1}),
    );
    const uuid = evaluateWorkflowExpression(
        "${deterministicUuid(({\"runId\": run.id, \"name\": run.workflowName}))}",
        scope,
    );
    assert.equal(uuid, evaluateWorkflowExpression(
        "${deterministicUuid(({\"runId\": run.id, \"name\": run.workflowName}))}",
        scope,
    ));
    assert.match(String(uuid), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    assert.equal(
        evaluateWorkflowExpression("${truncateUtf8(\"абвг\", 7, \"…\")}", scope),
        'аб…',
    );
    assert.deepEqual(
        evaluateWorkflowExpression(
            "${requireMaxSize(requireNonEmpty(inputs.nested), 2)}",
            scope,
        ),
        scope.inputs.nested,
    );
});

void test('string helpers the surface advertises actually resolve on workflow roots', () => {
    const evaluate = (source: string): unknown => evaluateWorkflowExpression(
        source,
        {inputs: {repository: 'acme/external/api'}},
    );

    assert.equal(evaluate("${replaceAll(inputs.repository, \"/\", \"%2F\")}"), 'acme%2Fexternal%2Fapi');
    assert.equal(evaluate('${inputs.repository.charAt(0)}'), 'a');
    assert.equal(
        evaluate("${encodeURIComponent(inputs.repository)}"),
        'acme%2Fexternal%2Fapi',
    );
    // Percent-encoding is not `split("/").join("%2F")`: that imitation only holds
    // while a slash is the single character a value needs encoded.
    assert.equal(evaluate("${encodeURIComponent(\"a b+c\")}"), 'a%20b%2Bc');

    assert.throws(
        () => evaluate("${encodeUri(inputs.repository)}"),
        /Unknown JavaScript identifier/u,
    );
    assert.equal(evaluate('${inputs.repository.charAt(1.5)}'), 'c');
});

void test('workflow JavaScript supports concise null-safe access and fallback', () => {
    const evaluate = (value: unknown, source: string): unknown =>
        evaluateWorkflowExpression(source, {inputs: {value}});

    assert.equal(
        evaluate(null, "${(inputs.value?.failure?.code ?? \"not_applied\")}"),
        'not_applied',
    );
    assert.equal(evaluate(null, "${(inputs.value ?? \"not_applied\")}"), 'not_applied');
    assert.equal(
        evaluate('applied', "${(inputs.value ?? inputs.missing.required)}"),
        'applied',
    );
    assert.equal(
        evaluate(
            {failure: {code: 'stale_head'}},
            "${(inputs.value?.failure?.code ?? \"not_applied\")}",
        ),
        'stale_head',
    );
    assert.equal(
        evaluate(
            {failure: {code: null}},
            "${(inputs.value?.failure?.code ?? \"not_applied\")}",
        ),
        'not_applied',
    );
    assert.deepEqual(
        {...evaluate(
            null,
            "${({\"code\": (inputs.value?.failure?.code ?? \"not_applied\")})}",
        ) as Readonly<Record<string, unknown>>},
        {code: 'not_applied'},
    );
    assert.deepEqual(
        evaluate(null, "${compact([(inputs.value?.actionRef ?? null)])}"),
        [],
    );
    assert.equal(
        evaluate(null, '${"?. and ?? stay literal"}'),
        '?. and ?? stay literal',
    );
});

void test('workflow JavaScript helpers fail closed on ambiguous or unbounded results', () => {
    assert.throws(
        () => evaluateWorkflowExpression(
            "${indexBy(compact(inputs.items), (item) => (item.id))}",
            scope,
        ),
        /Duplicate index key: a/u,
    );
    assert.throws(
        () => evaluateWorkflowExpression(
            "${associateBy(compact(inputs.items), (item) => (item.id), (item) => (item.value))}",
            scope,
        ),
        /Duplicate index key: a/u,
    );
    assert.throws(
        () => evaluateWorkflowExpression(
            "${associateBy(inputs.items, (item) => (item.id), (item) => (item.value))}",
            {inputs: {items: [{id: '__proto__', value: 1}]}, steps: {}, context: {}},
        ),
        /Invalid index key/u,
    );
    assert.throws(
        () => evaluateWorkflowExpression("${take(inputs.items, 1001)}", scope),
        WorkflowExpressionError,
    );
    const oversizedObject = Object.fromEntries(
        Array.from({length: 1_001}, (_, index) => [`key-${index}`, index]),
    );
    assert.throws(
        () => evaluateWorkflowExpression(
            "${mergeShallow(inputs.left, inputs.right)}",
            {inputs: {left: oversizedObject, right: {}}, steps: {}, context: {}},
        ),
        /collection size limit/u,
    );
    assert.throws(
        () => parseWorkflowExpression("${call(workflow, \"legacy.read\", ({}))}"),
        /Unknown JavaScript identifier/u,
    );
    assert.throws(
        () => evaluateWorkflowExpression("${requireNonEmpty([])}", scope),
        /non-empty collection/u,
    );
    assert.throws(
        () => evaluateWorkflowExpression("${requireMaxSize(inputs.nested, 1)}", scope),
        /exceeds 1/u,
    );
});

void test('workflow JavaScript type environments keep ordinary workflow roots and helpers', () => {
    const descriptor = createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [
            {
                name: 'FixtureInput',
                fields: {limit: 'number', items: 'Array<FixtureItem>'},
            },
            {
                name: 'FixtureItem',
                fields: {id: 'string', value: 'number'},
            },
            {
                name: 'FixtureStep',
                fields: {output: 'FixtureItem', execution: 'unknown', sessionRef: 'unknown'},
            },
            {
                name: 'FixtureSteps',
                fields: {read: 'FixtureStep'},
            },
        ],
        variables: [
            {name: 'context', type: '{failure?: {code: string}}'},
            {name: 'inputs', type: 'FixtureInput'},
            {name: 'steps', type: 'FixtureSteps'},
            {name: 'run', type: 'unknown'},
        ],
    });

    assert.equal(
        checkWorkflowScriptExpression(
            "${distinctBy(take(inputs.items, inputs.limit), (item) => (item.id))}",
            descriptor,
        ).type,
        'FixtureItem[]',
    );
    assert.equal(
        checkWorkflowScriptExpression(
            "${associateBy(inputs.items, (item) => (item.id), (item) => (item.value))}",
            descriptor,
        ).type,
        'Record<string, number>',
    );
    assert.equal(
        checkWorkflowScriptExpression(
            "${(steps.read.output.value + workflowIndex(inputs.items, 0).value)}",
            descriptor,
        ).type,
        'number',
    );
    assert.equal(
        checkWorkflowScriptExpression(
            "${sumBy(requireNonEmpty(inputs.items), (item) => (item.value))}",
            descriptor,
        ).type,
        'number',
    );
    assert.equal(
        checkWorkflowScriptExpression(
            "${(context.failure?.code ?? \"not_applied\")}",
            descriptor,
        ).type,
        'string',
    );
});

const numberScope = {
    inputs: {
        count: 2,
        names: ['first', 'second', 'third'],
        labels: {alpha: 'A'},
        offset: 1,
        fractional: 0.5,
    },
    steps: {
        'plain-step': {output: {items: ['x', 'y']}},
        'handled-mutation': {output: null},
    },
    context: {},
    run: {
        id: '11111111-1111-4111-8111-111111111111',
        workflowName: 'number-fixture',
        startedAt: '2026-08-26T00:00:00.000Z',
    },
};

void test('workflow JavaScript exposes one number type across literals, results, and arithmetic', () => {
    const evaluate = (body: string): unknown =>
        evaluateWorkflowExpression(`\${${body}}`, numberScope);

    // An integer literal is a workflow number wherever a number is valid.
    assert.equal(evaluate("(size(inputs.names) > 0)"), true);
    assert.equal(evaluate("(size(inputs.names) === 3)"), true);
    assert.equal(evaluate("(size(inputs.names) !== 2)"), true);
    assert.equal(evaluate("workflowIndex(inputs.names, 1)"), 'second');
    assert.deepEqual(evaluate("take(inputs.names, 2)"), ['first', 'second']);

    // An integer-valued result leaves the expression as a plain number.
    assert.equal(evaluate("size(inputs.names)"), 3);
    assert.equal(evaluate('"abcd".indexOf("c")'), 2);
    assert.equal(evaluate('"abcd".lastIndexOf("a", 2)'), 0);
    assert.equal(evaluate('"abcdef".substring(1, 3)'), 'bc');
    assert.deepEqual(evaluate('"a-b-c".split("-", 2)'), ['a', 'b']);

    // Mixed integer and fractional operands unify on the workflow number.
    assert.equal(evaluate("(inputs.count + size(inputs.names))"), 5);
    assert.equal(evaluate("(size(inputs.names) - inputs.count)"), 1);
    assert.equal(evaluate("(inputs.count === 2)"), true);
    assert.equal(evaluate("(1 / 2)"), 0.5);
    assert.equal(evaluate("(5 % 2)"), 1);
    assert.equal(evaluate("(5.5 % 2)"), 1.5);
    assert.equal(evaluate("(size(inputs.names) * 1.5)"), 4.5);

    // Compatible conversions keep working but are no longer required.
    assert.equal(evaluate("int(0)"), 0);
    assert.equal(evaluate("double(size(inputs.names))"), 3);
});

void test('workflow JavaScript requires whole numbers where a position is an integer', () => {
    const evaluate = (body: string): unknown =>
        evaluateWorkflowExpression(`\${${body}}`, numberScope);

    // A computed index is accepted and coerced; a fractional one is rejected.
    assert.equal(evaluate("workflowIndex(inputs.names, inputs.offset)"), 'second');
    assert.equal(evaluate('inputs.labels["alpha"]'), 'A');
    assert.throws(
        () => evaluate("workflowIndex(inputs.names, inputs.fractional)"),
        (error: unknown) =>
            error instanceof WorkflowExpressionError
            && /Array index is outside/u.test(error.message),
    );
    assert.throws(
        () => evaluate("take(inputs.names, inputs.fractional)"),
        /integer/u,
    );
    assert.throws(
        () => evaluate("requireMaxSize(inputs.names, inputs.fractional)"),
        /integer/u,
    );
    assert.equal(evaluate('"abcd".charAt(inputs.fractional)'), 'a');
    assert.throws(
        () => evaluate("truncateUtf8(\"abcd\", inputs.fractional, \"…\")"),
        /truncateUtf8 maxBytes must be an integer/u,
    );
    assert.equal(evaluate('"abcdef".substring(inputs.fractional)'), 'abcdef');
});

void test('workflow JavaScript keeps every result inside the JSON number range', () => {
    const evaluate = (body: string): unknown =>
        evaluateWorkflowExpression(`\${${body}}`, numberScope);

    assert.throws(
        () => evaluate("(inputs.count / 0)"),
        (error: unknown) =>
            error instanceof WorkflowExpressionError
            && /finite JSON/u.test(error.message),
    );
    assert.throws(
        () => evaluate("(0 / 0)"),
        /finite JSON/u,
    );
    assert.equal(evaluate('9007199254740992'), 9_007_199_254_740_992);
    assert.equal(
        evaluate("(size(inputs.names) + 9007199254740980)"),
        Number.MAX_SAFE_INTEGER - 8,
    );
});

void test('null-safe access is the canonical guard for a conditional producer', () => {
    const evaluate = (body: string): unknown =>
        evaluateWorkflowExpression(`\${${body}}`, numberScope);

    // Bracket-indexed step ids reach the same null-safe surface as dotted ids.
    assert.equal(evaluate("(steps[\"handled-mutation\"].output?.publish ?? false)"), false);
    assert.equal(
        evaluate("(steps[\"handled-mutation\"].output?.result?.url ?? \"missing\")"),
        'missing',
    );
    assert.equal(evaluate("size((steps[\"plain-step\"].output?.items ?? []))"), 2);
    assert.deepEqual(evaluate("(steps[\"handled-mutation\"].output?.items ?? [])"), []);

    // Absent optional values need an explicit JSON fallback.
    assert.throws(() => evaluate('steps["handled-mutation"].output?.publish'), /undefined/u);
    assert.deepEqual(evaluate('steps["plain-step"].output?.items'), ['x', 'y']);

    // Explicit existence guards remain available.
    assert.equal(
        evaluate("(memberOf(\"output\", steps[\"handled-mutation\"]) && (steps[\"handled-mutation\"].output != null))"),
        false,
    );
    assert.equal(
        evaluate("(has(steps.inputs) ? true : false)"),
        false,
    );
});

void test('null-safe guards type-check for conditional producers with bracket ids', () => {
    const descriptor = createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [
            {name: 'GuardInput', fields: {count: 'number', names: 'Array<string>'}},
            {name: 'GuardOutput', fields: {items: 'Array<string>'}},
            {
                name: 'GuardPlainStep',
                fields: {output: 'GuardOutput', execution: 'null', sessionRef: 'unknown'},
            },
            {
                name: 'GuardConditionalStep',
                fields: {output: '{publish?: boolean; result?: {url: string}; items?: Array<string>} | null', execution: 'unknown', sessionRef: 'unknown'},
            },
            {
                name: 'GuardSteps',
                fields: {
                    'plain-step': 'GuardPlainStep',
                    'handled-mutation': 'GuardConditionalStep',
                },
            },
        ],
        variables: [
            {name: 'context', type: '{failure?: {code: string}}'},
            {name: 'inputs', type: 'GuardInput'},
            {name: 'steps', type: 'GuardSteps'},
        ],
    });

    for (const source of [
        "${(steps[\"handled-mutation\"].output?.publish ?? false)}",
        "${(steps[\"handled-mutation\"].output?.result?.url ?? \"missing\")}",
        "${(steps[\"plain-step\"].output?.items ?? [])}",
        "${(steps[\"handled-mutation\"].output?.items ?? [])}",
    ]) {
        assert.match(checkWorkflowScriptExpression(source, descriptor).type, /boolean|string/u);
    }
    assert.equal(
        checkWorkflowScriptExpression(
            "${((size(inputs.names) > 0) && (inputs.count === 1))}",
            descriptor,
        ).type,
        'boolean',
    );
    assert.equal(
        checkWorkflowScriptExpression(
            "${(workflowIndex(inputs.names, inputs.count) + \"!\")}",
            descriptor,
        ).type,
        'string',
    );
    assert.equal(
        checkWorkflowScriptExpression(
            "${(inputs.count + size(inputs.names))}",
            descriptor,
        ).type,
        'number',
    );
});
