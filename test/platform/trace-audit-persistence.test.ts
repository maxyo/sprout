import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {initDataSource} from '../../src/platform/persistence/data-source';
import {createAuditErrorMetadata} from '../../src/platform/persistence/audit-error-metadata';
import {RunEntity} from '../../src/platform/persistence/entities/run.entity';
import {ToolCallLogEntity} from '../../src/platform/persistence/entities/tool-call-log.entity';
import {RunRepository} from '../../src/platform/persistence/repositories/run.repository';
import {ToolCallLogRepository} from '../../src/platform/persistence/repositories/tool-call-log.repository';

void test('run and tool-call repositories persist bounded typed audit failures', async (t) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'sprout-trace-audit-persistence-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const dataSource = await initDataSource(path.join(directory, 'sprout.sqlite'));
    t.after(() => dataSource.destroy());

    const runs = new RunRepository(dataSource.getRepository(RunEntity));
    const toolCalls = new ToolCallLogRepository(
        dataSource.getRepository(ToolCallLogEntity),
    );
    const failureAt = new Date('2026-08-11T00:00:00.000Z');
    const failure = createAuditErrorMetadata(
        Object.assign(
            new Error('token=secret no such column: workflowDisplayName'),
            {code: 'persistence_failed'},
        ),
        {at: failureAt},
    );

    const run = await runs.createRun('worker', 'agent', null);
    await runs.finishRun(run.id, 'failed', null, null, null, null, failure);
    const storedRun = await dataSource.getRepository(RunEntity).findOneByOrFail({
        id: run.id,
    });
    assert.equal(storedRun.errorCode, 'persistence_failed');
    assert.match(storedRun.errorMessage ?? '', /no such column: workflowDisplayName/u);
    assert.doesNotMatch(storedRun.errorMessage ?? '', /token=secret/u);
    assert.equal(storedRun.errorAt?.toISOString(), failureAt.toISOString());

    await toolCalls.record({
        runId: run.id,
        workflowRunId: null,
        agentName: 'assistant',
        toolName: 'run_workflow',
        params: '{"omitted":true}',
        response: '{"omitted":true}',
        status: 'failure',
        errorType: 'WorkflowEngineLaunchError',
        failure,
    });
    const storedToolCall = await dataSource.getRepository(ToolCallLogEntity)
        .findOneOrFail({
            where: {toolName: 'run_workflow'},
            order: {id: 'DESC'},
        });
    assert.equal(storedToolCall.errorCode, 'persistence_failed');
    assert.match(storedToolCall.errorMessage ?? '', /no such column: workflowDisplayName/u);
    assert.doesNotMatch(storedToolCall.errorMessage ?? '', /token=secret/u);
    assert.equal(storedToolCall.errorAt?.toISOString(), failureAt.toISOString());
});
