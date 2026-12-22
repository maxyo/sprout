#!/usr/bin/env node

import {spawnSync} from 'node:child_process';
import path from 'node:path';

const MAX_COMMAND_BYTES = 4 * 1024 * 1024;
const MAX_STATUS_ENTRIES = 500;
const MAX_CHANGED_PATHS = 500;
const MAX_DIFF_ERRORS = 64;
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
  if (result.error) {
    recordError(`git ${args[0] ?? ''}: ${result.error.message}`);
  } else if (!options.allowNonZero && result.status !== 0) {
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

function readStatusEntries() {
  const result = runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], {encoding: 'buffer'});
  if (result.status !== 0 || result.error) return [];
  const records = parseNullSeparated(result.stdout);
  const entries = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? '';
    if (record.length < 4 || record[2] !== ' ') {
      recordError('git status returned an invalid porcelain record.');
      continue;
    }
    const status = record.slice(0, 2);
    const currentPath = normalizeRepositoryPath(record.slice(3));
    if (!currentPath) continue;
    let originalPath = null;
    if (status.includes('R') || status.includes('C')) {
      const original = records[index + 1];
      index += 1;
      originalPath = original === undefined ? null : normalizeRepositoryPath(original);
      if (!originalPath) recordError('git status rename/copy record is missing its original path.');
    }
    entries.push({status, path: currentPath, originalPath});
  }
  return entries;
}

function addNullSeparatedPaths(target, result) {
  if (result.status !== 0 || result.error) return;
  for (const value of parseNullSeparated(result.stdout)) {
    const repositoryPath = normalizeRepositoryPath(value);
    if (repositoryPath) target.add(repositoryPath);
  }
}

function resolveBaseRef() {
  const branch = String(process.env.GIT_BASE_BRANCH || '').trim();
  if (!branch) return null;
  for (const candidate of [`origin/${branch}`, branch]) {
    const result = runGit(['rev-parse', '--verify', '--quiet', candidate], {allowNonZero: true});
    if (result.status === 0) return candidate;
  }
  return null;
}

function readChangedPaths(statusEntries, baseRef) {
  const paths = new Set();
  for (const entry of statusEntries) {
    paths.add(entry.path);
    if (entry.originalPath) paths.add(entry.originalPath);
  }
  addNullSeparatedPaths(paths, runGit(['diff', '--name-only', '-z'], {encoding: 'buffer'}));
  addNullSeparatedPaths(paths, runGit(['diff', '--cached', '--name-only', '-z'], {encoding: 'buffer'}));
  if (baseRef) {
    addNullSeparatedPaths(paths, runGit(['diff', '--name-only', '-z', `${baseRef}...HEAD`], {encoding: 'buffer'}));
  }
  return [...paths].sort();
}

function collectDiffCheck(args, target) {
  const result = runGit(args, {allowNonZero: true});
  if (result.error) return true;
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
  if (result.status !== 0 && !stdout.trim()) {
    recordError(`git ${args.join(' ')} exited with ${String(result.status)}${stderr ? `: ${stderr}` : ''}`);
    return true;
  }
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('+')) continue;
    const match = /^(.+):(\d+): (.+)$/.exec(line);
    if (!match) {
      if (target.length < MAX_DIFF_ERRORS) target.push('git diff --check reported an unparseable violation.');
      else return true;
      continue;
    }
    const repositoryPath = normalizeRepositoryPath(match[1]);
    if (!repositoryPath) {
      if (target.length < MAX_DIFF_ERRORS) target.push('git diff --check reported a violation with an invalid path.');
      else return true;
      continue;
    }
    const category = /^(?:trailing whitespace|space before tab in indent|new blank line at EOF|blank line at EOF|leftover conflict marker)\.?$/.test(match[3])
      ? match[3]
      : 'diff check violation.';
    if (target.length < MAX_DIFF_ERRORS) {
      target.push(bounded(`${repositoryPath}:${match[2]}: ${category}`, MAX_MESSAGE_BYTES));
    } else return true;
  }
  return false;
}

let head = null;
const headResult = runGit(['rev-parse', 'HEAD']);
if (headResult.status === 0 && !headResult.error) {
  const candidate = String(headResult.stdout).trim().toLowerCase();
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(candidate)) head = candidate;
  else recordError('git rev-parse HEAD returned an invalid object id.');
}

const allStatusEntries = readStatusEntries();
const baseRef = resolveBaseRef();
const allChangedPaths = readChangedPaths(allStatusEntries, baseRef);
const diffErrors = [];
let diffTruncated = collectDiffCheck(['diff', '--check'], diffErrors);
diffTruncated = collectDiffCheck(['diff', '--cached', '--check'], diffErrors) || diffTruncated;
if (baseRef) {
  diffTruncated = collectDiffCheck(['diff', '--check', `${baseRef}...HEAD`], diffErrors) || diffTruncated;
}

const inspection = {
  schemaVersion: 1,
  head,
  dirty: allStatusEntries.length > 0,
  statusEntries: allStatusEntries.slice(0, MAX_STATUS_ENTRIES),
  statusTruncated: allStatusEntries.length > MAX_STATUS_ENTRIES,
  changedPaths: allChangedPaths.slice(0, MAX_CHANGED_PATHS),
  changedPathsTruncated: allChangedPaths.length > MAX_CHANGED_PATHS,
  diffCheck: {
    ok: diffErrors.length === 0 && errors.length === 0,
    errors: diffErrors,
    truncated: diffTruncated,
  },
  errors,
};

process.stdout.write(`${JSON.stringify(inspection)}\n`);
