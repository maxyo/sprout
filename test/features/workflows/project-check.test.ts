import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    StorageProjectCheckReportSchema,
    StorageRunProjectCheckInputSchema,
    type StorageProjectCheckReport,
} from '@sprout/sdk';

const STORAGE_REF = {
    id: '0f3f7a12-8b1c-4a2f-9d33-2a2f1c0f77aa',
    name: 'scm-development-workspace',
    owner: {kind: 'workflow' as const, id: 'run-1'},
};

void test('a project check request carries no command and rejects duplicates', () => {
    const parsed = StorageRunProjectCheckInputSchema.parse({
        storage: STORAGE_REF,
        path: '.',
        checks: ['test', 'lint'],
    });
    assert.deepEqual(parsed.checks, ['test', 'lint']);

    assert.equal(
        StorageRunProjectCheckInputSchema.safeParse({
            storage: STORAGE_REF,
            path: '.',
            checks: ['test', 'test'],
        }).success,
        false,
        'a check may be requested at most once',
    );
    assert.equal(
        StorageRunProjectCheckInputSchema.safeParse({
            storage: STORAGE_REF,
            path: '.',
            checks: ['rm -rf /'],
        }).success,
        false,
        'only the closed check set is admissible',
    );
    assert.equal(
        StorageRunProjectCheckInputSchema.safeParse({
            storage: STORAGE_REF,
            path: '.',
            checks: [],
        }).success,
        false,
    );
});

void test('the project check runner reports passed, failed and unconfigured scripts', () => {
    const root = createProject({
        test: 'node -e "process.exit(0)"',
        lint: 'node -e "console.error(\'lint broke\'); process.exit(3)"',
    });
    try {
        const report = runChecks(root, 'test lint typecheck');
        assert.deepEqual(
            report.results.map(({check, status}) => [check, status]),
            [['test', 'passed'], ['lint', 'failed'], ['typecheck', 'not_configured']],
        );
        const lint = report.results.find(({check}) => check === 'lint');
        assert.equal(lint?.exitCode, 3);
        assert.match(lint?.outputTail ?? '', /lint broke/u);
        const typecheck = report.results.find(({check}) => check === 'typecheck');
        assert.equal(typecheck?.exitCode, null);
        assert.equal(typecheck?.outputTail, '');
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('the project check runner accepts the storage root as the repository path', () => {
    const root = createProject({
        test: 'node -e "process.exit(0)"',
    });
    try {
        const report = runChecks(path.join(root, 'repo'), 'test', {REPOSITORY_PATH: '.'});
        assert.deepEqual(
            report.results.map(({check, status}) => [check, status]),
            [['test', 'passed']],
        );
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('the project check runner bounds its captured output', () => {
    const root = createProject({
        test: 'node -e "for (let i = 0; i < 5000; i += 1) console.log(\'noise-\' + i)"',
    });
    try {
        const report = runChecks(root, 'test', {PROJECT_CHECK_OUTPUT_BYTES: '2048'});
        const result = report.results[0];
        assert.equal(result?.status, 'passed');
        assert.equal(result?.outputTruncated, true);
        assert.ok(Buffer.byteLength(result?.outputTail ?? '', 'utf8') <= 2048);
        assert.match(result?.outputTail ?? '', /noise-4999/u, 'the tail keeps the newest output');
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

void test('a project without a package.json reports every check as unconfigured', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sprout-project-check-'));
    try {
        mkdirSync(path.join(root, 'repo'), {recursive: true});
        const report = runChecks(root, 'build test');
        assert.deepEqual(
            report.results.map(({status}) => status),
            ['not_configured', 'not_configured'],
        );
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

function createProject(scripts: Record<string, string>): string {
    const root = mkdtempSync(path.join(tmpdir(), 'sprout-project-check-'));
    const repository = path.join(root, 'repo');
    mkdirSync(repository, {recursive: true});
    writeFileSync(
        path.join(repository, 'package.json'),
        `${JSON.stringify({name: 'probe', version: '1.0.0', scripts}, null, 2)}\n`,
        'utf8',
    );
    return root;
}

function runChecks(
    root: string,
    checks: string,
    env: Record<string, string> = {},
): StorageProjectCheckReport {
    const script = path.resolve('docker/project-check.mjs');
    const result = spawnSync(process.execPath, [script], {
        encoding: 'utf8',
        env: {
            ...process.env,
            WORKDIR: root,
            REPOSITORY_PATH: 'repo',
            PROJECT_CHECKS: checks,
            ...env,
        },
    });
    assert.equal(result.status, 0, result.stderr);
    return StorageProjectCheckReportSchema.parse(JSON.parse(result.stdout.trim()));
}
