import assert from 'node:assert/strict';
import childProcess, {type ChildProcess, type ForkOptions} from 'node:child_process';
import {after, mock, test} from 'node:test';
import {compileWorkflowDsl} from '../../../src/features/workflows/engine/compiler';
import {
    WorkflowEngineExecutionError,
    WorkflowEngineExecutorService,
} from '../../../src/features/workflows/engine/runtime/workflow-engine-executor.service';
import {closeWorkflowScriptPool} from '../../../src/features/workflows/engine/workflow-script-runtime';
import {createWorkflowScriptTypeEnvironmentDescriptor} from '../../../src/features/workflows/engine/workflow-script-type-environment';

after(() => { closeWorkflowScriptPool(); });

type ExecutorSurface = {
    executeDefinition(definition: unknown, stateScope: string, scope: unknown, context: unknown): Promise<unknown>;
    loadCompletedSteps(): Promise<Map<string, unknown>>;
};

function returnsFixture(signal: AbortSignal, assertWallClock = () => undefined) {
    const graph = compileWorkflowDsl({
        dslVersion: 3,
        name: 'cancel-final-returns',
        inputSchema: 'sprout://contracts/cancel-final-input',
        outputSchema: 'sprout://contracts/cancel-final-output',
        steps: {seed: {value: true}},
        returns: '${inputs.value}',
    }, {
        resolveZodEnvironment: () => createWorkflowScriptTypeEnvironmentDescriptor({
            namedTypes: [], variables: [{name: 'inputs', type: '{value: number}'}],
        }),
    });
    const executor = Object.create(WorkflowEngineExecutorService.prototype) as ExecutorSurface;
    executor.loadCompletedSteps = async () => new Map([['seed', {
        output: true, sessionRef: null, selectedTargetStepId: null,
    }]]);
    const definition = {name: graph.name, graphDigest: graph.graphDigest, graph};
    return () => executor.executeDefinition(definition, graph.name, {inputs: {value: 42}}, {
        acquired: {run: {id: 'cancel-final-run'}},
        signal,
        budget: {assertWallClock, remainingWallClockMs: () => 30_000},
    });
}

void test('workflow final returns respect cancellation before evaluating JavaScript', async () => {
    const controller = new AbortController();
    const reason = new Error('workflow cancelled before final returns');
    controller.abort(reason);
    await assert.rejects(returnsFixture(controller.signal)(), (error: unknown) => error === reason);
});

void test('workflow final returns respect the remaining workflow budget after the last step', async () => {
    const error = new WorkflowEngineExecutionError('wall-clock exhausted', 'workflow.wall_clock_exhausted', 'timeout');
    await assert.rejects(returnsFixture(new AbortController().signal, () => { throw error; })(),
        (received: unknown) => received === error);
});

void test('workflow cancellation kills a final-returns worker even when the guest cannot interrupt', {
    skip: process.platform === 'win32',
}, async () => {
    closeWorkflowScriptPool();
    const originalFork = childProcess.fork;
    const children: ChildProcess[] = [];
    const exits: Promise<NodeJS.Signals | null>[] = [];
    let notifyFork: (() => void) | undefined;
    const forked = new Promise<void>((resolve) => { notifyFork = resolve; });
    const interception = mock.method(childProcess, 'fork', (path: string, args: string[], options: ForkOptions) => {
        const child = originalFork(path, args, options);
        children.push(child);
        exits.push(new Promise((resolve) => { child.once('exit', (_code, signal) => { resolve(signal); }); }));
        child.kill('SIGSTOP');
        notifyFork?.();
        return child;
    });
    const controller = new AbortController();
    const reason = new Error('workflow cancelled during final returns');
    try {
        const execution = returnsFixture(controller.signal)();
        const checked = assert.rejects(execution, (error: unknown) => error === reason);
        await forked;
        const start = Date.now();
        controller.abort(reason);
        await checked;
        assert.equal(children.length, 1);
        for (const child of children) child.ref();
        assert.deepEqual(await Promise.all(exits), ['SIGKILL']);
        assert.ok(Date.now() - start < 1_000);
    } finally {
        interception.mock.restore();
        for (const child of children) child.kill('SIGKILL');
        closeWorkflowScriptPool();
    }
    assert.equal(await returnsFixture(new AbortController().signal)(), 42);
});
