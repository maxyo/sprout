import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    EvalRepositorySourceSchema,
    prepareEvalRepositoryFixture,
    seedPinnedEvalRepository,
} from '../overlay/src/eval/eval-repository-source';

const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Eval Fixture Test',
    GIT_AUTHOR_EMAIL: 'eval@sprout.invalid',
    GIT_COMMITTER_NAME: 'Eval Fixture Test',
    GIT_COMMITTER_EMAIL: 'eval@sprout.invalid',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
};

void test('pinned source export preserves the original commit and excludes later candidate commits', async () => {
    await withSource(async ({root, repository, baseCommit, candidateCommit}) => {
        const fixtureDirectory = path.join(root, 'fixture');
        const manifest = await prepareEvalRepositoryFixture({
            fixtureDirectory,
            repository: 'https://git.example/eval/project',
            baseCommit,
            sourceRepository: repository,
        });
        const work = path.join(root, 'work');
        assert.equal(await seedPinnedEvalRepository(fixtureDirectory, work, 'release/base'), true);
        assert.equal(git(work, 'rev-parse', 'HEAD'), baseCommit);
        assert.equal(git(work, 'rev-parse', 'HEAD^{tree}'), manifest.baseTree);
        assert.equal(git(work, 'symbolic-ref', '--short', 'HEAD'), 'release/base');
        assert.equal(readFileSync(path.join(work, 'code.txt'), 'utf8'), 'original\n');
        assert.throws(() => git(work, 'cat-file', '-e', candidateCommit));
        assert.equal(git(work, 'rev-list', '--count', '--all'), '1');
        assert.equal(git(work, 'remote'), '');
        const imported = path.join(root, 'imported');
        assert.deepEqual(await prepareEvalRepositoryFixture({
            fixtureDirectory: imported,
            repository: manifest.repository,
            baseCommit,
            sourceBundle: path.join(fixtureDirectory, 'repository.bundle'),
        }), manifest);
    });
});

void test('missing and modified bundles fail setup without falling back to a directory fixture', async () => {
    await withSource(async ({root, repository, baseCommit}) => {
        const fixtureDirectory = path.join(root, 'fixture');
        await prepareEvalRepositoryFixture({fixtureDirectory, repository: 'https://git.example/eval/project', baseCommit, sourceRepository: repository});
        const bundle = path.join(fixtureDirectory, 'repository.bundle');
        appendFileSync(bundle, '\nchanged');
        const work = path.join(root, 'work');
        await assert.rejects(seedPinnedEvalRepository(fixtureDirectory, work, 'main'), /SHA-256 mismatch/u);
        assert.equal(existsSync(work), false);
        rmSync(bundle);
        await assert.rejects(seedPinnedEvalRepository(fixtureDirectory, work, 'main'), /bundle is missing/u);
    });
});

void test('pinned source rejects incorrect commit, tree, and manifest replacement', async () => {
    await withSource(async ({root, repository, baseCommit, candidateCommit}) => {
        const fixtureDirectory = path.join(root, 'fixture');
        const manifest = await prepareEvalRepositoryFixture({fixtureDirectory, repository: 'https://git.example/eval/project', baseCommit, sourceRepository: repository});
        const manifestPath = path.join(fixtureDirectory, 'repository-source.json');
        writeFileSync(manifestPath, JSON.stringify({...manifest, baseCommit: candidateCommit}));
        await assert.rejects(seedPinnedEvalRepository(fixtureDirectory, path.join(root, 'wrong-commit'), 'main'), /exactly the pinned base/u);
        writeFileSync(manifestPath, JSON.stringify({...manifest, baseTree: '0'.repeat(40)}));
        await assert.rejects(seedPinnedEvalRepository(fixtureDirectory, path.join(root, 'wrong-tree'), 'main'), /pinned tree/u);
        await assert.rejects(prepareEvalRepositoryFixture({fixtureDirectory, repository: manifest.repository, baseCommit, sourceRepository: repository}), /existing pinned/u);
    });
});

void test('source provenance rejects credentials and bundle path traversal', () => {
    const manifest = {version: 1, kind: 'git-bundle', repository: 'https://git.example/eval/project', baseCommit: 'a'.repeat(40), baseTree: 'b'.repeat(40), bundleFile: 'repository.bundle', bundleSha256: 'c'.repeat(64)};
    assert.equal(EvalRepositorySourceSchema.safeParse(manifest).success, true);
    for (const repository of ['https://token@git.example/project', 'https://git.example/project?token=private', 'https://git.example/project#private']) {
        assert.equal(EvalRepositorySourceSchema.safeParse({...manifest, repository}).success, false);
    }
    assert.equal(EvalRepositorySourceSchema.safeParse({...manifest, bundleFile: '../source.bundle'}).success, false);
});

void test('ordinary directory fixtures keep the legacy seeding path', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'eval-source-legacy-'));
    try {
        assert.equal(await seedPinnedEvalRepository(root, path.join(root, 'work'), 'main'), false);
        writeFileSync(path.join(root, 'repository.bundle'), 'not a bundle');
        await assert.rejects(seedPinnedEvalRepository(root, path.join(root, 'work'), 'main'), /requires .*repository-source.json/u);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

async function withSource(run: (source: {
    root: string;
    repository: string;
    baseCommit: string;
    candidateCommit: string;
}) => Promise<void>): Promise<void> {
    const root = mkdtempSync(path.join(os.tmpdir(), 'eval-repository-source-'));
    const repository = path.join(root, 'source');
    try {
        git(root, 'init', '--initial-branch', 'main', repository);
        writeFileSync(path.join(repository, 'code.txt'), 'original\n');
        git(repository, 'add', '.');
        git(repository, 'commit', '-m', 'original task baseline');
        const baseCommit = git(repository, 'rev-parse', 'HEAD');
        writeFileSync(path.join(repository, 'code.txt'), 'candidate solution\n');
        git(repository, 'commit', '-am', 'candidate must not leak into fixture');
        await run({root, repository, baseCommit, candidateCommit: git(repository, 'rev-parse', 'HEAD')});
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
}

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
}
