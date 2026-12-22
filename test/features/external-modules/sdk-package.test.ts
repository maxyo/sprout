import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type * as SdkCompatibilityApi from '../../../packages/sdk/src/compatibility';
import type * as SdkIntegrationsApi from '../../../packages/sdk/src/integrations';
import type * as SdkPackageApi from '../../../packages/sdk/src/package';
import type * as SdkPublicApi from '../../../packages/sdk/src';
import type * as SdkStoragesApi from '../../../packages/sdk/src/storages';
import type * as SdkToolsApi from '../../../packages/sdk/src/tools';
import type * as SdkVersionApi from '../../../packages/sdk/src/version';
import {SDK_VERSION_METADATA} from '../../../packages/sdk/src';

const repoRoot = path.resolve(__dirname, '../../..');
const rootPackageJsonPath = path.join(repoRoot, 'package.json');
const rootDevScriptPath = path.join(repoRoot, 'scripts/dev.mjs');
const rootDevBuildStatePath = path.join(repoRoot, 'scripts/dev-build-state.mjs');
const rootDevTscMonitorPath = path.join(repoRoot, 'scripts/dev-tsc-monitor.mjs');
const sdkRoot = path.join(repoRoot, 'packages/sdk');
const sdkPackageJsonPath = path.join(sdkRoot, 'package.json');

type RootPackageJson = {
  scripts: Record<string, string>;
};

type SdkPackageJson = {
  name: string;
  version: string;
  main: string;
  types: string;
  files: string[];
  exports: Record<string, unknown>;
  publishConfig: {
    access: string;
  };
  private?: boolean;
};

function readSdkPackageJson(): SdkPackageJson {
  return JSON.parse(readFileSync(sdkPackageJsonPath, 'utf8')) as SdkPackageJson;
}

function readRootPackageJson(): RootPackageJson {
  return JSON.parse(readFileSync(rootPackageJsonPath, 'utf8')) as RootPackageJson;
}

