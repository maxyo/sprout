import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load as loadYaml} from 'js-yaml';
import {evaluateCheck, type CheckContext} from './checks';
import {parseEvalCase} from './case-schema';

const ROOT = path.resolve(__dirname, '../../..');
const CASE_ROOT = path.join(ROOT, 'packages/scm/workflows/plan/evals');

void test('memory plan case selects the persisted forEach missingKeys output', async () => {
    const read = (name: string): unknown => loadYaml(
        fs.readFileSync(path.join(CASE_ROOT, name), 'utf8'),
    );
    const evalCase = parseEvalCase(read('memory-plan-answered-question-remembered.case.yaml'), {
        workflowOwnerName: 'plan-task',
        loadCaseFile: read,
    });
    assert.equal(evalCase.type, 'workflow');
    if (evalCase.type !== 'workflow') return;
    const workflow = loadYaml(fs.readFileSync(
        path.join(ROOT, 'packages/scm/workflows/plan/workflow.yaml'),
        'utf8',
    )) as {steps?: Record<string, unknown>};
    assert.ok(workflow.steps?.['remember-decisions'] !== undefined);
    assert.ok(evalCase.prelude !== undefined);
    const check = evalCase.prelude.checks.find((entry) =>
        entry.kind === 'workflow_step_output_equals'
        && entry.stepId === 'remember-decisions'
        && entry.field === 'missingKeys');
    assert.ok(check !== undefined && check.kind === 'workflow_step_output_equals');
    const context: CheckContext = {
        response: null,
        output: null,
        workflowOutcome: null,
        gitlabStubState: null,
        workflowSteps: [{
            stepId: 'remember-decisions',
            status: 'completed',
            output: {completed: [], missingKeys: []},
        }],
        agentRuns: [],
        agentRunsTruncated: false,
        agentMcpCalls: [],
        agentMcpCallsTruncated: false,
        trialIndex: 0,
        continuation: null,
        toolCalls: [],
        vars: {},
        secrets: [],
        provider: 'codex',
        judge: null,
        judgePrincipal: null,
    };
    assert.equal((await evaluateCheck(check, context)).ok, true);
    assert.equal((await evaluateCheck(check, {
        ...context,
        workflowSteps: [{...context.workflowSteps[0], output: {completed: [], missing: []}}],
    })).ok, false);
});
