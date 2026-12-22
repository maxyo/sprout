#!/usr/bin/env node

import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync, readFileSync, readlinkSync} from 'node:fs';
import path from 'node:path';

const MAX_COMMAND_BYTES = 8 * 1024 * 1024;
const HARD_MAX_FILES = 200;
const HARD_MAX_FILE_PATCH_BYTES = 262_144;
const HARD_MAX_TOTAL_PATCH_BYTES = 1_048_576;
const MAX_ERRORS = 4;
const MAX_MESSAGE_BYTES = 384;
const MAX_PATH_BYTES = 256;

const workdir = process.env.WORKDIR || '/workspace';
const repositoryPath = process.env.REPOSITORY_PATH || 'repo';
const repositorySegments = repositoryPath === '.' ? [] : repositoryPath.split('/');
if (
  path.isAbsolute(repositoryPath)
  || repositoryPath.includes('\\')
  || repositoryPath.includes('\0')
  || repositorySegments.some((segment) => !segment || segment === '.' || segment === '..')
) {
  throw new Error('REPOSITORY_PATH must be "." or a normalized relative POSIX path.');
}
const repoDir = path.join(workdir, repositoryPath);
const errors = [];

function boundedInteger(value, fallback, maximum) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, maximum);
}

const maxFiles = boundedInteger(process.env.DIFF_MAX_FILES, HARD_MAX_FILES, HARD_MAX_FILES);
const maxFilePatchBytes = boundedInteger(
  process.env.DIFF_MAX_FILE_PATCH_BYTES,
  65_536,
  HARD_MAX_FILE_PATCH_BYTES,
);
const maxTotalPatchBytes = boundedInteger(
  process.env.DIFF_MAX_TOTAL_PATCH_BYTES,
  262_144,
  HARD_MAX_TOTAL_PATCH_BYTES,
);

function serializedUtf8Bytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function bounded(value, maxBytes) {
  const text = String(value);
  if (serializedUtf8Bytes(text) <= maxBytes) return text;
  const suffix = '...[truncated]';
  let boundedText = '';
  for (const character of text) {
    const candidate = `${boundedText}${character}${suffix}`;
    if (serializedUtf8Bytes(candidate) > maxBytes) break;
    boundedText += character;
  }
  return `${boundedText}${suffix}`;
}

function recordError(message) {
  if (errors.length < MAX_ERRORS) errors.push(bounded(message, MAX_MESSAGE_BYTES));
}

