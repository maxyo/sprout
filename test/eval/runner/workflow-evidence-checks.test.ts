import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {EvalWorkflowEvidenceResponse} from '../overlay/src/eval/eval-workflow-evidence.schemas';
import {assertWorkflowLlmParametersSupport} from '../../../src/features/agents/llm/contracts/workflow-llm-decision';
import {
    checkWorkflowEvidenceComplete,
    checkWorkflowAgentCallCount,
    checkWorkflowEvidenceTransition,
    checkWorkflowModelSelection,
    resolveEvidenceJudgeWorkspace,
} from './workflow-evidence-checks';

const ROOT = '6e217608-9252-455a-931e-69ba2ec93ac5';
const CHILD = 'e0c49038-eb63-41b8-83c9-9c47200e4158';
const NOW = '2026-09-15T18:00:00.000Z';
const principal = {userId: 'eval:user:a', teamId: 'eval:team:a', workflowRunId: ROOT, workflowName: 'jira-develop'};
const modelCheck = {kind: 'workflow_model_selection' as const, requiredAgents: ['change-author'],
    rules: [{agent: 'change-author', profiles: ['smart'], reasoningEfforts: ['high']}]};

function evidence(): EvalWorkflowEvidenceResponse {
    return {
        rootRunId: ROOT, complete: true, truncated: false, missing: [],
        runs: [{runId: ROOT, parentRunId: null, workflowName: 'jira-develop', status: 'completed', startedAt: NOW, finishedAt: NOW},
            {runId: CHILD, parentRunId: ROOT, workflowName: 'develop', status: 'completed', startedAt: NOW, finishedAt: NOW}],
        agents: [{runId: 1, workflowRunId: CHILD, workflowName: 'implement-change', stateScope: 'implement-change@nested',
            stepId: 'author', stepAttemptId: 11, agent: 'change-author', provider: 'openai', model: 'model-x',
            reasoningEffort: 'high', runtimeMode: 'agent', status: 'completed', inputTokens: 10, cachedInputTokens: 1, outputTokens: 1}],
        modelDecisions: [{workflowRunId: CHILD, workflowName: 'implement-change', stepId: 'author', agent: 'change-author',
            provider: 'openai', model: 'model-x', reasoningEffort: 'high', runtimeMode: 'agent', profile: 'smart',
            independenceGroupId: null, agentConfigDigest: 'sha256:abc'}],
        steps: [{workflowRunId: CHILD, workflowName: 'implement-change', stateScope: 'implement-change@nested',
            stepId: 'author', stepAttemptId: 11, attempt: 1, status: 'completed', kind: 'agent', toolName: null,
            startedAt: NOW, finishedAt: NOW, input: {memoryContext: 'context'}, output: null},
        {workflowRunId: CHILD, workflowName: 'develop', stateScope: 'develop', stepId: 'checkout-ready', stepAttemptId: 10,
            attempt: 1, status: 'completed', kind: 'workflow', toolName: null, startedAt: NOW, finishedAt: NOW, input: null, output: null}],
        memory: {entries: [], truncated: false},
        workspaces: [{workflowRunId: CHILD, workflowName: 'develop', stateScope: 'develop', stepId: 'checkout-ready',
            stepAttemptId: 10, startedAt: NOW, finishedAt: NOW, storage: {name: 'scm-workspace', owner: {kind: 'workflow', id: CHILD}}, path: '.', observation: {headSha: 'base-before-author'}}],
    };
}

void test('complete evidence requires a terminal connected run tree and rejects truncated/missing evidence', () => {
    assert.equal(checkWorkflowEvidenceComplete(evidence()).ok, true);
    for (const modify of [
        (value: EvalWorkflowEvidenceResponse) => {value.truncated = true;},
        (value: EvalWorkflowEvidenceResponse) => {value.memory.truncated = true;},
        (value: EvalWorkflowEvidenceResponse) => {value.missing.push('not_captured');},
        (value: EvalWorkflowEvidenceResponse) => {value.runs[1]!.parentRunId = null;},
        (value: EvalWorkflowEvidenceResponse) => {value.runs[1]!.parentRunId = CHILD;},
        (value: EvalWorkflowEvidenceResponse) => {value.runs[1]!.status = 'running';},
    ]) {
        const value = evidence(); modify(value);
        assert.equal(checkWorkflowEvidenceComplete(value).ok, false);
    }
    assert.equal(checkWorkflowEvidenceComplete(null).ok, false);
});

