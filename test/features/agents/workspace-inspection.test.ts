import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    parseWorkspaceInspection,
    type WorkspaceInspection,
    WORKSPACE_INSPECTION_MAX_CHANGED_PATHS,
    WORKSPACE_INSPECTION_MAX_DIFF_ERRORS,
    WORKSPACE_INSPECTION_MAX_ERRORS,
    WORKSPACE_INSPECTION_MAX_MESSAGE_BYTES,
    WORKSPACE_INSPECTION_MAX_PATH_BYTES,
    WORKSPACE_INSPECTION_MAX_SERIALIZED_BYTES,
    WORKSPACE_INSPECTION_MAX_STATUS_ENTRIES,
} from '../../../src/features/agents/llm/executors/runtime/workspace-inspection';

function run(root: string, args: string[]): void {
    const result = spawnSync('git', args, {cwd: path.join(root, 'repo'), encoding: 'utf8'});
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
}

function createRepository(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'sprout-workspace-inspection-'));
    const repository = path.join(root, 'repo');
    mkdirSync(repository, {recursive: true});
    run(root, ['init', '--initial-branch=main']);
    run(root, ['config', 'user.name', 'Inspector Test']);
    run(root, ['config', 'user.email', 'inspector@local']);
    writeFileSync(path.join(repository, 'tracked.ts'), 'export const value = 1;\n');
    run(root, ['add', 'tracked.ts']);
    run(root, ['commit', '-m', 'initial']);
    return root;
}

function inspect(root: string, env: Record<string, string> = {}): WorkspaceInspection {
    const script = path.resolve('docker/workspace-inspection.mjs');
    const result = spawnSync(process.execPath, [script], {
        cwd: path.resolve('.'),
        encoding: 'utf8',
        env: {
            ...process.env,
            WORKDIR: root,
            GIT_BASE_BRANCH: 'main',
            ...env,
        },
    });
    assert.equal(result.status, 0, result.stderr);
    return parseWorkspaceInspection(result.stdout.trim());
}

