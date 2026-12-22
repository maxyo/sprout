import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AppConfig} from '../../../src/platform/config/app.config';
import {SchedulerRegistryService} from '../../../src/platform/scheduler/scheduler-registry.service';
import {ScheduledWorkflowRunner} from '../../../src/features/schedules/scheduled-workflow.runner';
import type {ScheduledWorkflowService} from '../../../src/features/schedules/scheduled-workflow.service';

void test('ScheduledWorkflowRunner waits for application-bootstrap initialization before its first tick', async () => {
    const events: string[] = [];
    let finishInitialization: (() => void) | undefined;
    const initializationGate = new Promise<void>((resolve) => {
        finishInitialization = resolve;
    });
    let finishTick: (() => void) | undefined;
    const tickGate = new Promise<void>((resolve) => {
        finishTick = resolve;
    });
    const schedules = {
        initializeRuntime: async (): Promise<void> => {
            events.push('initialization-started');
            await initializationGate;
            events.push('initialization-finished');
        },
        runDue: async (): Promise<{checked: number; started: number; skipped: number; failed: number}> => {
            events.push('tick');
            await tickGate;
            events.push('tick-finished');
            return {checked: 0, started: 0, skipped: 0, failed: 0};
        },
    };
    const registry = new SchedulerRegistryService();
    const runner = new ScheduledWorkflowRunner(
        {schedulePollIntervalMs: 60_000} as AppConfig,
        registry,
        schedules as unknown as ScheduledWorkflowService,
    );

    const bootstrap = runner.onApplicationBootstrap();
    await Promise.resolve();
    assert.deepEqual(events, ['initialization-started']);

    assert.ok(finishInitialization);
    finishInitialization();
    await bootstrap;

    assert.deepEqual(events, ['initialization-started', 'initialization-finished', 'tick']);
    assert.equal(registry.doesExist('interval', 'scheduled-workflow-runner'), true);

    assert.ok(finishTick);
    finishTick();
    await Promise.resolve();
    assert.deepEqual(events, ['initialization-started', 'initialization-finished', 'tick', 'tick-finished']);
    runner.onModuleDestroy();
});

void test('ScheduledWorkflowRunner initializes event schedules when polling is disabled', async () => {
    const events: string[] = [];
    const schedules = {
        initializeRuntime: async (): Promise<void> => {
            events.push('initialized');
        },
        runDue: async (): Promise<{checked: number; started: number; skipped: number; failed: number}> => {
            events.push('tick');
            return {checked: 0, started: 0, skipped: 0, failed: 0};
        },
    };
    const registry = new SchedulerRegistryService();
    const runner = new ScheduledWorkflowRunner(
        {schedulePollIntervalMs: 0} as AppConfig,
        registry,
        schedules as unknown as ScheduledWorkflowService,
    );

    await runner.onApplicationBootstrap();

    assert.deepEqual(events, ['initialized']);
    assert.equal(registry.doesExist('interval', 'scheduled-workflow-runner'), false);
});

void test('ScheduledWorkflowRunner records a heartbeat when a tick has a business error', async () => {
    const registry = new SchedulerRegistryService();
    const runner = new ScheduledWorkflowRunner(
        {schedulePollIntervalMs: 60_000} as AppConfig,
        registry,
        {
            initializeRuntime: async (): Promise<void> => {},
            runDue: async (): Promise<{checked: number; started: number; skipped: number; failed: number}> => {
                throw new Error('database temporarily unavailable');
            },
        } as unknown as ScheduledWorkflowService,
    );
    const now = new Date('2026-07-31T10:00:00.000Z');

    await runner.tick(now);

    const heartbeat = registry.getHeartbeat('scheduled-workflow-runner');
    assert.equal(heartbeat?.lastTickAt.toISOString(), now.toISOString());
    assert.equal(heartbeat?.lastSuccessAt, null);
});