function runTsc(cwd: string, project: string): void {
  const result = spawnSync(path.join(repoRoot, 'node_modules/.bin/tsc'), ['--noEmit', '-p', project], {
    cwd,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function runNode(cwd: string, script: string): void {
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
}

void test('SDK package exposes explicit package metadata and public exports', () => {
  const packageJson = readSdkPackageJson();

  assert.equal(packageJson.name, '@sprout/sdk');
  assert.equal(packageJson.version, '1.0.0');
  assert.equal(packageJson.private, undefined);
  assert.equal(packageJson.main, './dist/index.js');
  assert.equal(packageJson.types, './dist/index.d.ts');
  assert.deepEqual(packageJson.publishConfig, {access: 'public'});
  assert.deepEqual(packageJson.files, ['dist', 'README.md', 'examples/custom-repository']);
  assert.deepEqual(Object.keys(packageJson.exports).sort(), [
    '.',
    './compatibility',
    './entities',
    './extensions',
    './integrations',
    './package',
    './package.json',
    './storages',
    './tools',
    './version',
    './version-range',
  ]);
});

void test('root dev command incrementally prepares package artifacts before starting watcher', () => {
  const packageJson = readRootPackageJson();

  assert.equal(
    packageJson.scripts['workflow:packages:dev'],
    'node scripts/package-modules/build-dev-packages.mjs',
  );
  assert.equal(
    packageJson.scripts.dev,
    'npm run workflow:packages:dev && node ./scripts/dev.mjs',
  );
});

void test('root dev watcher persists TypeScript incremental state and waits for compilation', () => {
  const script = readFileSync(rootDevScriptPath, 'utf8');
  const buildState = readFileSync(rootDevBuildStatePath, 'utf8');
  const monitor = readFileSync(rootDevTscMonitorPath, 'utf8');

  assert.match(script, /'--incremental'/);
  assert.match(script, /'--noEmitOnError'/);
  assert.match(script, /'--tsBuildInfoFile'/);
  assert.match(script, /recordSuccessfulDevBuild/);
  assert.match(buildState, /preservedOutputDirectories/);
  assert.match(monitor, /Found \(\\d\+\) errors\?/);
  assert.doesNotMatch(script, /rmSync\(distDir/);
});

void test('SDK built artifacts expose root and subpath entrypoints', async () => {
  const sdk = (await import(path.join(sdkRoot, 'dist/index.js'))) as typeof SdkPublicApi;
  const version = (await import(path.join(sdkRoot, 'dist/version.js'))) as typeof SdkVersionApi;
  const compatibility = (await import(path.join(sdkRoot, 'dist/compatibility.js'))) as typeof SdkCompatibilityApi;
  const integrations = (await import(path.join(sdkRoot, 'dist/integrations.js'))) as typeof SdkIntegrationsApi;
  const packageApi = (await import(path.join(sdkRoot, 'dist/package.js'))) as typeof SdkPackageApi;
  const tools = (await import(path.join(sdkRoot, 'dist/tools.js'))) as typeof SdkToolsApi;
  const storages = (await import(path.join(sdkRoot, 'dist/storages.js'))) as typeof SdkStoragesApi;
  const packageJson = readSdkPackageJson();

  assert.equal(sdk.SDK_PACKAGE_NAME, '@sprout/sdk');
  assert.equal(sdk.SDK_PACKAGE_VERSION, '1.0.0');
  assert.equal(sdk.SDK_PUBLIC_API_VERSION, '3.0.0');
  assert.equal(sdk.SDK_VERSION_METADATA.packageVersion, packageJson.version);
  assert.equal(version.SDK_VERSION_METADATA.publicApiVersion, sdk.SDK_PUBLIC_API_VERSION);
  assert.equal(compatibility.isSdkApiCompatible({publicApiVersion: sdk.SDK_PUBLIC_API_VERSION}), true);
  assert.equal(compatibility.isSdkApiCompatible({publicApiVersion: `^${sdk.SDK_PUBLIC_API_VERSION}`}), true);
  assert.equal(compatibility.isSdkApiCompatible({publicApiVersion: '0.0.0'}), false);
  assert.equal(typeof sdk.ExtensionModuleManifestSchema.parse, 'function');
  assert.equal(typeof sdk.validateExtensionManifest, 'function');
  assert.equal(integrations.IntegrationProviderIdSchema.parse('scm'), 'scm');
  assert.equal(typeof packageApi.defineSproutPackage, 'function');
  assert.equal(typeof packageApi.defineSproutNestPackage, 'function');
  assert.equal(typeof packageApi.attachSproutNestPackage, 'function');
  assert.equal(typeof packageApi.readSproutNestPackage, 'function');
  assert.equal(typeof packageApi.SproutPackage, 'function');
  assert.equal(typeof packageApi.SproutPackageProvider, 'function');
  assert.equal(typeof packageApi.SproutPackageRuntimeService, 'function');
  assert.equal(typeof packageApi.defineTool, 'function');
  assert.equal('defineWorkflowFunction' in packageApi, false);
  assert.equal('WorkflowAction' in packageApi, false);
  assert.equal(typeof packageApi.PackageIntegration, 'function');
  assert.equal(typeof packageApi.Webhook, 'function');
  assert.equal(typeof packageApi.Trigger, 'function');
  assert.equal(typeof packageApi.readSproutPackageProvider, 'function');
  assert.equal(typeof packageApi.readSproutNestPackageRuntimeProvider, 'function');
  assert.equal(typeof packageApi.SproutWorkflowFailureError, 'function');
  assert.equal(typeof packageApi.isSproutWorkflowFailureError, 'function');
  assert.equal('defineAction' in sdk, false);
  assert.equal(typeof sdk.defineSproutNestPackage, 'function');
  assert.equal(typeof sdk.SproutPackage, 'function');
  assert.equal(typeof sdk.SproutPackageProvider, 'function');
  assert.equal(typeof sdk.SproutPackageRuntimeService, 'function');
  assert.equal(typeof sdk.Tool, 'function');
  assert.equal('WorkflowFunction' in sdk, false);
  assert.equal('WorkflowAction' in sdk, false);
  assert.equal(typeof sdk.PackageIntegration, 'function');
  assert.equal(typeof sdk.Webhook, 'function');
  assert.equal(typeof sdk.Trigger, 'function');
  assert.equal(
    packageApi.SPROUT_NEST_PACKAGE_METADATA,
    Symbol.for('@sprout/sdk/package/nest-package-metadata/v1'),
  );
  assert.equal(tools.McpToolGrantSchema.parse({name: 'release-notes', approval: 'none', lockedArgs: {projectKey: 'ACME'}}).name, 'release-notes');
  assert.equal(storages.StorageTypeSchema.parse('docker'), 'docker');
  assert.equal(tools.ToolEffectSchema.parse('mutation'), 'mutation');
  assert.deepEqual(sdk.redactToolPayload({accessToken: 'secret'}), {accessToken: tools.REDACTED_VALUE});
});

void test('SDK exports version metadata from its public root entrypoint', () => {
  const metadata = SDK_VERSION_METADATA;
  const packageJson = readSdkPackageJson();

  assert.equal(metadata.packageName, '@sprout/sdk');
  assert.equal(metadata.packageVersion, packageJson.version);
  assert.equal(metadata.publicApiVersion.length > 0, true);
});

void test('external custom repository can typecheck against built SDK artifacts', () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'sprout-sdk-external-'));

  try {
    const scopeDir = path.join(tempRoot, 'node_modules/@sprout');
    mkdirSync(scopeDir, {recursive: true});
    symlinkSync(sdkRoot, path.join(scopeDir, 'sdk'), 'dir');
    symlinkSync(path.join(repoRoot, 'node_modules/zod'), path.join(tempRoot, 'node_modules/zod'), 'dir');
    writeFileSync(
      path.join(tempRoot, 'package.json'),
      JSON.stringify(
        {
          name: 'external-sprout-module',
          version: '1.0.0',
          private: true,
          dependencies: {
            '@sprout/sdk': 'file:../../packages/sdk',
          },
        },
        null,
        2,
      ),
    );
    writeFileSync(
      path.join(tempRoot, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'es2020',
            module: 'Node16',
            moduleResolution: 'Node16',
            strict: true,
            esModuleInterop: true,
            skipLibCheck: true,
          },
          include: ['module.ts'],
        },
        null,
        2,
      ),
    );
    writeFileSync(
      path.join(tempRoot, 'module.ts'),
      readFileSync(path.join(sdkRoot, 'examples/custom-repository/external-module.ts'), 'utf8'),
    );

    runTsc(tempRoot, 'tsconfig.json');
    runNode(
      tempRoot,
      [
        "const sdk = require('@sprout/sdk');",
        "const version = require('@sprout/sdk/version');",
        "const compatibility = require('@sprout/sdk/compatibility');",
        "const extensions = require('@sprout/sdk/extensions');",
        "const integrations = require('@sprout/sdk/integrations');",
        "const tools = require('@sprout/sdk/tools');",
        "const storages = require('@sprout/sdk/storages');",
        "if (sdk.SDK_VERSION_METADATA.publicApiVersion !== version.SDK_PUBLIC_API_VERSION) process.exit(1);",
        "if (!compatibility.isSdkApiCompatible({publicApiVersion: version.SDK_PUBLIC_API_VERSION})) process.exit(1);",
        "if (typeof extensions.validateExtensionManifest !== 'function') process.exit(1);",
        "if (integrations.IntegrationProviderIdSchema.parse('scm') !== 'scm') process.exit(1);",
        "if (tools.McpToolContextSchema.parse({agentName: 'assistant'}).agentName !== 'assistant') process.exit(1);",
        "if (storages.StorageTypeSchema.parse('docker') !== 'docker') process.exit(1);",
        "if (tools.ToolEffectSchema.parse('read') !== 'read') process.exit(1);",
      ].join(' '),
    );
  } finally {
    rmSync(tempRoot, {recursive: true, force: true});
  }
});
