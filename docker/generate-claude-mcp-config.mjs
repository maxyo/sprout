import fs from 'node:fs';
import path from 'node:path';

const home = process.env.HOME ?? '/home/node';
const explicitTargetPath = process.env.CLAUDE_MCP_CONFIG_PATH?.trim();
const targetPath = explicitTargetPath || path.join(home, '.claude.json');
const serverName = process.env.CODEX_MCP_SERVER_NAME || 'sprout';
const socketPath = process.env.MCP_UNIX_SOCKET_PATH;
const bridgeScript = process.env.MCP_STDIO_BRIDGE_PATH || '/usr/local/bin/mcp-stdio-bridge.mjs';
const mcplsEnabled = parseBoolean(process.env.MCPLS_ENABLED, 'MCPLS_ENABLED');
const mcplsServerName = 'mcpls';
const mcplsCommand = process.env.MCPLS_COMMAND?.trim() || 'mcpls';
const mcplsConfigPath = mcplsEnabled ? resolveMcplsConfigPath() : undefined;
const externalMcpServers = parseExternalMcpServers(process.env.EXTERNAL_MCP_SERVERS_JSON);
const projectCwd = process.env.CLAUDE_PROJECT_CWD
  || process.env.WORKDIR
  || process.cwd();

if (!/^[A-Za-z0-9_-]+$/.test(serverName)) {
  throw new Error(`CODEX_MCP_SERVER_NAME contains unsupported characters: ${serverName}`);
}
validateMcpServerNames();
if ((!socketPath || socketPath.trim().length === 0) && externalMcpServers.length === 0 && !mcplsEnabled) {
  throw new Error('MCP_UNIX_SOCKET_PATH, EXTERNAL_MCP_SERVERS_JSON, or MCPLS_ENABLED=true is required to write the Claude MCP config.');
}

fs.mkdirSync(path.dirname(targetPath), {recursive: true});

let existing = {};
if (!explicitTargetPath && fs.existsSync(targetPath)) {
  try {
    existing = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
    if (typeof existing !== 'object' || existing === null || Array.isArray(existing)) {
      existing = {};
    }
  } catch {
    existing = {};
  }
}

const merged = {
  ...existing,
  mcpServers: {
    ...(!explicitTargetPath && typeof existing.mcpServers === 'object' && existing.mcpServers !== null && !Array.isArray(existing.mcpServers)
      ? existing.mcpServers
      : {}),
    ...claudeBridgeMcpServerConfig(),
    ...claudeMcplsServerConfig(),
    ...Object.fromEntries(externalMcpServers.map((server) => [server.name, claudeExternalMcpServerConfig(server)])),
  },
};

fs.writeFileSync(targetPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
fs.chmodSync(targetPath, 0o600);

const statePath = path.join(home, '.claude.json');
const state = readJsonObject(statePath);
const projects = readJsonObjectValue(state.projects);
const currentProject = readJsonObjectValue(projects[projectCwd]);
projects[projectCwd] = {
  ...currentProject,
  hasTrustDialogAccepted: true,
};
state.projects = projects;
fs.mkdirSync(path.dirname(statePath), {recursive: true});
fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
fs.chmodSync(statePath, 0o600);

function readJsonObject(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try {
    return readJsonObjectValue(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return {};
  }
}

function readJsonObjectValue(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  return value;
}

function parseExternalMcpServers(raw) {
  if (!raw || raw.trim().length === 0) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('EXTERNAL_MCP_SERVERS_JSON must be an array.');
  }
  return parsed.map((entry, index) => normalizeExternalMcpServer(entry, index));
}

function normalizeExternalMcpServer(entry, index) {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new Error(`EXTERNAL_MCP_SERVERS_JSON[${index}] must be an object.`);
  }
  const name = readString(entry.name, `EXTERNAL_MCP_SERVERS_JSON[${index}].name`);
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new Error(`EXTERNAL_MCP_SERVERS_JSON[${index}].name contains unsupported characters: ${name}`);
  }
  const url = readString(entry.url, `EXTERNAL_MCP_SERVERS_JSON[${index}].url`);
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`EXTERNAL_MCP_SERVERS_JSON[${index}].url must be http(s).`);
  }
  const transport = entry.transport === undefined ? 'http' : readString(entry.transport, `EXTERNAL_MCP_SERVERS_JSON[${index}].transport`);
  if (transport !== 'http') {
    throw new Error(`EXTERNAL_MCP_SERVERS_JSON[${index}].transport must be http.`);
  }
  const bearerTokenEnvVar = entry.bearerTokenEnvVar === undefined
    ? undefined
    : readString(entry.bearerTokenEnvVar, `EXTERNAL_MCP_SERVERS_JSON[${index}].bearerTokenEnvVar`);
  if (bearerTokenEnvVar !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(bearerTokenEnvVar)) {
    throw new Error(`EXTERNAL_MCP_SERVERS_JSON[${index}].bearerTokenEnvVar is invalid.`);
  }
  return {name, url, bearerTokenEnvVar};
}

function readString(value, key) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${key} must be a non-empty string.`);
  }
  return value.trim();
}

function parseBoolean(value, key) {
  const normalized = value?.trim();
  if (!normalized || normalized === 'false') return false;
  if (normalized === 'true') return true;
  throw new Error(`${key} must be "true" or "false".`);
}

function resolveMcplsConfigPath() {
  const configured = process.env.MCPLS_CONFIG_PATH?.trim();
  const resolved = configured || (home ? path.join(home, '.config', 'mcpls', 'mcpls.toml') : '');
  if (!resolved || !path.isAbsolute(resolved)) {
    throw new Error('MCPLS_CONFIG_PATH must be an absolute path when MCPLS_ENABLED=true.');
  }
  return path.normalize(resolved);
}

function validateMcpServerNames() {
  const names = new Set();
  if (socketPath?.trim()) names.add(serverName);
  if (mcplsEnabled) {
    if (names.has(mcplsServerName)) throw new Error(`MCP server name "${mcplsServerName}" is reserved.`);
    names.add(mcplsServerName);
  }
  for (const server of externalMcpServers) {
    if (names.has(server.name)) throw new Error(`MCP server name "${server.name}" is duplicated or reserved.`);
    names.add(server.name);
  }
}

function claudeExternalMcpServerConfig(server) {
  return {
    type: 'http',
    url: server.url,
    ...(server.bearerTokenEnvVar
      ? {headers: {Authorization: `Bearer \${${server.bearerTokenEnvVar}}`}}
      : {}),
  };
}

function claudeBridgeMcpServerConfig() {
  if (!socketPath || socketPath.trim().length === 0) return {};
  return {
    [serverName]: {
      type: 'stdio',
      command: 'node',
      args: [bridgeScript],
      env: {MCP_UNIX_SOCKET_PATH: socketPath},
    },
  };
}

function claudeMcplsServerConfig() {
  if (!mcplsEnabled || !mcplsConfigPath) return {};
  return {
    [mcplsServerName]: {
      type: 'stdio',
      command: mcplsCommand,
      args: ['--config', mcplsConfigPath],
      env: {MCPLS_LOG: 'warn'},
    },
  };
}
