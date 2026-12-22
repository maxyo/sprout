import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

type DevBuildStateInput = Readonly<{
  buildInfoPath: string;
  preservedOutputDirectories?: readonly string[];
  statePath: string;
  tsconfigPath: string;
}>;

type DevBuildPreparation = DevBuildStateInput & Readonly<{
  expectedOutputPaths: readonly string[];
  outputDirectory: string;
  preservedOutputDirectories: readonly string[];
  previousOutputPaths: readonly string[];
  reuseBuildInfo: boolean;
}>;

type DevBuildStateModule = Readonly<{
  prepareDevBuildState(input: DevBuildStateInput): DevBuildPreparation;
  recordSuccessfulDevBuild(preparation: DevBuildPreparation): Readonly<{
    expectedOutputPaths: readonly string[];
    outputDirectory: string;
    statePath: string;
  }>;
}>;

type DevBuildFixture = Readonly<{
  buildInfoPath: string;
  distPath: string;
  root: string;
  statePath: string;
  tsconfigPath: string;
}>;

async function loadDevBuildStateModule(): Promise<DevBuildStateModule> {
  const moduleUrl = pathToFileURL(
    path.resolve('scripts/dev-build-state.mjs'),
  ).href;
  const nativeImport = new Function(
    'specifier',
    'return import(specifier);',
  ) as (specifier: string) => Promise<DevBuildStateModule>;
  return nativeImport(moduleUrl);
}

function writeFixtureFile(root: string, relativePath: string, contents: string): string {
  const filePath = path.join(root, relativePath);
  mkdirSync(path.dirname(filePath), {recursive: true});
  writeFileSync(filePath, contents, 'utf8');
  return filePath;
}

function createFixture(sources: Readonly<Record<string, string>>): DevBuildFixture {
  const root = mkdtempSync(path.join(tmpdir(), 'sprout-dev-build-state-'));
  for (const [relativePath, contents] of Object.entries(sources)) {
    writeFixtureFile(root, path.join('src', relativePath), contents);
  }
  const tsconfigPath = writeFixtureFile(
    root,
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        outDir: 'dist',
        rootDir: 'src',
        sourceMap: true,
        strict: true,
        target: 'ES2022',
      },
      include: ['src/**/*.ts'],
    }),
  );
  return {
    buildInfoPath: path.join(root, 'cache', 'server.tsbuildinfo'),
    distPath: path.join(root, 'dist'),
    root,
    statePath: path.join(root, 'cache', 'server-state.json'),
    tsconfigPath,
  };
}

function fixtureInput(fixture: DevBuildFixture): DevBuildStateInput {
  return {
    buildInfoPath: fixture.buildInfoPath,
    statePath: fixture.statePath,
    tsconfigPath: fixture.tsconfigPath,
  };
}

function materializeCompilation(
  preparation: DevBuildPreparation,
  marker: string,
): void {
  for (const outputPath of preparation.expectedOutputPaths) {
    mkdirSync(path.dirname(outputPath), {recursive: true});
    writeFileSync(outputPath, `${marker}:${path.basename(outputPath)}\n`, 'utf8');
  }
  mkdirSync(path.dirname(preparation.buildInfoPath), {recursive: true});
  writeFileSync(preparation.buildInfoPath, `build-info:${marker}\n`, 'utf8');
}

function withFixture(
  sources: Readonly<Record<string, string>>,
  run: (fixture: DevBuildFixture) => Promise<void> | void,
): Promise<void> {
  const fixture = createFixture(sources);
  return Promise.resolve()
    .then(() => run(fixture))
    .finally(() => rmSync(fixture.root, {force: true, recursive: true}));
}

void test('dev build state reuses an exact TypeScript emit inventory', async () => {
  await withFixture({'main.ts': 'export const value = 1;\n'}, async (fixture) => {
    const helper = await loadDevBuildStateModule();
    const initial = helper.prepareDevBuildState(fixtureInput(fixture));

    assert.equal(initial.reuseBuildInfo, false);
    assert.deepEqual(
      initial.expectedOutputPaths.map((outputPath) =>
        path.relative(fixture.root, outputPath)
      ),
      ['dist/main.js', 'dist/main.js.map'],
    );

    materializeCompilation(initial, 'initial');
    helper.recordSuccessfulDevBuild(initial);

    const reused = helper.prepareDevBuildState(fixtureInput(fixture));
    assert.equal(reused.reuseBuildInfo, true);
    assert.equal(existsSync(fixture.buildInfoPath), true);
    assert.equal(existsSync(fixture.statePath), true);
  });
});

void test('missing server output invalidates state and removes partial emit', async () => {
  await withFixture({'main.ts': 'export const value = 1;\n'}, async (fixture) => {
    const helper = await loadDevBuildStateModule();
    const initial = helper.prepareDevBuildState(fixtureInput(fixture));
    materializeCompilation(initial, 'initial');
    helper.recordSuccessfulDevBuild(initial);
    rmSync(initial.expectedOutputPaths[0]);

    const reset = helper.prepareDevBuildState(fixtureInput(fixture));

    assert.equal(reset.reuseBuildInfo, false);
    assert.equal(existsSync(fixture.buildInfoPath), false);
    assert.equal(existsSync(fixture.statePath), false);
    assert.equal(
      reset.expectedOutputPaths.some((outputPath) => existsSync(outputPath)),
      false,
    );
  });
});

