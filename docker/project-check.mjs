#!/usr/bin/env node

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_CHECKS = new Set(['build', 'test', 'lint', 'typecheck']);
const MAX_OUTPUT_BYTES = 65_536;
const DEFAULT_OUTPUT_BYTES = 16_384;
const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 1_800_000;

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

const checks = (process.env.PROJECT_CHECKS || '')
  .split(/\s+/u)
  .filter((value) => value.length > 0);
if (checks.length === 0) throw new Error('At least one project check is required.');
if (checks.length > 4) throw new Error('At most four project checks may be requested.');
if (new Set(checks).size !== checks.length) {
  throw new Error('Each project check may be requested at most once.');
}
for (const check of checks) {
  if (!ALLOWED_CHECKS.has(check)) {
    throw new Error('Unsupported project check.');
  }
}

const timeoutMs = boundedInteger(
  process.env.PROJECT_CHECK_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
);
const maxOutputBytes = boundedInteger(
  process.env.PROJECT_CHECK_OUTPUT_BYTES,
  DEFAULT_OUTPUT_BYTES,
  MAX_OUTPUT_BYTES,
);

function boundedInteger(value, fallback, maximum) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, maximum);
}

/**
 * A check runs only when the project itself declares a script under that exact
 * name. The request never carries a command, so a workflow cannot turn this
 * into arbitrary execution inside the checkout.
 */
function declaredScripts() {
  const manifestPath = path.join(repoDir, 'package.json');
  if (!fs.existsSync(manifestPath)) return new Set();
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return new Set();
  }
  const scripts = manifest?.scripts;
  if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) {
    return new Set();
  }
  return new Set(
    Object.entries(scripts)
      .filter(([, command]) => typeof command === 'string' && command.trim().length > 0)
      .map(([name]) => name),
  );
}

function boundedTail(buffer) {
  const truncated = buffer.byteLength > maxOutputBytes;
  const bytes = truncated ? buffer.subarray(buffer.byteLength - maxOutputBytes) : buffer;
  return {outputTail: bytes.toString('utf8'), outputTruncated: truncated};
}

const available = declaredScripts();
const results = [];
for (const check of checks) {
  if (!available.has(check)) {
    results.push({
      check,
      status: 'not_configured',
      exitCode: null,
      durationMs: 0,
      outputTail: '',
      outputTruncated: false,
    });
    continue;
  }
  const startedAt = Date.now();
  const run = spawnSync('npm', ['run', '--silent', check], {
    cwd: repoDir,
    timeout: timeoutMs,
    maxBuffer: MAX_OUTPUT_BYTES * 16,
    env: {...process.env, NPM_CONFIG_IGNORE_SCRIPTS: 'true'},
  });
  const durationMs = Date.now() - startedAt;
  const captured = Buffer.concat([
    Buffer.isBuffer(run.stdout) ? run.stdout : Buffer.alloc(0),
    Buffer.isBuffer(run.stderr) ? run.stderr : Buffer.alloc(0),
  ]);
  const {outputTail, outputTruncated} = boundedTail(captured);
  results.push({
    check,
    status: run.status === 0 ? 'passed' : 'failed',
    exitCode: run.status ?? -1,
    durationMs,
    outputTail,
    outputTruncated,
  });
}

process.stdout.write(`${JSON.stringify({schemaVersion: 1, results})}\n`);
