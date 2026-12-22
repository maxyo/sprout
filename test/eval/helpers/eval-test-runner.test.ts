import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

const marker = 'sprout-runner';
const containerPrefix = `sprout-eval-${marker}-`;

void test('eval-test-runner removes only owned containers and permission-restricted sessions on SIGINT', async () => {
    const testRoot = mkdtempSync(path.join(tmpdir(), 'sprout-eval-runner-test-'));
    const unrelatedRoot = path.join(testRoot, 'unrelated');
    mkdirSync(unrelatedRoot);
    writeFileSync(path.join(unrelatedRoot, 'keep-me'), 'keep', 'utf8');
    const readyFile = path.join(testRoot, 'child-ready');
    const modeFile = path.join(testRoot, 'sessions-root-mode');
    const basenameFile = path.join(testRoot, 'sessions-root-basename');

    const dockerLog = path.join(testRoot, 'docker.log');
    const dockerScript = path.join(testRoot, 'docker');
    writeFileSync(
        dockerScript,
        [
            '#!/usr/bin/env node',
            'const fs = require("node:fs");',
            'const path = require("node:path");',
            'const args = process.argv.slice(2);',
            'const markerPrefix = process.env.EVAL_TEST_PREFIX;',
            'const log = process.env.EVAL_TEST_RUNNER_DOCKER_LOG;',
            'if (log) fs.appendFileSync(log, `${args.join(" ")}\n`);',
            'if (args[0] === "ps") {',
            '    console.log(`${markerPrefix}deadbeef`);',
            '    console.log("sprout-eval-unrelated");',
            '    process.exit(0);',
            '}',
            'if (args[0] === "exec" || args[0] === "run") {',
            '    const root = process.env.EVAL_SESSIONS_ROOT;',
            '    const locked = path.join(root, "locked");',
            '    if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);',
            '    if (fs.existsSync(root)) fs.chmodSync(root, 0o700);',
            '}',
            'process.exit(0);',
        ].join('\n'),
        'utf8',
    );
    chmodSync(dockerScript, 0o755);

    const exitCode = await new Promise<number | null>((resolve) => {
        const proc = spawn(process.execPath, ['scripts/eval-test-runner.mjs'], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                EVAL_RUNNER_MARKER_OVERRIDE: marker,
                EVAL_RUNNER_CHILD_ARGS: JSON.stringify([
                    '-e',
                    [
                        'const fs=require("node:fs");',
                        'const path=require("node:path");',
                        'const root=process.env.EVAL_SESSIONS_ROOT;',
                        'const locked=path.join(root,"locked");',
                        'fs.writeFileSync(process.env.EVAL_TEST_MODE_FILE,(fs.statSync(root).mode&0o777).toString(8));',
                        'fs.writeFileSync(process.env.EVAL_TEST_BASENAME_FILE,path.basename(root));',
                        'fs.mkdirSync(locked);',
                        'fs.writeFileSync(path.join(locked,"artifact"),"secret");',
                        'fs.chmodSync(locked,0);',
                        'fs.writeFileSync(process.env.EVAL_TEST_READY_FILE,"ready");',
                        'process.once("SIGINT",()=>{fs.appendFileSync(process.env.EVAL_TEST_RUNNER_DOCKER_LOG,"child-signal\\n");process.exit(0)});',
                        'setTimeout(()=>{},100000);',
                    ].join(''),
                ]),
                EVAL_TEST_READY_FILE: readyFile,
                EVAL_TEST_MODE_FILE: modeFile,
                EVAL_TEST_BASENAME_FILE: basenameFile,
                EVAL_TEST_PREFIX: containerPrefix,
                EVAL_TEST_RUNNER_DOCKER_LOG: dockerLog,
                PATH: `${path.dirname(dockerScript)}:${process.env.PATH}`,
                TMPDIR: testRoot,
            },
            stdio: ['ignore', 'ignore', 'ignore'],
        });

        const waitForReady = setInterval(() => {
            if (!existsSync(readyFile)) return;
            clearInterval(waitForReady);
            proc.kill('SIGINT');
        }, 10);

        proc.once('exit', (code) => {
            clearInterval(waitForReady);
            resolve(code);
        });
    });

    const logs = existsSync(dockerLog) ? readFileSync(dockerLog, 'utf8').trim().split(/\n/u) : [];
    assert.equal(logs.some((line) => line.startsWith('ps -a --filter')), true);
    assert.ok(logs.indexOf('child-signal') < logs.findIndex((line) => line.startsWith('ps -a --filter')));
    assert.equal(logs.some((line) => line.includes('rm -f sprout-eval-unrelated')), false);
    assert.equal(logs.some((line) => line.includes(`rm -f ${containerPrefix}deadbeef`)), true);
    assert.equal(logs.some((line) => line.startsWith('run --rm --entrypoint chmod')), true);
    assert.equal(exitCode, 130);
    assert.equal(readFileSync(modeFile, 'utf8'), '711');
    assert.match(readFileSync(basenameFile, 'utf8'), /^sprout-es-sprout-runner-[A-Za-z0-9]{6}$/u);
    assert.deepEqual(
        readdirSync(testRoot).filter((name) => name.startsWith(`sprout-es-${marker}-`)),
        [],
    );
    assert.equal(existsSync(unrelatedRoot), true);
    assert.equal(existsSync(path.join(unrelatedRoot, 'keep-me')), true);

    rmSync(testRoot, {recursive: true, force: true});
});

