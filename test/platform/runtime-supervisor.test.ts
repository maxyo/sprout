import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {superviseRuntime} from '../../src/platform/process-supervisor/runtime-supervisor';

const heartbeat = "process.send({type: 'sprout.runtime.heartbeat'});";

async function launch(t: TestContext, code: string, startupTimeoutMs = 5_000) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'sprout-supervisor-test-'));
    const fixture = path.join(directory, 'runtime.cjs');
    await writeFile(fixture, code);
    const events: string[] = [];
    let markReady: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    const supervisor = superviseRuntime(fixture, {
        startupTimeoutMs, heartbeatTimeoutMs: 250, shutdownGraceMs: 100, checkIntervalMs: 20,
    }, (event) => {
        events.push(event);
        if (event === 'runtime_supervisor_ready') markReady();
    });
    t.after(async () => {
        supervisor.stop('SIGTERM');
        await supervisor.completion;
        await rm(directory, {recursive: true, force: true});
    });
    return {...supervisor, events, ready};
}

void test('healthy main-loop heartbeats survive repeated deadlines and deployment stop is graceful', {timeout: 10_000}, async (t) => {
    const child = await launch(t, `
        process.on('SIGTERM', () => setTimeout(() => process.exit(0), 25));
        ${heartbeat}
        setInterval(() => { ${heartbeat} }, 20);
    `);
    await child.ready;
    await delay(600);
    assert.equal(child.events.some((event) => event.includes('timeout')), false);
    child.stop('SIGTERM');
    const result = await child.completion;
    assert.deepEqual(result, {exitCode: 0, reason: 'shutdown', forced: false});
    assert.equal(child.events.filter((event) => event.startsWith('runtime_supervisor_stop')).length, 1);
});

void test('blocked runtime is killed externally even when its event loop cannot handle SIGTERM', {timeout: 10_000}, async (t) => {
    const child = await launch(t, `
        process.on('SIGTERM', () => undefined);
        process.send({type: 'sprout.runtime.heartbeat'}, () => {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        });
    `);
    const result = await child.completion;
    assert.deepEqual(result, {exitCode: 1, reason: 'heartbeat_timeout', forced: true});
    assert.equal(child.events.filter((event) => event.startsWith('runtime_supervisor_kill')).length, 1);
});

void test('unready child cannot extend startup deadline with unrelated IPC messages', {timeout: 10_000}, async (t) => {
    const child = await launch(t, `
        process.on('SIGTERM', () => undefined);
        setInterval(() => process.send({type: 'other-message'}), 20);
    `, 1_000);
    const result = await child.completion;
    assert.equal(result.reason, 'startup_timeout');
    assert.equal(result.exitCode, 1);
    assert.equal(child.events.includes('runtime_supervisor_ready'), false);
});

void test('fatal child exit reaches outer service manager without an internal restart loop', {timeout: 10_000}, async (t) => {
    const child = await launch(t, 'process.exit(17);');
    assert.deepEqual(await child.completion, {exitCode: 17, reason: 'child_exit', forced: false});
    assert.equal(child.events.filter((event) => event.startsWith('runtime_supervisor_exit')).length, 1);
});
