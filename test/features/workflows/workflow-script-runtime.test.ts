import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import childProcess, {spawn, type ChildProcess, type ForkOptions} from 'node:child_process';
import {after, mock, test} from 'node:test';
import {
  closeWorkflowScriptPool,
  executeWorkflowScript,
  executeWorkflowScriptAsync,
  WorkflowScriptError,
} from '../../../src/features/workflows/engine/workflow-script-runtime';

after(() => { closeWorkflowScriptPool(); });

function hasCode(code: string): (error: unknown) => boolean {
  return (error) => error instanceof WorkflowScriptError && error.code === code;
}

void test('QuickJS sync and pooled async execution have the same JSON and helper semantics', async () => {
  const source = `({value: inputs.items.map(x => x * 2), hash: canonicalSha256({b: 2, a: 1}),
    uuid: deterministicUuid({a: 1, b: 2}), text: truncateUtf8('😀ёжик', 8, '…')})`;
  const scope = {inputs: {items: [1, 2, 3]}};
  const sync = executeWorkflowScript(source, scope);
  const asyncResult = await executeWorkflowScriptAsync(source, scope);
  assert.deepEqual(asyncResult, sync);
  assert.deepEqual(asyncResult, {
    value: [2, 4, 6],
    hash: `sha256:${createHash('sha256').update('{"a":1,"b":2}').digest('hex')}`,
    uuid: '43258cff-783f-4703-ad8a-43033f830adf',
    text: '😀…',
  });
});

void test('code blocks are isolated snapshots and pooled contexts do not retain state', async () => {
  const inputs = {items: [1, 2]};
  assert.deepEqual(await executeWorkflowScriptAsync(
    'inputs.items.push(3); const total = inputs.items.reduce((a, b) => a + b, 0); return {total};',
    {inputs}, 'code',
  ), {total: 6});
  assert.deepEqual(inputs, {items: [1, 2]});
  assert.deepEqual(await executeWorkflowScriptAsync('inputs.items', {inputs}), [1, 2]);
  await assert.rejects(executeWorkflowScriptAsync('Object.prototype.leaked = 1; return true;', {}, 'code'));
  assert.equal(await executeWorkflowScriptAsync('({}).leaked === undefined', {}), true);
});

void test('scope objects expose only their own data fields at every nesting level', async () => {
  assert.deepEqual(await executeWorkflowScriptAsync(`({
    root: has(inputs.toString), nested: has(inputs.nested.toString),
    item: has(inputs.rows[0].valueOf), mapped: inputs.rows.map(row => row.value),
    own: inputs.named.toString
  })`, {inputs: {nested: {}, rows: [{value: 1}], named: {toString: 'own data'}}}), {
    root: false, nested: false, item: false, mapped: [1], own: 'own data',
  });
  assert.equal(executeWorkflowScript('has(inputs.toString)', {inputs: {}}), false);
  await assert.rejects(executeWorkflowScriptAsync('1', {inputs: {method: () => 1}}), hasCode('workflow_script_invalid_json'));
});

void test('no host capabilities, clocks, randomness or dynamic constructors are exposed', async () => {
  const result = await executeWorkflowScriptAsync(`[
    typeof process, typeof require, typeof module, typeof Buffer, typeof fetch,
    typeof setTimeout, typeof console, typeof Date, typeof Math.random, typeof eval,
    typeof Function, typeof (() => {}).constructor, typeof (async () => {}).constructor,
    typeof __sproutSha256, typeof __sproutTruncateUtf8
  ]`, {});
  assert.deepEqual(result, Array.from({length: 15}, () => 'undefined'));
  await assert.rejects(executeWorkflowScriptAsync('1', {JSON: {}}), hasCode('workflow_script_invalid_request'));
});

void test('input JSON rejects values that JSON.stringify would silently change', async () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  let getterCalled = false;
  const accessor = Object.defineProperty({}, 'value', {enumerable: true, get: () => { getterCalled = true; return 1; }});
  const values: unknown[] = [undefined, NaN, Infinity, BigInt(1), () => 1, new Date(), new Map(), cycle,
    Array<unknown>(2), accessor, {value: undefined}, Object.defineProperty({}, 'hidden', {value: 1}),
    {[Symbol('secret')]: 1}, JSON.parse('{"__proto__":{"polluted":true}}'),
    Object.assign([1], {extra: 2}), Object.create({custom: true})];
  for (const value of values) {
    await assert.rejects(executeWorkflowScriptAsync('true', {inputs: value}), hasCode('workflow_script_invalid_json'));
  }
  assert.equal(getterCalled, false);
  assert.throws(() => executeWorkflowScript('true', {inputs: undefined}), hasCode('workflow_script_invalid_json'));
});

void test('output JSON rejects unsupported values, prototype keys and serialization hooks', async () => {
  const expressions = ['undefined', 'NaN', 'Infinity', '1n', '(() => 1)', '(new Map())',
    '({value: undefined})', '[, 1]', '({get value() { return 1; }})',
    '({toJSON() { return {value: 1}; }})', '(new (class Value { constructor() { this.x = 1; } })())',
    'JSON.parse(\'{"__proto__":{"polluted":true}}\')',
    'Object.defineProperty({}, "hidden", {value: 1})',
    '({[Symbol("secret")]: 1})'];
  for (const expression of expressions) {
    await assert.rejects(executeWorkflowScriptAsync(expression, {}), hasCode('workflow_script_invalid_json'), expression);
  }
  await assert.rejects(executeWorkflowScriptAsync('const value = {}; value.self = value; return value;', {}, 'code'), hasCode('workflow_script_invalid_json'));
  assert.deepEqual(await executeWorkflowScriptAsync(`new Proxy({x: 1}, {
    get(target, key) { if (key === 'toJSON') return () => ({x: undefined}); return target[key]; }
  })`, {}), {x: 1});
});

