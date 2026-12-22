import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SproutTask} from '../src/contracts';
import {featureBenchTask} from '../src/task-adapter';
import {
    actionableFindings,
    patchInputs,
    planReviewApproved,
    planTaskInputs,
    reviewedPlanningOutputs,
    reviewInputs,
} from '../src/workflow-inputs';

void test('composed planning output exposes the reviewed plan', () => {
    const output = reviewedPlanningOutputs({
        planTask: {plan: {id: 'plan'}},
        planReview: {status: 'approved'},
    });

    assert.deepEqual(output, {
        planTask: {plan: {id: 'plan'}},
        planReview: {status: 'approved'},
    });
});

void test('plan inputs carry the canonical FeatureBench statement as a document', () => {
    const documents = [{title: 'Problem', url: null, content: 'Full statement'}];
    assert.deepEqual(planTaskInputs(taskFixture(), 'owner/project', documents).documents, documents);
});

void test('only a complete approved plan review passes the gate', () => {
    const approved = {
        status: 'approved', reasonCode: 'plan_approved', nextAction: 'none', coverageComplete: true,
    };
    assert.equal(planReviewApproved(approved), true);
    assert.equal(planReviewApproved({...approved, coverageComplete: false}), false);
});

void test('review and patch inputs preserve required test IDs and confirmed findings only', () => {
    const task = taskFixture();
    const approved = {
        plan: {
            testing: {cases: [{id: 'test-1'}]},
            steps: [{affectedPaths: ['src/a.ts', 'test/a.test.ts']}],
        },
    };
    const review = reviewInputs(task, 'owner/project', 7, approved);
    assert.deepEqual(
        (review.plan as Record<string, unknown>).requiredTestCaseIds,
        ['test-1'],
    );
    const findings = actionableFindings({review: {audit: {findings: [
        {disposition: 'confirmed', requiresAction: true, severity: 'high', title: 'Bug', description: 'Fix it', path: 'src/a.ts', line: 4},
        {disposition: 'refuted', requiresAction: true, severity: 'high', title: 'No', description: 'Ignore'},
    ]}}});
    assert.equal(findings.length, 1);
    assert.deepEqual(patchInputs('owner/project', 7, findings, approved).allowedPaths, [
        'src/a.ts', 'test/a.test.ts',
    ]);
});

void test('oversized fix instructions fail instead of being silently truncated', () => {
    assert.throws(() => patchInputs('owner/project', 7, [{
        severity: 'high', title: 'Bug', description: 'x'.repeat(32_000), path: null, line: null,
    }], {plan: {steps: []}}), /maximum is 32000/u);
});

function taskFixture(): SproutTask {
    return featureBenchTask({
        instance_id: 'owner__repo-1-lv1',
        problem_statement: 'Implement it.',
        image_name: 'featurebench/example:latest',
        level: 1,
        repo: 'owner/repo',
        FAIL_TO_PASS: [],
        PASS_TO_PASS: [],
    }, 'a'.repeat(64));
}