function runGit(args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: repoDir,
    encoding: options.encoding ?? 'utf8',
    maxBuffer: MAX_COMMAND_BYTES,
  });
  const allowedStatuses = options.allowedStatuses ?? [0];
  if (result.error) {
    recordError(`git ${args[0] ?? ''}: ${result.error.message}`);
  } else if (!allowedStatuses.includes(result.status)) {
    const detail = typeof result.stderr === 'string' ? result.stderr.trim() : '';
    recordError(`git ${args[0] ?? ''} exited with ${String(result.status)}${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

function parseNullSeparated(value) {
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? '');
  const entries = text.split('\0');
  if (entries.at(-1) === '') entries.pop();
  return entries;
}

function normalizeRepositoryPath(value) {
  const normalized = String(value).replaceAll('\\', '/');
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) return null;
  if (normalized.split('/').some((segment) => !segment || segment === '.' || segment === '..')) return null;
  if (serializedUtf8Bytes(normalized) > MAX_PATH_BYTES) {
    recordError(`Repository path exceeds ${MAX_PATH_BYTES} serialized UTF-8 bytes.`);
    return null;
  }
  return normalized;
}

function readRequestedPaths() {
  const raw = process.env.DIFF_PATHS_JSON;
  if (!raw) return null;
  let values;
  try {
    values = JSON.parse(raw);
  } catch {
    throw new Error('DIFF_PATHS_JSON must be a JSON array of repository paths.');
  }
  if (!Array.isArray(values) || values.some((value) => typeof value !== 'string')) {
    throw new Error('DIFF_PATHS_JSON must be a JSON array of repository paths.');
  }
  const requested = [];
  for (const value of values) {
    const normalized = normalizeRepositoryPath(value);
    if (!normalized) throw new Error('DIFF_PATHS_JSON contains an invalid repository path.');
    requested.push(normalized);
  }
  return requested.length > 0 ? requested : null;
}

const requestedPaths = readRequestedPaths();

function literalPathspec(repositoryPath) {
  return `:(literal)${repositoryPath}`;
}

function pathspec() {
  return requestedPaths === null ? [] : ['--', ...requestedPaths.map(literalPathspec)];
}

function statusFromCode(code) {
  switch (code) {
    case 'A': return 'added';
    case 'M': return 'modified';
    case 'D': return 'deleted';
    case 'R': return 'renamed';
    case 'C': return 'copied';
    case 'T': return 'type_changed';
    default: return 'modified';
  }
}

function readTrackedEntries() {
  const numstat = runGit(
    ['diff', '--numstat', '-z', '--no-color', '--no-ext-diff', 'HEAD', ...pathspec()],
    {encoding: 'buffer'},
  );
  if (numstat.error || numstat.status !== 0) return new Map();
  const nameStatus = runGit(
    ['diff', '--name-status', '-z', '--no-color', '--no-ext-diff', 'HEAD', ...pathspec()],
    {encoding: 'buffer'},
  );

  const statuses = new Map();
  if (!nameStatus.error && nameStatus.status === 0) {
    const records = parseNullSeparated(nameStatus.stdout);
    for (let index = 0; index < records.length; index += 1) {
      const code = String(records[index] ?? '').charAt(0);
      if (!code) continue;
      if (code === 'R' || code === 'C') {
        const original = normalizeRepositoryPath(records[index + 1] ?? '');
        const current = normalizeRepositoryPath(records[index + 2] ?? '');
        index += 2;
        if (current) statuses.set(current, {status: statusFromCode(code), originalPath: original});
        continue;
      }
      const current = normalizeRepositoryPath(records[index + 1] ?? '');
      index += 1;
      if (current) statuses.set(current, {status: statusFromCode(code), originalPath: null});
    }
  }

  const entries = new Map();
  const records = parseNullSeparated(numstat.stdout);
  for (let index = 0; index < records.length; index += 1) {
    const record = String(records[index] ?? '');
    if (!record) continue;
    const parts = record.split('\t');
    if (parts.length < 3) {
      recordError('git diff --numstat returned an invalid record.');
      continue;
    }
    const [insertions, deletions] = parts;
    let currentPath = parts.slice(2).join('\t');
    let originalPath = null;
    if (currentPath === '') {
      originalPath = normalizeRepositoryPath(records[index + 1] ?? '');
      currentPath = String(records[index + 2] ?? '');
      index += 2;
    }
    const normalized = normalizeRepositoryPath(currentPath);
    if (!normalized) continue;
    const binary = insertions === '-' || deletions === '-';
    const known = statuses.get(normalized);
    entries.set(normalized, {
      path: normalized,
      originalPath: known?.originalPath ?? originalPath,
      status: known?.status ?? 'modified',
      binary,
      insertions: binary ? 0 : Number.parseInt(insertions, 10) || 0,
      deletions: binary ? 0 : Number.parseInt(deletions, 10) || 0,
    });
  }
  return entries;
}

function readUntrackedPaths() {
  const result = runGit(
    ['ls-files', '--others', '--exclude-standard', '-z', ...pathspec()],
    {encoding: 'buffer'},
  );
  if (result.error || result.status !== 0) return [];
  const paths = [];
  for (const value of parseNullSeparated(result.stdout)) {
    const normalized = normalizeRepositoryPath(value);
    if (normalized) paths.push(normalized);
  }
  return paths;
}

function readTrackedPatch(entry) {
  const result = runGit(
    ['diff', '--patch', '--no-color', '--no-ext-diff', 'HEAD', '--', literalPathspec(entry.path)],
  );
  if (result.error || result.status !== 0) return '';
  return typeof result.stdout === 'string' ? result.stdout : '';
}

function readUntrackedPatch(filePath) {
  const result = runGit(
    ['diff', '--patch', '--no-color', '--no-ext-diff', '--no-index', '--', '/dev/null', filePath],
    {allowedStatuses: [0, 1]},
  );
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    return {patch: '', binary: false, insertions: 0};
  }
  const patch = typeof result.stdout === 'string' ? result.stdout : '';
  const binary = /^Binary files /mu.test(patch);
  const insertions = binary
    ? 0
    : patch.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).length;
  return {patch, binary, insertions};
}

let head = null;
const headResult = runGit(['rev-parse', 'HEAD']);
if (headResult.status === 0 && !headResult.error) {
  const candidate = String(headResult.stdout).trim().toLowerCase();
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(candidate)) head = candidate;
  else recordError('git rev-parse HEAD returned an invalid object id.');
}

const trackedEntries = readTrackedEntries();
const candidates = [...trackedEntries.values()];
for (const untrackedPath of readUntrackedPaths()) {
  if (trackedEntries.has(untrackedPath)) continue;
  candidates.push({
    path: untrackedPath,
    originalPath: null,
    status: 'untracked',
    binary: false,
    insertions: 0,
    deletions: 0,
  });
}
candidates.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

const workspaceRevision = hashWorkspaceRevision(head, candidates);
if (process.env.DIFF_REVISION_ONLY === 'true') {
  process.stdout.write(`${JSON.stringify({workspaceRevision, errors})}\n`);
  process.exit(0);
}

const totalFiles = candidates.length;
const selected = candidates.slice(0, maxFiles);
let remainingBytes = maxTotalPatchBytes;
let patchBudgetExhausted = false;
const files = [];
let totalInsertions = 0;
let totalDeletions = 0;

for (const entry of selected) {
  let patch = '';
  let binary = entry.binary;
  let insertions = entry.insertions;
  const deletions = entry.deletions;
  if (entry.status === 'untracked') {
    const untracked = readUntrackedPatch(entry.path);
    patch = untracked.patch;
    binary = untracked.binary;
    insertions = untracked.insertions;
  } else if (!binary) {
    patch = readTrackedPatch(entry);
  }

  let patchTruncated = false;
  if (binary) {
    patch = '';
  } else {
    const allowance = Math.min(maxFilePatchBytes, Math.max(0, remainingBytes));
    if (Buffer.byteLength(patch, 'utf8') > allowance) {
      patch = Buffer.from(patch, 'utf8').subarray(0, allowance).toString('utf8');
      patchTruncated = true;
      if (allowance < maxFilePatchBytes) patchBudgetExhausted = true;
    }
    remainingBytes -= Buffer.byteLength(patch, 'utf8');
  }

  totalInsertions += insertions;
  totalDeletions += deletions;
  files.push({
    path: entry.path,
    originalPath: entry.originalPath,
    status: entry.status,
    binary,
    insertions,
    deletions,
    patch,
    patchTruncated,
  });
}

const diff = {
  schemaVersion: 1,
  head,
  files,
  filesTruncated: totalFiles > selected.length,
  totalFiles,
  totalInsertions,
  totalDeletions,
  patchBudgetExhausted,
  errors,
};

process.stdout.write(`${JSON.stringify(diff)}\n`);

function hashWorkspaceRevision(currentHead, entries) {
  const hash = createHash('sha256');
  hash.update(`workspace-revision-v1\0${currentHead ?? ''}\0`);
  for (const entry of entries) {
    hash.update(JSON.stringify({
      path: entry.path,
      originalPath: entry.originalPath,
      status: entry.status,
    }));
    hash.update('\0');
    const absolutePath = path.join(repoDir, ...entry.path.split('/'));
    try {
      const stat = lstatSync(absolutePath);
      hash.update(`${stat.mode & 0o7777}\0`);
      if (stat.isSymbolicLink()) {
        hash.update('symlink\0');
        hash.update(readlinkSync(absolutePath, 'buffer'));
      } else if (stat.isFile()) {
        hash.update('file\0');
        hash.update(readFileSync(absolutePath));
      } else if (stat.isDirectory()) {
        hash.update('directory\0');
        const nestedHead = runGit(['-C', absolutePath, 'rev-parse', 'HEAD']);
        if (!nestedHead.error && nestedHead.status === 0) hash.update(String(nestedHead.stdout).trim());
      } else {
        hash.update('special\0');
      }
    } catch (error) {
      if (entry.status !== 'deleted') {
        recordError(`Failed to fingerprint ${entry.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      hash.update('missing\0');
    }
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}
