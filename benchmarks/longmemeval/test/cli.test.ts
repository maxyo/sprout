import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {ARTIFACTS_ROOT, BENCHMARK_ROOT} from '../src/paths';

void test('CLI exposes only the managed Sprout judge backend', () => {
    const help = runCli(['help']);
    assert.equal(help.status, 0);
    assert.doesNotMatch(help.stdout, /with-judge|backend official|gpt-4o/u);
    assert.match(help.stdout, /report .*--diagnostic/u);

    const setup = runCli(['setup', '--with-judge']);
    assert.equal(setup.status, 1);
    assert.match(setup.stderr, /removed with the unsafe official evaluator backend/u);

    const official = runCli([
        'evaluate',
        '--hypotheses', 'unused/hypotheses.jsonl',
        '--backend', 'official',
    ]);
    assert.equal(official.status, 1);
    assert.match(official.stderr, /backend must be sprout/u);
});

void test('CLI source integrity preflight runs before managed Docker or credential setup', () => {
    const output = `cli-preflight-${randomUUID()}`;
    const directory = path.join(ARTIFACTS_ROOT, output);
    const commandDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-cli-'));
    const marker = path.join(commandDirectory, 'docker-invoked');
    const docker = path.join(commandDirectory, 'docker');
    fs.mkdirSync(directory, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(directory, 'hypotheses.jsonl'), '{"question_id":"x","hypothesis":"y"}\n');
    fs.writeFileSync(
        docker,
        '#!/bin/sh\nprintf invoked > "$DOCKER_MARKER"\nexit 1\n',
        {mode: 0o700},
    );
    try {
        const result = runCli([
            'evaluate',
            '--hypotheses', `${output}/hypotheses.jsonl`,
        ], {
            ...process.env,
            PATH: `${commandDirectory}:${process.env.PATH ?? ''}`,
            DOCKER_MARKER: marker,
        });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /manifest\.json/u);
        assert.equal(fs.existsSync(marker), false);
    } finally {
        fs.rmSync(directory, {recursive: true, force: true});
        fs.rmSync(commandDirectory, {recursive: true, force: true});
    }
});

void test('campaign child rejects a changed benchmark config snapshot before Docker', () => {
    const commandDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'longmemeval-cli-'));
    const marker = path.join(commandDirectory, 'docker-invoked');
    const docker = path.join(commandDirectory, 'docker');
    fs.writeFileSync(
        docker,
        '#!/bin/sh\nprintf invoked > "$DOCKER_MARKER"\nexit 1\n',
        {mode: 0o700},
    );
    try {
        const result = runCli([
            'run',
            '--expected-config-fingerprint', 'f'.repeat(64),
        ], {
            ...process.env,
            PATH: `${commandDirectory}:${process.env.PATH ?? ''}`,
            DOCKER_MARKER: marker,
        });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /benchmark config changed after planning/u);
        assert.equal(fs.existsSync(marker), false);
    } finally {
        fs.rmSync(commandDirectory, {recursive: true, force: true});
    }
});

function runCli(args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
    return spawnSync(process.execPath, [path.join(BENCHMARK_ROOT, 'dist', 'src', 'cli.js'), ...args], {
        cwd: BENCHMARK_ROOT,
        env,
        encoding: 'utf8',
    });
}
