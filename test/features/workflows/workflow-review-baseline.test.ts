import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {evaluateWorkflowCodeAsync, evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';

const workflow = z.object({steps: z.object({
    'review-baseline': z.object({code: z.string(), with: z.record(z.string(), z.string())}),
    audit: z.object({when: z.string()}),
})}).parse(load(readFileSync(path.resolve(__dirname,
    '../../../packages/scm/workflows/review/workflow.yaml'), 'utf8')));
const change = {provider: 'gitlab', repository: 'sprout/review', changeNumber: 7};
const head = 'a'.repeat(40);
const olderHead = 'b'.repeat(40);
const contextHash = `sha256:${'c'.repeat(64)}`;
const record = (data: Record<string, unknown> = {}) => ({entity: 'ScmReviewRecord', data: {
    ...change, status: 'approved', headSha: head, reviewedAt: '2026-09-19T00:00:00Z', contextHash, ...data,
}});

async function baseline(hits: unknown[], marker: string | null = head): Promise<unknown> {
    const scope = {inputs: {change}, steps: {
        observe: {output: {observation: {headSha: head}, reviewState: {lastReviewedHeadSha: marker}}},
        'review-memory': {output: {hits}}, 'review-context': {output: contextHash},
    }};
    const step = workflow.steps['review-baseline'];
    const inputs = Object.fromEntries(Object.entries(step.with)
        .map(([key, expression]) => [key, evaluateWorkflowExpression(expression, scope)]));
    return evaluateWorkflowCodeAsync(step.code, inputs);
}

void test('a published finding marker alone cannot establish an approved delta baseline', async () => {
    assert.deepEqual(await baseline([]), {lastReviewedHeadSha: null, source: 'none'});
});

void test('delta baseline rejects unapproved, unrelated and changed-context records', async () => {
    for (const data of [{status: 'changes_requested'}, {status: 'blocked'}, {contextHash: 'different'},
        {repository: 'sprout/other'}, {changeNumber: 8}, {headSha: 'feature'}]) {
        assert.deepEqual(await baseline([record(data)]), {lastReviewedHeadSha: null, source: 'none'}, JSON.stringify(data));
    }
});

void test('delta reuses the latest approved record for the same context and skips only its unchanged head', async () => {
    assert.deepEqual(await baseline([
        record(), record({headSha: olderHead, reviewedAt: '2026-09-18T00:00:00Z'}),
    ], null), {lastReviewedHeadSha: head, source: 'remembered'});
    const auditRequested = (mode: string, baselineHead: string | null): unknown =>
        evaluateWorkflowExpression(workflow.steps.audit.when, {inputs: {mode}, steps: {
            'review-route': {output: {route: 'full'}},
            'baseline-revision': {output: baselineHead === null ? null : {observation: {headSha: baselineHead}}},
            observe: {output: {observation: {headSha: head}}},
        }});
    assert.equal(auditRequested('delta', head), false);
    assert.equal(auditRequested('delta', olderHead), true);
    assert.equal(auditRequested('delta', null), true);
    assert.equal(auditRequested('diff', head), true);
});
