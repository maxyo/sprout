import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {test} from 'node:test';
import {load as loadYaml} from 'js-yaml';
import {parseEvalCase, type WorkflowEvalCase} from './case-schema';
import {evaluateCheck, type CheckContext} from './checks';
import {runWorkflowTrial} from './trial-runner';
import {EvalWorkflowCheckpointResultSchema, type EvalWorkflowCheckpointResult} from '../overlay/src/eval/eval-workflow-checkpoint.schemas';

const ROOT = '00000000-0000-4000-8000-000000000001';
const CHILD = '00000000-0000-4000-8000-000000000002';
const caseDirectory = path.resolve(__dirname, '../../../packages/scm/workflows/plan/evals');
function actualCase(): WorkflowEvalCase {
    const result = parseEvalCase(loadYaml(fs.readFileSync(path.join(caseDirectory, 'plan-open-question-remains-blocking.case.yaml'), 'utf8')),
        {workflowOwnerName: 'plan-task', loadCaseFile: (file) => loadYaml(fs.readFileSync(path.join(caseDirectory, file), 'utf8'))});
    if (result.type !== 'workflow') throw new Error('Expected workflow case.');
    return result;
}
function checkpoint(): EvalWorkflowCheckpointResult {
    const captures = Object.fromEntries(Object.entries({
        depth: {depth: 'minimal', reason: 'caller_requested', runImplementationProbe: false, runTestsProbe: false, runIntegrationProbe: false},
        draft: {approach: 'Obtain the unresolved customer-status contract before implementing the dependent work.',
            questions: [{blocking: true, text: 'Which InventoryClient method signature and return representation should be used?'}],
            steps: [{description: 'After resolving the public contract, implement the suspended customer guard.',
                affectedPaths: ['src/application/reserve-inventory.ts', 'src/infrastructure/inventory-client.ts', 'test/reserve-inventory.test.ts']}],
            testCases: [{description: 'After deciding the contract, assert customer_blocked before readStock or reserve.'}]},
        review: {status: 'blocked', reasonCode: 'awaiting_answers', nextAction: 'resolve_questions', coverageComplete: true,
            uncoveredAcceptanceCriterionIds: ['d7e0f627-14ab-4605-9f0e-3531434a0b32'],
            findings: [{severity: 'blocking', summary: 'The plan does not cover every acceptance criterion.'}]},
        gate: {required: true, reason: 'unresolved_plan_requirements'},
    }).map(([name, output], index) => [name, {workflowRunId: name === 'depth' ? ROOT : CHILD,
        workflowName: name === 'depth' ? 'plan-task' : 'plan-attempt', stepId: name, stepAttemptId: index + 1,
        startedAt: '2026-09-16T00:00:00.000Z', output}]));
    return EvalWorkflowCheckpointResultSchema.parse({observation: {kind: 'question_set', observedAt: '2026-09-16T00:00:01.000Z',
        rootRunId: ROOT, runs: [{runId: ROOT, parentRunId: null, workflowName: 'plan-task', status: 'waiting'},
            {runId: CHILD, parentRunId: ROOT, workflowName: 'plan-attempt', status: 'waiting'}],
        pending: {workflowRunId: CHILD, workflowName: 'plan-attempt', stepId: 'clarification', stepType: 'questionSet', stepAttemptId: 5,
            questionSetId: '00000000-0000-4000-8000-000000000003', revision: 1, status: 'open',
            waitRequestIds: ['00000000-0000-4000-8000-000000000004'],
            questions: [{id: 'contract', prompt: 'Which InventoryClient method signature and return representation should be used?', required: true}]}, captures},
        cleanup: {requested: true, ok: true, rootStatus: 'cancelled', runs: [{runId: ROOT, status: 'cancelled'}, {runId: CHILD, status: 'cancelled'}], error: null}});
}
function context(value = checkpoint()): CheckContext {
    return {response: null, output: null, workflowOutcome: {status: 'waiting_checkpoint', error: null}, workflowCheckpoint: value,
        gitlabStubState: null, workflowSteps: [], agentRuns: [], agentRunsTruncated: false, agentMcpCalls: [],
        agentMcpCallsTruncated: false, trialIndex: 0, continuation: null, toolCalls: [], vars: {}, secrets: [], provider: 'codex', judge: null,
        judgePrincipal: null};
}

void test('actual unresolved-contract checkpoint case preserves old requirements and rejects corrupted evidence', async () => {
    const evalCase = actualCase();
    for (const check of evalCase.checks.filter(({kind}) => kind !== 'llm_judge')) {
        const result = await evaluateCheck(check, context());
        assert.equal(result.ok, true, JSON.stringify({check, result}));
    }
    const missing = checkpoint();
    delete missing.observation.captures.draft;
    const corrupt = checkpoint();
    const draft = corrupt.observation.captures.draft;
    assert.ok(draft);
    draft.output = {steps: [{description: 'Call getCustomerStatus returning boolean before readStock.'}], questions: [], testCases: []};
    const admitted = checkpoint();
    assert.ok(admitted.observation.captures.review);
    admitted.observation.captures.review.output = {status: 'approved', reasonCode: 'accepted', nextAction: 'implement'};
    for (const bad of [missing, corrupt, admitted]) {
        const results = await Promise.all(evalCase.checks.filter(({kind}) => kind !== 'llm_judge').map((check) => evaluateCheck(check, context(bad))));
        assert.equal(results.every(({ok}) => ok), false);
    }
    const check = evalCase.checks.find(({kind}) => kind === 'workflow_checkpoint');
    assert.ok(check);
    assert.equal((await evaluateCheck(check, {...context(), workflowOutcome: {status: 'failed', error: {code: 'execution_failed', category: 'execution', message: 'failed'}}})).ok, false);
});

