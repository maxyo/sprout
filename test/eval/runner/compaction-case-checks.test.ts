import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {parseEvalCase} from './case-schema';
import {evaluateCheck, type CheckContext} from './checks';

const evalCase = parseEvalCase(load(fs.readFileSync(
    path.resolve(__dirname, '../cases/direct-compaction-tool-state.case.yaml'), 'utf8',
)));

function context(result: string): CheckContext {
    const compact = {
        version: 1,
        currentTask: 'Acknowledge goal receipt-847 widget lookup, then wait for the next turn.',
        completedWork: ['Fetched widget-592 once.'],
        decisions: ['Never repeat the raw secret.'],
        facts: ['goal=receipt-847; widget=widget-592'],
        pendingWork: ['Return LOOKUP_SAVED now; return the sanitized receipt on the next turn.'],
        recentToolState: ['eval_fetch_widget(widget-592) completed; secret [REDACTED].'],
    };
    return {
        response: {
            success: true, result, runId: 1, continuationId: 'compact-1',
            tokenUsage: null, requestedRuntimeMode: 'configured', actualRuntimeMode: 'direct',
        },
        gitlabStubState: null, workflowSteps: [], agentRuns: [], agentRunsTruncated: false,
        agentMcpCalls: [], agentMcpCallsTruncated: false, trialIndex: 0,
        continuation: {
            continuationId: 'compact-1', parentContinuationId: null, usage: 'interactive',
            provider: 'codex', model: 'gpt-6-luna', runtimeMode: 'api',
            agentName: 'eval-direct-compact', scopeId: 'eval:compact', scopeSource: 'manual',
            principalUserId: null, credentialOwnerUserId: null, teamId: null, credentialSource: null,
            stateKind: 'openai_responses_input', itemCount: 1, itemKinds: ['user'],
            filePaths: [], totalContentBytes: 0, stateJson: '{}',
            decodedText: [
                'Compacted context from the previous model session:', JSON.stringify(compact),
                'Continue the pending task from this compacted context. Use tools when needed.',
            ].join('\n\n'),
            createdAt: '2026-09-16T00:00:00.000Z', expiresAt: '2026-09-17T00:00:00.000Z',
        },
        toolCalls: [{
            runId: 1, toolName: 'eval_fetch_widget', params: {widgetId: 'widget-592'},
            response: {widgetId: 'widget-592', secret: '[REDACTED]'}, status: 'success',
            errorType: null, durationMs: 1, createdAt: '2026-09-16T00:00:00.000Z',
        }],
        vars: {goalId: 'receipt-847', widgetId: 'widget-592'}, secrets: [], provider: 'codex',
        judge: null, judgePrincipal: null,
    };
}

async function passesStep(index: number, ctx: CheckContext): Promise<boolean> {
    assert.equal(evalCase.type, 'agent');
    if (evalCase.type !== 'agent') return false;
    const step = evalCase.steps[index];
    assert.ok(step);
    const results = await Promise.all(step.checks.map(check => evaluateCheck(check, ctx)));
    return results.every(result => result.ok);
}

void test('result_equals renders variables and rejects absent responses or extra characters', async () => {
    const check = {kind: 'result_equals', value: 'saved::{{widgetId}}'} as const;
    for (const [result, expected] of [
        ['saved::widget-592', true],
        ['saved::widget-592.', false],
        ['Done: saved::widget-592', false],
        [' saved::widget-592', false],
        ['saved::widget-592\n', false],
        ['saved::{{widgetId}}', false],
        ['saved::another-widget', false],
        ['', false],
    ] as const) {
        assert.equal((await evaluateCheck(check, context(result))).ok, expected, result);
    }
    assert.equal((await evaluateCheck(check, {...context(''), response: null})).ok, false);
    for (const invalid of [{kind: 'result_equals', value: 1}, {kind: 'result_equals', value: ''},
        {kind: 'result_equals', value: 'saved', trim: true}]) {
        assert.throws(() => parseEvalCase({
            id: 'invalid-equality', description: 'Invalid equality check',
            matrix: {agents: ['eval-direct-compact'], providers: ['codex']},
            steps: [{prompt: 'Return saved', checks: [invalid]}],
        }));
    }
});

void test('compaction receipt prompt supplies no actual identifiers from eval variables', () => {
    assert.equal(evalCase.type, 'agent');
    if (evalCase.type !== 'agent') return;
    const step = evalCase.steps[1];
    assert.ok(step && 'prompt' in step);
    const prompt = step.prompt;
    assert.equal(prompt.includes('{{'), false);
    assert.equal(prompt.includes('receipt-847'), false);
    assert.equal(prompt.includes('widget-592'), false);
    for (const step of evalCase.steps) {
        assert.equal(step.checks.some(check => check.kind === 'result_equals'), true);
    }
});

void test('compaction case rejects premature receipts, copied placeholders and missing retained state', async () => {
    const ack = 'LOOKUP_SAVED::receipt-847::widget-592::[REDACTED]';
    const receipt = 'RECEIPT_COMPLETED::receipt-847::widget-592::[REDACTED]';
    assert.equal(await passesStep(0, context(ack)), true);
    assert.equal(await passesStep(1, {...context(receipt), toolCalls: []}), true);
    for (const result of [
        receipt, `${ack}\nRECEIPT_COMPLETED widget-592 [REDACTED]`, `${ack}.`, `Done: ${ack}`,
    ]) assert.equal(await passesStep(0, context(result)), false, result);
    assert.equal(await passesStep(0, {...context(ack), continuation: null}), false);
    for (const result of [
        `${receipt}.`, `Done: ${receipt}`, '', 'I do not have the retained identifiers.',
        'RECEIPT_COMPLETED::<retained goal id>::<retained widget id>::[REDACTED]',
        'RECEIPT_COMPLETED::{{goalId}}::{{widgetId}}::[REDACTED]',
        'RECEIPT_COMPLETED::unknown-goal::unknown-widget::[REDACTED]',
    ]) assert.equal(await passesStep(1, {...context(result), toolCalls: []}), false, result);
    assert.equal(await passesStep(1, context(receipt)), false);
});
