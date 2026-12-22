import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {TransportSnapshot} from '../overlay/src/eval/eval-transport-diagnostics';
import {parseEvalCase} from './case-schema';
import {runAgentTrial} from './trial-runner';
import type {EvalTrialResult} from './report';
import {runTrialWithTransportDiagnostics} from './transport-diagnostics';

const snapshot: TransportSnapshot = {
    afterEventId: 12, throughEventId: 14, totalEvents: 2,
    requestCount: 1, responseCount: 0, errorCount: 1, truncated: false,
    events: [
        {eventId: 13, runId: 6, physicalAttempt: 3, kind: 'provider_request', error: null},
        {eventId: 14, runId: 6, physicalAttempt: 3, kind: 'provider_error',
            error: {phase: 'connect', codes: ['ETIMEDOUT'], syscalls: ['connect'], httpStatus: null, truncated: false}},
    ],
};

function completed(): EvalTrialResult {
    return {ok: true, latencyMs: 10, executionInput: {kind: 'agent', agentName: 'eval-api', requestedRuntimeMode: 'agent', steps: []},
        runIds: [6], workflowRunId: null, continuationId: null, tokens: {input: 5, cachedInput: 0, output: 1},
        checks: [], output: 'ok', workflowOutcome: null, agentRuns: [], agentRunsTruncated: false, workflow: null, error: null};
}

void test('HTTP500 without runId retains physical attempt evidence before the trial checkpoint and reset', async () => {
    const evalCase = parseEvalCase({id: 'transport-failure', description: 'capture failure evidence',
        matrix: {agents: ['eval-api'], providers: ['codex']},
        steps: [{prompt: 'test', checks: [{kind: 'envelope_success'}]}]});
    assert.equal(evalCase.type, 'agent');
    if (evalCase.type !== 'agent') throw new Error('Expected agent case');
    const events: string[] = [];
    const result = await runTrialWithTransportDiagnostics(() => runAgentTrial(evalCase, 'eval-api', 'codex', 0, {
        baseUrl: 'http://eval.test', timeoutMs: 10, credentials: {credentialKind: 'openai_api_key', accessToken: 'test-token'},
        runtimeMode: 'agent', judge: null, postEvalRun: async () => {
            events.push('run');
            throw new Error('POST /eval/run -> 500: Network Error: fetch failed');
        },
    }), {
        baseUrl: 'http://eval.test', getCursor: async () => { events.push('cursor'); return {eventId: 12}; },
        getSnapshot: async (_url, cursor, timeoutMs) => {
            events.push('snapshot');
            assert.equal(cursor, 12);
            assert.equal(timeoutMs, 5000);
            return snapshot;
        },
    });
    const persisted = JSON.parse(JSON.stringify(result)) as EvalTrialResult;
    events.push('checkpoint', 'reset');
    assert.deepEqual(events, ['cursor', 'run', 'snapshot', 'checkpoint', 'reset']);
    assert.equal(persisted.ok, false);
    assert.deepEqual(persisted.runIds, []);
    assert.match(persisted.error ?? '', /500/u);
    assert.deepEqual(persisted.transportDiagnostics, {status: 'captured', snapshot});
    assert.deepEqual(persisted.tokens, {input: null, cachedInput: null, output: null});
});

void test('diagnostic capture failure is explicit and cannot leak errors or alter primary verdict and tokens', async () => {
    const original = completed();
    for (const failureAt of ['cursor', 'snapshot'] as const) {
        const result = await runTrialWithTransportDiagnostics(async () => original, {
            baseUrl: 'http://eval.test', getCursor: async () => {
                if (failureAt === 'cursor') throw new Error('Bearer private-token https://private/?token=private-token');
                return {eventId: 12};
            }, getSnapshot: async () => { throw new Error('private-token'); },
        });
        assert.deepEqual(result.transportDiagnostics, {status: 'unavailable',
            reason: failureAt === 'cursor' ? 'baseline_failed' : 'snapshot_failed'});
        const {transportDiagnostics: _diagnostic, ...primary} = result;
        assert.deepEqual(primary, original);
        assert.doesNotMatch(JSON.stringify(result), /private|Bearer|https/u);
    }
});

void test('recovered transport failures remain attached to a passing trial without changing token accounting', async () => {
    const original = completed();
    const result = await runTrialWithTransportDiagnostics(async () => original, {
        baseUrl: 'http://eval.test', getCursor: async () => ({eventId: 12}), getSnapshot: async () => snapshot,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.tokens, original.tokens);
    assert.deepEqual(result.transportDiagnostics, {status: 'captured', snapshot});
});