void test('workspace inspector accepts the storage root as the repository path', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        writeFileSync(path.join(repository, 'tracked.ts'), 'export const value = 2;\n');

        const inspection = inspect(repository, {REPOSITORY_PATH: '.'});
        assert.match(inspection.head ?? '', /^[0-9a-f]{40}$/);
        assert.equal(inspection.dirty, true);
        assert.deepEqual(inspection.changedPaths, ['tracked.ts']);
        assert.deepEqual(inspection.errors, []);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace inspector reports a clean checkout without file contents', () => {
    const root = createRepository();
    try {
        const inspection = inspect(root);
        assert.match(inspection.head ?? '', /^[0-9a-f]{40}$/);
        assert.equal(inspection.dirty, false);
        assert.deepEqual(inspection.statusEntries, []);
        assert.deepEqual(inspection.changedPaths, []);
        assert.deepEqual(inspection.diffCheck, {ok: true, errors: [], truncated: false});
        assert.deepEqual(inspection.errors, []);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace inspector reports modified and untracked repository-relative paths', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        writeFileSync(path.join(repository, 'tracked.ts'), 'export const value = 2;\n');
        writeFileSync(path.join(repository, 'untracked.md'), 'private fixture text\n');

        const inspection = inspect(root);
        assert.equal(inspection.dirty, true);
        assert.deepEqual(inspection.changedPaths, ['tracked.ts', 'untracked.md']);
        assert.deepEqual(inspection.statusEntries.map((entry) => entry.path), ['tracked.ts', 'untracked.md']);
        assert.equal(JSON.stringify(inspection).includes('private fixture text'), false);
        assert.equal(inspection.diffCheck.ok, true);
        assert.deepEqual(inspection.errors, []);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace inspector redacts offending diff lines while retaining diagnostics', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        writeFileSync(path.join(repository, 'tracked.ts'), 'export const token = "super-secret-value";   \n');

        const inspection = inspect(root);
        const serialized = JSON.stringify(inspection);
        assert.equal(inspection.diffCheck.ok, false);
        assert.equal(inspection.diffCheck.errors.some((error) => error.includes('tracked.ts:1: trailing whitespace.')), true);
        assert.equal(serialized.includes('super-secret-value'), false);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace inspector bounds status and changed-path collections', () => {
    const root = createRepository();
    try {
        const generated = path.join(root, 'repo', 'generated');
        mkdirSync(generated, {recursive: true});
        for (let index = 0; index < WORKSPACE_INSPECTION_MAX_STATUS_ENTRIES + 5; index += 1) {
            writeFileSync(path.join(generated, `file-${String(index).padStart(3, '0')}.ts`), 'export {};\n');
        }

        const inspection = inspect(root);
        assert.equal(inspection.statusEntries.length, WORKSPACE_INSPECTION_MAX_STATUS_ENTRIES);
        assert.equal(inspection.statusTruncated, true);
        assert.equal(inspection.changedPaths.length, WORKSPACE_INSPECTION_MAX_CHANGED_PATHS);
        assert.equal(inspection.changedPathsTruncated, true);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('parseWorkspaceInspection rejects malformed and over-bounded payloads', () => {
    assert.throws(() => parseWorkspaceInspection('{not-json'), /invalid JSON/);
    assert.throws(() => parseWorkspaceInspection(JSON.stringify({
        schemaVersion: 1,
        head: null,
        dirty: true,
        statusEntries: [{status: '??', path: 'src\\outside.ts', originalPath: null}],
        statusTruncated: false,
        changedPaths: [],
        changedPathsTruncated: false,
        diffCheck: {ok: true, errors: [], truncated: false},
        errors: [],
    })), /invalid payload/);
    assert.throws(() => parseWorkspaceInspection(JSON.stringify({
        schemaVersion: 1,
        head: null,
        dirty: false,
        statusEntries: [],
        statusTruncated: false,
        changedPaths: Array.from({length: WORKSPACE_INSPECTION_MAX_CHANGED_PATHS + 1}, (_, index) => `file-${index}.ts`),
        changedPathsTruncated: false,
        diffCheck: {ok: true, errors: [], truncated: false},
        errors: [],
    })), /invalid payload/);
    assert.throws(() => parseWorkspaceInspection(JSON.stringify({
        schemaVersion: 1,
        head: null,
        dirty: true,
        statusEntries: [{status: ' T', path: '../outside.ts', originalPath: null}],
        statusTruncated: false,
        changedPaths: [],
        changedPathsTruncated: false,
        diffCheck: {ok: true, errors: [], truncated: false},
        errors: [],
    })), /invalid payload/);
});

void test('workspace inspection schema keeps a maximal payload safely below persistence limits', () => {
    const pathValue = `p${'a'.repeat(WORKSPACE_INSPECTION_MAX_PATH_BYTES - 3)}`;
    const message = 'm'.repeat(WORKSPACE_INSPECTION_MAX_MESSAGE_BYTES - 2);
    assert.equal(Buffer.byteLength(JSON.stringify(pathValue), 'utf8'), WORKSPACE_INSPECTION_MAX_PATH_BYTES);
    assert.equal(Buffer.byteLength(JSON.stringify(message), 'utf8'), WORKSPACE_INSPECTION_MAX_MESSAGE_BYTES);

    const inspection = parseWorkspaceInspection(JSON.stringify({
        schemaVersion: 1,
        head: 'a'.repeat(40),
        dirty: true,
        statusEntries: Array.from({length: WORKSPACE_INSPECTION_MAX_STATUS_ENTRIES}, () => ({
            status: ' M',
            path: pathValue,
            originalPath: pathValue,
        })),
        statusTruncated: true,
        changedPaths: Array.from({length: WORKSPACE_INSPECTION_MAX_CHANGED_PATHS}, () => pathValue),
        changedPathsTruncated: true,
        diffCheck: {
            ok: false,
            errors: Array.from({length: WORKSPACE_INSPECTION_MAX_DIFF_ERRORS}, () => message),
            truncated: true,
        },
        errors: Array.from({length: WORKSPACE_INSPECTION_MAX_ERRORS}, () => message),
    }));
    const serializedBytes = Buffer.byteLength(JSON.stringify(inspection), 'utf8');
    assert.ok(serializedBytes <= WORKSPACE_INSPECTION_MAX_SERIALIZED_BYTES);
    assert.ok(WORKSPACE_INSPECTION_MAX_SERIALIZED_BYTES < 1_048_576);
    assert.equal(inspection.statusEntries.length, WORKSPACE_INSPECTION_MAX_STATUS_ENTRIES);
    assert.equal(inspection.changedPaths.length, WORKSPACE_INSPECTION_MAX_CHANGED_PATHS);
});

void test('workspace inspection schema enforces serialized UTF-8 string bytes', () => {
    const payload = {
        schemaVersion: 1,
        head: null,
        dirty: true,
        statusEntries: [],
        statusTruncated: false,
        changedPaths: [],
        changedPathsTruncated: false,
        diffCheck: {ok: true, errors: [], truncated: false},
        errors: [],
    };
    assert.throws(() => parseWorkspaceInspection(JSON.stringify({
        ...payload,
        changedPaths: [`p${'é'.repeat(WORKSPACE_INSPECTION_MAX_PATH_BYTES / 2)}`],
    })), /invalid payload/);
    assert.throws(() => parseWorkspaceInspection(JSON.stringify({
        ...payload,
        errors: ['🔥'.repeat(WORKSPACE_INSPECTION_MAX_MESSAGE_BYTES / 4)],
    })), /invalid payload/);
});
