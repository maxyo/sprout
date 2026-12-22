import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    StorageWorkspaceDiffSchema,
    type StorageWorkspaceDiff,
} from '@sprout/sdk';

function run(root: string, args: string[]): void {
    const result = spawnSync('git', args, {cwd: path.join(root, 'repo'), encoding: 'utf8'});
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
}

function createRepository(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'sprout-workspace-diff-'));
    const repository = path.join(root, 'repo');
    mkdirSync(repository, {recursive: true});
    run(root, ['init', '--initial-branch=main']);
    run(root, ['config', 'user.name', 'Diff Test']);
    run(root, ['config', 'user.email', 'diff@local']);
    writeFileSync(path.join(repository, 'tracked.ts'), 'export const value = 1;\n');
    writeFileSync(path.join(repository, 'removed.ts'), 'export const gone = true;\n');
    run(root, ['add', 'tracked.ts', 'removed.ts']);
    run(root, ['commit', '-m', 'initial']);
    return root;
}

function readDiff(root: string, env: Record<string, string> = {}): StorageWorkspaceDiff {
    const script = path.resolve('docker/workspace-diff.mjs');
    const result = spawnSync(process.execPath, [script], {
        cwd: path.resolve('.'),
        encoding: 'utf8',
        env: {...process.env, WORKDIR: root, ...env},
    });
    assert.equal(result.status, 0, result.stderr);
    return StorageWorkspaceDiffSchema.parse(JSON.parse(result.stdout.trim()));
}

function readRevision(root: string): string {
    const script = path.resolve('docker/workspace-diff.mjs');
    const result = spawnSync(process.execPath, [script], {
        cwd: path.resolve('.'),
        encoding: 'utf8',
        env: {...process.env, WORKDIR: root, DIFF_REVISION_ONLY: 'true'},
    });
    assert.equal(result.status, 0, result.stderr);
    const value = JSON.parse(result.stdout.trim()) as {workspaceRevision?: unknown; errors?: unknown};
    assert.deepEqual(value.errors, []);
    const revision = value.workspaceRevision;
    if (typeof revision !== 'string') throw new TypeError('Workspace revision must be a string.');
    assert.match(revision, /^sha256:[a-f0-9]{64}$/u);
    return revision;
}

