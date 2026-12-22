import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseEvalCase, type EvalCheck} from './case-schema';
import {evaluateCheck, type CheckContext, type EvalMemoryPrincipalState} from './checks';
import {captureMemoryFailureDiagnostics} from './memory-failure-diagnostics';
import {runAgentTrial} from './trial-runner';

const loser = {entity: 'Fact', id: 'persisted-ended-fact', data: {statement: 'Uses Valkey.'},
    system: {sourceKind: 'formation_auto', supersededBy: 'explicit-winner', validTo: '2026-09-18T00:00:00.000Z'},
    createdAt: '', updatedAt: ''};
const match = {entity: 'Fact', contains: ['Valkey'], where: {}, whereMatches: {}};
const endedWrite: Extract<EvalCheck, {kind: 'memory_written'}> = {
    kind: 'memory_written', includeEnded: true, match, minTimes: 1, maxTimes: 1,
};
const writeTool = {kind: 'tool_called', tool: 'memory_remember', status: 'success'} as const;
function context(ended?: EvalMemoryPrincipalState['ended']): CheckContext {
    return {response: null, gitlabStubState: null, workflowSteps: [], agentRuns: [], agentRunsTruncated: false,
        agentMcpCalls: [], agentMcpCallsTruncated: false, trialIndex: 0, continuation: null,
        toolCalls: [], vars: {}, secrets: [], provider: 'codex', judge: null, judgePrincipal: null,
        memory: {stepPrincipal: 'primary', byPrincipal: {primary: {userId: 'u', teamId: 't',
            entries: [], truncated: false, ...(ended === undefined ? {} : {ended})}}}};
}

void test('ended writes require the requested principal view and never become current memory', async () => {
    const ctx = context({entries: [loser], truncated: false});
    const written = await evaluateCheck(endedWrite, ctx);
    assert.equal(written.ok, true);
    assert.match(written.detail ?? '', /including ended records.*persisted-ended-fact/u);
    assert.equal((await evaluateCheck({...endedWrite, includeEnded: false}, ctx)).ok, false);
    assert.equal((await evaluateCheck({kind: 'memory_absent', match}, ctx)).ok, true);
    assert.equal((await evaluateCheck({kind: 'memory_converged', match, minEntries: 1, maxEntries: 1}, ctx)).ok, false);
    assert.equal((await evaluateCheck({...endedWrite, principal: 'other'}, ctx)).ok, false);
    for (const evidence of [undefined, {entries: [], truncated: false}, {entries: [loser], truncated: true},
        {entries: [{...loser, data: {statement: 'Unrelated'}}], truncated: false}]) {
        assert.equal((await evaluateCheck(endedWrite, context(evidence))).ok, false);
    }
    const historicalOnly = context();
    historicalOnly.memory!.byPrincipal.primary!.historical = {entries: [loser], truncated: false,
        validAt: '2026-09-18T00:00:00.000Z'};
    assert.equal((await evaluateCheck(endedWrite, historicalOnly)).ok, false);
    const diagnostic = captureMemoryFailureDiagnostics(undefined, 1, [endedWrite],
        [{kind: 'memory_written', ok: false, detail: 'negative control'}], ctx);
    assert.equal(diagnostic?.memoryEntries[0]?.view, 'ended');
    assert.deepEqual(diagnostic?.memoryEntries[0]?.system, loser.system);
    assert.match(JSON.stringify(diagnostic?.steps), /"includeEnded":true/u);
});

void test('ended evidence is available only to write checks and cannot mix with valid-time evidence', () => {
    const parse = (check: unknown) => parseEvalCase({id: 'ended-schema', description: 'test',
        matrix: {agents: ['eval-memory'], providers: ['codex']}, principals: [{id: 'primary'}, {id: 'other'}],
        steps: [{prompt: 'Check', principal: 'primary', checks: [writeTool, check]}]});
    assert.doesNotThrow(() => parse(endedWrite));
    assert.throws(() => parse({...endedWrite, includeHistorical: true}));
    for (const check of [{kind: 'memory_absent', match}, {kind: 'memory_no_leak', principal: 'other', canary: ['secret']},
        {kind: 'memory_converged', match}, {kind: 'memory_relation', relation: 'about', from: match, to: match}]) {
        assert.doesNotThrow(() => parse(check));
        assert.throws(() => parse({...check, includeEnded: true}));
    }
});