void test('eval-test-runner force-removes an owned app container after a failing child exits', async () => {
    const normalExitMarker = 'sprout-normal-exit';
    const testRoot = mkdtempSync(path.join(tmpdir(), 'sprout-eval-normal-exit-test-'));
    const dockerLog = path.join(testRoot, 'docker.log');
    const dockerScript = path.join(testRoot, 'docker');
    writeFileSync(
        dockerScript,
        [
            '#!/usr/bin/env node',
            'const fs = require("node:fs");',
            'const args = process.argv.slice(2);',
            'fs.appendFileSync(process.env.EVAL_TEST_RUNNER_DOCKER_LOG, `${args.join(" ")}\n`);',
            'if (args[0] === "ps") console.log(`sprout-eval-${process.env.EVAL_RUN_MARKER}-deadbeef`);',
            'process.exit(0);',
        ].join('\n'),
        'utf8',
    );
    chmodSync(dockerScript, 0o755);

    const exitCode = await new Promise<number | null>((resolve) => {
        const proc = spawn(process.execPath, ['scripts/eval-test-runner.mjs'], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                EVAL_RUNNER_MARKER_OVERRIDE: normalExitMarker,
                EVAL_RUNNER_CHILD_ARGS: JSON.stringify(['-e', 'process.exit(7)']),
                EVAL_TEST_RUNNER_DOCKER_LOG: dockerLog,
                PATH: `${path.dirname(dockerScript)}:${process.env.PATH}`,
                TMPDIR: testRoot,
            },
            stdio: ['ignore', 'ignore', 'ignore'],
        });
        proc.once('exit', resolve);
    });

    const logs = readFileSync(dockerLog, 'utf8').trim().split(/\n/u);
    assert.equal(
        logs.some((line) =>
            line === `rm -f sprout-eval-${normalExitMarker}-deadbeef`
        ),
        true,
    );
    assert.equal(exitCode, 7);
    assert.deepEqual(
        readdirSync(testRoot).filter((name) => name.startsWith(`sprout-es-${normalExitMarker}-`)),
        [],
    );

    rmSync(testRoot, {recursive: true, force: true});
});

