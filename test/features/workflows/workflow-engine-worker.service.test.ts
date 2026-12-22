import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    WorkflowEngineWorkerService,
} from '../../../src/features/workflows/engine/runtime/workflow-engine-worker.service';
import type {
    WorkflowEngineExecutorService,
} from '../../../src/features/workflows/engine/runtime/workflow-engine-executor.service';

void test('workflow engine worker shutdown joins every active bounded poll', async () => {
    let releasePolls: () => void = () => assert.fail('Poll gate release is unavailable.');
    const pollGate = new Promise<void>((resolve) => {
        releasePolls = resolve;
    });
    let enteredPolls = 0;
    let resolveEntered: (() => void) | null = null;
    const allEntered = new Promise<void>((resolve) => {
        resolveEntered = resolve;
    });
    let stopCalls = 0;
    const executor = {
        async pollOnce() {
            enteredPolls += 1;
            if (enteredPolls === 4) resolveEntered?.();
            await pollGate;
            return {status: 'idle' as const};
        },
        stopActiveExecutions() {
            stopCalls += 1;
        },
    };
    const worker = new WorkflowEngineWorkerService(
        executor as unknown as WorkflowEngineExecutorService,
    );

    worker.onApplicationBootstrap();
    await allEntered;
    let shutdownFinished = false;
    const shutdown = worker.onApplicationShutdown().then(() => {
        shutdownFinished = true;
    });
    await Promise.resolve();

    assert.equal(stopCalls, 1);
    assert.equal(shutdownFinished, false);
    releasePolls();
    await shutdown;
    assert.equal(shutdownFinished, true);
    assert.equal(enteredPolls, 4);
});