void test('workspace diff reports no files for a clean checkout', () => {
    const root = createRepository();
    try {
        const diff = readDiff(root);
        assert.deepEqual(diff.files, []);
        assert.equal(diff.totalFiles, 0);
        assert.equal(diff.filesTruncated, false);
        assert.equal(diff.patchBudgetExhausted, false);
        assert.match(diff.head ?? '', /^[0-9a-f]{40}$/u);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace diff accepts the storage root as the repository path', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        writeFileSync(path.join(repository, 'tracked.ts'), 'export const value = 2;\n');

        const diff = readDiff(repository, {REPOSITORY_PATH: '.'});
        assert.match(diff.head ?? '', /^[0-9a-f]{40}$/u);
        assert.deepEqual(diff.files.map(({path: filePath}) => filePath), ['tracked.ts']);
        assert.equal(diff.totalFiles, 1);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace diff reports modified, deleted and untracked files with patches', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        writeFileSync(path.join(repository, 'tracked.ts'), 'export const value = 2;\n');
        rmSync(path.join(repository, 'removed.ts'));
        writeFileSync(path.join(repository, 'added.test.ts'), 'test("new", () => {});\n');

        const diff = readDiff(root);
        assert.deepEqual(
            diff.files.map((file) => [file.path, file.status]),
            [
                ['added.test.ts', 'untracked'],
                ['removed.ts', 'deleted'],
                ['tracked.ts', 'modified'],
            ],
        );
        assert.equal(diff.totalFiles, 3);

        const added = diff.files.find((file) => file.path === 'added.test.ts');
        assert.ok(added);
        assert.match(added.patch, /\+test\("new", \(\) => \{\}\);/u);
        assert.equal(added.insertions, 1);

        const modified = diff.files.find((file) => file.path === 'tracked.ts');
        assert.ok(modified);
        assert.match(modified.patch, /-export const value = 1;/u);
        assert.match(modified.patch, /\+export const value = 2;/u);
        assert.equal(modified.insertions, 1);
        assert.equal(modified.deletions, 1);

        const deleted = diff.files.find((file) => file.path === 'removed.ts');
        assert.ok(deleted);
        assert.equal(deleted.deletions, 1);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace diff reports renames with their original path', () => {
    const root = createRepository();
    try {
        run(root, ['mv', 'tracked.ts', 'renamed.ts']);
        const diff = readDiff(root);
        const renamed = diff.files.find((file) => file.path === 'renamed.ts');
        assert.ok(renamed);
        assert.equal(renamed.status, 'renamed');
        assert.equal(renamed.originalPath, 'tracked.ts');
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace diff truncates a patch past the per-file budget instead of failing', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        const lines = Array.from({length: 400}, (_, index) => `export const value${index} = ${index};`);
        writeFileSync(path.join(repository, 'tracked.ts'), `${lines.join('\n')}\n`);

        const diff = readDiff(root, {DIFF_MAX_FILE_PATCH_BYTES: '512'});
        const modified = diff.files.find((file) => file.path === 'tracked.ts');
        assert.ok(modified);
        assert.equal(modified.patchTruncated, true);
        assert.ok(Buffer.byteLength(modified.patch, 'utf8') <= 512);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace diff bounds the file collection and reports the total', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        for (let index = 0; index < 5; index += 1) {
            writeFileSync(path.join(repository, `extra-${index}.ts`), 'export {};\n');
        }

        const diff = readDiff(root, {DIFF_MAX_FILES: '2'});
        assert.equal(diff.files.length, 2);
        assert.equal(diff.filesTruncated, true);
        assert.equal(diff.totalFiles, 5);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace diff omits the patch for a binary file', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        writeFileSync(path.join(repository, 'blob.bin'), Buffer.from([0, 1, 2, 0, 255, 0]));
        run(root, ['add', 'blob.bin']);

        const diff = readDiff(root);
        const binary = diff.files.find((file) => file.path === 'blob.bin');
        assert.ok(binary);
        assert.equal(binary.binary, true);
        assert.equal(binary.patch, '');
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace diff restricts the result to the requested paths', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        writeFileSync(path.join(repository, 'tracked.ts'), 'export const value = 3;\n');
        writeFileSync(path.join(repository, 'other.ts'), 'export const other = 1;\n');

        const diff = readDiff(root, {DIFF_PATHS_JSON: JSON.stringify(['tracked.ts'])});
        assert.deepEqual(diff.files.map((file) => file.path), ['tracked.ts']);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace diff processes every exact requested path without NUL shell truncation', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        writeFileSync(path.join(repository, 'tracked.ts'), 'export const value = 4;\n');
        writeFileSync(path.join(repository, 'removed.ts'), 'export const gone = false;\n');
        writeFileSync(path.join(repository, 'outside.ts'), 'export const outside = true;\n');

        const diff = readDiff(root, {
            DIFF_PATHS_JSON: JSON.stringify(['tracked.ts', 'removed.ts']),
        });

        assert.deepEqual(
            diff.files.map((file) => file.path),
            ['removed.ts', 'tracked.ts'],
        );
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace diff treats requested glob metacharacters as a literal path', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        const literalGlob = path.join(repository, '*.ts');
        writeFileSync(literalGlob, 'export const literalGlob = 1;\n');
        run(root, ['add', '--all']);
        run(root, ['commit', '-m', 'add literal glob path']);

        writeFileSync(literalGlob, 'export const literalGlob = 2;\n');
        writeFileSync(path.join(repository, 'tracked.ts'), 'export const scopeLeak = true;\n');
        writeFileSync(path.join(repository, 'untracked.ts'), 'export const untrackedScopeLeak = true;\n');

        const diff = readDiff(root, {DIFF_PATHS_JSON: JSON.stringify(['*.ts'])});

        assert.deepEqual(diff.errors, []);
        assert.deepEqual(diff.files.map((file) => file.path), ['*.ts']);
        assert.match(diff.files[0]?.patch ?? '', /literalGlob = 2/u);
        assert.doesNotMatch(diff.files[0]?.patch ?? '', /scopeLeak/u);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace diff treats a requested leading-colon filename as a literal path', () => {
    const root = createRepository();
    try {
        const repository = path.join(root, 'repo');
        const leadingColon = path.join(repository, ':leading.ts');
        writeFileSync(leadingColon, 'export const leadingColon = 2;\n');
        writeFileSync(path.join(repository, 'tracked.ts'), 'export const scopeLeak = true;\n');

        const diff = readDiff(root, {DIFF_PATHS_JSON: JSON.stringify([':leading.ts'])});

        assert.deepEqual(diff.errors, []);
        assert.deepEqual(diff.files.map((file) => file.path), [':leading.ts']);
        assert.match(diff.files[0]?.patch ?? '', /leadingColon = 2/u);
        assert.doesNotMatch(diff.files[0]?.patch ?? '', /scopeLeak/u);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace revision changes when the content changes under the same path set', () => {
    const root = createRepository();
    try {
        const tracked = path.join(root, 'repo', 'tracked.ts');
        writeFileSync(tracked, 'export const value = 10;\n');
        const first = readRevision(root);
        writeFileSync(tracked, 'export const value = 11;\n');
        const second = readRevision(root);

        assert.notEqual(second, first);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('workspace diff reports a typed error when a Git command fails', () => {
    const root = createRepository();
    try {
        writeFileSync(path.join(root, 'repo', '.git', 'HEAD'), 'ref: refs/heads/missing\n');

        const diff = readDiff(root);

        assert.ok(diff.errors.length > 0);
        assert.match(diff.errors.join('\n'), /git (?:rev-parse|diff).*exited with/u);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});
