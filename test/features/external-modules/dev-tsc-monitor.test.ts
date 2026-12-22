import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

class TestCompilerProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly signals: NodeJS.Signals[] = [];

  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    return true;
  }
}

type DevTscMonitorModule = Readonly<{
  monitorTypeScriptCompilation(
    child: TestCompilerProcess,
    onSuccessfulCompilation: () => void,
    timeoutMs?: number,
  ): Promise<void>;
}>;

async function loadMonitor(): Promise<DevTscMonitorModule> {
  const moduleUrl = pathToFileURL(path.resolve('scripts/dev-tsc-monitor.mjs')).href;
  const nativeImport = new Function(
    'specifier',
    'return import(specifier);',
  ) as (specifier: string) => Promise<DevTscMonitorModule>;
  return nativeImport(moduleUrl);
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

void test('TypeScript monitor waits for a zero-error initial compilation', async () => {
  const {monitorTypeScriptCompilation} = await loadMonitor();
  const compiler = new TestCompilerProcess();
  let successfulCompilations = 0;
  const initial = monitorTypeScriptCompilation(
    compiler,
    () => {
      successfulCompilations += 1;
    },
    1_000,
  );

  compiler.stdout.write('Found 0 errors. Watching for ');
  compiler.stdout.write('file changes.');
  await initial;
  assert.equal(successfulCompilations, 1);

  compiler.stdout.write('Starting incremental compilation...');
  await nextTurn();
  assert.equal(successfulCompilations, 1, 'a prior status must not be processed twice');

  compiler.stdout.write('Found 0 errors. Watching for file changes.');
  await nextTurn();
  assert.equal(successfulCompilations, 2);
  compiler.stdout.destroy();
});

void test('TypeScript monitor rejects an initial compilation with diagnostics', async () => {
  const {monitorTypeScriptCompilation} = await loadMonitor();
  const compiler = new TestCompilerProcess();
  let successfulCompilations = 0;
  const initial = monitorTypeScriptCompilation(
    compiler,
    () => {
      successfulCompilations += 1;
    },
    1_000,
  );

  compiler.stdout.write('Found 2 errors. Watching for file changes.');
  await assert.rejects(initial, /initial TypeScript compilation found 2 error/u);
  assert.equal(successfulCompilations, 0);
  compiler.stdout.destroy();
});

void test('TypeScript monitor stops the compiler when later output verification fails', async (context) => {
  const errorLog = context.mock.method(console, 'error', () => {});
  const {monitorTypeScriptCompilation} = await loadMonitor();
  const compiler = new TestCompilerProcess();
  let shouldFail = false;
  const initial = monitorTypeScriptCompilation(
    compiler,
    () => {
      if (shouldFail) throw new Error('corrupt emit');
    },
    1_000,
  );

  compiler.stdout.write('Found 0 errors. Watching for file changes.');
  await initial;
  shouldFail = true;
  compiler.stdout.write('Found 0 errors. Watching for file changes.');
  await nextTurn();

  assert.deepEqual(compiler.signals, ['SIGTERM']);
  assert.equal(errorLog.mock.callCount(), 1);
  compiler.stdout.destroy();
});