void test('transition grader requires ordered rejected attempts followed by acceptance with complete evidence', () => {
    const check = {kind: 'workflow_evidence_transition' as const, workflowName: 'attempt', stepId: 'verdict',
        field: 'accepted', ordinalField: 'attempt', ordinalStart: 0, from: false, to: true, minSteps: 2, maxSteps: 3};
    const capture = (accepted: boolean[]): EvalWorkflowEvidenceResponse => {
        const value = evidence();
        value.steps = accepted.map((result, index) => ({
            workflowRunId: CHILD, workflowName: 'attempt', stateScope: `attempt-${index}`, stepId: 'verdict',
            stepAttemptId: index + 20, attempt: 1, status: 'completed', kind: 'code', toolName: null,
            startedAt: new Date(Date.parse(NOW) + index * 1000).toISOString(), finishedAt: NOW,
            input: null, output: {attempt: index, accepted: result},
        }));
        return value;
    };
    for (const outcomes of [[false, true], [false, false, true]]) {
        assert.equal(checkWorkflowEvidenceTransition(check, capture(outcomes)).ok, true);
    }
    for (const outcomes of [[], [true], [false, false], [true, false, true], [false, false, false, true]]) {
        assert.equal(checkWorkflowEvidenceTransition(check, capture(outcomes)).ok, false);
    }
    for (const mutate of [
        (value: EvalWorkflowEvidenceResponse) => { value.steps[0]!.output = {attempt: 1, accepted: false}; },
        (value: EvalWorkflowEvidenceResponse) => { value.steps[0]!.output = null; },
        (value: EvalWorkflowEvidenceResponse) => { value.steps[0]!.status = 'skipped'; },
        (value: EvalWorkflowEvidenceResponse) => { value.steps[0]!.startedAt = '2099-01-01T00:00:00.000Z'; },
        (value: EvalWorkflowEvidenceResponse) => { value.complete = false; },
        (value: EvalWorkflowEvidenceResponse) => { value.truncated = true; },
    ]) {
        const value = capture([false, true]); mutate(value);
        assert.equal(checkWorkflowEvidenceTransition(check, value).ok, false);
    }
    const captureOneBased = (attempts: number[], accepted: boolean[]): EvalWorkflowEvidenceResponse => {
        const value = evidence();
        value.steps = attempts.map((attempt, index) => ({
            workflowRunId: CHILD, workflowName: 'attempt', stateScope: `attempt-${index}`, stepId: 'verdict',
            stepAttemptId: index + 20, attempt: 1, status: 'completed', kind: 'code', toolName: null,
            startedAt: new Date(Date.parse(NOW) + index * 1000).toISOString(), finishedAt: NOW,
            input: null, output: {attempt, accepted: accepted[index]},
        }));
        return value;
    };
    const oneBased = {...check, ordinalStart: 1};
    assert.equal(checkWorkflowEvidenceTransition(oneBased, captureOneBased([1, 2], [false, true])).ok, true);
    assert.equal(checkWorkflowEvidenceTransition(oneBased, captureOneBased([1, 3], [false, true])).ok, false);
    assert.equal(checkWorkflowEvidenceTransition(oneBased, captureOneBased([2, 3], [false, true])).ok, false);
    assert.equal(checkWorkflowEvidenceTransition(oneBased, captureOneBased([1, 2], [true, true])).ok, false);
});

