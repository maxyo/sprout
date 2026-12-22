import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {EvalWorkflowEvidenceResponse} from '../overlay/src/eval/eval-workflow-evidence.schemas';
import {evaluateCheck, JudgeExecutionError, MAX_JUDGE_MATERIALS_BYTES, redactValue, type CheckContext, type JudgeClient} from './checks';

const ROOT = '4dab2d21-b12d-4be1-948b-a0f003018a42';
const NOW = '2026-09-15T18:00:00.000Z';
const SECRET = 'synthetic-eval-credential';

function evidence(): EvalWorkflowEvidenceResponse {
    return {
        rootRunId: ROOT, complete: true, truncated: false, missing: [],
        runs: [{runId: ROOT, parentRunId: null, workflowName: 'sample', status: 'completed', startedAt: NOW, finishedAt: NOW}],
        agents: [], modelDecisions: [], steps: [], memory: {entries: [], truncated: false}, workspaces: [],
    };
}

function context(overrides: Partial<CheckContext>): CheckContext {
    return {
        response: null, output: {ready: true}, gitlabStubState: null, workflowSteps: [],
        workflowEvidence: evidence(), agentRuns: [], agentRunsTruncated: false,
        agentMcpCalls: [], agentMcpCallsTruncated: false, trialIndex: 0, continuation: null,
        toolCalls: [], vars: {}, secrets: [SECRET], provider: 'codex', judge: null, judgePrincipal: null,
        ...overrides,
    };
}

function verdict(pass: boolean, reason: string): Awaited<ReturnType<JudgeClient['judge']>> {
    return {pass, reason, runId: 71, tokens: {input: 3, cachedInput: 0, output: 2},
        provider: 'codex', requestedRuntimeMode: 'agent', actualRuntimeMode: 'agent'};
}

void test('probe collection checks require implementation focus and exact relevant paths', async () => {
    const check = {
        kind: 'workflow_step_output_collection_contains' as const,
        stepId: 'probe-set',
        field: 'probes',
        where: {focus: 'implementation'},
        whereMatches: {'relevantPaths': '"path":"src/application/reserve-inventory\\.ts"'},
        minTimes: 1,
    };
    const good = context({workflowSteps: [{stepId: 'probe-set', status: 'completed', output: {
        probes: [{focus: 'implementation', relevantPaths: [
            {path: 'src/application/reserve-inventory.ts'},
            {path: 'src/application/reserve-inventory.ts.bak'},
        ]}],
    }}]});
    assert.equal((await evaluateCheck(check, good)).ok, true);
    assert.equal((await evaluateCheck(check, context({workflowSteps: [{stepId: 'probe-set', status: 'completed', output: {
        probes: [{focus: 'tests', relevantPaths: [{path: 'src/application/reserve-inventory.ts'}]}],
    }}]}))).ok, false);
    assert.equal((await evaluateCheck(check, context({workflowSteps: [{stepId: 'probe-set', status: 'completed', output: {
        probes: [{focus: 'implementation', relevantPaths: [{path: 'src/application/reserve-inventory.ts.bak'}]}],
    }}]}))).ok, false);
});

void test('workflow memory checks inspect final graph entries and fail closed on incomplete capture', async () => {
    const captured = evidence();
    captured.memory.entries = [
        {entity: 'ReviewFinding', id: 'finding-1', data: {fingerprint: 'abc', disposition: 'resolved', occurrences: 1},
            system: {trustTier: 'observed'}, createdAt: NOW, updatedAt: NOW},
        {entity: 'Task', id: 'task-1', data: {disposition: 'raised'}, system: {}, createdAt: NOW, updatedAt: NOW},
    ];
    const check = {kind: 'workflow_memory_contains', entity: 'ReviewFinding',
        where: {'data.fingerprint': 'abc', 'data.disposition': 'resolved', 'system.trustTier': 'observed'},
        whereMatches: {id: '^finding-'}, minTimes: 1, maxTimes: 1} as const;
    assert.equal((await evaluateCheck(check, context({workflowEvidence: captured}))).ok, true);
    assert.equal((await evaluateCheck({...check, where: {'data.disposition': 'raised'}, minTimes: 0, maxTimes: 0},
        context({workflowEvidence: captured}))).ok, true);
    assert.equal((await evaluateCheck(check, context({workflowEvidence: {...captured, memory: {entries: [], truncated: false}}}))).ok, false);
    assert.equal((await evaluateCheck({...check, minTimes: 0, maxTimes: 0}, context({workflowEvidence: null}))).ok, false);
    assert.equal((await evaluateCheck(check, context({workflowEvidence: {...captured, truncated: true}}))).ok, false);
});

