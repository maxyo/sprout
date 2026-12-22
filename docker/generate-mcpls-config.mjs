#!/usr/bin/env node
import {chmodSync, existsSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';

const workdir = readAbsolutePath(process.env.WORKDIR, 'WORKDIR');
const workspaceRoot = readAbsolutePath(
  process.env.MCPLS_WORKSPACE_ROOT || workdir,
  'MCPLS_WORKSPACE_ROOT',
);
const home = readAbsolutePath(process.env.HOME, 'HOME');
const configPath = readAbsolutePath(
  process.env.MCPLS_CONFIG_PATH || path.join(home, '.config', 'mcpls', 'mcpls.toml'),
  'MCPLS_CONFIG_PATH',
);
const timeoutSeconds = readPositiveInteger(process.env.MCPLS_LSP_TIMEOUT_SEC, 120, 'MCPLS_LSP_TIMEOUT_SEC');
const projectConfigName = resolveProjectConfigName(workspaceRoot, process.env.MCPLS_PROJECT_CONFIG_NAME);

const content = [
  '[workspace]',
  `roots = [${tomlString(workspaceRoot)}]`,
  'position_encodings = ["utf-16", "utf-8"]',
  'heuristics_max_depth = 2',
  '',
  '[[lsp_servers]]',
  'language_id = "typescript"',
  'command = "tsc"',
  'args = ["--lsp", "--stdio"]',
  'file_patterns = ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"]',
  `timeout_seconds = ${timeoutSeconds}`,
  '',
  '[lsp_servers.heuristics]',
  'project_markers = ["tsconfig.json", "package.json"]',
  '',
  '[lsp_servers.initialization_options.userPreferences]',
  ...(projectConfigName ? [`customConfigFileName = ${tomlString(projectConfigName)}`] : []),
  '',
  '[lsp_servers.initialization_options.userPreferences.tsserver.automaticTypeAcquisition]',
  'enabled = false',
  '',
].join('\n');

mkdirSync(path.dirname(configPath), {recursive: true});
writeFileSync(configPath, content, {encoding: 'utf8', mode: 0o600});
chmodSync(configPath, 0o600);

function readAbsolutePath(value, key) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${key} must be a non-empty absolute path.`);
  }
  const resolved = value.trim();
  if (!path.isAbsolute(resolved)) {
    throw new Error(`${key} must be an absolute path.`);
  }
  return path.normalize(resolved);
}

function readPositiveInteger(value, fallback, key) {
  if (value === undefined || value.trim().length === 0) return fallback;
  if (!/^\d+$/.test(value.trim())) {
    throw new Error(`${key} must be a positive integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 600) {
    throw new Error(`${key} must be between 1 and 600.`);
  }
  return parsed;
}

function resolveProjectConfigName(workspaceRootPath, configuredName) {
  const explicitName = configuredName?.trim();
  if (explicitName) {
    validateProjectConfigName(explicitName);
    if (!existsSync(path.join(workspaceRootPath, explicitName))) {
      throw new Error(`MCPLS_PROJECT_CONFIG_NAME does not exist under MCPLS_WORKSPACE_ROOT: ${explicitName}`);
    }
    return explicitName;
  }
  for (const candidate of ['tsconfig.mcpls.json', 'tsconfig.test.json']) {
    if (existsSync(path.join(workspaceRootPath, candidate))) return candidate;
  }
  return undefined;
}

function validateProjectConfigName(value) {
  if (path.basename(value) !== value || !/^tsconfig(?:[.-][A-Za-z0-9_-]+)*\.json$/.test(value)) {
    throw new Error('MCPLS_PROJECT_CONFIG_NAME must be a tsconfig*.json base file name.');
  }
}

function tomlString(value) {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t');
  return `"${escaped}"`;
}
