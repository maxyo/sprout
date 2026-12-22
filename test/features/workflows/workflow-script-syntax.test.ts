import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {
  analyzeWorkflowScriptAst,
  collectWorkflowScriptReferences,
  findWorkflowExpressionEnd,
  parseWorkflowScriptCode,
  parseWorkflowScriptExpression,
  WorkflowScriptSyntaxError,
} from '../../../src/features/workflows/engine/workflow-script-syntax';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {extractWorkflowExpressions, sliceWorkflowExpressions} from '../../../src/features/workflows/engine/expression';
import {closeWorkflowScriptPool, executeWorkflowScriptAsync} from '../../../src/features/workflows/engine/workflow-script-runtime';

after(() => { closeWorkflowScriptPool(); });

void test('static references track JSON paths and exclude shadowed arrow bindings and literal text', () => {
  const root = parseWorkflowScriptExpression(`({
    literal: 'steps.hidden.output', direct: inputs.user?.records[0]['id'],
    mapped: inputs.rows.map(({id: steps}) => steps.local),
    external: (steps)['assem' + 'ble'].output.name,
    nested: (inputs => inputs.name)({name: 'local'}),
    dynamic: inputs.options[inputs.key]
  })`);
  const analysis = analyzeWorkflowScriptAst(root, 'expression');
  assert.deepEqual(analysis.stepReferences, ['assemble']);
  assert.deepEqual(collectWorkflowScriptReferences(root), [
    {root: 'inputs', segments: ['user', 'records', 0, 'id']},
    {root: 'inputs', segments: ['rows']},
    {root: 'steps', segments: ['assemble', 'output', 'name']},
    {root: 'inputs', segments: ['options']},
    {root: 'inputs', segments: ['key']},
  ]);
  assert.deepEqual(analyzeWorkflowScriptAst(parseWorkflowScriptExpression('steps?.prepare?.["sessionRef"]'), 'expression').sessionSources, ['prepare']);
});

void test('code references support destructuring, function-scoped var and loop/catch scopes', () => {
  const root = parseWorkflowScriptCode(`
    const {value: selected = inputs.fallback} = inputs.source;
    if (selected) { var cached = selected; }
    outer: for (const {id} of inputs.rows) {
      if (id) break outer;
    }
    try { throw new Error('x'); } catch (failure) { const message = failure.message; }
    return {cached};
  `);
  assert.deepEqual(collectWorkflowScriptReferences(root, 'code'), [
    {root: 'inputs', segments: ['fallback']},
    {root: 'inputs', segments: ['source']},
    {root: 'inputs', segments: ['rows']},
  ]);
  assert.throws(() => analyzeWorkflowScriptAst(parseWorkflowScriptCode('return steps.other.output;'), 'code'), /explicit with bindings/);
});

void test('forbidden access is rejected through destructuring and statically computed property names', () => {
  for (const body of [
    'const {constructor: build} = inputs; return build;',
    'return inputs["con" + "structor"];',
    'return {["__pro" + "to__"]: inputs};',
    'const { ["pro" + "totype"]: value } = inputs; return value;',
    'return Math["ran" + "dom"]();',
    'return {get constructor() {return 1;}};',
  ]) assert.throws(() => parseWorkflowScriptCode(body), WorkflowScriptSyntaxError, body);
  for (const body of [
    'return new Array<string>();',
    'function identity<T>(value) {return value;} return 1;',
    'function identity(value?) {return value;} return 1;',
    'class Hidden { private value = 1; } return 1;',
  ]) assert.throws(() => parseWorkflowScriptCode(body), WorkflowScriptSyntaxError, body);
});

