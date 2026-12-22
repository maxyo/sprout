import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {TechnicalPlanDraftSchema} from '../../../packages/core/src/contracts';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';
import {resolveWorkflowValue} from '../../../src/features/workflows/engine/data-transfer';
import {executeWorkflowScript} from '../../../src/features/workflows/engine/workflow-script-runtime';

const definition = z.object({steps: z.object({
    draft: z.object({code: z.string(), with: z.record(z.string(), z.string())}),
    review: z.object({with: z.object({draft: z.string()})}),
    verdict: z.object({value: z.object({draft: z.string()})}),
})}).parse(load(readFileSync(path.resolve(__dirname,
    '../../../packages/scm/workflows/plan/attempt/workflow.yaml'), 'utf8')));

const ProjectionSchema = z.object({
    summary: z.string(),
    steps: z.array(z.object({title: z.string(), affectedPaths: z.array(z.string())})),
    testCases: z.array(z.object({
        automation: z.enum(['required', 'preferred', 'manual_only']),
        affectedPaths: z.array(z.string()),
        stepIndices: z.array(z.number()),
    })),
});
type Draft = z.infer<typeof ProjectionSchema>;

function executeDraft(draft: Draft): unknown {
    const step = definition.steps.draft;
    const scope = {steps: {'draft-expanded': {output: null}, 'draft-full': {output: draft}, 'draft-light': {output: null}}};
    return executeWorkflowScript(step.code, {inputs: resolveWorkflowValue(step.with, scope)}, 'code');
}

function project(draft: Draft): Draft {
    return ProjectionSchema.parse(executeDraft(draft));
}

function draft(paths: string[] = ['src/reservation.ts']): Draft {
    return {
        summary: 'Log the rejection reason and prove it with automated tests.',
        steps: [
            {title: 'Log the reason', affectedPaths: paths},
            {title: 'Update the documentation', affectedPaths: ['README.md']},
        ],
        testCases: [{
            automation: 'required',
            affectedPaths: ['test/reservation.test.ts'],
            stepIndices: [0],
        }],
    };
}

void test('planning admits explicit required test paths before review and finalization', () => {
    const source = draft();
    const result = project(source);

    assert.deepEqual(result.steps[0]?.affectedPaths, ['src/reservation.ts', 'test/reservation.test.ts']);
    assert.deepEqual(result.steps[1], source.steps[1]);
    assert.equal(result.summary, source.summary);
    assert.deepEqual(result.testCases, source.testCases);
    assert.deepEqual(source.steps[0]?.affectedPaths, ['src/reservation.ts']);

    const scope = {steps: {draft: {output: result}}};
    for (const expression of [definition.steps.review.with.draft, definition.steps.verdict.value.draft]) {
        assert.deepEqual(ProjectionSchema.parse(evaluateWorkflowExpression(expression, scope)), result);
    }
});

void test('planning preserves the complete Zod draft while adding an omitted required test path', () => {
    const fixture = z.object({draft: TechnicalPlanDraftSchema}).parse(load(readFileSync(path.resolve(__dirname,
        '../../../packages/scm/workflows/plan/review/evals/review-plan-empty-order-short-circuit-approved.inputs.yaml'),
    'utf8')));
    const source = structuredClone(fixture.draft);
    source.steps[0]!.affectedPaths = ['src/application/reserve-inventory.ts'];
    const result = TechnicalPlanDraftSchema.parse(executeDraft(source));

    assert.deepEqual(result.steps[0]?.affectedPaths,
        ['src/application/reserve-inventory.ts', 'test/reserve-inventory.test.ts']);
    assert.deepEqual(result.testCases, source.testCases);
    assert.deepEqual(result.questions, source.questions);
});

void test('planning test scope is deduplicated, idempotent and limited to linked required cases', () => {
    const source = draft(['src/reservation.ts', 'test/reservation.test.ts']);
    source.testCases.push(
        {automation: 'required', affectedPaths: ['test/shared.test.ts'], stepIndices: [0, 1]},
        {automation: 'preferred', affectedPaths: ['test/optional.test.ts'], stepIndices: [0]},
        {automation: 'manual_only', affectedPaths: ['test/manual.md'], stepIndices: [0]},
    );
    const result = project(source);

    assert.deepEqual(result.steps[0]?.affectedPaths,
        ['src/reservation.ts', 'test/reservation.test.ts', 'test/shared.test.ts']);
    assert.deepEqual(result.steps[1]?.affectedPaths, ['README.md', 'test/shared.test.ts']);
    assert.deepEqual(project(result), result);
});

void test('planning refuses scope overflow instead of silently dropping required test paths', () => {
    const source = draft(Array.from({length: 128}, (_, index) => `src/file-${index}.ts`));

    assert.throws(() => project(source), /requireMaxSize|maximum|128|size limit/iu);
    assert.equal(source.steps[0]?.affectedPaths.length, 128);
});

void test('planning selects the expanded draft first and rejects a missing draft', () => {
    const expanded = {...draft(), summary: 'Expanded decomposition'};
    const step = definition.steps.draft;
    const steps = {'draft-expanded': {output: expanded}, 'draft-full': {output: draft()}, 'draft-light': {output: draft()}};
    const result = ProjectionSchema.parse(executeWorkflowScript(step.code, {inputs: resolveWorkflowValue(step.with, {steps})}, 'code'));
    assert.equal(result.summary, expanded.summary);
    assert.throws(() => resolveWorkflowValue(step.with, {steps: {
        'draft-expanded': {output: null}, 'draft-full': {output: null}, 'draft-light': {output: null},
    }}), /Planning produced no draft/u);
});
