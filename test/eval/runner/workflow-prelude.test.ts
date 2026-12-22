import assert from 'node:assert/strict';
import http from 'node:http';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {parseEvalCase} from './case-schema';
import {runWorkflowTrial} from './trial-runner';
import type {EvalWorkflowPreludeResult} from './workflow-prelude';
import type {EvalWorkflowEvidenceResponse} from '../overlay/src/eval/eval-workflow-evidence.schemas';
import type {EvalTrialResult} from './report';

const NOW = '2026-09-15T20:00:00.000Z';
const OTHER_RUN = '22b4e44a-c12e-4e8b-a8d4-b6ce080b462b';
const SECRET = 'prelude-credential"with\\slash\nline';
const EARLIER_RULE = 'Batch customer eligibility lookups before reserving stock.';
const CURRENT_RULE = 'Batch customer eligibility lookups and preserve rejection reasons.';
type Mode = 'success' | 'failed' | 'check-failed' | 'wrong-run' | 'wrong-workflow'
    | 'wrong-runtime' | 'wrong-evidence' | 'truncated-evidence' | 'truncated-agents' | 'http-error'
    | 'append-http-error' | 'append-wrong-user' | 'append-wrong-head' | 'append-wrong-ids' | 'append-wrong-mr';
type RecordedRequest = {url: string; body: Record<string, unknown>};

void test('delta fixture obtains its baseline from a real approved prelude before adding new discussion inputs', () => {
    const raw: unknown = load(readFileSync(path.resolve(__dirname,
        '../../../packages/scm/workflows/review/evals/review-delta-without-new-commits.case.yaml'), 'utf8'));
    const evalCase = parseEvalCase(raw, {workflowOwnerName: 'review'});
    assert.ok(evalCase.type === 'workflow' && evalCase.prelude !== undefined && evalCase.gitlab !== undefined);
    assert.equal(evalCase.memorySeed, undefined);
    assert.deepEqual(evalCase.gitlab.scenario.discussions, []);
    assert.equal(evalCase.prelude.inputs.actions, 'apply');
    assert.deepEqual(evalCase.prelude.inputs.plan, evalCase.inputs.plan);
    assert.deepEqual(evalCase.prelude.inputs.change, evalCase.inputs.change);
    assert.equal(evalCase.gitlab.afterPreludeDiscussions?.length, 2);
    assert.ok(evalCase.prelude.checks.some((check) => check.kind === 'workflow_memory_contains'
        && check.entity === 'ScmReviewRecord' && check.where?.['data.status'] === 'approved'));
    assert.ok(evalCase.prelude.checks.some(({kind}) => kind === 'gitlab_stub_no_discussion_mutations'));
    assert.equal(evalCase.trials, 1);
    assert.equal(evalCase.passThreshold, 1);
});

void test('discussion append declarations require a prelude and unique discussion IDs', () => {
    const base = {id: 'append-validation', description: 'Validate fixture transition inputs', type: 'workflow',
        workflow: 'self', matrix: {providers: ['codex']}, evidence: {memoryEntities: []},
        gitlab: {fixture: 'typescript-fulfillment-service', scenario: {projectPath: 'sprout/reservation'},
            afterPreludeDiscussions: [{id: 'same', notes: [{body: 'New request.'}]}]},
        checks: [{kind: 'workflow_outcome', status: 'completed'}]};
    assert.throws(() => parseEvalCase(base, {workflowOwnerName: 'review'}), /successful workflow prelude/u);
    assert.throws(() => parseEvalCase({...base, prelude: {inputs: {}, evidence: {memoryEntities: []},
        checks: [{kind: 'workflow_outcome', status: 'completed'}]},
    gitlab: {...base.gitlab, afterPreludeDiscussions: [...base.gitlab.afterPreludeDiscussions,
        ...base.gitlab.afterPreludeDiscussions]}}, {workflowOwnerName: 'review'}), /unique/u);
});