void test('parallel eval-test-runner rejects the same normalized lane marker across processes', {
    timeout: 15_000,
}, async () => {
    const normalizedMarker = `sprout-lock-${randomUUID().slice(0, 8)}`;
    const testRoot = mkdtempSync(path.join(tmpdir(), 'sprout-eval-lane-lock-test-'));
    const readyFile = path.join(testRoot, 'child-ready');
    const dockerScript = createNoopDocker(testRoot);
    const lockPath = evalLaneLockPath(normalizedMarker);
    const owner = spawn(process.execPath, ['scripts/eval-test-runner.mjs'], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            EVAL_ALLOW_PARALLEL: 'true',
            EVAL_RUNNER_MARKER_OVERRIDE: normalizedMarker.toUpperCase(),
            EVAL_RUNNER_CHILD_ARGS: holdingChildArgs(),
            EVAL_TEST_READY_FILE: readyFile,
            PATH: `${path.dirname(dockerScript)}:${process.env.PATH}`,
            TMPDIR: testRoot,
        },
        stdio: ['ignore', 'ignore', 'ignore'],
    });
    const ownerExit = childExit(owner);

    try {
        await waitForFile(readyFile);
        assert.equal(existsSync(lockPath), true);

        const contender = spawn(process.execPath, ['scripts/eval-test-runner.mjs'], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                EVAL_ALLOW_PARALLEL: 'true',
                EVAL_RUNNER_MARKER_OVERRIDE: normalizedMarker,
                EVAL_RUNNER_CHILD_ARGS: JSON.stringify(['-e', 'process.exit(0)']),
                PATH: `${path.dirname(dockerScript)}:${process.env.PATH}`,
                TMPDIR: testRoot,
            },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let contenderStderr = '';
        contender.stderr.setEncoding('utf8');
        contender.stderr.on('data', (chunk: string) => {
            contenderStderr += chunk;
        });
        const contenderCode = await childExit(contender);

        assert.notEqual(contenderCode, 0);
        assert.match(contenderStderr, /lane marker .* is already active for its artifact root/u);

        owner.kill('SIGINT');
        assert.equal(await ownerExit, 130);
        assert.equal(existsSync(lockPath), false);
    } finally {
        if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
        await ownerExit;
        rmSync(lockPath, {force: true});
        rmSync(testRoot, {recursive: true, force: true});
    }
});

void test('parallel eval-test-runner cleanup preserves a replacement lane lock', {
    timeout: 15_000,
}, async () => {
    const normalizedMarker = `sprout-owner-${randomUUID().slice(0, 8)}`;
    const testRoot = mkdtempSync(path.join(tmpdir(), 'sprout-eval-lock-owner-test-'));
    const readyFile = path.join(testRoot, 'child-ready');
    const dockerScript = createNoopDocker(testRoot);
    const lockPath = evalLaneLockPath(normalizedMarker);
    const owner = spawn(process.execPath, ['scripts/eval-test-runner.mjs'], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            EVAL_ALLOW_PARALLEL: 'true',
            EVAL_RUNNER_MARKER_OVERRIDE: normalizedMarker,
            EVAL_RUNNER_CHILD_ARGS: holdingChildArgs(),
            EVAL_TEST_READY_FILE: readyFile,
            PATH: `${path.dirname(dockerScript)}:${process.env.PATH}`,
            TMPDIR: testRoot,
        },
        stdio: ['ignore', 'ignore', 'ignore'],
    });
    const ownerExit = childExit(owner);

    try {
        await waitForFile(readyFile);
        unlinkSync(lockPath);
        const replacement = {
            schemaVersion: 1,
            pid: process.pid,
            token: 'replacement-owner',
            artifactRoot: path.resolve('test', 'eval', '.artifacts', normalizedMarker),
        };
        writeFileSync(lockPath, `${JSON.stringify(replacement)}\n`, {encoding: 'utf8', mode: 0o600});

        owner.kill('SIGINT');
        assert.equal(await ownerExit, 130);
        assert.deepEqual(JSON.parse(readFileSync(lockPath, 'utf8')), replacement);
    } finally {
        if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
        await ownerExit;
        rmSync(lockPath, {force: true});
        rmSync(testRoot, {recursive: true, force: true});
    }
});

function createNoopDocker(testRoot: string): string {
    const dockerScript = path.join(testRoot, 'docker');
    writeFileSync(dockerScript, '#!/usr/bin/env node\nprocess.exit(0);\n', 'utf8');
    chmodSync(dockerScript, 0o755);
    return dockerScript;
}

function holdingChildArgs(): string {
    return JSON.stringify([
        '-e',
        [
            'const fs=require("node:fs");',
            'process.once("SIGINT",()=>process.exit(0));',
            'fs.writeFileSync(process.env.EVAL_TEST_READY_FILE,"ready");',
            'setTimeout(()=>{},100000);',
        ].join(''),
    ]);
}

function evalLaneLockPath(marker: string): string {
    return path.resolve('test', 'eval', '.artifacts', '.lane-locks', `${marker}.lock`);
}

async function waitForFile(filePath: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!existsSync(filePath)) {
        if (Date.now() >= deadline) throw new Error(`timed out waiting for ${filePath}`);
        await delay(10);
    }
}

function childExit(child: ReturnType<typeof spawn>): Promise<number | null> {
    return new Promise((resolve) => child.once('exit', resolve));
}
