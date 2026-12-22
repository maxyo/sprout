import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {WorkflowStepStateEntity} from '../../../src/features/workflows/entities/workflow-step-state.entity';
import {WorkflowStepStateService} from '../../../src/features/workflows/runtime/workflow-step-state.service';

void test('long waiting steps cannot hide later completed steps or shorten elapsed time', async (t) => {
    const db = new DataSource({type: 'better-sqlite3', database: ':memory:', entities: [WorkflowStepStateEntity], synchronize: true});
    await db.initialize();
    t.after(() => db.destroy());
    const repo = db.getRepository(WorkflowStepStateEntity);
    const start = new Date('2026-09-11T10:00:00Z');
    const waits = Array.from({length: 2_100}, (_, index) => ({
        workflowRunId: 'run', workflowName: 'jira-plan-task', stepId: 'clarification', stepType: 'questionSet',
        attempt: index + 1, status: 'waiting' as const, executionEpoch: 1, leaseToken: 'lease',
        idempotencyKey: `wait-${index}`, metadataJson: '{}', durationMs: 1_000,
        startedAt: new Date(start.getTime() + index * 1_000), finishedAt: new Date(start.getTime() + (index + 1) * 1_000),
    }));
    for (let index = 0; index < waits.length; index += 300) await repo.insert(waits.slice(index, index + 300));
    await repo.insert({workflowRunId: 'run', workflowName: 'jira-plan-task', stepId: 'observe', stepType: 'tool', attempt: 1,
        status: 'completed', executionEpoch: 1, leaseToken: 'lease', idempotencyKey: 'observe', metadataJson: '{}',
        outputJson: '{"result":true}', durationMs: 1_000, startedAt: start, finishedAt: new Date(start.getTime() + 1_000)});
    const service = new WorkflowStepStateService(repo);
    const scopes = await service.listExecutionsForRunScopes('run', {
        maxRows: 2_000, elapsedAt: new Date(start.getTime() + 3_000_000),
    });
    assert.equal(scopes[0]?.steps.find(step => step.stepId === 'observe')?.status, 'completed');
    assert.equal(scopes[0]?.steps.find(step => step.stepId === 'clarification')?.durationMs, 3_000_000);
    assert.equal(scopes[0]?.steps.find(step => step.stepId === 'clarification')?.attempt, 1);
    const page = await service.listExecutionPageForRunScopes('run', {maxRows: 1});
    assert.equal(page.truncated, true);
    assert.equal(page.scopes[0]?.steps.length, 1);
    const payload = await service.getPayloadForStep('run', 'jira-plan-task', 'observe', 'output');
    assert.deepEqual(payload?.value, {result: true});
    assert.equal(await service.getPayloadForStep('run', 'wrong-scope', 'observe', 'output'), null);
});