void test('corrupt server output invalidates state and build-info', async () => {
  await withFixture({'main.ts': 'export const value = 1;\n'}, async (fixture) => {
    const helper = await loadDevBuildStateModule();
    const initial = helper.prepareDevBuildState(fixtureInput(fixture));
    materializeCompilation(initial, 'initial');
    helper.recordSuccessfulDevBuild(initial);
    writeFileSync(initial.expectedOutputPaths[0], 'corrupt\n', 'utf8');

    const reset = helper.prepareDevBuildState(fixtureInput(fixture));

    assert.equal(reset.reuseBuildInfo, false);
    assert.equal(existsSync(fixture.buildInfoPath), false);
    assert.equal(existsSync(fixture.statePath), false);
  });
});

void test('successful compilation prunes outputs of renamed sources', async () => {
  await withFixture(
    {
      'main.ts': 'export const value = 1;\n',
      'old-name.ts': 'export const oldName = true;\n',
    },
    async (fixture) => {
      const helper = await loadDevBuildStateModule();
      const initial = helper.prepareDevBuildState(fixtureInput(fixture));
      materializeCompilation(initial, 'initial');
      helper.recordSuccessfulDevBuild(initial);
      const oldOutput = initial.expectedOutputPaths.find((outputPath) =>
        outputPath.endsWith(`${path.sep}old-name.js`)
      );
      assert.notEqual(oldOutput, undefined);

      renameSync(
        path.join(fixture.root, 'src', 'old-name.ts'),
        path.join(fixture.root, 'src', 'new-name.ts'),
      );
      const changed = helper.prepareDevBuildState(fixtureInput(fixture));
      assert.equal(changed.reuseBuildInfo, false);
      materializeCompilation(changed, 'renamed');
      helper.recordSuccessfulDevBuild(changed);

      assert.equal(existsSync(oldOutput ?? ''), false);
      assert.equal(
        changed.expectedOutputPaths.some(
          (outputPath) =>
            outputPath.endsWith(`${path.sep}new-name.js`)
            && existsSync(outputPath),
        ),
        true,
      );
      assert.equal(
        helper.prepareDevBuildState(fixtureInput(fixture)).reuseBuildInfo,
        true,
      );
    },
  );
});

void test('state miss cleans legacy server emit but preserves panel and non-compiler assets', async () => {
  await withFixture({'main.ts': 'export const value = 1;\n'}, async (fixture) => {
    const helper = await loadDevBuildStateModule();
    const staleMigration = writeFixtureFile(
      fixture.distPath,
      'platform/persistence/migrations/removed.js',
      'stale migration\n',
    );
    const panelAsset = writeFixtureFile(
      fixture.distPath,
      'panel/assets/application.js',
      'panel asset\n',
    );
    const unrelatedAsset = writeFixtureFile(
      fixture.distPath,
      'runtime-manifest.json',
      '{"version":1}\n',
    );

    const initial = helper.prepareDevBuildState(fixtureInput(fixture));

    assert.equal(initial.reuseBuildInfo, false);
    assert.equal(existsSync(staleMigration), false);
    assert.equal(readFileSync(panelAsset, 'utf8'), 'panel asset\n');
    assert.equal(readFileSync(unrelatedAsset, 'utf8'), '{"version":1}\n');
  });
});

void test('symlinked output cannot authorize build-info reuse', async () => {
  await withFixture({'main.ts': 'export const value = 1;\n'}, async (fixture) => {
    const helper = await loadDevBuildStateModule();
    const initial = helper.prepareDevBuildState(fixtureInput(fixture));
    materializeCompilation(initial, 'initial');
    helper.recordSuccessfulDevBuild(initial);
    const outputPath = initial.expectedOutputPaths.find((candidate) =>
      candidate.endsWith('.js')
    );
    assert.notEqual(outputPath, undefined);
    const external = writeFixtureFile(fixture.root, 'external.js', 'external\n');
    rmSync(outputPath ?? '');
    symlinkSync(external, outputPath ?? '');

    const reset = helper.prepareDevBuildState(fixtureInput(fixture));

    assert.equal(reset.reuseBuildInfo, false);
    assert.equal(existsSync(outputPath ?? ''), false);
    assert.equal(readFileSync(external, 'utf8'), 'external\n');
    assert.equal(existsSync(fixture.buildInfoPath), false);
  });
});

void test('successful compilation rejects a symlinked expected output', async () => {
  await withFixture({'main.ts': 'export const value = 1;\n'}, async (fixture) => {
    const helper = await loadDevBuildStateModule();
    const initial = helper.prepareDevBuildState(fixtureInput(fixture));
    materializeCompilation(initial, 'initial');
    const outputPath = initial.expectedOutputPaths.find((candidate) =>
      candidate.endsWith('.js')
    );
    assert.notEqual(outputPath, undefined);
    const external = writeFixtureFile(fixture.root, 'external.js', 'external\n');
    rmSync(outputPath ?? '');
    symlinkSync(external, outputPath ?? '');

    assert.throws(
      () => helper.recordSuccessfulDevBuild(initial),
      /missing a regular output/u,
    );
    assert.equal(existsSync(fixture.statePath), false);
    assert.equal(readFileSync(external, 'utf8'), 'external\n');
    assert.deepEqual(
      readdirSync(path.dirname(fixture.statePath))
        .filter((entry) => entry.includes('.tmp-')),
      [],
    );
  });
});
