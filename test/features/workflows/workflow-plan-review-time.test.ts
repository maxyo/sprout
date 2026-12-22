import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';

const planRoot = path.resolve(__dirname, '../../../packages/scm/workflows/plan');
const reviewSource = z.object({steps: z.object({verdict: z.object({
    value: z.object({reviewedAt: z.string()}),
})})}).parse(load(readFileSync(path.join(planRoot, 'review/workflow.yaml'), 'utf8')));
const planSource = z.object({steps: z.object({plan: z.object({
    value: z.object({approval: z.object({decidedAt: z.string()})}),
})})}).parse(load(readFileSync(path.join(planRoot, 'workflow.yaml'), 'utf8')));

void test('plan approval timestamps come from the final completed reviewer and planning attempt', () => {
    const reviewedAt = '2026-09-16T03:59:47.516Z';
    const decidedAt = '2026-09-16T03:59:48.100Z';
    const scope = {
        run: {startedAt: '2026-09-16T03:50:30.036Z'},
        steps: {
            draft: {runtime: {finishedAt: reviewedAt}},
            'plan-loop': {runtime: {finishedAt: decidedAt}},
        },
    };
    assert.equal(evaluateWorkflowExpression(reviewSource.steps.verdict.value.reviewedAt, scope), reviewedAt);
    assert.equal(evaluateWorkflowExpression(planSource.steps.plan.value.approval.decidedAt, scope), decidedAt);
    scope.steps.draft.runtime.finishedAt = '2026-09-16T04:01:47.000Z';
    assert.equal(evaluateWorkflowExpression(reviewSource.steps.verdict.value.reviewedAt, scope), scope.steps.draft.runtime.finishedAt);
});

void test('plan verdict and approval cannot substitute run start when completion evidence is absent', () => {
    const scope = {
        run: {startedAt: '2026-09-16T03:50:30.036Z'},
        steps: {draft: {runtime: {finishedAt: null}}, 'plan-loop': {runtime: {finishedAt: null}}},
    };
    assert.throws(() => evaluateWorkflowExpression(reviewSource.steps.verdict.value.reviewedAt, scope), /completion timestamp is missing/iu);
    assert.throws(() => evaluateWorkflowExpression(planSource.steps.plan.value.approval.decidedAt, scope), /completion timestamp is missing/iu);
});
