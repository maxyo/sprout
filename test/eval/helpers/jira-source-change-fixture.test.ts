import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load as loadYaml} from 'js-yaml';
import {z} from 'zod';
import {JiraTaskIntakeSchema} from '../../../packages/jira/src/contracts/planning.schemas';

void test('source-change case pins truthful intake and the old/new observations around the guard', () => {
    const directory = path.resolve(__dirname, '../../../packages/jira/workflows/jira-plan-task/evals');
    const evalCase = z.object({
        agentOutputs: z.object({'task-intake': z.string()}),
        jira: z.object({issues: z.array(z.object({description: z.string(), editOnRead: z.object({ordinal: z.number(), description: z.string()})}))}),
        checks: z.array(z.object({kind: z.string(), stepId: z.string().optional(), field: z.string().optional(), value: z.unknown().optional()})),
    }).parse(loadYaml(readFileSync(path.join(directory, 'jira-plan-source-changed-not-published.case.yaml'), 'utf8')));
    const intake = JiraTaskIntakeSchema.parse(JSON.parse(readFileSync(path.resolve(directory, evalCase.agentOutputs['task-intake']), 'utf8')));
    const issue = evalCase.jira.issues[0];
    assert.ok(issue);
    assert.equal(issue.editOnRead.ordinal, 2);
    assert.notEqual(issue.description, issue.editOnRead.description);
    assert.deepEqual(intake.missingInformation, []);
    for (const statement of intake.statements) assert.ok(issue.description.includes(statement.sourceQuote));
    assert.ok(evalCase.checks.some((check) => check.kind === 'workflow_step_output_equals' && check.stepId === 'guard' && check.field === undefined && check.value === false));
    assert.ok(evalCase.checks.some((check) => check.kind === 'workflow_step_output_equals' && check.stepId === 'observe' && check.field === 'task.description' && check.value === issue.description));
    assert.ok(evalCase.checks.some((check) => check.kind === 'workflow_step_output_equals' && check.stepId === 're-observe' && check.field === 'task.description' && check.value === issue.editOnRead.description));
});
