import assert from 'node:assert/strict';
import {execFile as execFileCallback} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';

const execFile = promisify(execFileCallback);

const SCRIPT_PATH = path.resolve(__dirname, '../../../docker/generate-claude-mcp-config.mjs');

function makeEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    MCP_UNIX_SOCKET_PATH: '/tmp/sprout-mcp-bridge/mcp.sock',
    MCP_STDIO_BRIDGE_PATH: '/usr/local/bin/mcp-stdio-bridge.mjs',
    CODEX_MCP_SERVER_NAME: 'sprout',
    WORKDIR: '/tmp/sprout-run/workspace',
    ...overrides,
  };
}

void test('generate-claude-mcp-config writes explicit strict MCP config', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-config-'));
  const configPath = path.join(root, 'nested', 'sprout-mcp.json');

  try {
    const home = path.join(root, 'home');
    await execFile(process.execPath, [SCRIPT_PATH], {
      env: makeEnv({CLAUDE_MCP_CONFIG_PATH: configPath, HOME: home}),
    });

    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      mcpServers: Record<string, {
        type: string;
        command: string;
        args: string[];
        env: Record<string, string>;
      }>;
    };
    assert.deepEqual(Object.keys(parsed), ['mcpServers']);
    assert.deepEqual(parsed.mcpServers.sprout, {
      type: 'stdio',
      command: 'node',
      args: ['/usr/local/bin/mcp-stdio-bridge.mjs'],
      env: {MCP_UNIX_SOCKET_PATH: '/tmp/sprout-mcp-bridge/mcp.sock'},
    });
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);

    const state = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) as {
      projects: Record<string, {hasTrustDialogAccepted?: boolean}>;
    };
    assert.equal(state.projects['/tmp/sprout-run/workspace']?.hasTrustDialogAccepted, true);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-claude-mcp-config writes external HTTP MCP servers with env header placeholder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-config-'));
  const configPath = path.join(root, 'sprout-mcp.json');

  try {
    await execFile(process.execPath, [SCRIPT_PATH], {
      env: makeEnv({
        CLAUDE_MCP_CONFIG_PATH: configPath,
        HOME: path.join(root, 'home'),
        EXTERNAL_MCP_SERVERS_JSON: JSON.stringify([{
          name: 'jira_remote',
          url: 'https://mcp.example.com/mcp',
          transport: 'http',
          bearerTokenEnvVar: 'MCP_OAUTH_TOKEN_JIRA_REMOTE',
        }]),
      }),
    });

    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    assert.deepEqual(parsed.mcpServers.jira_remote, {
      type: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: {Authorization: 'Bearer ${MCP_OAUTH_TOKEN_JIRA_REMOTE}'},
    });
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-claude-mcp-config supports external HTTP MCP servers without bridge socket', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-config-'));
  const configPath = path.join(root, 'sprout-mcp.json');
  const env = makeEnv({
    CLAUDE_MCP_CONFIG_PATH: configPath,
    HOME: path.join(root, 'home'),
    EXTERNAL_MCP_SERVERS_JSON: JSON.stringify([{
      name: 'jira_remote',
      url: 'https://mcp.example.com/mcp',
      transport: 'http',
    }]),
  });
  delete env.MCP_UNIX_SOCKET_PATH;

  try {
    await execFile(process.execPath, [SCRIPT_PATH], {env});

    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    assert.equal(parsed.mcpServers.sprout, undefined);
    assert.deepEqual(parsed.mcpServers.jira_remote, {
      type: 'http',
      url: 'https://mcp.example.com/mcp',
    });
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-claude-mcp-config adds mcpls for the repository checkout', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-config-'));
  const configPath = path.join(root, 'sprout-mcp.json');
  const mcplsConfigPath = path.join(root, 'mcpls.toml');

  try {
    await execFile(process.execPath, [SCRIPT_PATH], {
      env: makeEnv({
        CLAUDE_MCP_CONFIG_PATH: configPath,
        HOME: path.join(root, 'home'),
        MCPLS_ENABLED: 'true',
        MCPLS_CONFIG_PATH: mcplsConfigPath,
      }),
    });

    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    assert.deepEqual(parsed.mcpServers.mcpls, {
      type: 'stdio',
      command: 'mcpls',
      args: ['--config', mcplsConfigPath],
      env: {MCPLS_LOG: 'warn'},
    });
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-claude-mcp-config supports mcpls without Sprout bridge', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-config-'));
  const configPath = path.join(root, 'sprout-mcp.json');
  const env = makeEnv({
    CLAUDE_MCP_CONFIG_PATH: configPath,
    HOME: path.join(root, 'home'),
    MCPLS_ENABLED: 'true',
  });
  delete env.MCP_UNIX_SOCKET_PATH;

  try {
    await execFile(process.execPath, [SCRIPT_PATH], {env});
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    assert.equal(parsed.mcpServers.sprout, undefined);
    assert.notEqual(parsed.mcpServers.mcpls, undefined);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-claude-mcp-config preserves existing Claude state while trusting run cwd', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-config-'));
  const home = path.join(root, 'home');
  const configPath = path.join(root, 'sprout-mcp.json');

  try {
    fs.mkdirSync(home, {recursive: true});
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
      projects: {
        '/existing/project': {
          hasTrustDialogAccepted: false,
          allowedTools: ['Read'],
        },
      },
      theme: 'dark',
    }));

    await execFile(process.execPath, [SCRIPT_PATH], {
      env: makeEnv({
        CLAUDE_MCP_CONFIG_PATH: configPath,
        HOME: home,
        CLAUDE_PROJECT_CWD: '/custom/repo',
      }),
    });

    const state = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) as {
      theme?: string;
      projects: Record<string, {hasTrustDialogAccepted?: boolean; allowedTools?: string[]}>;
    };
    assert.equal(state.theme, 'dark');
    assert.deepEqual(state.projects['/existing/project'], {
      hasTrustDialogAccepted: false,
      allowedTools: ['Read'],
    });
    assert.equal(state.projects['/custom/repo']?.hasTrustDialogAccepted, true);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-claude-mcp-config fails without MCP_UNIX_SOCKET_PATH', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-config-'));

  try {
    const env = makeEnv({
      CLAUDE_MCP_CONFIG_PATH: path.join(root, 'sprout-mcp.json'),
      HOME: path.join(root, 'home'),
    });
    delete env.MCP_UNIX_SOCKET_PATH;
    await assert.rejects(
      () => execFile(process.execPath, [SCRIPT_PATH], {env}),
      /MCP_UNIX_SOCKET_PATH, EXTERNAL_MCP_SERVERS_JSON, or MCPLS_ENABLED=true is required/,
    );
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

void test('generate-claude-mcp-config rejects an external server named mcpls', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-config-'));

  try {
    await assert.rejects(
      () => execFile(process.execPath, [SCRIPT_PATH], {
        env: makeEnv({
          CLAUDE_MCP_CONFIG_PATH: path.join(root, 'sprout-mcp.json'),
          HOME: path.join(root, 'home'),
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

void test('generate-claude-mcp-config rejects unsafe MCP server names', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-config-'));

  try {
    await assert.rejects(
      () => execFile(process.execPath, [SCRIPT_PATH], {
        env: makeEnv({
          CLAUDE_MCP_CONFIG_PATH: path.join(root, 'sprout-mcp.json'),
          HOME: path.join(root, 'home'),
          CODEX_MCP_SERVER_NAME: 'bad name]\ninjected = "x"',
        }),
      }),
      /CODEX_MCP_SERVER_NAME contains unsupported characters/,
    );
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
