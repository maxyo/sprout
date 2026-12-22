import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load as loadYaml} from 'js-yaml';
import {loadProjectEvalCases} from './case-loader';
import type {EvalCase, WorkflowEvalCase} from './case-schema';

const ROOT = path.resolve(__dirname, '../../..');

function isJiraWorkflowCase(evalCase: EvalCase): evalCase is WorkflowEvalCase {
    return evalCase.type === 'workflow'
        && typeof evalCase.workflow !== 'string'
        && (evalCase.workflow.name === 'jira-develop' || evalCase.workflow.name === 'jira-plan-task');
}

void test('Jira workflow cases provide every declared Atlassian root binding', () => {
    const cases = loadProjectEvalCases({
        centralCasesDir: path.join(ROOT, 'test/eval/cases'),
        workflowCatalogRoot: path.join(ROOT, 'packages'),
        filters: {cases: null, agents: null, providers: null, suites: null, includePending: true},
    }).filter(isJiraWorkflowCase);
    assert.equal(cases.length, 11);
    for (const evalCase of cases) {
        const workflowPath = evalCase.workflow.name === 'jira-develop'
            ? path.join(ROOT, 'packages/jira/workflows/jira-develop/workflow.yaml')
            : path.join(ROOT, 'packages/jira/workflows/jira-plan-task/workflow.yaml');
        const workflow = loadYaml(fs.readFileSync(workflowPath, 'utf8')) as {
            integrations?: Record<string, string>;
        };
        if (workflow.integrations?.knowledge !== 'confluence') continue;
        assert.ok(evalCase.confluence !== undefined, `${evalCase.id} lacks Confluence fixture`);
        assert.equal(evalCase.confluence.connectionAlias, 'eval');
        assert.ok(evalCase.confluence.pages.length > 0, `${evalCase.id} has no bindable Confluence page`);
    }
});

void test('Jira develop happy path declares synthetic success CI for post-push polling', () => {
    const cases = loadProjectEvalCases({
        centralCasesDir: path.join(ROOT, 'test/eval/cases'),
        workflowCatalogRoot: path.join(ROOT, 'packages'),
        filters: {cases: null, agents: null, providers: null, suites: null, includePending: false},
    });
    const evalCase = cases.find((entry) => entry.id === 'jira-develop-plans-when-issue-has-none');
    assert.ok(evalCase !== undefined && evalCase.type === 'workflow');
    if (evalCase === undefined || evalCase.type !== 'workflow') return;
    assert.deepEqual(evalCase.gitlab?.scenario.pipelines, [{id: 1, status: 'success'}]);
});
