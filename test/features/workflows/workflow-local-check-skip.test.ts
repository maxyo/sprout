import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {ScmLocalCheckReportSchema, SkipLocalChecksSchema} from '../../../packages/scm/src/contracts/schema-local-checks';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';

function workflow(file: string) {
    return z.object({steps: z.record(z.string(), z.object({
        when: z.string().optional(), value: z.unknown().optional(),
        with: z.union([z.record(z.string(), z.unknown()), z.string()])
            .transform(value => typeof value === 'string' ? {} : value).optional(),
    }).loose())}).parse(load(readFileSync(`packages/scm/workflows/${file}/workflow.yaml`, 'utf8')));
}
const validation = workflow('shared/validate-scm-change');
const review = workflow('review');
const round = workflow('develop/review-round');
const reason = 'The integration job in .gitlab-ci.yml runs these tests with MySQL; the local runtime lacks MySQL.';
const skip = [{check: 'test', reason}];
const passed = {check: 'build', status: 'passed', exitCode: 0, durationMs: 5, outputTail: '', outputTruncated: false};
const evaluate = (expression: unknown, context: Record<string, unknown>) =>
    evaluateWorkflowExpression(z.string().parse(expression), context);

void test('local skip decisions require distinct checks and an explicit nonempty reason', () => {
    assert.equal(SkipLocalChecksSchema.safeParse(undefined).success, false);
    assert.equal(SkipLocalChecksSchema.safeParse(skip).success, true);
    for (const invalid of [[{check: 'test', reason: ' '}], [...skip, ...skip], [{check: 'ci', reason}]]) {
        assert.equal(SkipLocalChecksSchema.safeParse(invalid).success, false);
    }
});

void test('author skip prevents the corresponding deterministic test invocation and preserves its reason', () => {
    const context = {inputs: {author: {skipLocalChecks: skip}}, steps: {checks: {output: {report: {results: [passed]}}}}};
    assert.deepEqual(evaluate(validation.steps.checks.with?.checks, context), ['build', 'lint']);
    const report = ScmLocalCheckReportSchema.parse(evaluate(validation.steps['check-report'].value, context));
    assert.deepEqual(report.results[1], {check: 'test', status: 'skipped', exitCode: null, durationMs: 0,
        outputTail: reason, outputTruncated: false});
    assert.equal(report.results[0].status, 'passed');
});

void test('skipping every local check never dispatches an empty check request or invents success', () => {
    const skipLocalChecks = ['build', 'lint', 'test', 'typecheck'].map(check => ({check, reason}));
    for (const [definition, step, reportStep, inputs] of [
        [validation, 'checks', 'check-report', {author: {skipLocalChecks}}],
        [review, 'project-checks', 'local-check-report', {skipLocalChecks}],
    ] as const) {
        const context = {inputs, steps: {[step]: {output: null}}};
        assert.equal(evaluate(definition.steps[step].when, context), false);
        const report = ScmLocalCheckReportSchema.parse(evaluate(definition.steps[reportStep].value, context));
        assert.equal(report.results.length, 4);
        assert.ok(report.results.every(result => result.status === 'skipped'));
    }
});

void test('review inherits author skips and honours the latest repair decision', () => {
    const skipped = {check: 'test', status: 'skipped', exitCode: null, durationMs: 0, outputTail: reason, outputTruncated: false};
    const context = {inputs: {previous: {checks: {results: [skipped]}}}, steps: {repair: {output: null}}};
    assert.deepEqual(evaluate(round.steps.audit.with?.skipLocalChecks, context), skip);
    assert.deepEqual(evaluate(review.steps['project-checks'].with?.checks, {inputs: {skipLocalChecks: skip}}),
        ['build', 'lint', 'typecheck']);
    assert.deepEqual(evaluate(round.steps.audit.with?.skipLocalChecks, {
        ...context, steps: {repair: {output: {checks: {results: [passed]}}}},
    }), []);
});

void test('no skip preserves the normal check list and missing review results stay unknown', () => {
    assert.deepEqual(evaluate(validation.steps.checks.with?.checks, {inputs: {author: {}}}), ['build', 'lint', 'test']);
    assert.equal(evaluate(review.steps['local-check-report'].value, {inputs: {}, steps: {'project-checks': {output: null}}}), null);
});

void test('MR description labels deferred tests as skipped and includes the concrete reason', () => {
    const source = z.object({steps: z.object({'merge-request-plan': z.object({value: z.object({
        request: z.object({description: z.string()}),
    })})})}).parse(load(readFileSync('packages/scm/workflows/develop/implement/workflow.yaml', 'utf8')));
    const description = evaluate(source.steps['merge-request-plan'].value.request.description, {
        steps: {'commit-gate': {output: {checks: {results: [{check: 'test', status: 'skipped', exitCode: null, outputTail: reason}]}}},
            author: {output: {summary: 'Implemented the task.', decisions: [], verificationNotes: [reason], completion: {status: 'completed'}}}},
    });
    assert.match(String(description), /test: skipped/u);
    assert.ok(String(description).includes(reason));
    assert.doesNotMatch(String(description), /test: passed/u);
});