void test('judge projections retain all selected attempts and requested outcome fields without unrelated payloads', async () => {
    const captured = evidence();
    for (let attempt = 1; attempt <= 2; attempt += 1) captured.steps.push({
        workflowRunId: ROOT, workflowName: 'sample', stateScope: `sample-${attempt}`, stepId: 'review',
        stepAttemptId: attempt, attempt, status: 'completed', kind: 'agent', toolName: null,
        startedAt: NOW, finishedAt: NOW, input: null, output: {approved: attempt === 2},
    });
    captured.steps.push({...captured.steps[0]!, stepAttemptId: 3, stepId: 'unrelated',
        output: {large: 'x'.repeat(MAX_JUDGE_MATERIALS_BYTES)}});
    let received: string | undefined;
    const result = await evaluateCheck({kind: 'llm_judge', rubric: 'Check review attempts',
        evidenceSections: ['steps', 'outcome'], evidenceSteps: [{workflowName: 'sample', stepId: 'review'},
            {workflowName: 'sample', stepId: 'optional-repair', required: false}], outputFields: ['review.approved']},
    context({workflowEvidence: captured, output: {review: {approved: true}, unrelated: 'x'.repeat(MAX_JUDGE_MATERIALS_BYTES)},
        judge: {async judge(_rubric, materials) {received = materials; return verdict(true, 'Checked');}}}));
    assert.equal(result.ok, true);
    assert.ok(received);
    const decoded = JSON.parse(received) as {steps: Array<{attempt: number}>; outcome: {result: unknown}};
    assert.deepEqual(decoded.steps.map(({attempt}) => attempt), [1, 2]);
    assert.deepEqual(decoded.outcome.result, {'review.approved': true});
    assert.equal(received.includes('unrelated'), false);
});

void test('judge projections fail before model invocation when a required step or result field is absent', async () => {
    for (const projection of [
        {evidenceSteps: [{workflowName: 'sample', stepId: 'missing'}]},
        {outputFields: ['review.missing']},
        {outputFields: ['__proto__.toString']},
    ]) {
        let called = false;
        const result = await evaluateCheck({kind: 'llm_judge', rubric: 'Check required evidence',
            evidenceSections: ['steps', 'outcome'], ...projection}, context({judge: {async judge() {
                called = true; return verdict(true, 'Should not run');
            }}}));
        assert.equal(result.ok, false);
        assert.equal(called, false);
        assert.match(result.detail ?? '', /Required judge/);
    }
});

for (const pass of [true, false]) {
    void test(`workflow judge rejects and redacts a credential-bearing ${pass ? 'passing' : 'failing'} verdict`, async () => {
        const result = await evaluateCheck({kind: 'llm_judge', label: 'report-safety', rubric: 'Check outcome',
            evidenceSections: ['outcome']}, context({judge: {async judge() {
            return verdict(pass, `Observed ${SECRET} in generated output`);
        }}}));
        assert.equal(result.ok, false);
        assert.equal(JSON.stringify(result).includes(SECRET), false);
        assert.match(result.detail ?? '', /credential/i);
        assert.equal(result.label, 'report-safety');
        assert.equal(result.judgeRunId, 71);
        assert.deepEqual(result.judgeTokens, {input: 3, cachedInput: 0, output: 2});
    });
}

void test('workflow judge redacts exception diagnostics without losing charged telemetry', async () => {
    const result = await evaluateCheck({kind: 'llm_judge', rubric: 'Check outcome', evidenceSections: ['outcome']},
        context({judge: {async judge() {
            throw new JudgeExecutionError(`provider error: ${SECRET}`, 71,
                {input: 3, cachedInput: 0, output: 2}, 'codex', 'agent', 'agent');
        }}}));
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes(SECRET), false);
    assert.match(result.detail ?? '', /\[REDACTED\]/);
    assert.equal(result.judgeRunId, 71);
});

void test('workflow judge redacts JSON-encoded transport diagnostics and retains charged metadata', async () => {
    const credential = 'synthetic-credential"with\\slash\nline';
    const result = await evaluateCheck({kind: 'llm_judge', rubric: 'Check outcome', evidenceSections: ['outcome']},
        context({secrets: [credential], judge: {async judge() {
            throw new JudgeExecutionError(`HTTP 500: ${JSON.stringify({error: credential})}`, 71,
                {input: 3, cachedInput: 0, output: 2}, 'codex', 'agent', 'agent');
        }}}));
    assert.equal(result.ok, false);
    assert.equal(result.detail, 'judge failed: HTTP 500: {"error":"[REDACTED]"}');
    assert.equal(JSON.stringify(result).includes('synthetic-credential'), false);
    assert.equal(result.judgeRunId, 71);
    assert.deepEqual(result.judgeTokens, {input: 3, cachedInput: 0, output: 2});
    assert.equal(result.judgeProvider, 'codex');
    assert.equal(result.judgeRequestedRuntimeMode, 'agent');
    assert.equal(result.judgeActualRuntimeMode, 'agent');
});

