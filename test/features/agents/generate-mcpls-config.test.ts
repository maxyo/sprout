import assert from 'node:assert/strict';
import {execFile as execFileCallback} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';

const execFile = promisify(execFileCallback);
const SCRIPT_PATH = path.resolve(__dirname, '../../../docker/generate-mcpls-config.mjs');

function makeEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: '/tmp/sprout-home',
    WORKDIR: '/tmp/sprout-run/workspace',
    ...overrides,
  };
}

void test('generate-mcpls-config writes a path-scoped TypeScript 7 LSP config', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpls-config-'));
  const home = path.join(root, 'home');
  const configPath = path.join(home, '.config', 'mcpls', 'mcpls.toml');
  const workspaceRoot = path.join(root, 'workspace', 'repo');

  try {
    fs.mkdirSync(workspaceRoot, {recursive: true});
    fs.writeFileSync(path.join(workspaceRoot, 'tsconfig.test.json'), '{}\n', 'utf8');
    await execFile(process.execPath, [SCRIPT_PATH], {
      env: makeEnv({HOME: home, WORKDIR: path.join(root, 'workspace'), MCPLS_WORKSPACE_ROOT: workspaceRoot}),
    });

    const content = fs.readFileSync(configPath, 'utf8');
    assert.ok(content.includes(`roots = ["${workspaceRoot}"]`));
    assert.ok(content.includes('command = "tsc"'));
    assert.ok(content.includes('args = ["--lsp", "--stdio"]'));
    assert.ok(content.includes('file_patterns = ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"]'));
    assert.ok(content.includes('timeout_seconds = 120'));
    assert.ok(content.includes('project_markers = ["tsconfig.json", "package.json"]'));
    assert.ok(content.includes('customConfigFileName = "tsconfig.test.json"'));
    assert.ok(content.includes('[lsp_servers.initialization_options.userPreferences.tsserver.automaticTypeAcquisition]'));
    assert.ok(content.includes('enabled = false'));
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-mcpls-config supports explicit config path and bounded timeout', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpls-config-'));
  const configPath = path.join(root, 'custom', 'mcpls.toml');

  try {
    await execFile(process.execPath, [SCRIPT_PATH], {
      env: makeEnv({
        HOME: path.join(root, 'home'),
        WORKDIR: path.join(root, 'workspace'),
        MCPLS_CONFIG_PATH: configPath,
        MCPLS_LSP_TIMEOUT_SEC: '240',
      }),
    });

    assert.match(fs.readFileSync(configPath, 'utf8'), /timeout_seconds = 240/);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-mcpls-config rejects relative paths and invalid timeout', async () => {
  await assert.rejects(
    () => execFile(process.execPath, [SCRIPT_PATH], {env: makeEnv({WORKDIR: 'relative'})}),
    /WORKDIR must be an absolute path/,
  );
  await assert.rejects(
    () => execFile(process.execPath, [SCRIPT_PATH], {env: makeEnv({MCPLS_LSP_TIMEOUT_SEC: '0'})}),
    /MCPLS_LSP_TIMEOUT_SEC must be between 1 and 600/,
  );
  await assert.rejects(
    () => execFile(process.execPath, [SCRIPT_PATH], {
      env: makeEnv({MCPLS_PROJECT_CONFIG_NAME: '../tsconfig.json'}),
    }),
    /MCPLS_PROJECT_CONFIG_NAME must be a tsconfig\*\.json base file name/,
  );
});
