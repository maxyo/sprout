import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {parseEvalCase} from './case-schema';
import {evaluateCheck, type CheckContext} from './checks';

void test('republished plans allow a mandatory approved review without accepting a refused or missing decision', async () => {
    const caseDirectory = path.resolve(__dirname, '../../../packages/jira/workflows/jira-plan-task/evals');
    const evalCase = parseEvalCase(load(readFileSync(path.join(caseDirectory,
        'jira-plan-republish-replaces-block.case.yaml'), 'utf8')), {
        workflowOwnerName: 'jira-plan-task',
        loadCaseFile: (relativePath): unknown => JSON.parse(readFileSync(path.resolve(caseDirectory, relativePath), 'utf8')),
    });
    assert.ok(evalCase.type === 'workflow');
    const checks = evalCase.checks.filter((check) =>
        (check.kind === 'output_field_matches' && check.field === 'plan.approval.status')
        || (check.kind === 'jira_stub_issue_description_contains' && check.pattern.includes('reviewed and approved')));
    assert.equal(checks.length, 2);
    for (const {status, description, expected} of [
        {status: 'approved', description: 'Complexity medium · reviewed and approved', expected: true},
        {status: 'exempt', description: 'Complexity low · exempt from independent review (scope local, criticality low, confidence medium)', expected: true},
        {status: 'changes_requested', description: 'reviewed — changes requested', expected: false},
        {status: 'changes_requested', description: 'reviewed and approved', expected: false},
        {status: 'approved', description: 'The plan was published.', expected: false},
    ]) {
        const context: CheckContext = {
            response: null, output: {plan: {approval: {status}}},
            gitlabStubState: null, workflowSteps: [], agentRuns: [], agentRunsTruncated: false,
            agentMcpCalls: [], agentMcpCallsTruncated: false, trialIndex: 0, continuation: null,
            toolCalls: [], vars: {}, secrets: [], provider: 'codex', judge: null, judgePrincipal: null,
            jiraStubState: {issues: [{key: 'FUL-504', summary: 'Plan replacement', description,
                status: 'To Do', reporter: 'eval-reporter', remoteLinks: [], comments: [],
                properties: {}, transitions: []}], mutations: [], requests: []},
        };
        const results = await Promise.all(checks.map((check) => evaluateCheck(check, context)));
        assert.equal(results.every(({ok}) => ok), expected, JSON.stringify({status, description, results}));
    }
});