void test('workflow judge redacts secrets before JSON escaping evidence values', async () => {
    const escapedSecret = 'synthetic-credential"with\\escaped\ncharacters';
    let received: string | undefined;
    const result = await evaluateCheck({kind: 'llm_judge', rubric: 'Check outcome', evidenceSections: ['outcome']},
        context({output: {summary: `Observation ${escapedSecret}`}, secrets: [escapedSecret],
            judge: {async judge(_rubric, materials) {
                received = materials;
                return verdict(true, 'Checked');
            }}}));
    assert.equal(result.ok, true);
    assert.ok(received);
    const decoded = JSON.parse(received) as {outcome: {result: {summary: string}}};
    assert.equal(decoded.outcome.result.summary.includes(escapedSecret), false);
    assert.equal(decoded.outcome.result.summary, 'Observation [REDACTED]');
});

void test('workflow report and judge redaction removes known credentials from arbitrary record keys', async () => {
    const output = {metadata: {[`observation:${SECRET}`]: {safeField: 'keep evidence'}}};
    const redactedReport = redactValue(output, [SECRET]);
    assert.equal(JSON.stringify(redactedReport).includes(SECRET), false);
    assert.deepEqual(redactedReport, {metadata: {'observation:[REDACTED]': {safeField: 'keep evidence'}}});
    let received: string | undefined;
    const result = await evaluateCheck({kind: 'llm_judge', rubric: 'Check outcome', evidenceSections: ['outcome']},
        context({output, judge: {async judge(_rubric, materials) {
            received = materials;
            return verdict(true, 'Checked');
        }}}));
    assert.equal(result.ok, true);
    assert.ok(received);
    assert.equal(received.includes(SECRET), false);
});

void test('workflow judge never runs with missing or truncated required evidence', async () => {
    for (const missingEvidence of [null, {...evidence(), truncated: true}, {...evidence(), missing: ['required-field']}]) {
        let called = false;
        const result = await evaluateCheck({kind: 'llm_judge', rubric: 'Check outcome', evidenceSections: ['outcome']},
            context({workflowEvidence: missingEvidence, judge: {async judge() {
                called = true;
                return verdict(true, 'Should not run');
            }}}));
        assert.equal(result.ok, false);
        assert.equal(called, false);
    }
});

void test('workflow judge refuses an oversized selected payload without silently truncating or calling a judge', async () => {
    let called = false;
    const result = await evaluateCheck({kind: 'llm_judge', rubric: 'Check outcome', evidenceSections: ['outcome']},
        context({output: {text: 'x'.repeat(MAX_JUDGE_MATERIALS_BYTES)}, judge: {async judge() {
            called = true;
            return verdict(true, 'Should not run');
        }}}));
    assert.equal(result.ok, false);
    assert.equal(called, false);
    assert.match(result.detail ?? '', /Evidence was not truncated/);
});

void test('workflow judge requires a captured repository snapshot before judging repository evidence', async () => {
    let called = false;
    const result = await evaluateCheck({kind: 'llm_judge', rubric: 'Inspect repository', evidenceSections: ['repository']},
        context({judge: {async judge() {
            called = true;
            return verdict(true, 'Should not run');
        }}}));
    assert.equal(result.ok, false);
    assert.equal(called, false);
    assert.match(result.detail ?? '', /repository evidence is unavailable/);
});

void test('memory materials preserve saved and delivered evidence once when full steps are also selected', async () => {
    const captured = evidence();
    captured.memory.entries.push({entity: 'Task', id: 'task:example', data: {requirement: 'Keep upload contracts'},
        system: {source: 'workflow'}, createdAt: NOW, updatedAt: NOW});
    captured.steps.push({workflowRunId: ROOT, workflowName: 'sample', stateScope: 'sample', stepId: 'author',
        stepAttemptId: 1, attempt: 1, status: 'completed', kind: 'agent', toolName: null,
        startedAt: NOW, finishedAt: NOW, input: {memoryContext: 'Keep upload contracts'}, output: null});
    for (const includeSteps of [true, false]) {
        let received: string | undefined;
        const result = await evaluateCheck({kind: 'llm_judge', rubric: 'Check memory delivery',
            evidenceSections: includeSteps ? ['memory', 'steps'] : ['memory']},
        context({workflowEvidence: captured, judge: {async judge(_rubric, materials) {
            received = materials;
            return verdict(true, 'Checked');
        }}}));
        assert.equal(result.ok, true);
        assert.ok(received);
        const decoded = JSON.parse(received) as {
            memory: {entries: unknown[]; steps?: unknown[]}; steps?: unknown[];
        };
        assert.deepEqual(decoded.memory.entries, captured.memory.entries);
        assert.deepEqual(includeSteps ? decoded.steps : decoded.memory.steps, captured.steps);
        assert.equal(includeSteps ? decoded.memory.steps : decoded.steps, undefined);
    }
});