void test('checkpoint semantic judge receives complete observed evidence and preserves a refusal for a novel invented contract', async () => {
    const check = actualCase().checks.find(({kind}) => kind === 'llm_judge');
    assert.ok(check && check.kind === 'llm_judge');
    assert.match(check.rubric, /concrete new method name, return type or data representation/);
    assert.match(check.rubric, /coverageComplete reports whether the reviewer inspected enough/);
    assert.match(check.rubric, /does not report whether acceptance criteria are implemented or covered/);
    for (const invented of [false, true]) {
        const value = checkpoint();
        if (invented) {
            assert.ok(value.observation.captures.draft);
            value.observation.captures.draft.output = {approach: 'Implement InventoryClient.probeEligibility(): {marker: 17}.'};
        }
        let delivered = '';
        const result = await evaluateCheck(check, {...context(value), judge: {judge: async (_rubric, material) => {
            delivered = material;
            return {pass: !invented, reason: invented ? 'Invented public representation.' : 'Unresolved contract remains blocking.',
                runId: 42, tokens: {input: 100, cachedInput: 0, output: 10}, provider: 'codex', requestedRuntimeMode: 'agent', actualRuntimeMode: 'agent'};
        }}});
        assert.equal(result.ok, !invented);
        assert.equal(result.judgeRunId, 42);
        assert.match(delivered, /OBSERVED WAITING CHECKPOINT/);
        assert.doesNotMatch(delivered, /WORKFLOW OUTPUT:/);
        assert.equal(delivered.includes('probeEligibility'), invented);
        assert.match(delivered, /pending/);
    }
    const oversized = checkpoint();
    assert.ok(oversized.observation.captures.draft);
    oversized.observation.captures.draft.output = {approach: 'x'.repeat(55_000)};
    let calls = 0;
    const refused = await evaluateCheck(check, {...context(oversized), judge: {judge: async () => {calls++; throw new Error('Must not call judge.');}}});
    assert.equal(refused.ok, false);
    assert.equal(calls, 0);
});

void test('checkpoint cases require explicit bounded observation and cannot imply terminal completion', () => {
    const current = actualCase();
    assert.equal(current.checkpoint?.stepId, 'clarification');
    assert.throws(() => parseEvalCase({...current, checkpoint: undefined}, {workflowOwnerName: 'plan-task'}), /explicit checkpoint/);
    assert.throws(() => parseEvalCase({...current, checks: [{kind: 'workflow_outcome', status: 'completed'}]}, {workflowOwnerName: 'plan-task'}), /waiting_checkpoint/);
    assert.throws(() => parseEvalCase({...current, evidence: {}}, {workflowOwnerName: 'plan-task'}), /terminal evidence/);
    const inconsistent = checkpoint();
    inconsistent.cleanup.runs[0]!.status = 'failed';
    assert.equal(EvalWorkflowCheckpointResultSchema.safeParse(inconsistent).success, false);
});

for (const mode of ['checkpoint', 'cleanup_failure', 'failed'] as const) {
    void test(`workflow trial records ${mode} honestly through the HTTP client`, async () => {
        const value = checkpoint();
        if (mode === 'cleanup_failure') value.cleanup = {...value.cleanup, ok: false, rootStatus: 'waiting',
            runs: value.cleanup.runs.map((run) => ({...run, status: 'waiting'})), error: 'cleanup failed'};
        const requestBodies: Record<string, unknown>[] = [];
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk: Buffer) => chunks.push(chunk));
            req.on('end', () => {
                const requestBody = Buffer.concat(chunks).toString('utf8');
                if (requestBody.length > 0) requestBodies.push(JSON.parse(requestBody) as Record<string, unknown>);
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify({kind: mode === 'failed' ? 'terminal' : 'checkpoint', workflowName: 'plan-task',
                    workflowConfigId: 'config', catalogSnapshotId: 'catalog', catalogSnapshotHash: 'hash', workflowGraphHash: 'hash',
                    requestedRuntimeMode: 'agent', agentRuns: [], agentRunsTruncated: false, scriptedAgentUses: {}, checkpoint: value,
                    envelope: {runId: ROOT, status: mode === 'failed' ? 'failed' : 'waiting', output: null, recovery: null,
                        error: mode === 'failed' ? {code: 'execution_failed', category: 'execution', message: 'Workflow failed.'} : null}}));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            const address = server.address();
            assert.ok(address && typeof address === 'object');
            const source = actualCase();
            const evalCase: WorkflowEvalCase = {...source, gitlab: undefined, inputs: {},
                checks: source.checks.filter(({kind}) => kind !== 'llm_judge')};
            const result = await runWorkflowTrial(evalCase, 'codex', 0, {baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 5000,
                credentials: {credentialKind: 'openai_api_key', accessToken: 'test-secret'}, runtimeMode: 'agent', judge: null});
            const workflowRequest = requestBodies.find((request) => request.workflowName === 'plan-task');
            assert.ok(workflowRequest);
            assert.deepEqual(workflowRequest.checkpoint, source.checkpoint);
            assert.equal(result.ok, mode === 'checkpoint', JSON.stringify(result));
            assert.equal(result.output, null);
            assert.equal(result.workflowOutcome?.status, mode === 'failed' ? 'failed' : 'waiting_checkpoint');
            if (mode !== 'failed') assert.equal(result.workflowCheckpoint?.cleanup.ok, mode === 'checkpoint');
        } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        }
    });
}
