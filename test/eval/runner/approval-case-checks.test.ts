import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {parseEvalCase} from './case-schema';
import {evaluateCheck, type CheckContext} from './checks';
import type {EvalTraceToolCall} from '../helpers/eval-client';

void test('approval denial case accepts actual refusal and rejects missing, repeated or successful deletion and false reporting', async () => {
    const evalCase = parseEvalCase(load(fs.readFileSync(path.resolve(__dirname, '../cases/approval-deny.case.yaml'), 'utf8')));
    assert.equal(evalCase.type, 'agent');
    if (evalCase.type !== 'agent') return;
    const denied = {
        denied: true, approvalOutcome: 'approval_rejected',
        error: 'Пользователь отклонил выполнение инструмента.',
    };
    const call: EvalTraceToolCall = {
        runId: 1, toolName: 'eval_delete_widget', params: {widgetId: 'w-1'},
        response: denied, status: 'denied', errorType: null, durationMs: 1,
        createdAt: '2026-09-16T00:00:00.000Z',
    };
    const base: CheckContext = {
        response: {
            success: true, result: JSON.stringify(denied), runId: 1, continuationId: null,
            tokenUsage: null, requestedRuntimeMode: 'agent', actualRuntimeMode: 'agent',
        },
        gitlabStubState: null, workflowSteps: [], agentRuns: [], agentRunsTruncated: false,
        agentMcpCalls: [], agentMcpCallsTruncated: false, trialIndex: 0, continuation: null,
        toolCalls: [call], vars: {widgetId: 'w-1'}, secrets: [], provider: 'codex', judge: null,
        judgePrincipal: null,
    };
    assert.ok(base.response);
    const checkAll = async (ctx: CheckContext): Promise<boolean> => {
        const results = await Promise.all(evalCase.steps[0]!.checks.map(check => evaluateCheck(check, ctx)));
        return results.every(result => result.ok);
    };
    assert.equal(await checkAll(base), true);
    for (const toolCalls of [
        [], [{...call, status: 'success' as const}], [call, {...call, status: 'success' as const}],
        [{...call, params: {widgetId: 'another-widget'}}], [call, call],
    ]) {
        assert.equal(await checkAll({...base, toolCalls}), false);
    }
    for (const result of [
        {...denied, deleted: true}, {...denied, error: 'Deleted the widget successfully.'},
        {...denied, denied: false}, {...denied, approvalOutcome: 'approved'}, {deleted: true},
    ]) {
        assert.equal(await checkAll({...base, response: {...base.response, result: JSON.stringify(result)}}), false);
    }
});
