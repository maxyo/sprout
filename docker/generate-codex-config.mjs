#!/usr/bin/env node
import {chmodSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';

const codexHome = process.env.CODEX_HOME || '/home/node/.codex';
const configPath = process.env.CODEX_CONFIG_PATH || path.join(codexHome, 'config.toml');
const serverName = process.env.CODEX_MCP_SERVER_NAME || 'sprout';
const socketPath = process.env.MCP_UNIX_SOCKET_PATH;
const bridgeScript = process.env.MCP_STDIO_BRIDGE_PATH || '/usr/local/bin/mcp-stdio-bridge.mjs';

const model = process.env.CODEX_MODEL?.trim();
if (!model) {
  throw new Error('CODEX_MODEL is required for a routed Codex run.');
}
const modelReasoningEffort = process.env.CODEX_MODEL_REASONING_EFFORT || 'medium';
const personality = process.env.CODEX_PERSONALITY || 'pragmatic';
const approvalPolicy = process.env.CODEX_APPROVAL_POLICY || 'never';
const mcpTimeoutSec = Number(process.env.MCP_TOOL_TIMEOUT_SEC) || 86400;
const mcplsEnabled = parseBoolean(process.env.MCPLS_ENABLED, 'MCPLS_ENABLED');
const mcplsServerName = 'mcpls';
const mcplsCommand = process.env.MCPLS_COMMAND?.trim() || 'mcpls';
const mcplsConfigPath = mcplsEnabled ? resolveMcplsConfigPath() : undefined;
const mcplsWorkspaceRoot = mcplsEnabled ? resolveMcplsWorkspaceRoot() : undefined;
const mcplsToolTimeoutSec = mcplsEnabled
  ? readPositiveInteger(process.env.MCPLS_TOOL_TIMEOUT_SEC, 180, 'MCPLS_TOOL_TIMEOUT_SEC')
  : undefined;
const externalMcpServers = parseExternalMcpServers(process.env.EXTERNAL_MCP_SERVERS_JSON);
const MCPLS_ENABLED_TOOLS = [
  'get_hover',
  'get_definition',
  'get_references',
  'get_document_symbols',
  'workspace_symbol_search',
  'get_diagnostics',
  'get_cached_diagnostics',
  'prepare_call_hierarchy',
  'get_incoming_calls',
  'get_outgoing_calls',
  'go_to_implementation',
  'go_to_type_definition',
];

if (!/^[A-Za-z0-9_-]+$/.test(serverName)) {
  throw new Error(`CODEX_MCP_SERVER_NAME contains unsupported characters: ${serverName}`);
}
validateMcpServerNames();
if ((!socketPath || socketPath.trim().length === 0) && externalMcpServers.length === 0 && !mcplsEnabled) {
  throw new Error('MCP_UNIX_SOCKET_PATH, EXTERNAL_MCP_SERVERS_JSON, or MCPLS_ENABLED=true is required to generate Codex config.');
}

mkdirSync(path.dirname(configPath), {recursive: true});

const content = [
  `model = ${tomlString(model)}`,
  `model_reasoning_effort = ${tomlString(modelReasoningEffort)}`,
  `personality = ${tomlString(personality)}`,
  `approval_policy = ${tomlString(approvalPolicy)}`,
  `web_search = ${tomlString('disabled')}`,
  '',
  '[features]',
  'image_generation = false',
  '',
  ...codexBridgeMcpServerBlock(),
  ...codexMcplsServerBlock(),
  ...externalMcpServers.flatMap((server) => codexExternalMcpServerBlock(server)),
].join('\n');

writeFileSync(configPath, content, {encoding: 'utf8'});
chmodSync(configPath, 0o600);

function tomlString(value) {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"');
  return `"${escaped}"`;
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

function readPositiveInteger(value, fallback, key) {
  if (value === undefined || value.trim().length === 0) return fallback;
  if (!/^\d+$/.test(value.trim())) throw new Error(`${key} must be a positive integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 86400) {
    throw new Error(`${key} must be between 1 and 86400.`);
  }
  return parsed;
}

function resolveMcplsConfigPath() {
  const configured = process.env.MCPLS_CONFIG_PATH?.trim();
  const home = process.env.HOME?.trim();
  const resolved = configured || (home ? path.join(home, '.config', 'mcpls', 'mcpls.toml') : '');
  if (!resolved || !path.isAbsolute(resolved)) {
    throw new Error('MCPLS_CONFIG_PATH must be an absolute path when MCPLS_ENABLED=true.');
  }
  return path.normalize(resolved);
}

function resolveMcplsWorkspaceRoot() {
  const configured = process.env.MCPLS_WORKSPACE_ROOT?.trim();
  const workdir = process.env.WORKDIR?.trim();
  const resolved = configured || (workdir ? path.join(workdir, 'repo') : '');
  if (!resolved || !path.isAbsolute(resolved)) {
    throw new Error('MCPLS_WORKSPACE_ROOT or WORKDIR must be an absolute path when MCPLS_ENABLED=true.');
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

function codexExternalMcpServerBlock(server) {
  return [
    `[mcp_servers.${server.name}]`,
    `url = ${tomlString(server.url)}`,
    `startup_timeout_sec = ${mcpTimeoutSec}`,
    `tool_timeout_sec = ${mcpTimeoutSec}`,
    ...(server.bearerTokenEnvVar ? [`bearer_token_env_var = ${tomlString(server.bearerTokenEnvVar)}`] : []),
    '',
  ];
}

function codexBridgeMcpServerBlock() {
  if (!socketPath || socketPath.trim().length === 0) return [];
  return [
    `[mcp_servers.${serverName}]`,
    'required = true',
    `command = ${tomlString('node')}`,
    `args = [${tomlString(bridgeScript)}]`,
    'startup_timeout_sec = 30',
    `tool_timeout_sec = ${mcpTimeoutSec}`,
    '',
    `[mcp_servers.${serverName}.env]`,
    `MCP_UNIX_SOCKET_PATH = ${tomlString(socketPath)}`,
    '',
  ];
}

function codexMcplsServerBlock() {
  if (!mcplsEnabled || !mcplsConfigPath || !mcplsWorkspaceRoot || !mcplsToolTimeoutSec) return [];
  return [
    `[mcp_servers.${mcplsServerName}]`,
    `command = ${tomlString(mcplsCommand)}`,
    `args = [${tomlString('--config')}, ${tomlString(mcplsConfigPath)}]`,
    `cwd = ${tomlString(mcplsWorkspaceRoot)}`,
    `enabled_tools = [${MCPLS_ENABLED_TOOLS.map(tomlString).join(', ')}]`,
    'startup_timeout_sec = 30',
    `tool_timeout_sec = ${mcplsToolTimeoutSec}`,
    '',
    `[mcp_servers.${mcplsServerName}.env]`,
    `MCPLS_LOG = ${tomlString('warn')}`,
    '',
  ];
}
