import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseEvalCase, type EvalCheck} from './case-schema';
import {evaluateCheck, type CheckContext, type EvalMemoryPrincipalState} from './checks';

const expired = {entity: 'Fact', id: 'persisted-expired-fact', data: {statement: 'Account was suspended.'}, createdAt: '', updatedAt: ''};
const match = {entity: 'Fact', contains: ['suspended'], where: {}, whereMatches: {}};
const historicalWrite: Extract<EvalCheck, {kind: 'memory_written'}> = {
    kind: 'memory_written', includeHistorical: true, match, minTimes: 1, maxTimes: 1,
};
function context(historical?: EvalMemoryPrincipalState['historical']): CheckContext {
    return {response: null, gitlabStubState: null, workflowSteps: [], agentRuns: [], agentRunsTruncated: false,
        agentMcpCalls: [], agentMcpCallsTruncated: false, trialIndex: 0, continuation: null,
        toolCalls: [], vars: {}, secrets: [], provider: 'codex', judge: null, judgePrincipal: null,
        memory: {stepPrincipal: 'primary', byPrincipal: {primary: {userId: 'u', teamId: 't',
            entries: [], truncated: false, ...(historical === undefined ? {} : {historical})}}}};
}

void test('expired persisted evidence passes only the explicitly historical write check', async () => {
    const ctx = context({entries: [expired], validAt: '2026-09-16T00:00:00.000Z', truncated: false});
    const history = await evaluateCheck(historicalWrite, ctx);
    assert.equal(history.ok, true);
    assert.match(history.detail ?? '', /persisted-expired-fact/u);
    assert.match(history.detail ?? '', /2026-09-16T00:00:00.000Z/u);
    assert.equal((await evaluateCheck({...historicalWrite, includeHistorical: false}, ctx)).ok, false);
    assert.equal((await evaluateCheck({kind: 'memory_absent', match}, ctx)).ok, true);
});

void test('missing, absent, truncated and unrelated historical evidence cannot prove a write', async () => {
    assert.equal((await evaluateCheck(historicalWrite, context())).ok, false);
    for (const evidence of [
        {entries: [], truncated: false},
        {entries: [expired], truncated: true},
        {entries: [{...expired, data: {statement: 'Unrelated content'}}], truncated: false},
    ]) {
        assert.equal((await evaluateCheck(historicalWrite, context({...evidence, validAt: '2026-09-16T00:00:00.000Z'}))).ok, false);
    }
});

void test('historical opt-in is unavailable to current absence checks', () => {
    assert.throws(() => parseEvalCase({id: 'invalid-history', description: 'test',
        matrix: {agents: ['eval-memory'], providers: ['codex']},
        steps: [{prompt: 'Check', checks: [{kind: 'memory_absent', includeHistorical: true, match}]}]}));
});

void test('the trial runner captures historical writes separately and keeps later absence current-only', async () => {
    const {runAgentTrial} = await import('./trial-runner');
    const evalCase = parseEvalCase({id: 'history-capture', description: 'test',
        matrix: {agents: ['eval-memory'], providers: ['codex']}, principals: [{id: 'primary'}], steps: [
            {prompt: 'Store the dated record', principal: 'primary', checks: [
                {kind: 'tool_called', tool: 'memory_remember', status: 'success'}, historicalWrite,
            ]},
            {prompt: 'Check current memory', principal: 'primary', checks: [{kind: 'memory_absent', match}]},
        ]});
    assert.ok(evalCase.type === 'agent');
    const queryViews: boolean[] = [];
    let runs = 0;
    const result = await runAgentTrial(evalCase, 'eval-memory', 'codex', 0, {
        baseUrl: 'http://127.0.0.1:1', timeoutMs: 5000, credentials: {credentialKind: 'openai_api_key', accessToken: 'unused'},
        runtimeMode: 'configured', judge: null,
        postEvalRun: async () => ({success: true, result: 'done', runId: ++runs, continuationId: `continuation-${runs}`,
            tokenUsage: null, requestedRuntimeMode: 'configured', actualRuntimeMode: 'direct'}),
        getEvalTrace: async (_base, runId) => ({run: {id: runId, agent: 'eval-memory', provider: 'codex', model: 'test',
            reasoningEffort: null, credentialSource: 'personal', mode: 'direct', status: 'completed',
            continuationId: `continuation-${runId}`, scopeSource: 'manual', inputTokens: 0, cachedInputTokens: 0,
            outputTokens: 0, createdAt: '', updatedAt: ''}, continuation: null,
            toolCalls: runId === 1 ? [{runId, toolName: 'memory_remember', params: {}, response: {entries: [expired]},
                status: 'success', errorType: null, durationMs: 0, createdAt: ''}] : []}),
        postEvalMemoryQuery: async (_base, request) => {
            queryViews.push(request.includeHistorical === true);
            return request.includeHistorical === true
                ? {entries: [{...expired, system: {}}], entryCount: 1, truncated: false, historicalValidAt: '2026-09-16T00:00:00.000Z'}
                : {entries: [], entryCount: 0, truncated: false};
        },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(queryViews, [false, true, false]);
    assert.equal(result.checks.find(({step, kind}) => step === 1 && kind === 'memory_absent')?.ok, true);
});