void test('template boundaries respect nested literals, comments, regex after return and division', () => {
  const expressions = [
    '({text: "}", value: inputs.x})',
    '`outer ${`inner ${inputs.x}`}`',
    '(() => { return /}/.test(inputs.x); })()',
    'inputs.value / /}/.source.length',
    '(() => { /* } */ return /[{}]/u.test(inputs.x); })()',
    '(() => { // }\nreturn /\\}/.test(inputs.x); })()',
    '(typeof /}/ === "object")',
    '(() => { if (inputs.x) /}/.test(inputs.x); return true; })()',
    '(() => { if (inputs.x) {} /}/.test(inputs.x); return true; })()',
    '(() => { function f() {} /}/.test(inputs.x); return true; })()',
    '(() => { class Value {} /}/.test(inputs.x); return true; })()',
    '(() => { {} /}/.test(inputs.x); return true; })()',
    '({value: 8}).value / 2',
    '(function f() { return 8; })() / 2',
    '(() => { return {}; })() / /}/.source.length',
  ];
  for (const expression of expressions) {
    const text = '${' + expression + '} trailing';
    assert.equal(findWorkflowExpressionEnd(text, 2), text.length - ' trailing'.length - 1, expression);
    parseWorkflowScriptExpression(expression);
  }
});

void test('template boundaries ignore arbitrary literal suffixes and preserve following interpolations', () => {
  const expression = '${(() => { function f() {} /}/.test("}"); return true; })()}';
  for (const suffix of [' `unmatched', ' `tag` malformed(', ' "unterminated', ' } /* unterminated', ' ${inputs.next}']) {
    const text = 'prefix ' + expression + suffix;
    assert.equal(findWorkflowExpressionEnd(text, 'prefix ${'.length), 'prefix '.length + expression.length - 1);
  }
  assert.deepEqual(extractWorkflowExpressions('prefix ' + expression + ' `text` ${inputs.next}'),
    [expression, '${inputs.next}']);
  const longExpression = '${"' + 'x'.repeat(1000) + '" /* } is a comment */ }';
  assert.deepEqual(sliceWorkflowExpressions(longExpression), [longExpression]);
  const many = Array.from({length: 1000}, (_, index) => '${inputs.values[' + index + ']}');
  assert.deepEqual(sliceWorkflowExpressions(many.join(' arbitrary ` suffix ')), many);
});

void test('template boundaries fail closed for malformed, unterminated and oversized expressions', () => {
  for (const source of ['${inputs.x', '${"unterminated }', '${/* unterminated }', '${`nested ${inputs.x}`']) {
    assert.throws(() => extractWorkflowExpressions(source), /Unterminated workflow expression/u, source);
  }
  for (const source of ['${({value: })}', '${inputs.x / }', '${inputs.x) }']) {
    assert.throws(() => extractWorkflowExpressions(source), /expected|Unterminated workflow/u, source);
  }
  assert.throws(() => sliceWorkflowExpressions('${"' + 'x'.repeat(262_145) + '"}'), /too large/u);
  assert.throws(() => sliceWorkflowExpressions('${' + '('.repeat(150) + '1' + ')'.repeat(150) + '}'), /complexity limit/u);
});

void test('canonical helpers preserve existing digests across Unicode and case-sensitive keys', async () => {
  const value = {a: 1, A: 2, _: 3, é: 4, e: 5, я: 6, '😀': 7, nested: {Z: 1, z: 2}};
  assert.equal(await executeWorkflowScriptAsync('canonicalSha256(inputs)', {inputs: value}), stableSha256(value));
  for (const source of ['canonicalSha256(new Map())', 'canonicalSha256([, 1])',
    'canonicalSha256({get value() { return 1; }})', 'deterministicUuid({value: undefined})',
    'canonicalSha256(Object.defineProperty({}, "hidden", {value: 1}))']) {
    await assert.rejects(executeWorkflowScriptAsync(source, {}), /JSON|finite|properties|Class|Sparse|Accessors/i, source);
  }
  assert.deepEqual(await executeWorkflowScriptAsync('sortBy(inputs, x => x)', {inputs: ['a', 'é', 'Z', 'A']}), ['A', 'Z', 'a', 'é']);
});

void test('type directives in ordinary text are data while suppression comments are rejected', () => {
    assert.doesNotThrow(() => parseWorkflowScriptCode('return "@ts-ignore";'));
    assert.throws(() => parseWorkflowScriptCode('// @ts-ignore\nreturn inputs.missing;'), /cannot disable/u);
    assert.throws(() => parseWorkflowScriptExpression('/* @ts-nocheck */ inputs.value'), /cannot disable/u);
});