function capturedMemory(runId: string, first: boolean, failed = false): EvalWorkflowEvidenceResponse {
    const entry = {entity: 'CodebaseKnowledge', id: 'knowledge:reservation', data: {
        rule: first ? EARLIER_RULE : CURRENT_RULE, phase: first ? 'previous' : 'current',
        sourceRun: runId, observation: SECRET,
    }, system: {sourceKind: 'workflow'}, createdAt: NOW, updatedAt: NOW};
    return {
        rootRunId: runId, complete: true, truncated: false, missing: [],
        runs: [{runId, parentRunId: null, workflowName: 'remember-rule', status: failed ? 'failed' : 'completed',
            startedAt: NOW, finishedAt: NOW}],
        agents: [], modelDecisions: [], workspaces: [],
        memory: {entries: [entry], truncated: false},
        steps: [{workflowRunId: runId, workflowName: 'remember-rule', stateScope: 'remember-rule',
            stepId: first ? 'remember' : 'recall', stepAttemptId: first ? 1 : 2, attempt: 1,
            status: 'completed', kind: 'tool', toolName: first ? 'memory_remember' : 'memory_recall',
            startedAt: NOW, finishedAt: NOW,
            input: first ? {knowledge: EARLIER_RULE} : {query: 'reservation'},
            output: first ? {entries: [{id: entry.id}]} : {contextJson: EARLIER_RULE, hitCount: 1}}],
    };
}