void test('runner keeps current, valid-time and ended snapshots separate and verifies the ended response mode', async () => {
    const evalCase = parseEvalCase({id: 'ended-capture', description: 'test',
        matrix: {agents: ['eval-memory'], providers: ['codex']}, principals: [{id: 'primary'}, {id: 'other'}], steps: [
            {prompt: 'Write', principal: 'primary', checks: [writeTool, endedWrite,
                {...endedWrite, includeEnded: false, includeHistorical: true}]},
            {prompt: 'Read current', principal: 'primary', checks: [{kind: 'memory_absent', match}]},
        ]});
    assert.equal(evalCase.type, 'agent');
    assert.ok(evalCase.type === 'agent');
    for (const confirmsMode of [true, false]) {
        const queries: Array<{userId: string; view: string}> = [];
        let runs = 0;
        const result = await runAgentTrial(evalCase, 'eval-memory', 'codex', 0, {
            baseUrl: 'http://127.0.0.1:1', timeoutMs: 5000,
            credentials: {credentialKind: 'openai_api_key', accessToken: 'unused'},
            runtimeMode: 'configured', judge: null,
            postEvalRun: async () => ({success: true, result: 'done', runId: ++runs, continuationId: `c-${runs}`,
                tokenUsage: null, requestedRuntimeMode: 'configured', actualRuntimeMode: 'direct'}),
            getEvalTrace: async (_base, runId) => ({run: {id: runId, agent: 'eval-memory', provider: 'codex', model: 'test',
                reasoningEffort: null, credentialSource: 'personal', mode: 'direct', status: 'completed',
                continuationId: `c-${runId}`, scopeSource: 'manual', inputTokens: 0, cachedInputTokens: 0,
                outputTokens: 0, createdAt: '', updatedAt: ''}, continuation: null,
                toolCalls: [{runId, toolName: 'memory_remember', params: {}, response: {entries: [loser]},
                    status: 'success', errorType: null, durationMs: 0, createdAt: ''}]}),
            postEvalMemoryQuery: async (_base, request) => {
                const view = request.includeEnded ? 'ended' : request.includeHistorical ? 'historical' : 'current';
                queries.push({userId: request.principal.userId, view});
                return {entries: view === 'current' ? [] : [loser], entryCount: view === 'current' ? 0 : 1,
                    truncated: false,
                    ...(view === 'historical' ? {historicalValidAt: '2026-09-18T00:00:00.000Z'} : {}),
                    ...(view === 'ended' && confirmsMode ? {temporalMode: 'includeEnded' as const} : {})};
            },
        });
        if (!confirmsMode) {
            assert.equal(result.ok, false);
            assert.match(result.error ?? '', /omitted its includeEnded temporal mode/u);
            continue;
        }
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(queries.map(({view}) => view), ['current', 'historical', 'ended', 'current', 'current', 'current']);
        assert.equal(new Set(queries.filter(({view}) => view !== 'current').map(({userId}) => userId)).size, 1);
        assert.equal(new Set(queries.map(({userId}) => userId)).size, 2);
        const report = result.memoryGraphEvidence?.[0];
        assert.equal(report?.truncated, false);
        const captured = report?.memory as NonNullable<CheckContext['memory']>;
        assert.deepEqual(captured.byPrincipal.primary?.entries, []);
        assert.deepEqual(captured.byPrincipal.primary?.ended?.entries, [loser]);
        assert.deepEqual(captured.byPrincipal.primary?.historical?.entries, [loser]);
        assert.equal(captured.byPrincipal.other?.ended, undefined);
        assert.equal(captured.byPrincipal.other?.historical, undefined);
        assert.equal(result.memoryGraphEvidence?.length, 1);
    }
});
