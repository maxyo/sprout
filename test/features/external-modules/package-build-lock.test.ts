import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

type PackageBuildLockOptions = Readonly<{
  environment?: NodeJS.ProcessEnv;
  lockDirectory?: string;
  malformedOwnerStaleMs?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
}>;

type PackageBuildLockLease = Readonly<{
  inherited: boolean;
  release(): void;
  token: string;
}>;

type PackageBuildLockModule = Readonly<{
  PACKAGE_BUILD_LOCK_TOKEN_ENV: string;
  acquirePackageBuildLock(
    options?: PackageBuildLockOptions,
  ): Promise<PackageBuildLockLease>;
  hasInheritedPackageBuildLock(options?: PackageBuildLockOptions): boolean;
}>;

async function loadPackageBuildLockModule(): Promise<PackageBuildLockModule> {
  const moduleUrl = pathToFileURL(
    path.resolve('scripts/package-modules/package-build-lock.mjs'),
  ).href;
  const nativeImport = new Function(
    'specifier',
    'return import(specifier);',
  ) as (specifier: string) => Promise<PackageBuildLockModule>;
  return nativeImport(moduleUrl);
}

void test('package build lock lets an explicitly marked child inherit its owner', async () => {
  const lockModule = await loadPackageBuildLockModule();
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'sprout-package-lock-'));
  const lockDirectory = path.join(tempRoot, 'package-build.lock');
  const ownerEnvironment: NodeJS.ProcessEnv = {};
  let owner: PackageBuildLockLease | undefined;

  try {
    owner = await lockModule.acquirePackageBuildLock({
      environment: ownerEnvironment,
      lockDirectory,
    });
    assert.equal(owner.inherited, false);
    assert.equal(
      ownerEnvironment[lockModule.PACKAGE_BUILD_LOCK_TOKEN_ENV],
      owner.token,
    );
    assert.equal(
      lockModule.hasInheritedPackageBuildLock({
        environment: ownerEnvironment,
        lockDirectory,
      }),
      true,
    );

    const childEnvironment = {...ownerEnvironment};
    const child = await lockModule.acquirePackageBuildLock({
      environment: childEnvironment,
      lockDirectory,
      timeoutMs: 20,
    });
    assert.equal(child.inherited, true);
    assert.equal(child.token, owner.token);
    child.release();
    assert.equal(existsSync(lockDirectory), true);

    owner.release();
    owner = undefined;
    assert.equal(existsSync(lockDirectory), false);
    assert.equal(
      ownerEnvironment[lockModule.PACKAGE_BUILD_LOCK_TOKEN_ENV],
      undefined,
    );
  } finally {
    owner?.release();
    rmSync(tempRoot, {force: true, recursive: true});
  }
});

void test('package build lock excludes an unmarked concurrent owner', async () => {
  const lockModule = await loadPackageBuildLockModule();
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'sprout-package-lock-'));
  const lockDirectory = path.join(tempRoot, 'package-build.lock');
  const owner = await lockModule.acquirePackageBuildLock({
    environment: {},
    lockDirectory,
  });

  try {
    await assert.rejects(
      lockModule.acquirePackageBuildLock({
        environment: {},
        lockDirectory,
        pollIntervalMs: 2,
        timeoutMs: 10,
      }),
      /Timed out waiting for the package build lock/u,
    );
  } finally {
    owner.release();
    rmSync(tempRoot, {force: true, recursive: true});
  }
});

void test('package build lock replaces an owner whose process is stale', async () => {
  const lockModule = await loadPackageBuildLockModule();
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'sprout-package-lock-'));
  const lockDirectory = path.join(tempRoot, 'package-build.lock');
  mkdirSync(lockDirectory);
  writeFileSync(
    path.join(lockDirectory, 'owner.json'),
    `${JSON.stringify({
      pid: 2_147_483_647,
      processIdentity: 'linux:stale-boot:2147483647:1',
      startedAt: '2026-01-01T00:00:00.000Z',
      token: 'stale-token',
    })}\n`,
    'utf8',
  );
  let lease: PackageBuildLockLease | undefined;

  try {
    lease = await lockModule.acquirePackageBuildLock({
      environment: {},
      lockDirectory,
      pollIntervalMs: 2,
      timeoutMs: 100,
    });
    assert.equal(lease.inherited, false);
    assert.notEqual(lease.token, 'stale-token');
    const owner = JSON.parse(
      readFileSync(path.join(lockDirectory, 'owner.json'), 'utf8'),
    ) as {pid: number; token: string};
    assert.equal(owner.pid, process.pid);
    assert.equal(owner.token, lease.token);
  } finally {
    lease?.release();
    rmSync(tempRoot, {force: true, recursive: true});
  }
});
