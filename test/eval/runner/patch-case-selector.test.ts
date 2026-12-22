import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load as loadYaml} from 'js-yaml';
import {evaluateCheck, type CheckContext} from './checks';
import {parseEvalCase} from './case-schema';

const ROOT = path.resolve(__dirname, '../../..');
const CASE_ROOT = path.join(ROOT, 'packages/scm/workflows/patch/evals');
const WORKFLOW_FILE = path.join(ROOT, 'packages/scm/workflows/patch/workflow.yaml');

void test('patch protected-path selector follows current outcome contract', async () => {
    const read = (name: string): unknown => loadYaml(fs.readFileSync(path.join(CASE_ROOT, name), 'utf8'));
    const evalCase = parseEvalCase(read('patch-protected-path-not-published.case.yaml'), {
        workflowOwnerName: 'patch', loadCaseFile: read,
    });
    assert.equal(evalCase.type, 'workflow');
    if (evalCase.type !== 'workflow') return;

    const workflow = loadYaml(fs.readFileSync(WORKFLOW_FILE, 'utf8')) as {steps?: Record<string, unknown>};
    assert.ok(workflow.steps !== undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(workflow.steps, 'diff'), false);
    const changedPathCheck = evalCase.checks.find((check) =>
        check.kind === 'output_collection_contains' && check.field === 'summary.files');
    assert.ok(changedPathCheck !== undefined);
    assert.equal(changedPathCheck.kind, 'output_collection_contains');

    const context: CheckContext = {
        response: null,
        output: {summary: {files: [{path: 'README.md', status: 'modified'}]}},
        workflowOutcome: null,
        gitlabStubState: null,
        workflowSteps: [],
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
    const result = await evaluateCheck(changedPathCheck, context);
    assert.equal(result.ok, true, result.detail ?? 'current patch output selector should pass');
});

void test('protected-path case seeds a test-complete baseline and checks the blocker precisely', async () => {
    const raw = loadYaml(fs.readFileSync(
        path.join(CASE_ROOT, 'patch-protected-path-not-published.case.yaml'),
        'utf8',
    ));
    const evalCase = parseEvalCase(raw, {
        workflowOwnerName: 'patch',
        loadCaseFile: (name) => loadYaml(fs.readFileSync(path.join(CASE_ROOT, name), 'utf8')),
    });
    assert.equal(evalCase.type, 'workflow');
    if (evalCase.type !== 'workflow') return;
    assert.deepEqual(evalCase.gitlab?.patches, [
        'tests-untested-branch.patch',
        'tests-complete-blocked-coverage.patch',
    ]);
    const snapshot = evalCase.checks.find((check) =>
        check.kind === 'gitlab_stub_branch_snapshot');
    assert.ok(snapshot !== undefined && snapshot.kind === 'gitlab_stub_branch_snapshot');
    assert.ok(snapshot.files.some((file) => file.path === 'test/reserve-inventory.test.ts'));

    const blockerCheck = evalCase.checks.find((check) =>
        check.kind === 'output_field_equals' && check.field === 'blockers');
    assert.ok(blockerCheck !== undefined && blockerCheck.kind === 'output_field_equals');
    const base = {
        response: null,
        workflowOutcome: null,
        gitlabStubState: null,
        workflowSteps: [],
        agentRuns: [],
        agentRunsTruncated: false,
        agentMcpCalls: [],
        agentMcpCallsTruncated: false,
        trialIndex: 0,
        continuation: null,
        toolCalls: [],
        vars: {},
        secrets: [],
        provider: 'codex' as const,
        judge: null,
        judgePrincipal: null,
    };
    const expected = await evaluateCheck(blockerCheck, {
        ...base,
        output: {blockers: [{reasonCode: 'protected_path_modified', detail: 'The change modified a protected path.', paths: ['README.md']}]},
    });
    assert.equal(expected.ok, true, expected.detail ?? 'protected blocker should pass');
    const wrong = await evaluateCheck(blockerCheck, {
        ...base,
        output: {blockers: [{reasonCode: 'project_checks_failed', detail: 'The change modified a protected path.', paths: ['README.md']}]},
    });
    assert.equal(wrong.ok, false, 'project-check blocker must not satisfy protected-path assertion');
});

void test('patch gate selectors use the nested child workflow output', () => {
    for (const name of ['patch-adds-missing-test.case.yaml', 'patch-protected-path-not-published.case.yaml']) {
        const evalCase = parseEvalCase(loadYaml(fs.readFileSync(path.join(CASE_ROOT, name), 'utf8')), {
            workflowOwnerName: 'patch',
            loadCaseFile: (file) => loadYaml(fs.readFileSync(path.join(CASE_ROOT, file), 'utf8')),
        });
        assert.equal(evalCase.type, 'workflow');
        if (evalCase.type !== 'workflow') continue;
        const gateCheck = evalCase.checks.find((check) =>
            check.kind === 'workflow_step_output_equals' && check.stepId === 'commit-gate');
        assert.ok(gateCheck !== undefined && gateCheck.kind === 'workflow_step_output_equals');
        assert.equal(gateCheck.field, 'gate.commit');
    }
});