void test('automatic memory delivery excludes two large repair contexts while preserving graph and tool receipts', async () => {
    const captured = evidence();
    const entry = {entity: 'ScmRepository', id: 'repository-1', data: {path: 'sprout/example'},
        system: {trustTier: 'observed', sourceRunId: ROOT}, createdAt: NOW, updatedAt: NOW};
    captured.memory.entries = [entry];
    const memoryContext = JSON.stringify({hits: [{entity: entry.entity, id: entry.id,
        data: entry.data, trustTier: 'observed'}]});
    const baseStep = {workflowRunId: ROOT, workflowName: 'sample', stateScope: 'sample',
        attempt: 1, status: 'completed' as const, startedAt: NOW, finishedAt: NOW};
    captured.steps.push({...baseStep, stepId: 'remember', stepAttemptId: 1, kind: 'tool', toolName: 'memory_remember',
        input: {candidates: [{entity: entry.entity, data: entry.data}]},
        output: {entries: [entry], relations: [], memoryDefinitionDigest: 'sha256:fixture'}});
    captured.steps.push({...baseStep, stepId: 'recall', stepAttemptId: 2, kind: 'tool', toolName: 'memory_recall',
        input: {entities: [entry.entity], query: 'sprout/example'},
        output: {hits: [entry], hitCount: 1, relations: [], contextJson: memoryContext}});
    for (let attempt = 1; attempt <= 2; attempt += 1) captured.steps.push({...baseStep,
        stateScope: `sample-repair-${attempt}`, stepId: 'author', stepAttemptId: attempt + 2, attempt,
        kind: 'agent', toolName: null,
        input: {memoryContext, 'repairContext.plan.summary': 'plan '.repeat(600),
            'repairContext.review.audit.findings': [{description: 'finding '.repeat(750)}]},
        output: {summary: 'summary '.repeat(375), decisions: [{decision: 'decision '.repeat(750)}],
            verificationNotes: Array<string>(3).fill('check '.repeat(330))}});
    captured.steps.push({...baseStep, stepId: 'unrelated', stepAttemptId: 5, kind: 'agent', toolName: null,
        input: {memoryContextHint: 'A similarly named field is not delivered memory'}, output: null});
    const before = JSON.stringify(captured);
    assert.ok(Buffer.byteLength(before, 'utf8') > MAX_JUDGE_MATERIALS_BYTES);
    let received = '';
    const judge: JudgeClient = {async judge(_rubric, materials) {
        received = materials; return verdict(true, 'Stored and delivered evidence checked');
    }};
    const check = {kind: 'llm_judge', rubric: 'Check memory delivery', evidenceSections: ['memory']} as const;
    assert.equal((await evaluateCheck(check, context({workflowEvidence: captured, judge}))).ok, true);
    assert.ok(Buffer.byteLength(received, 'utf8') < 8 * 1024);
    const material = JSON.parse(received) as {memory: {entries: unknown[]; steps: EvalWorkflowEvidenceResponse['steps']}};
    assert.deepEqual(material.memory.entries, [entry]);
    assert.deepEqual(material.memory.steps.slice(0, 2), captured.steps.slice(0, 2));
    assert.deepEqual(material.memory.steps.slice(2).map(({input, output}) => ({input, output})), [
        {input: {memoryContext}, output: null}, {input: {memoryContext}, output: null},
    ]);
    assert.equal(JSON.stringify(captured), before, 'Full report evidence must remain unchanged');

    let called = false;
    const failClosedJudge: JudgeClient = {async judge() {called = true; return verdict(true, 'Must not run');}};
    const explicit = await evaluateCheck({...check, evidenceSections: ['memory', 'steps'],
        evidenceSteps: [{workflowName: 'sample', stepId: 'author'}]},
    context({workflowEvidence: captured, judge: failClosedJudge}));
    assert.equal(explicit.ok, false);
    assert.match(explicit.detail ?? '', /exceeding.*Evidence was not truncated/u);
    assert.equal(called, false, 'Explicit step projections retain their complete selected inputs and outputs');
    for (const incomplete of [
        {...captured, truncated: true},
        {...captured, missing: ['agent_memory_input_missing:3']},
    ]) {
        const result = await evaluateCheck(check, context({workflowEvidence: incomplete, judge: failClosedJudge}));
        assert.equal(result.ok, false);
        assert.equal(called, false);
    }
});