void test('agent count distinguishes policy omission, one live review and incomplete capture', () => {
    const none = {kind: 'workflow_agent_call_count' as const, minTimes: 0, maxTimes: 0};
    const once = {...none, agent: 'change-author', minTimes: 1, maxTimes: 1};
    const value = evidence();
    assert.equal(checkWorkflowAgentCallCount(none, value).ok, false);
    assert.equal(checkWorkflowAgentCallCount(once, value).ok, true);
    assert.equal(checkWorkflowAgentCallCount({...once, workflowName: 'unrelated'}, value).ok, false);
    value.agents.push({...value.agents[0]!, runId: 2});
    assert.equal(checkWorkflowAgentCallCount(once, value).ok, false);
    value.agents = [];
    assert.equal(checkWorkflowAgentCallCount(none, value).ok, true);
    value.truncated = true;
    assert.equal(checkWorkflowAgentCallCount(none, value).ok, false);
    assert.equal(checkWorkflowAgentCallCount(none, null).ok, false);
});

void test('model selection compares every actual stage with the immutable model and scoped attempt', () => {
    assert.equal(checkWorkflowModelSelection(modelCheck, evidence()).ok, true);
    for (const field of ['provider', 'model', 'reasoningEffort', 'runtimeMode', 'agent'] as const) {
        const value = evidence(); value.agents[0]![field] = 'wrong';
        assert.equal(checkWorkflowModelSelection(modelCheck, value).ok, false, field);
    }
    const unmatched = evidence(); unmatched.agents[0]!.stepAttemptId = 90;
    assert.equal(checkWorkflowModelSelection(modelCheck, unmatched).ok, false);
    const duplicate = evidence(); duplicate.modelDecisions.push({...duplicate.modelDecisions[0]!});
    assert.equal(checkWorkflowModelSelection(modelCheck, duplicate).ok, false);
});

void test('model policies match exact or qualified suffix names, never substring lookalikes', () => {
    const value = evidence(); value.agents[0]!.agent = 'scm/change-author';
    value.agents[0]!.provider = 'codex';
    assert.equal(checkWorkflowModelSelection(modelCheck, value).ok, true);
    value.agents[0]!.agent = 'fake-change-author';
    assert.equal(checkWorkflowModelSelection(modelCheck, value).ok, false);
    assert.equal(checkWorkflowModelSelection({...modelCheck, requiredAgents: ['correctness-auditor']}, evidence()).ok, false);
});

void test('model effort rules respect actual Anthropic capabilities without excusing missing or mismatched evidence', () => {
    for (const mode of ['agent', 'direct'] as const) {
        assert.doesNotThrow(() => assertWorkflowLlmParametersSupport({provider: 'anthropic', mode, reasoningEffort: null, parameters: null}));
        assert.throws(() => assertWorkflowLlmParametersSupport({provider: 'anthropic', mode, reasoningEffort: 'high', parameters: null}), /does not support reasoningEffort/);
    }
    const claude = evidence();
    claude.agents[0]!.provider = 'claude';
    claude.modelDecisions[0]!.provider = 'anthropic';
    claude.agents[0]!.reasoningEffort = null;
    claude.modelDecisions[0]!.reasoningEffort = null;
    assert.equal(checkWorkflowModelSelection(modelCheck, claude).ok, true);
    const direct = structuredClone(claude);
    direct.agents[0]!.runtimeMode = 'direct'; direct.modelDecisions[0]!.runtimeMode = 'direct';
    assert.equal(checkWorkflowModelSelection(modelCheck, direct).ok, true);
    direct.agents[0]!.reasoningEffort = 'high'; direct.modelDecisions[0]!.reasoningEffort = 'high';
    assert.equal(checkWorkflowModelSelection(modelCheck, direct).ok, false);
    for (const modify of [
        (value: EvalWorkflowEvidenceResponse) => {value.agents[0]!.reasoningEffort = 'high'; value.modelDecisions[0]!.reasoningEffort = 'high';},
        (value: EvalWorkflowEvidenceResponse) => {value.modelDecisions[0]!.reasoningEffort = 'high';},
        (value: EvalWorkflowEvidenceResponse) => {value.modelDecisions[0]!.model = 'wrong-model';},
        (value: EvalWorkflowEvidenceResponse) => {value.modelDecisions[0]!.profile = 'fast';},
        (value: EvalWorkflowEvidenceResponse) => {value.agents[0]!.provider = 'codex'; value.modelDecisions[0]!.provider = 'openai';},
        (value: EvalWorkflowEvidenceResponse) => {value.agents[0]!.provider = 'unknown'; value.modelDecisions[0]!.provider = 'unknown';},
        (value: EvalWorkflowEvidenceResponse) => {value.agents[0]!.runtimeMode = 'unknown'; value.modelDecisions[0]!.runtimeMode = 'unknown';},
    ]) {
        const invalid = structuredClone(claude); modify(invalid);
        assert.equal(checkWorkflowModelSelection(modelCheck, invalid).ok, false);
    }
});

