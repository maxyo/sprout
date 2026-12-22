import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

type IncrementalBuildState = Readonly<{
  outputDigest: string;
  signature: string;
}>;

type IncrementalBuildDecisionInput = Readonly<{
  force: boolean;
  outputDigest: string | null;
  previous?: IncrementalBuildState;
  signature: string;
}>;

type PublishedPackageJson = Readonly<{
  exports?: unknown;
  main?: string;
  types?: string;
}>;

type DevPackageBuildModule = Readonly<{
  collectPublishedOutputPaths(
    packageRoot: string,
    packageJson: PublishedPackageJson,
  ): string[];
  combineBuildSignature(
    inputDigest: string,
    dependencyOutputs?: Readonly<Record<string, string>>,
    buildContextDigest?: string,
  ): string;
  combinePackageArtifactDigest(
    outputDigest: string,
    packageJsonDigest: string,
  ): string;
  decideIncrementalBuild(
    input: IncrementalBuildDecisionInput,
  ): 'build' | 'reuse';
  inspectOutput(
    directory: string,
    requiredPaths: readonly string[],
  ): Readonly<{digest: string}> | null;
}>;

async function loadDevPackageBuildModule(): Promise<DevPackageBuildModule> {
  const moduleUrl = pathToFileURL(
    path.resolve('scripts/package-modules/build-dev-packages.mjs'),
  ).href;
  const nativeImport = new Function(
    'specifier',
    'return import(specifier);',
  ) as (specifier: string) => Promise<DevPackageBuildModule>;
  return nativeImport(moduleUrl);
}

void test('incremental package cache reuses only an exact state and output match', async () => {
  const {decideIncrementalBuild} = await loadDevPackageBuildModule();
  const previous = {
    outputDigest: 'sha256:output',
    signature: 'sha256:input',
  } satisfies IncrementalBuildState;

  assert.equal(
    decideIncrementalBuild({
      force: false,
      outputDigest: previous.outputDigest,
      previous,
      signature: previous.signature,
    }),
    'reuse',
  );
  assert.equal(
    decideIncrementalBuild({
      force: false,
      outputDigest: previous.outputDigest,
      signature: previous.signature,
    }),
    'build',
    'a missing cache state must trigger a build',
  );
  assert.equal(
    decideIncrementalBuild({
      force: true,
      outputDigest: previous.outputDigest,
      previous,
      signature: previous.signature,
    }),
    'build',
    'force must bypass an otherwise valid cache entry',
  );
});

void test('incremental package cache rejects changed inputs and changed outputs', async () => {
  const {decideIncrementalBuild} = await loadDevPackageBuildModule();
  const previous = {
    outputDigest: 'sha256:expected-output',
    signature: 'sha256:expected-input',
  } satisfies IncrementalBuildState;

  assert.equal(
    decideIncrementalBuild({
      force: false,
      outputDigest: previous.outputDigest,
      previous,
      signature: 'sha256:changed-input',
    }),
    'build',
  );
  assert.equal(
    decideIncrementalBuild({
      force: false,
      outputDigest: 'sha256:corrupt-output',
      previous,
      signature: previous.signature,
    }),
    'build',
  );
  assert.equal(
    decideIncrementalBuild({
      force: false,
      outputDigest: null,
      previous,
      signature: previous.signature,
    }),
    'build',
    'missing or incomplete published output must trigger a build',
  );
});

void test('dependency output signatures are deterministic and invalidate consumers', async () => {
  const {
    combineBuildSignature,
    combinePackageArtifactDigest,
  } = await loadDevPackageBuildModule();
  const inputDigest = 'sha256:consumer-input';
  const ordered = combineBuildSignature(inputDigest, {
    '@sprout/core': 'sha256:core-v1',
    '@sprout/sdk': 'sha256:sdk-v1',
  });
  const reordered = combineBuildSignature(inputDigest, {
    '@sprout/sdk': 'sha256:sdk-v1',
    '@sprout/core': 'sha256:core-v1',
  });

  assert.equal(reordered, ordered);
  assert.equal(combineBuildSignature(inputDigest, {}), combineBuildSignature(inputDigest));
  assert.notEqual(
    combineBuildSignature(inputDigest, {
      '@sprout/core': 'sha256:core-v2',
      '@sprout/sdk': 'sha256:sdk-v1',
    }),
    ordered,
  );
  assert.notEqual(
    combineBuildSignature('sha256:changed-consumer-input', {
      '@sprout/core': 'sha256:core-v1',
      '@sprout/sdk': 'sha256:sdk-v1',
    }),
    ordered,
  );
  assert.notEqual(
    combineBuildSignature(inputDigest, {}, 'sha256:new-toolchain'),
    combineBuildSignature(inputDigest, {}, 'sha256:old-toolchain'),
  );
  assert.notEqual(
    combinePackageArtifactDigest('sha256:same-output', 'sha256:new-package-json'),
    combinePackageArtifactDigest('sha256:same-output', 'sha256:old-package-json'),
  );
});

void test('published output inspection rejects missing and symlinked artifacts', async () => {
  const {inspectOutput} = await loadDevPackageBuildModule();
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'sprout-dev-package-output-'));
  const dist = path.join(tempRoot, 'dist');
  const required = path.join(dist, 'main.cjs');

  try {
    mkdirSync(dist);
    writeFileSync(required, 'module.exports = {version: 1};\n');
    const initial = inspectOutput(dist, [required]);
    assert.notEqual(initial, null);

    writeFileSync(required, 'module.exports = {version: 2};\n');
    assert.notEqual(inspectOutput(dist, [required])?.digest, initial?.digest);

    writeFileSync(path.join(dist, 'unexpected.cjs'), 'module.exports = {};\n');
    const withExtraFile = inspectOutput(dist, [required]);
    assert.notEqual(withExtraFile?.digest, initial?.digest);

    rmSync(required);
    assert.equal(inspectOutput(dist, [required]), null);

    symlinkSync('/dev/null', required);
    assert.equal(inspectOutput(dist, [required]), null);
  } finally {
    rmSync(tempRoot, {force: true, recursive: true});
  }
});

void test('published output paths include unique dist entrypoints in stable order', async () => {
  const {collectPublishedOutputPaths} = await loadDevPackageBuildModule();
  const packageRoot = path.resolve('/workspace/packages/example');

  assert.deepEqual(
    collectPublishedOutputPaths(packageRoot, {
      main: './dist/main.cjs',
      types: './dist/main.d.ts',
      exports: {
        '.': {
          default: './dist/main.cjs',
          require: './dist/main.cjs',
          types: './dist/main.d.ts',
        },
        './contracts': {
          default: './dist/contracts/index.cjs',
          types: './dist/contracts/index.d.ts',
        },
        './package.json': './package.json',
        './fallback': [
          './dist/fallback.cjs',
          './dist/main.cjs',
        ],
      },
    }),
    [
      path.join(packageRoot, 'dist/contracts/index.cjs'),
      path.join(packageRoot, 'dist/contracts/index.d.ts'),
      path.join(packageRoot, 'dist/fallback.cjs'),
      path.join(packageRoot, 'dist/main.cjs'),
      path.join(packageRoot, 'dist/main.d.ts'),
    ],
  );
});
