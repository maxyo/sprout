import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import test from 'node:test';
import {
    createRetryableCleanup,
    ProcessTerminationError,
    type SignalProcess,
    withProcessTermination,
} from '../src/termination';

class FakeSignalProcess extends EventEmitter implements SignalProcess {
    readonly pid = 42;
    exitCode: string | number | null | undefined;
    readonly kills: Array<Readonly<{pid: number; signal: string}>> = [];

    kill(pid: number, signal: string): boolean {
        this.kills.push({pid, signal});
        return true;
    }
}

void test('normal completion removes termination listeners without signalling the process', async () => {
    const target = new FakeSignalProcess();
    const result = await withProcessTermination(async (signal) => {
        assert.equal(signal.aborted, false);
        return 7;
    }, target);

    assert.equal(result, 7);
    assert.equal(target.listenerCount('SIGINT'), 0);
    assert.equal(target.listenerCount('SIGTERM'), 0);
    assert.deepEqual(target.kills, []);
});

void test('the first signal aborts work and is re-raised only after cleanup settles', async () => {
    const target = new FakeSignalProcess();
    let releaseCleanup = (): void => {};
    let observedAborted = false;
    const cleanupGate = new Promise<void>((resolve) => {
        releaseCleanup = resolve;
    });
    const running = withProcessTermination(async (signal) => {
        signal.addEventListener('abort', () => {
            observedAborted = true;
        }, {once: true});
        await cleanupGate;
        signal.throwIfAborted();
    }, target);
    await nextTurn();

    target.emit('SIGTERM');
    assert.equal(observedAborted, true);
    assert.deepEqual(target.kills, []);
    releaseCleanup();
    await assert.rejects(running, ProcessTerminationError);
    await nextTurn();

    assert.deepEqual(target.kills, [{pid: 42, signal: 'SIGTERM'}]);
    assert.equal(target.listenerCount('SIGINT'), 0);
    assert.equal(target.listenerCount('SIGTERM'), 0);
});

void test('a second signal forces immediate process termination', async () => {
    const target = new FakeSignalProcess();
    let releaseCleanup = (): void => {};
    const cleanupGate = new Promise<void>((resolve) => {
        releaseCleanup = resolve;
    });
    const running = withProcessTermination(async (signal) => {
        await cleanupGate;
        signal.throwIfAborted();
    }, target);
    await nextTurn();

    target.emit('SIGTERM');
    target.emit('SIGINT');
    assert.deepEqual(target.kills, [{pid: 42, signal: 'SIGINT'}]);
    releaseCleanup();
    await assert.rejects(running, ProcessTerminationError);
});

void test('managed cleanup deduplicates an in-flight stop and retries a rejected stop', async () => {
    let attempts = 0;
    let releaseFirst = (): void => {};
    const firstAttempt = new Promise<void>((_resolve, reject) => {
        releaseFirst = () => reject(new Error('transient stop failure'));
    });
    const cleanup = createRetryableCleanup(async () => {
        attempts += 1;
        if (attempts === 1) await firstAttempt;
    });

    const first = cleanup();
    const concurrent = cleanup();
    assert.equal(first, concurrent);
    assert.equal(attempts, 1);
    releaseFirst();
    await assert.rejects(first, /transient stop failure/u);

    await cleanup();
    await cleanup();
    assert.equal(attempts, 2);
});

function nextTurn(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}
