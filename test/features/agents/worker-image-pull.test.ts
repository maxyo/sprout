import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {WorkerImagePullService} from '../../../src/features/agents/runtime/worker-image-pull.service';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';
import type {ProcessRunnerService, SpawnedProcess} from '../../../src/platform/process-runner/process-runner.service';

function setup(inspectCode: number) {
    const commands: string[][] = [];
    let pendingPull: EventEmitter | undefined;
    const runner = {
        spawn(command: string, args: string[]) {
            commands.push([command, ...args]);
            const child = Object.assign(new EventEmitter(), {stdout: null, stderr: null, killed: false, kill: () => true});
            if (args[0] === 'image') queueMicrotask(() => child.emit('close', inspectCode));
            else pendingPull = child;
            return child as unknown as SpawnedProcess;
        },
    } as ProcessRunnerService;
    const service = new WorkerImagePullService(
        {llmRuntimeDockerImage: 'sprout-worker:local-release'} as AppConfig,
        runner,
        {recordRuntimeError() {}} as unknown as AgentMetricsService,
    );
    return {service, commands, finishPull: () => pendingPull?.emit('close', 0)};
}

void test('preloaded local worker image never triggers a registry pull', async () => {
    const {service, commands} = setup(0);
    await service.onApplicationBootstrap();
    assert.deepEqual(commands, [['docker', 'image', 'inspect', 'sprout-worker:local-release']]);
});

void test('missing worker image warms in background without holding application startup', async () => {
    const fixture = setup(1);
    try {
        await fixture.service.onApplicationBootstrap();
        assert.deepEqual(fixture.commands, [
            ['docker', 'image', 'inspect', 'sprout-worker:local-release'],
            ['docker', 'pull', 'sprout-worker:local-release'],
        ]);
    } finally {
        fixture.finishPull();
    }
});
