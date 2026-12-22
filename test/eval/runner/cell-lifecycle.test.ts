import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {createSerialEvalCellRunner, stopEvalFixtureOnAbort} from './cell-lifecycle';

void test('a real node:test timeout cannot let the next cell acquire before prior cleanup', () => {
    const script = `
        const assert = require('node:assert/strict');
        const {test, after} = require('node:test');
        const {setTimeout: delay} = require('node:timers/promises');
        const {createSerialEvalCellRunner, stopEvalFixtureOnAbort} = require(${JSON.stringify(require.resolve('./cell-lifecycle'))});
        const lifecycle = createSerialEvalCellRunner();
        const events = [];
        let active = null;
        let nextId = 0;
        after(async () => { await lifecycle.drain(); events.push('drained'); });
        after(() => { assert.equal(active, null); events.push('suite cleanup'); });
        function acquire() {
            if (active) return active;
            active = {id: ++nextId, closed: false};
            events.push('acquire ' + active.id);
            return active;
        }
        async function execute(t, slow) {
            t.signal.throwIfAborted();
            const fixture = acquire();
            const cancellation = stopEvalFixtureOnAbort(t.signal, async () => {
                fixture.closed = true;
                events.push('abort stop ' + fixture.id);
            });
            try {
                assert.equal(fixture.closed, false);
                if (slow) await delay(90);
                events.push('body settled ' + fixture.id);
            } finally {
                await cancellation.finish();
                await delay(20);
                fixture.closed = true;
                assert.equal(active, fixture);
                active = null;
                events.push('release ' + fixture.id);
            }
        }
        test('timed out owner', {timeout: 30}, t => lifecycle.run(() => execute(t, true)));
        test('next cell', {timeout: 2000}, t => {
            events.push('next callback');
            return lifecycle.run(() => execute(t, false));
        });
        after(() => process.stdout.write('LIFECYCLE_EVENTS=' + JSON.stringify(events) + '\\n'));
    `;
    const child = spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', script], {
        env: {...process.env, NODE_TEST_CONTEXT: undefined}, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(child.error, undefined, child.error?.message);
    assert.equal(child.status, 1, child.stdout + child.stderr);
    assert.match(child.stdout, /test timed out after 30ms/u);
    assert.match(child.stdout, /ok 2 - next cell/u);
    const eventsLine = child.stdout.split('\n').find((line) => line.startsWith('LIFECYCLE_EVENTS='));
    assert.ok(eventsLine, child.stdout);
    assert.deepEqual(JSON.parse(eventsLine.slice('LIFECYCLE_EVENTS='.length)), [
        'acquire 1', 'abort stop 1', 'next callback', 'body settled 1', 'release 1',
        'acquire 2', 'body settled 2', 'release 2', 'drained', 'suite cleanup',
    ]);
});

void test('a cancelled queued cell never acquires and does not poison the lifecycle queue', async () => {
    const lifecycle = createSerialEvalCellRunner();
    const controller = new AbortController();
    let unblock: () => void = () => { throw new Error('owner did not start'); };
    const pending = new Promise<void>((resolve) => { unblock = resolve; });
    const first = lifecycle.run(() => pending);
    let acquired = false;
    const cancelled = lifecycle.run(async () => {
        controller.signal.throwIfAborted();
        acquired = true;
    });
    controller.abort(new Error('queued timeout'));
    const rejection = assert.rejects(cancelled, /queued timeout/u);
    unblock();
    await Promise.all([first, rejection]);
    assert.equal(acquired, false);
    assert.equal(await lifecycle.run(async () => 'fresh cell'), 'fresh cell');
    await lifecycle.drain();
});

void test('abort cleanup is owned, awaited, and detached before another cell starts', async () => {
    const controller = new AbortController();
    let stops = 0;
    const resource = stopEvalFixtureOnAbort(controller.signal, async () => { stops += 1; });
    await resource.finish();
    controller.abort();
    await Promise.resolve();
    assert.equal(stops, 0);
    const alreadyAborted = stopEvalFixtureOnAbort(controller.signal, async () => {
        stops += 1;
        throw new Error('owned stop failed');
    });
    await assert.rejects(alreadyAborted.finish(), /owned stop failed/u);
    assert.equal(stops, 1);
});
