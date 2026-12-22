import assert from 'node:assert/strict';
import {execFile as execFileCallback} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';

const execFile = promisify(execFileCallback);

const SCRIPT_PATH = path.resolve(__dirname, '../../../docker/generate-codex-config.mjs');

function makeEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    MCP_UNIX_SOCKET_PATH: '/tmp/sprout-mcp-bridge/mcp.sock',
    CODEX_MCP_SERVER_NAME: 'sprout',
    CODEX_MODEL: 'gpt-test',
    ...overrides,
  };
}

void test('generate-codex-config writes stdio MCP config.toml under CODEX_HOME by default', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-home-'));
  const codexHome = path.join(root, '.codex');

  try {
    await execFile(process.execPath, [SCRIPT_PATH], {env: makeEnv({CODEX_HOME: codexHome})});

    const configPath = path.join(codexHome, 'config.toml');
    const content = fs.readFileSync(configPath, 'utf8');
    assert.match(content, /model = "gpt-test"/);
    assert.match(content, /web_search = "disabled"/);
    assert.match(content, /\[features\]\nimage_generation = false/);
    assert.ok(content.includes('[mcp_servers.sprout]'));
    assert.match(content, /\[mcp_servers\.sprout\]\nrequired = true\n/u);
    assert.match(content, /startup_timeout_sec = 30\ntool_timeout_sec = 86400/u);
    assert.ok(content.includes('command = "node"'));
    assert.ok(content.includes('args = ["/usr/local/bin/mcp-stdio-bridge.mjs"]'));
    assert.ok(content.includes('[mcp_servers.sprout.env]'));
    assert.ok(content.includes('MCP_UNIX_SOCKET_PATH = "/tmp/sprout-mcp-bridge/mcp.sock"'));
    assert.equal(content.includes('url ='), false);
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-codex-config requires a routed model', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-home-'));
  const env = makeEnv({CODEX_HOME: path.join(root, '.codex')});
  delete env.CODEX_MODEL;

  try {
    await assert.rejects(
      () => execFile(process.execPath, [SCRIPT_PATH], {env}),
      /CODEX_MODEL is required for a routed Codex run/,
    );
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('only the routed bridge is required and its startup deadline is independent of long tool approvals', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-required-bridge-'));
  try {
    await execFile(process.execPath, [SCRIPT_PATH], {env: makeEnv({
      CODEX_HOME: root,
      CODEX_MCP_SERVER_NAME: 'routed_tools',
      MCP_TOOL_TIMEOUT_SEC: '1200',
      EXTERNAL_MCP_SERVERS_JSON: JSON.stringify([{name: 'optional_remote', url: 'https://mcp.example.com/mcp'}]),
    })});
    const content = fs.readFileSync(path.join(root, 'config.toml'), 'utf8');
    const bridge = content.split('[mcp_servers.routed_tools]\n')[1]?.split('\n[')[0];
    const external = content.split('[mcp_servers.optional_remote]\n')[1]?.split('\n[')[0];
    assert.ok(bridge);
    assert.ok(external);
    assert.match(bridge, /^required = true$/mu);
    assert.match(bridge, /^startup_timeout_sec = 30$/mu);
    assert.match(bridge, /^tool_timeout_sec = 1200$/mu);
    assert.doesNotMatch(external, /^required\s*=/mu);
    assert.match(external, /^startup_timeout_sec = 1200$/mu);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-codex-config writes external HTTP MCP servers with bearer env reference', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-home-'));
  const codexHome = path.join(root, '.codex');

  try {
    await execFile(process.execPath, [SCRIPT_PATH], {
      env: makeEnv({
        CODEX_HOME: codexHome,
        EXTERNAL_MCP_SERVERS_JSON: JSON.stringify([{
          name: 'jira_remote',
          url: 'https://mcp.example.com/mcp',
          transport: 'http',
          bearerTokenEnvVar: 'MCP_OAUTH_TOKEN_JIRA_REMOTE',
        }]),
      }),
    });

    const content = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    assert.ok(content.includes('[mcp_servers.jira_remote]'));
    assert.ok(content.includes('url = "https://mcp.example.com/mcp"'));
    assert.ok(content.includes('bearer_token_env_var = "MCP_OAUTH_TOKEN_JIRA_REMOTE"'));
    assert.equal(content.includes('secret-token'), false);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-codex-config supports external HTTP MCP servers without bridge socket', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-home-'));
  const codexHome = path.join(root, '.codex');
  const env = makeEnv({
    CODEX_HOME: codexHome,
    EXTERNAL_MCP_SERVERS_JSON: JSON.stringify([{
      name: 'jira_remote',
      url: 'https://mcp.example.com/mcp',
      transport: 'http',
    }]),
  });
  delete env.MCP_UNIX_SOCKET_PATH;

  try {
    await execFile(process.execPath, [SCRIPT_PATH], {env});

    const content = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    assert.equal(content.includes('[mcp_servers.sprout]'), false);
    assert.ok(content.includes('[mcp_servers.jira_remote]'));
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-codex-config adds allowlisted mcpls tools for the repository checkout', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-home-'));
  const codexHome = path.join(root, '.codex');
  const mcplsConfigPath = path.join(root, 'mcpls.toml');

  try {
    await execFile(process.execPath, [SCRIPT_PATH], {
      env: makeEnv({
        CODEX_HOME: codexHome,
        HOME: path.join(root, 'home'),
        WORKDIR: '/workspace',
        MCPLS_ENABLED: 'true',
        MCPLS_CONFIG_PATH: mcplsConfigPath,
      }),
    });

    const content = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    assert.ok(content.includes('[mcp_servers.mcpls]'));
    assert.ok(content.includes('command = "mcpls"'));
    assert.ok(content.includes(`args = ["--config", "${mcplsConfigPath}"]`));
    assert.ok(content.includes('cwd = "/workspace/repo"'));
    assert.ok(content.includes('enabled_tools = ["get_hover", "get_definition", "get_references"'));
    assert.ok(content.includes('"go_to_implementation", "go_to_type_definition"]'));
    assert.ok(content.includes('[mcp_servers.mcpls.env]'));
    assert.ok(content.includes('MCPLS_LOG = "warn"'));
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-codex-config supports mcpls without Sprout bridge', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-home-'));
  const env = makeEnv({
    CODEX_HOME: path.join(root, '.codex'),
    HOME: path.join(root, 'home'),
    WORKDIR: '/workspace',
    MCPLS_ENABLED: 'true',
  });
  delete env.MCP_UNIX_SOCKET_PATH;

  try {
    await execFile(process.execPath, [SCRIPT_PATH], {env});
    const content = fs.readFileSync(path.join(root, '.codex', 'config.toml'), 'utf8');
    assert.equal(content.includes('[mcp_servers.sprout]'), false);
    assert.ok(content.includes('[mcp_servers.mcpls]'));
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-codex-config fails without MCP_UNIX_SOCKET_PATH', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-home-'));

  try {
    const env = makeEnv({CODEX_HOME: path.join(root, '.codex')});
    delete env.MCP_UNIX_SOCKET_PATH;
    await assert.rejects(
      () => execFile(process.execPath, [SCRIPT_PATH], {env}),
      /MCP_UNIX_SOCKET_PATH, EXTERNAL_MCP_SERVERS_JSON, or MCPLS_ENABLED=true is required/,
    );
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-codex-config ignores mcpls-only settings while mcpls is disabled', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-home-'));

  try {
    await execFile(process.execPath, [SCRIPT_PATH], {
      env: makeEnv({
        CODEX_HOME: path.join(root, '.codex'),
        MCPLS_ENABLED: 'false',
        MCPLS_TOOL_TIMEOUT_SEC: 'invalid',
      }),
    });
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-codex-config rejects an external server named mcpls', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-home-'));

  try {
    await assert.rejects(
      () => execFile(process.execPath, [SCRIPT_PATH], {
        env: makeEnv({
          CODEX_HOME: path.join(root, '.codex'),
          HOME: path.join(root, 'home'),
          WORKDIR: '/workspace',
          MCPLS_ENABLED: 'true',
          EXTERNAL_MCP_SERVERS_JSON: JSON.stringify([{
            name: 'mcpls',
            url: 'https://mcp.example.com/mcp',
            transport: 'http',
          }]),
        }),
      }),
      /MCP server name "mcpls" is duplicated or reserved/,
    );
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-codex-config rejects unsafe MCP server names', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-home-'));

  try {
    await assert.rejects(
      () => execFile(process.execPath, [SCRIPT_PATH], {
        env: makeEnv({
          CODEX_HOME: path.join(root, '.codex'),
          CODEX_MCP_SERVER_NAME: 'bad name]\ninjected = "x"',
        }),
      }),
      /CODEX_MCP_SERVER_NAME contains unsupported characters/,
    );
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
