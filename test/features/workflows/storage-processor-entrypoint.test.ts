import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const ENTRYPOINT_PATH = 'docker/storage-processor-entrypoint.sh';
const REPOSITORY_HELPERS = [
    'docker/workspace-inspection.mjs',
    'docker/workspace-diff.mjs',
    'docker/project-check.mjs',
] as const;

void test('repository helpers reserve only the exact dot path for the storage root', () => {
    const workdir = mkdtempSync(path.join(tmpdir(), 'sprout-storage-path-'));
    try {
        for (const helper of REPOSITORY_HELPERS) {
            for (const repositoryPath of ['./repo', '../repo', 'repo/../outside']) {
                const result = spawnSync(process.execPath, [helper], {
                    encoding: 'utf8',
                    env: {...process.env, WORKDIR: workdir, REPOSITORY_PATH: repositoryPath},
                });
                assert.notEqual(result.status, 0, `${helper} unexpectedly accepted ${repositoryPath}`);
                assert.match(
                    result.stderr,
                    /REPOSITORY_PATH must be "\." or a normalized relative POSIX path\./u,
                );
            }
        }
    } finally {
        rmSync(workdir, {recursive: true, force: true});
    }
});

void test('storage npm installation skips a workspace without package.json', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'sprout-storage-npm-skip-'));
    try {
        const script = readFileSync(ENTRYPOINT_PATH, 'utf8');
        const start = script.indexOf('storage_install_npm_dependencies()');
        const end = script.indexOf('storage_inspect_npm_dependencies()');
        assert.ok(start >= 0 && end > start, 'storage npm functions must remain available');
        const functions = script.slice(start, end);
        const result = spawnSync(
            'bash',
            [
                '-c',
                `${functions}\nstorage_install_npm_dependencies "$1"\n`
                + 'STORAGE_NPM_DIRECTORY="$1" STORAGE_NPM_INSPECT=true storage_npm_state',
                'storage-npm-test',
                workspace,
            ],
            {encoding: 'utf8'},
        );

        assert.equal(result.status, 0, result.stderr);
        const skipped = {
            command: 'skipped',
            lockfile: null,
            inputDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb924'
                + '27ae41e4649b934ca495991b7852b855',
        };
        assert.deepEqual(
            result.stdout.trim().split('\n').map((line) => JSON.parse(line)),
            [skipped, {...skipped, installed: true}],
        );
    } finally {
        rmSync(workspace, {recursive: true, force: true});
    }
});

void test('worker image installs every storage processor helper', () => {
    const dockerfile = readFileSync('deploy/docker/worker.Dockerfile', 'utf8');
    for (const helper of [
        'storage-processor-entrypoint.sh',
        'workspace-inspection.mjs',
        'workspace-diff.mjs',
        'project-check.mjs',
    ]) {
        assert.match(dockerfile, new RegExp(`COPY[^\\n]+docker/${helper}[^\\n]+/usr/local/bin/${helper}`));
        assert.match(dockerfile, new RegExp(`/usr/local/bin/${helper.replace('.', '\\.')}(?: \\\\|$)`, 'm'));
    }
});

void test('worker image anchors the shared npm cache volume with unprivileged ownership', () => {
    const dockerfile = readFileSync('deploy/docker/worker.Dockerfile', 'utf8');
    const anchor = dockerfile.indexOf('install -d -o node -g node /npm-cache');
    assert.ok(anchor >= 0, 'the worker image must create /npm-cache owned by node');
    assert.ok(
        anchor < dockerfile.indexOf('\nUSER node'),
        'the /npm-cache anchor must be created before dropping to the node user',
    );
});

void test('storage npm installation leaves NPM_CONFIG_CACHE to the caller', () => {
    const entrypoint = readFileSync(ENTRYPOINT_PATH, 'utf8');
    assert.doesNotMatch(entrypoint, /NPM_CONFIG_CACHE/u);

    const processor = readFileSync(
        'src/features/workflows/tools/storage-workflow-processor.service.ts',
        'utf8',
    );
    const install = processor.slice(
        processor.indexOf('async installNpmDependencies('),
        processor.indexOf('async inspectNpmDependencies('),
    );
    assert.match(install, /NPM_CONFIG_CACHE: STORAGE_NPM_CACHE_TARGET/u);
});

void test('workspace diff path filters avoid NUL-bearing shell variables', () => {
    const entrypoint = readFileSync(ENTRYPOINT_PATH, 'utf8');
    const processor = readFileSync(
        'src/features/workflows/tools/storage-workflow-processor.service.ts',
        'utf8',
    );

    assert.match(entrypoint, /DIFF_PATHS_JSON="\$\{DIFF_PATHS_JSON:-\}"/u);
    assert.doesNotMatch(entrypoint, /DIFF_PATHS="\$\{DIFF_PATHS:-\}"/u);
    assert.match(processor, /DIFF_PATHS_JSON:\s*JSON\.stringify\(input\.paths\)/u);
    assert.doesNotMatch(processor, /input\.paths\.join\('\\0'\)/u);
});