async function executePrelude(mode: Mode, appendDiscussions = false): Promise<{
    result: EvalTrialResult; requests: RecordedRequest[]; judgeMaterials: string[];
}> {
    const requests: RecordedRequest[] = [];
    const judgeMaterials: string[] = [];
    let preludeRunId = '';
    const stubState = {publishedNotes: [], resolvedDiscussionIds: [], approvedShas: ['a'.repeat(40)],
        mergeRequests: [], pushedBranches: [], pushEvents: [], createdBranches: [], createdTags: [], merges: []};
    const server = http.createServer((req, res) => {
        void (async () => {
            let raw = '';
            for await (const chunk of req) raw += String(chunk);
            const body = JSON.parse(raw) as Record<string, unknown>;
            const url = req.url ?? '';
            requests.push({url, body});
            res.setHeader('content-type', 'application/json');
            let output: unknown;
            switch (url) {
                case '/eval/gitlab-stub':
                    output = {projectPath: 'sprout/reservation', mergeRequestIid: appendDiscussions ? 7 : null,
                        baseSha: 'a'.repeat(40), headSha: 'a'.repeat(40), baseUrl: 'http://gitlab.test'};
                    break;
                case '/eval/workflow': {
                    const first = requests.filter(({url: seen}) => seen === '/eval/workflow').length === 1;
                    const runId = String(body.runId);
                    if (first) preludeRunId = runId;
                    output = {kind: 'terminal',
                        workflowName: first && mode === 'wrong-workflow' ? 'unrelated' : 'remember-rule',
                        requestedRuntimeMode: first && mode === 'wrong-runtime' ? 'configured' : 'agent',
                        workflowConfigId: first ? 'previous-config' : 'main-config',
                        catalogSnapshotId: first ? 'previous-snapshot' : 'main-snapshot',
                        catalogSnapshotHash: 'snapshot-hash', workflowGraphHash: 'graph-hash',
                        agentRuns: [], agentRunsTruncated: first && mode === 'truncated-agents', scriptedAgentUses: {},
                        envelope: {runId: first && mode === 'wrong-run' ? OTHER_RUN : runId,
                            status: first && mode === 'failed' ? 'failed' : 'completed',
                            output: {status: 'stored', phase: first ? 'previous' : 'current'},
                            error: first && mode === 'failed' ? {code: 'prelude_failed', category: 'business',
                                message: 'Failure with ' + SECRET} : null}};
                    break;
                }
                case '/eval/workflow-evidence': {
                    const first = String(body.runId) === preludeRunId;
                    if (first && mode === 'http-error') {
                        res.statusCode = 500;
                        res.end(JSON.stringify({message: 'evidence unavailable ' + SECRET}));
                        return;
                    }
                    const runId = first && mode === 'wrong-evidence' ? OTHER_RUN : String(body.runId);
                    const evidence = capturedMemory(runId, first, first && mode === 'failed');
                    if (first && mode === 'truncated-evidence') evidence.truncated = true;
                    output = evidence;
                    break;
                }
                case '/eval/workflow-steps':
                    assert.equal(body.runId, preludeRunId);
                    assert.equal(body.workflowName, 'remember-rule');
                    assert.deepEqual(body.stepIds, ['settled']);
                    output = {steps: [{stepId: 'settled', status: 'completed',
                        output: {stored: mode !== 'check-failed'}}]};
                    break;
                case '/eval/gitlab-stub/state':
                    output = {state: appendDiscussions ? stubState : {}};
                    break;
                case '/eval/gitlab-stub/discussions':
                    if (mode === 'append-http-error') {
                        res.statusCode = 409;
                        res.end(JSON.stringify({message: 'head changed'}));
                        return;
                    }
                    output = {kind: 'gitlab_discussions_fixture',
                        userId: mode === 'append-wrong-user' ? 'eval:other-user' : body.userId,
                        mergeRequestIid: mode === 'append-wrong-mr' ? 8 : 7,
                        headSha: (mode === 'append-wrong-head' ? 'b' : 'a').repeat(40),
                        discussionIds: [mode === 'append-wrong-ids' ? 'unrelated' : 'new-discussion'], stateBefore: stubState};
                    break;
                default:
                    assert.match(url, /\/release$/u);
                    output = {released: true};
            }
            res.end(JSON.stringify(output));
        })().catch((error: unknown) => {
            res.statusCode = 500;
            res.end(JSON.stringify({error: String(error)}));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const evalCase = parseEvalCase({
            id: 'workflow-with-prelude', description: 'Prove two ordered workflow launches', type: 'workflow',
            workflow: {name: 'remember-rule'}, matrix: {providers: ['codex']},
            gitlab: {fixture: 'typescript-fulfillment-service', scenario: {projectPath: 'sprout/reservation'},
                ...(appendDiscussions ? {afterPreludeDiscussions: [
                    {id: 'new-discussion', notes: [{body: 'New request at {{headSha}}.'}]},
                ]} : {})},
            approvals: {default: 'deny'},
            evidence: {memoryEntities: ['CodebaseKnowledge']},
            prelude: {
                inputs: {phase: 'previous', repository: '{{projectPath}}'},
                approvals: {default: 'approve'},
                evidence: {memoryEntities: ['CodebaseKnowledge'], steps: [
                    {workflowName: 'remember-rule', stepId: 'remember', outputFields: ['entries'], required: true},
                ]},
                checks: [{kind: 'workflow_outcome', status: 'completed'},
                    {kind: 'workflow_agent_call_count', minTimes: 0, maxTimes: 0},
                    {kind: 'output_field_equals', field: 'status', value: 'stored'},
                    {kind: 'workflow_step_output_equals', stepId: 'settled', field: 'stored', value: true},
                    ...(appendDiscussions ? [{kind: 'gitlab_stub_no_discussion_mutations'}] : [])],
            },
            inputs: {phase: 'current', repository: '{{projectPath}}'},
            checks: [{kind: 'workflow_evidence_complete'}, {kind: 'llm_judge',
                label: 'prior-memory', rubric: 'Compare previous persisted memory with delivered and current state.',
                evidenceSections: ['memory']}],
        }, {packageWorkflowNames: ['remember-rule']});
        assert.equal(evalCase.type, 'workflow');
        if (evalCase.type !== 'workflow') throw new Error('Expected workflow case');
        const result = await runWorkflowTrial(evalCase, 'codex', 0, {
            baseUrl: 'http://127.0.0.1:' + address.port, timeoutMs: 5_000,
            credentials: {credentialKind: 'openai_api_key', accessToken: SECRET}, runtimeMode: 'agent',
            judge: {judge: async (_rubric, materials, _timeout, _workspace, complete) => {
                assert.equal(complete, true);
                assert.ok(!requests.some(({url}) => url.endsWith('/release')));
                judgeMaterials.push(materials);
                return {pass: true, reason: 'Compared the two persisted states', runId: 83,
                    tokens: {input: 5, cachedInput: 0, output: 2}, provider: 'codex',
                    requestedRuntimeMode: 'agent', actualRuntimeMode: 'agent'};
            }},
        });
        return {result, requests, judgeMaterials};
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
}

void test('prelude reads saved evidence and checks before the main launch on the same isolated principal', async () => {
    const {result, requests, judgeMaterials} = await executePrelude('success');
    assert.equal(result.ok, true, JSON.stringify(result));
    const launches = requests.filter(({url}) => url === '/eval/workflow');
    assert.equal(launches.length, 2);
    const previous = launches[0]?.body;
    const main = launches[1]?.body;
    assert.ok(previous && main);
    assert.notEqual(previous.runId, main.runId);
    assert.equal(previous.workflowName, main.workflowName);
    const principalRequests = requests.filter(({url}) =>
        ['/eval/gitlab-stub', '/eval/workflow', '/eval/workflow-evidence'].includes(url));
    assert.equal(new Set(principalRequests.map(({body}) => body.userId)).size, 1);
    assert.equal(new Set(principalRequests.map(({body}) => body.teamId)).size, 1);
    assert.match(String(previous.userId), /^eval:/u);
    assert.equal(previous.teamId, 'eval:team:' + String(main.runId));
    assert.deepEqual(previous.inputs, {phase: 'previous', repository: 'sprout/reservation'});
    assert.deepEqual(main.inputs, {phase: 'current', repository: 'sprout/reservation'});
    assert.equal(previous.retainWorkflowStorages, false);
    assert.equal(main.retainWorkflowStorages, true);
    assert.deepEqual(previous.approvals, {default: 'approve'});
    assert.deepEqual(main.approvals, {default: 'deny'});
    assert.equal('agentOutputs' in previous, false);
    assert.equal('initialAgentOutputs' in previous, false);
    const previousEvidenceIndex = requests.findIndex(({url, body}) =>
        url === '/eval/workflow-evidence' && body.runId === previous.runId);
    const previousChecksIndex = requests.findIndex(({url}) => url === '/eval/workflow-steps');
    assert.ok(previousEvidenceIndex < previousChecksIndex);
    assert.ok(previousChecksIndex < requests.indexOf(launches[1]!));
    const prior = result.workflowPrelude as EvalWorkflowPreludeResult;
    assert.equal(prior.runId, previous.runId);
    assert.equal(prior.ok, true);
    assert.equal(prior.workflow?.configId, 'previous-config');
    assert.equal(result.workflow?.configId, 'main-config');
    assert.deepEqual(prior.output, {status: 'stored', phase: 'previous'});
    assert.equal(prior.evidence?.rootRunId, previous.runId);
    assert.equal(result.workflowEvidence?.rootRunId, main.runId);
    assert.ok(prior.checks.every(({ok}) => ok));
    assert.ok(result.checks.some(({label}) => label === 'prelude:workflow_evidence_complete'));
    assert.equal(judgeMaterials.length, 1);
    const decoded = JSON.parse(judgeMaterials[0]!) as {
        previousWorkflowMemory: {runId: string; memory: EvalWorkflowEvidenceResponse['memory'];
            steps: EvalWorkflowEvidenceResponse['steps']};
        memory: EvalWorkflowEvidenceResponse['memory'] & {steps: EvalWorkflowEvidenceResponse['steps']};
    };
    assert.equal(decoded.previousWorkflowMemory.runId, previous.runId);
    assert.deepEqual(decoded.previousWorkflowMemory.memory.entries[0]?.data, {
        rule: EARLIER_RULE, phase: 'previous', sourceRun: previous.runId, observation: '[REDACTED]',
    });
    assert.deepEqual(decoded.memory.entries[0]?.data, {
        rule: CURRENT_RULE, phase: 'current', sourceRun: main.runId, observation: '[REDACTED]',
    });
    assert.equal(decoded.previousWorkflowMemory.steps[0]?.toolName, 'memory_remember');
    assert.deepEqual(decoded.memory.steps[0]?.output, {contextJson: EARLIER_RULE, hitCount: 1});
    assert.equal(JSON.stringify(result).includes('prelude-credential'), false);
    assert.deepEqual(requests.slice(-2).map(({url}) => url),
        ['/eval/workflow-storage/release', '/eval/gitlab-stub/release']);
});

void test('discussion append happens after verified prelude and preserves its real approval history', async () => {
    const {result, requests} = await executePrelude('success', true);
    assert.equal(result.ok, true, result.error ?? JSON.stringify(result.checks));
    const launches = requests.filter(({url}) => url === '/eval/workflow');
    assert.equal(launches.length, 2);
    const appendIndex = requests.findIndex(({url}) => url === '/eval/gitlab-stub/discussions');
    assert.ok(appendIndex > requests.findIndex(({url}) => url === '/eval/workflow-steps'));
    assert.ok(appendIndex > requests.findIndex(({url}) => url === '/eval/gitlab-stub/state'));
    assert.ok(appendIndex < requests.indexOf(launches[1]!));
    const append = requests[appendIndex]!.body;
    assert.equal(append.userId, launches[0]!.body.userId);
    assert.equal(append.expectedHeadSha, 'a'.repeat(40));
    assert.match(JSON.stringify(append.discussions), new RegExp('a'.repeat(40), 'u'));
    const receipt = result.gitlabDiscussionsReceipt as {stateBefore: {approvedShas: string[]}; discussionIds: string[]};
    assert.deepEqual(receipt.stateBefore.approvedShas, ['a'.repeat(40)]);
    assert.deepEqual(receipt.discussionIds, ['new-discussion']);
    assert.ok((result.workflowPrelude as EvalWorkflowPreludeResult).gitlabStubState);
});

for (const mode of ['check-failed', 'append-http-error', 'append-wrong-user', 'append-wrong-head',
    'append-wrong-ids', 'append-wrong-mr'] as const) {
    void test('discussion setup ' + mode + ' prevents the main launch without discarding prelude evidence', async () => {
        const {result, requests} = await executePrelude(mode, true);
        assert.equal(result.ok, false);
        assert.equal(requests.filter(({url}) => url === '/eval/workflow').length, 1);
        assert.equal(result.workflowRunId, null);
        assert.ok(result.workflowPrelude);
        if (mode === 'check-failed') assert.equal(requests.some(({url}) => url === '/eval/gitlab-stub/discussions'), false);
        assert.equal(requests.some(({url}) => url === '/eval/gitlab-stub/release'), true);
    });
}

for (const mode of ['failed', 'check-failed', 'wrong-run', 'wrong-workflow', 'wrong-runtime',
    'wrong-evidence', 'truncated-evidence', 'truncated-agents', 'http-error'] as const) {
    void test('prelude ' + mode + ' stops the main workflow and preserves a redacted receipt', async () => {
        const {result, requests, judgeMaterials} = await executePrelude(mode);
        assert.equal(result.ok, false);
        assert.equal(requests.filter(({url}) => url === '/eval/workflow').length, 1);
        assert.deepEqual(judgeMaterials, []);
        assert.equal(result.workflowRunId, null);
        assert.equal(result.workflow, null);
        const prior = result.workflowPrelude as EvalWorkflowPreludeResult;
        assert.ok(prior);
        assert.equal(prior.ok, false);
        assert.equal(prior.runId, requests.find(({url}) => url === '/eval/workflow')?.body.runId);
        assert.match(result.error ?? '', /Prelude did not pass/u);
        if (mode === 'failed') {
            assert.equal(prior.outcome?.status, 'failed');
            assert.match(prior.outcome?.error?.message ?? '', /\[REDACTED\]/u);
        }
        if (mode === 'check-failed') assert.ok(prior.checks.some(({ok}) => !ok));
        if (mode.startsWith('wrong-') || mode === 'http-error') assert.ok(prior.error);
        if (mode === 'http-error') assert.match(prior.error ?? '', /\[REDACTED\]/u);
        assert.equal(JSON.stringify(result).includes('prelude-credential'), false);
        assert.deepEqual(requests.slice(-2).map(({url}) => url),
            ['/eval/workflow-storage/release', '/eval/gitlab-stub/release']);
    });
}
