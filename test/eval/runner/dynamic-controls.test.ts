import assert from 'node:assert/strict';
import http from 'node:http';
import {test} from 'node:test';
import {parseEvalCase} from './case-schema';
import {runDynamicWorkflowTrial} from './trial-runner';
import {evaluateCheck, type CheckContext} from './checks';

for (const scenario of ['valid', 'hardcoded', 'missing', 'launch-failure', 'primary-failure'] as const) {
    void test(`same-definition control grading: ${scenario}`, async () => {
        const requests: unknown[] = [];
        const controlEnvelope = {runId: 'control-run', status: 'completed',
            output: {echoed: scenario === 'hardcoded' ? 'original' : 'changed'}, error: null};
        const control = {
            id: 'alternate', dynamicWorkflowDefinitionId: 'same-definition', inputs: {message: 'changed'},
            workflowRunId: scenario === 'launch-failure' ? null : 'control-run',
            workflow: scenario === 'launch-failure' ? null : controlEnvelope,
            runTree: [{runId: 2, parentRunId: null, agent: 'worker', toolCalls: []}],
            businessState: {requests: [], jiraIssues: []}, approvalSubjects: [], agentMcpCalls: [],
            agentMcpCallsTruncated: false, error: scenario === 'launch-failure' ? 'approval denied' : null,
        };
        const server = http.createServer((request, response) => {
            void (async () => {
            response.setHeader('content-type', 'application/json');
            if (request.method === 'POST' && request.url === '/eval/dynamic-workflow') {
                const chunks: Buffer[] = [];
                for await (const chunk of request) chunks.push(Buffer.from(chunk));
                requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
                response.end(JSON.stringify({
                    kind: 'terminal', requestedRuntimeMode: 'agent', userId: 'eval:dynamic:test',
                    assistant: {success: true, result: 'finished', runId: 1, continuationId: 'continuation', actualRuntimeMode: 'agent'},
                    runTree: [{runId: 1, parentRunId: null, agent: 'assistant', toolCalls: []}],
                    workflowRunId: 'primary-run', workflow: {runId: 'primary-run', status: 'completed',
                        output: {echoed: scenario === 'primary-failure' ? 'wrong' : 'original'}, error: null},
                    businessState: {requests: [], jiraIssues: [{key: 'EVAL-1'}]}, approvalSubjects: [],
                    agentMcpCalls: [], agentMcpCallsTruncated: false,
                    controls: scenario === 'missing' ? [] : [control],
                }));
                return;
            }
            if (request.url?.startsWith('/eval/trace/')) {
                const id = Number(request.url.split('/').at(-1));
                response.end(JSON.stringify({run: {id, inputTokens: id * 10, cachedInputTokens: 0, outputTokens: id},
                    continuation: null, toolCalls: []}));
                return;
            }
            response.statusCode = 404;
            response.end();
            })().catch((error: unknown) => {
                response.statusCode = 500;
                response.end(JSON.stringify({error: String(error)}));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            const address = server.address();
            assert.ok(address !== null && typeof address === 'object');
            const evalCase = parseEvalCase({
                id: 'same-definition', type: 'dynamic_workflow', description: 'test',
                matrix: {providers: ['codex']}, prompt: 'Create once',
                checks: [{kind: 'output_field_equals', field: 'echoed', value: 'original'}],
                controls: [{id: 'alternate', inputs: {message: 'changed'}, checks: [
                    {kind: 'workflow_outcome', status: 'completed'},
                    {kind: 'output_field_equals', field: 'echoed', value: 'changed'},
                ]}],
            });
            assert.ok(evalCase.type === 'dynamic_workflow');
            const result = await runDynamicWorkflowTrial(evalCase, 'codex', 0, {
                baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 5_000,
                credentials: {credentialKind: 'openai_api_key', accessToken: 'secret'}, runtimeMode: 'agent', judge: null,
            });
            assert.equal(result.ok, scenario === 'valid', JSON.stringify(result));
            assert.equal(requests.length, 1, 'controls never cause a second authoring request');
            assert.deepEqual((requests[0] as {controls: unknown}).controls, [{id: 'alternate', inputs: {message: 'changed'}}]);
            assert.deepEqual(result.runIds, scenario === 'missing' ? [1] : [1, 2]);
            assert.equal(result.tokens.input, scenario === 'missing' ? 10 : 30);
            assert.deepEqual(result.dynamicOrchestration?.businessState, {requests: [], jiraIssues: [{key: 'EVAL-1'}]});
            if (scenario !== 'missing') {
                assert.deepEqual(result.dynamicControls?.[0]?.businessState, {requests: [], jiraIssues: []});
                assert.ok(result.dynamicControls?.[0]?.checks.length);
            }
            if (scenario === 'hardcoded') {
                assert.equal(result.checks.find(({controlId, kind}) => controlId === 'alternate' && kind === 'output_field_equals')?.ok, false);
            }
            if (scenario === 'primary-failure') {
                assert.equal(result.checks.find(({controlId, kind}) => controlId === 'alternate' && kind === 'output_field_equals')?.ok, true);
            }
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
}

void test('dynamic controls reject duplicates, excessive executions and unprovisioned business overrides', () => {
    const base = {id: 'controls-schema', type: 'dynamic_workflow', description: 'test',
        matrix: {providers: ['codex']}, prompt: 'Create once', checks: [{kind: 'envelope_success'}]};
    const control = {id: 'alternate', checks: [{kind: 'envelope_success'}]};
    assert.throws(() => parseEvalCase({...base, controls: [control, control]}), /Control ids must be unique/u);
    assert.throws(() => parseEvalCase({...base, controls: Array.from({length: 5}, (_, i) => ({...control, id: `run-${i}`}))}));
    assert.throws(() => parseEvalCase({...base, controls: [{...control, business: {jira: {existingIssues: []}}}]}), /base business fixture/u);
    assert.throws(() => parseEvalCase({...base, controls: [{...control, prompt: 'Reauthor the definition'}]}));
});

void test('a zero-request control detects the forbidden Jira mutation and rejects negative limits', async () => {
    const raw = {id: 'no-duplicate', type: 'dynamic_workflow', description: 'test',
        matrix: {providers: ['codex']}, prompt: 'Create once', checks: [
            {kind: 'dynamic_business_request', method: 'POST', path: '/rest/api/2/issue', minTimes: 0, maxTimes: 0},
        ]};
    const parsed = parseEvalCase(raw);
    assert.ok(parsed.type === 'dynamic_workflow');
    const check = parsed.checks[0]!;
    const context: CheckContext = {response: null, gitlabStubState: null, workflowSteps: [],
        agentRuns: [], agentRunsTruncated: false, agentMcpCalls: [], agentMcpCallsTruncated: false,
        trialIndex: 0, continuation: null, toolCalls: [], vars: {}, secrets: [], provider: 'codex', judge: null, judgePrincipal: null};
    const correct = await evaluateCheck(check, {...context, businessState: {requests: []}});
    const corrupted = await evaluateCheck(check, {...context, businessState: {
        requests: [{method: 'POST', path: '/rest/api/2/issue', body: {fields: {summary: 'Duplicate'}}}],
    }});
    assert.equal(correct.ok, true);
    assert.equal(corrupted.ok, false);
    assert.throws(() => parseEvalCase({...raw, checks: [{...raw.checks[0], minTimes: -1}]}));
});