void test('conditional model policy requires captured condition and enforces profile on the matching route', () => {
    const check = {...modelCheck, rules: [{agent: 'change-author', profiles: ['balanced'],
        when: {workflowName: 'jira-develop', stepId: 'policy', outputField: 'mode', value: 'focused'}}]};
    assert.equal(checkWorkflowModelSelection(check, evidence()).ok, false);
    const value = evidence(); value.steps.push({workflowRunId: ROOT, workflowName: 'jira-develop', stateScope: 'jira-develop',
        stepId: 'policy', stepAttemptId: 12, attempt: 1, status: 'completed', kind: 'value', toolName: null,
        startedAt: NOW, finishedAt: NOW, input: null, output: {mode: 'full'}});
    assert.equal(checkWorkflowModelSelection(check, value).ok, true);
    value.steps[2]!.output = {mode: 'focused'};
    assert.equal(checkWorkflowModelSelection(check, value).ok, false);
    value.modelDecisions[0]!.profile = 'balanced';
    assert.equal(checkWorkflowModelSelection(check, value).ok, true);
});

void test('conditional policy cannot borrow a matching decision from a sibling run', () => {
    const value = evidence();
    const sibling = '3d26641b-fd9b-4a4e-ac26-8fb5d21bfeea';
    value.runs.push({runId: sibling, parentRunId: ROOT, workflowName: 'sibling', status: 'completed', startedAt: NOW, finishedAt: NOW});
    value.steps.push({workflowRunId: sibling, workflowName: 'policy-flow', stateScope: 'policy-flow', stepId: 'policy',
        stepAttemptId: 15, attempt: 1, status: 'completed', kind: 'value', toolName: null,
        startedAt: NOW, finishedAt: NOW, input: null, output: {mode: 'full'}});
    const check = {...modelCheck, rules: [{agent: 'change-author', profiles: ['balanced'],
        when: {workflowName: 'policy-flow', stepId: 'policy', outputField: 'mode', value: 'focused'}}]};
    assert.equal(checkWorkflowModelSelection(check, value).ok, false);
});

void test('judge uses the latest child workspace after repair and never assumes checkout observation is final HEAD', () => {
    const value = evidence();
    const first = resolveEvidenceJudgeWorkspace(value, principal);
    assert.equal('error' in first, false);
    assert.equal('error' in first ? null : first.workflowRunId, CHILD);
    const later = '2026-09-15T18:05:00.000Z';
    value.steps.push({...value.steps[1]!, stepAttemptId: 13, workflowName: 'patch', stateScope: 'patch', startedAt: later, finishedAt: later});
    value.workspaces.push({...value.workspaces[0]!, stepAttemptId: 13, workflowName: 'patch', stateScope: 'patch',
        startedAt: later, finishedAt: later, storage: {name: 'repaired-workspace', owner: {kind: 'workflow', id: CHILD}}});
    const result = resolveEvidenceJudgeWorkspace(value, principal);
    assert.equal('error' in result ? null : result.storage.name, 'repaired-workspace');
    assert.equal('observation' in result, false);
});

void test('judge rejects ambiguous checkout ordering, forged owners, and mismatched roots', () => {
    const duplicated = evidence(); duplicated.workspaces.push({...duplicated.workspaces[0]!});
    assert.equal('error' in resolveEvidenceJudgeWorkspace(duplicated, principal), true);
    const forged = evidence(); forged.workspaces[0]!.storage.owner.id = ROOT;
    assert.equal('error' in resolveEvidenceJudgeWorkspace(forged, principal), true);
    assert.equal('error' in resolveEvidenceJudgeWorkspace(evidence(), {...principal, workflowRunId: CHILD}), true);
});
