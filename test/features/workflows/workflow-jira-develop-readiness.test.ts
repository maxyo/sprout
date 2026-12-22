import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';
import {resolveWorkflowValue} from '../../../src/features/workflows/engine/data-transfer';
import {executeWorkflowScript} from '../../../src/features/workflows/engine/workflow-script-runtime';

const workflow = z.object({steps: z.object({
    'verification-state': z.object({code: z.string(), with: z.record(z.string(), z.string())}),
    finalize: z.object({when: z.string()}),
    ready: z.object({value: z.string()}),
    develop: z.object({after: z.array(z.string())}),
    'review-loop': z.object({after: z.array(z.string())}),
    'progress-start': z.object({tool: z.string(), after: z.array(z.string())}),
    'progress-review': z.object({tool: z.string(), with: z.object({mergeRequestUrl: z.string()})}),
    'progress-result': z.object({tool: z.string(), with: z.object({text: z.string()})}),
})}).parse(load(readFileSync(path.resolve(__dirname,
    '../../../packages/jira/workflows/jira-develop/workflow.yaml'), 'utf8')));

function context(status = 'success', head = 'reviewed-head', conflicts = false) {
    const observation = {state: 'opened', headSha: head, requiredChecksPresent: status !== 'unknown',
        checksStatus: status, hasConflicts: conflicts, draft: false, detailedMergeStatus: 'mergeable'};
    const scope = {inputs: {draft: false}, steps: {
        'verification-state': {output: {auditAccepted: false, ciReady: false}}, 'source-current': {output: true},
        'final-change': {output: {observation, reviewState: {unresolvedResolvableDiscussionIds: []}}},
        'confirmed-change': {output: {observation}}, finalize: {report: {status: 'applied'}},
        'review-loop': {output: {accumulator: {accepted: true, ci: {headSha: 'reviewed-head'}, review: {reviewedRevision: {commitSha: 'reviewed-head'}}}}},
    }};
    const step = workflow.steps['verification-state'];
    scope.steps['verification-state'].output = z.object({auditAccepted: z.boolean(), ciReady: z.boolean()})
        .parse(executeWorkflowScript(step.code, {inputs: resolveWorkflowValue(step.with, scope)}, 'code'));
    return scope;
}

void test('Jira develop requires actual successful CI and no conflicts before finalization', () => {
    for (const status of ['failed', 'pending', 'running', 'unknown']) {
        const scope = context(status);
        assert.equal(scope.steps['verification-state'].output.ciReady, false);
        assert.equal(evaluateWorkflowExpression(workflow.steps.ready.value, scope), false);
    }
    assert.equal(context().steps['verification-state'].output.ciReady, true);
    assert.equal(context('success', 'reviewed-head', true).steps['verification-state'].output.ciReady, false);
    const scope = context(); scope.steps['verification-state'].output.ciReady = false;
    assert.equal(evaluateWorkflowExpression(workflow.steps.finalize.when, scope), false);
});

void test('Jira develop final readback binds readiness to the independently reviewed revision', () => {
    assert.equal(evaluateWorkflowExpression(workflow.steps.ready.value, context()), true);
    const awaitingApproval = context(); awaitingApproval.steps['confirmed-change'].output.observation.detailedMergeStatus = 'not_approved';
    assert.equal(evaluateWorkflowExpression(workflow.steps.ready.value, awaitingApproval), false);
    assert.equal(evaluateWorkflowExpression(workflow.steps.ready.value, context('success', 'new-unreviewed-head')), false);
});

void test('Jira verification state rejects a review for another head even when CI is green', () => {
    const scope = context();
    scope.steps['review-loop'].output.accumulator.review.reviewedRevision.commitSha = 'older-head';
    const step = workflow.steps['verification-state'];
    assert.deepEqual(executeWorkflowScript(step.code, {inputs: resolveWorkflowValue(step.with, scope)}, 'code'), {auditAccepted: false, ciReady: false});
});

void test('Jira development publishes progress before implementation, review and the final outcome', () => {
    for (const id of ['progress-start', 'progress-review', 'progress-result'] as const) {
        assert.equal(workflow.steps[id].tool, 'upsert_jira_progress_block');
    }
    assert.deepEqual(workflow.steps['progress-start'].after, ['start']);
    assert.deepEqual(workflow.steps.develop.after, ['progress-start']);
    assert.deepEqual(workflow.steps['review-loop'].after, ['progress-review']);
    const url = 'https://git.example.com/team/service/-/merge_requests/86';
    assert.equal(evaluateWorkflowExpression(workflow.steps['progress-review'].with.mergeRequestUrl, {
        steps: {develop: {output: {implementation: {state: 'changed', change: {webUrl: url}}}}},
    }), url);
    assert.equal(evaluateWorkflowExpression(workflow.steps['progress-result'].with.text, {
        steps: {result: {output: {commentText: 'Reviewed and CI passed.'}}},
    }), 'Reviewed and CI passed.');
});
