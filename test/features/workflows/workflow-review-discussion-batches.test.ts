import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {evaluateWorkflowCodeAsync, evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';

const workflow = z.object({steps: z.object({
    'discussion-apply': z.object({forEach: z.object({items: z.string()})}),
    'resolution-report': z.object({code: z.string(), with: z.record(z.string(), z.string())}),
})}).parse(load(readFileSync(path.resolve(__dirname,
    '../../../packages/scm/workflows/review/workflow.yaml'), 'utf8')));

void test('discussion application covers every decision in bounded batches', () => {
    const decisions = Array.from({length: 47}, (_, index) => ({discussionId: String(index)}));
    const scope = {inputs: {actions: 'apply'}, steps: {assessment: {output: {complete: true, decisions}}}};
    const expression = workflow.steps['discussion-apply'].forEach.items;
    const batches = z.array(z.object({start: z.number(), decisions: z.array(z.object({discussionId: z.string()}))}))
        .parse(evaluateWorkflowExpression(expression, scope));
    assert.deepEqual(batches.map(batch => batch.decisions.length), [20, 20, 7]);
    assert.deepEqual(batches.flatMap(batch => batch.decisions.map(decision => decision.discussionId)),
        decisions.map(decision => decision.discussionId));
    assert.deepEqual(evaluateWorkflowExpression(expression, {...scope, inputs: {actions: 'report_only'}}), []);
});

void test('an uncertain or missing discussion batch cannot report complete application', async () => {
    const step = workflow.steps['resolution-report'];
    const scope = (statuses: string[], missingKeys: string[] = []) => ({steps: {
        'discussion-apply': {output: {missingKeys, completed: statuses.map(value => ({output: {resolution: {
            status: value, errorCode: null, errorMessage: null, actionRefs: [],
        }}}))}},
    }});
    const report = async (statuses: string[], missingKeys: string[] = []) => {
        const environment = scope(statuses, missingKeys);
        const inputs = Object.fromEntries(Object.entries(step.with).map(([key, expression]) =>
            [key, evaluateWorkflowExpression(expression, environment)]));
        return z.object({status: z.string(), reasonCode: z.string()})
            .parse(await evaluateWorkflowCodeAsync(step.code, inputs));
    };
    assert.equal((await report(['applied', 'recovery_required'])).status, 'recovery_required');
    assert.deepEqual(await report(['applied'], ['20']), {status: 'not_applied', reasonCode: 'discussion_batch_incomplete'});
    assert.equal((await report(['applied', 'applied'])).status, 'applied');
    assert.equal((await report([])).status, 'skipped');
});
