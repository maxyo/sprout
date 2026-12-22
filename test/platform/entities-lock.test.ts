import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    CORE_ENTITIES,
    CORE_RELATIONS,
} from '../../packages/core/src/entities/core-entities';

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const LOCK_SCRIPT = path.join(PROJECT_ROOT, 'scripts/package-modules/entities-lock.mjs');
const LOCK_PATH = path.join(PROJECT_ROOT, 'packages/entities.lock.json');

type LockEntry = Readonly<{
    id: string;
    kind: 'entity' | 'relation';
    name: string;
    packageName: string;
}>;

type LockFile = Readonly<{version: number; declarations: readonly LockEntry[]}>;

function readLock(lockPath: string): LockFile {
    return JSON.parse(readFileSync(lockPath, 'utf8')) as LockFile;
}

function runLockCheck(args: readonly string[]): Readonly<{
    status: number | null;
    stderr: string;
    stdout: string;
}> {
    const result = spawnSync(process.execPath, [LOCK_SCRIPT, ...args], {
        cwd: PROJECT_ROOT,
        encoding: 'utf8',
        shell: false,
    });
    if (result.error !== undefined) throw result.error;
    return {status: result.status, stderr: result.stderr, stdout: result.stdout};
}

function withTemporaryLock<T>(mutate: (lock: LockFile) => unknown, body: (lockPath: string) => T): T {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'sprout-entities-lock-'));
    try {
        const lockPath = path.join(directory, 'entities.lock.json');
        writeFileSync(lockPath, `${JSON.stringify(mutate(readLock(LOCK_PATH)), null, 2)}\n`, 'utf8');
        return body(lockPath);
    } finally {
        rmSync(directory, {force: true, recursive: true});
    }
}

void test('the lock file records every declared core entity and relation', () => {
    const lock = readLock(LOCK_PATH);
    const recorded = new Map(lock.declarations.map((entry) => [`${entry.kind} ${entry.id}`, entry]));

    assert.equal(lock.version, 1);
    for (const descriptor of CORE_ENTITIES) {
        const entry = recorded.get(`entity ${descriptor.id}`);
        assert.ok(entry !== undefined, `entity "${descriptor.id}" is missing from the lock file`);
        assert.equal(entry.name, descriptor.name);
        assert.equal(entry.packageName, '@sprout/core');
    }
    for (const descriptor of CORE_RELATIONS) {
        const entry = recorded.get(`relation ${descriptor.id}`);
        assert.ok(entry !== undefined, `relation "${descriptor.id}" is missing from the lock file`);
        assert.equal(entry.name, descriptor.name);
    }

    // The projections this manifest was introduced alongside must be in it: a
    // manifest that silently skipped a kind would protect nothing.
    assert.ok(recorded.has('entity sprout://entities/memory-task'));
    assert.ok(recorded.has('entity sprout://entities/memory-task-profile'));
});

void test('the committed lock file matches the declared set', () => {
    const result = runLockCheck(['--check']);

    assert.equal(
        result.status,
        0,
        `entity manifest check failed:\n${result.stderr}${result.stdout}`,
    );
});

void test('a manifest entry with no declaration behind it fails the check', () => {
    withTemporaryLock(
        (lock) => ({
            ...lock,
            declarations: [
                ...lock.declarations,
                {
                    id: 'sprout://entities/retired-kind',
                    kind: 'entity',
                    name: 'RetiredKind',
                    packageName: '@sprout/core',
                },
            ],
        }),
        (lockPath) => {
            const result = runLockCheck(['--lock', lockPath]);

            assert.equal(result.status, 1);
            assert.match(result.stderr, /sprout:\/\/entities\/retired-kind/u);
            assert.match(result.stderr, /no longer declared/u);
            // The lock file is never rewritten around a failure: a removal has
            // to be a deliberate edit, not something a build silently applies.
            assert.equal(
                readLock(lockPath).declarations.some(
                    (entry) => entry.id === 'sprout://entities/retired-kind',
                ),
                true,
            );
        },
    );
});

void test('a renamed declaration fails the check as a removal would', () => {
    withTemporaryLock(
        (lock) => ({
            ...lock,
            declarations: lock.declarations.map((entry) => (
                entry.id === 'sprout://entities/memory-task'
                    ? {...entry, name: 'MemoryTaskRenamed'}
                    : entry
            )),
        }),
        (lockPath) => {
            const result = runLockCheck(['--lock', lockPath]);

            assert.equal(result.status, 1);
            assert.match(result.stderr, /MemoryTaskRenamed/u);
        },
    );
});

void test('a newly declared kind is recorded without a failure', () => {
    withTemporaryLock(
        (lock) => ({
            ...lock,
            declarations: lock.declarations.filter(
                (entry) => entry.id !== 'sprout://entities/memory-task',
            ),
        }),
        (lockPath) => {
            const result = runLockCheck(['--lock', lockPath]);

            assert.equal(result.status, 0, result.stderr);
            assert.ok(
                readLock(lockPath).declarations.some(
                    (entry) => entry.id === 'sprout://entities/memory-task',
                ),
                'adding a declaration must update the manifest rather than fail the build',
            );
        },
    );
});

void test('check mode refuses to write a pending addition', () => {
    withTemporaryLock(
        (lock) => ({
            ...lock,
            declarations: lock.declarations.filter(
                (entry) => entry.id !== 'sprout://entities/memory-task',
            ),
        }),
        (lockPath) => {
            const result = runLockCheck(['--lock', lockPath, '--check']);

            assert.equal(result.status, 1);
            assert.match(result.stderr, /out of date/u);
            assert.equal(
                readLock(lockPath).declarations.some(
                    (entry) => entry.id === 'sprout://entities/memory-task',
                ),
                false,
                'a verification run must not mutate the tree it verifies',
            );
        },
    );
});