void test('loop deadlines fail promptly and later pooled jobs still work', async () => {
  const started = Date.now();
  await assert.rejects(executeWorkflowScriptAsync('while (true) {}', {}, 'code', {timeoutMs: 30}), hasCode('workflow_script_timeout'));
  assert.ok(Date.now() - started < 3_000);
  assert.equal(await executeWorkflowScriptAsync('21 * 2', {}), 42);
  assert.throws(() => executeWorkflowScript('while (true) {}', {}, 'code', {timeoutMs: 30}), hasCode('workflow_script_timeout'));
});

void test('cancellation terminates an active lease and rejects already cancelled requests', async () => {
  const controller = new AbortController();
  const pending = executeWorkflowScriptAsync('while (true) {}', {}, 'code', {timeoutMs: 10_000, signal: controller.signal});
  const assertion = assert.rejects(pending, hasCode('workflow_script_aborted'));
  setTimeout(() => { controller.abort(); }, 80);
  await assertion;
  assert.throws(() => executeWorkflowScript('1', {}, 'expression', {signal: controller.signal}), hasCode('workflow_script_aborted'));
  await assert.rejects(executeWorkflowScriptAsync('1', {}, 'expression', {signal: controller.signal}), hasCode('workflow_script_aborted'));
  assert.equal(await executeWorkflowScriptAsync('6 * 7', {}), 42);
});

void test('the bounded pool handles concurrent jobs without mixing inputs or results', async () => {
  const result = await Promise.all(Array.from({length: 12}, (_, index) =>
    executeWorkflowScriptAsync('inputs.index * inputs.index', {inputs: {index}})));
  assert.deepEqual(result, Array.from({length: 12}, (_, index) => index * index));
});

void test('cancellation removes a queued job without disturbing active leases', async () => {
  closeWorkflowScriptPool();
  const controllers = Array.from({length: 4}, () => new AbortController());
  const active = controllers.map((controller) => assert.rejects(executeWorkflowScriptAsync(
    'while (true) {}', {}, 'code', {timeoutMs: 10_000, signal: controller.signal},
  ), hasCode('workflow_script_aborted')));
  const queued = new AbortController();
  const rejected = assert.rejects(executeWorkflowScriptAsync('42', {}, 'expression', {
    signal: queued.signal,
  }), hasCode('workflow_script_aborted'));
  queued.abort();
  await rejected;
  for (const controller of controllers) {
    assert.equal(controller.signal.aborted, false);
    controller.abort();
  }
  await Promise.all(active);
  assert.equal(await executeWorkflowScriptAsync('42', {}), 42);
});

void test('the guest heap is bounded and exhaustion does not damage the next job', async () => {
  await assert.rejects(executeWorkflowScriptAsync('"x".repeat(80 * 1024 * 1024)', {}), hasCode('workflow_script_execution_failed'));
  assert.equal(await executeWorkflowScriptAsync('7 * 6', {}), 42);
});

void test('the parent deadline kills an unresponsive worker independently of guest interrupts', {
  skip: process.platform === 'win32',
}, async () => {
  closeWorkflowScriptPool();
  const originalFork = childProcess.fork;
  const children: ChildProcess[] = [];
  const exits: Promise<NodeJS.Signals | null>[] = [];
  const interception = mock.method(childProcess, 'fork', (path: string, args: string[], options: ForkOptions) => {
    const child = originalFork(path, args, options);
    children.push(child);
    exits.push(new Promise((resolve) => { child.once('exit', (_code, signal) => { resolve(signal); }); }));
    child.kill('SIGSTOP');
    return child;
  });
  try {
    const started = Date.now();
    await assert.rejects(executeWorkflowScriptAsync('42', {}, 'expression', {timeoutMs: 30}), hasCode('workflow_script_timeout'));
    assert.equal(children.length, 1);
    for (const child of children) child.ref();
    assert.deepEqual(await Promise.all(exits), ['SIGKILL']);
    assert.ok(Date.now() - started < 7_000);
  } finally {
    interception.mock.restore();
    for (const child of children) child.kill('SIGKILL');
  }
  assert.equal(await executeWorkflowScriptAsync('42', {}), 42);
});

void test('idle pooled workers do not keep a completed host process alive', async () => {
  const file = require.resolve('../../../src/features/workflows/engine/workflow-script-runtime');
  const child = spawn(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-e',
    `require(${JSON.stringify(file)}).executeWorkflowScriptAsync('42', {}).then(value => { if (value !== 42) process.exitCode = 2; })`],
  {env: {...process.env, TS_NODE_PROJECT: 'tsconfig.test.json'}, stdio: 'ignore'});
  const exit = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('An idle workflow worker kept its parent alive.')); }, 4_000);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(exit, 0);
});
