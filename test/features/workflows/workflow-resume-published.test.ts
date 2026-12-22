import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {evaluateWorkflowExpression as evaluate} from '../../../src/features/workflows/engine/expression';
const read = (name: string): unknown => load(readFileSync(path.resolve(__dirname, '../../../packages', name), 'utf8'));
const assertions = z.array(z.object({items: z.array(z.string())}));
const jira = z.object({steps: z.object({
    'resume-guard': z.object({assert: assertions}),
    plan: z.object({when: z.string()}),
    start: z.object({after: z.array(z.string())}),
})}).parse(read('jira/workflows/jira-develop/workflow.yaml'));
const develop = z.object({steps: z.object({
    'source-binding': z.object({assert: assertions}),
    implement: z.object({when: z.string()}),
    'published-checks': z.object({when: z.string(), with: z.object({checks: z.array(z.string())})}),
    'implementation-result': z.object({assert: assertions}),
})}).parse(read('scm/workflows/develop/workflow.yaml'));
void test('published continuation rejects a stale plan or implicit branch without replanning', () => {
    const input = {resumePublishedChange: true, branchName: 'ACME-5897/work', repository: 'acme/mobile-app'};
    const steps = {stored: {output: {usable: true}}, observe: {output: {storedPlan: {repository: 'acme/mobile-app'}}}};
    const check = (inputs: object, usable: boolean) => evaluate(jira.steps['resume-guard'].assert[0].items[0], {inputs, steps: {...steps, stored: {output: {usable}}}});
    assert.equal(check(input, true), true);
    assert.equal(check(input, false), false);
    assert.equal(check({...input, branchName: null}, true), false);
    assert.equal(check({...input, repository: 'other/repository'}, true), false);
    assert.equal(evaluate(jira.steps.plan.when, {inputs: input, steps: {stored: {output: {usable: false}}}}), false);
    assert.ok(jira.steps.start.after.includes('resume-guard'));
    assert.equal(evaluate(develop.steps.implement.when, {inputs: input}), false);
    assert.equal(evaluate(develop.steps['published-checks'].when, {inputs: input}), true);
    assert.deepEqual(develop.steps['published-checks'].with.checks, ['build', 'lint', 'test']);
    assert.equal(evaluate(develop.steps.implement.when, {inputs: {resumePublishedChange: false}}), true);
});
void test('published continuation requires an open MR at the exact observed feature head', () => {
    const guard = develop.steps['source-binding'].assert.at(-1)!.items[0];
    const observation = {branchExists: true, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), existingPullRequest: {state: 'opened', headSha: 'a'.repeat(40)}};
    const check = (change: object) => evaluate(guard, {inputs: {resumePublishedChange: true}, steps: {observe: {output: {observation: {...observation, ...change}}}}});
    assert.equal(check({}), true);
    assert.equal(check({branchExists: false}), false);
    assert.equal(check({existingPullRequest: null}), false);
    assert.equal(check({existingPullRequest: {state: 'closed', headSha: observation.headSha}}), false);
    assert.equal(check({existingPullRequest: {state: 'opened', headSha: 'c'.repeat(40)}}), false);
});
void test('published continuation rejects dirty, moved, truncated and out-of-scope checkouts', () => {
    const guard = develop.steps['implementation-result'].assert[0].items[0];
    const inspection = {head: 'a'.repeat(40), dirty: false, changedPathsTruncated: false, errors: [], changedPaths: ['app/File.kt']};
    const inputs = {resumePublishedChange: true, plan: {steps: [{affectedPaths: ['app/File.kt', '.gitlab-ci.yml']}]}, protectedPaths: ['.gitlab-ci.yml']};
    const check = (changes: object) => evaluate(guard, {inputs, steps: {observe: {output: {observation: {headSha: inspection.head}}}, 'published-workspace': {output: {inspection: {...inspection, ...changes}}}}});
    assert.equal(check({}), true);
    for (const changes of [{dirty: true}, {head: 'b'.repeat(40)}, {changedPathsTruncated: true}, {errors: ['read failed']}, {changedPaths: ['other/File.kt']}, {changedPaths: ['.gitlab-ci.yml']}]) assert.equal(check(changes), false);
});
