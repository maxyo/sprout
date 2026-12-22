import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {evaluateWorkflowExpression as evaluate} from '../../../src/features/workflows/engine/expression';

const round = z.object({steps: z.object({audit: z.object({when: z.string()})}),
    returns: z.object({accepted: z.string(), stop: z.string(), review: z.string()}),
}).parse(load(readFileSync(path.resolve(__dirname,
    '../../../packages/scm/workflows/develop/review-round/workflow.yaml'), 'utf8')));

function state(nextAction = 'none', ciStatus = 'passed', attempt = 0) {
    return {inputs: {previous: {review: {nextAction}, ci: {status: ciStatus}, attempt}}, steps: {
        audit: {output: {review: {status: nextAction === 'none' ? 'approved' : 'changes_requested', nextAction}}},
        repair: {output: null}, ci: {output: {status: ciStatus}},
    }};
}

void test('CI repairs invalidate the old review and force another independent audit', () => {
    const patched = state('none', 'patched');
    assert.equal(evaluate(round.returns.accepted, patched), false);
    assert.equal(evaluate(round.returns.stop, patched), false);
    assert.equal(evaluate(round.returns.review, patched), null);
    assert.equal(evaluate(round.returns.accepted, state()), true);
    assert.equal(evaluate(round.returns.accepted, state('none', 'blocked')), false);
    assert.equal(evaluate(round.returns.stop, state('none', 'blocked')), true);
});

void test('review retries and one infrastructure retry can progress, but the iteration budget is hard', () => {
    for (const action of ['retry_review', 'rerun_audit']) {
        const scope = state(action, '');
        assert.equal(evaluate(round.steps.audit.when, scope), true);
        assert.equal(evaluate(round.returns.stop, scope), false);
    }
    assert.equal(evaluate(round.steps.audit.when, state('none', 'retried')), true);
    assert.equal(evaluate(round.returns.stop, state('none', 'retried')), false);
    assert.equal(evaluate(round.returns.stop, state('none', 'patched', 2)), true);
});

const cycle = z.object({steps: z.object({repair: z.object({when: z.string()}), retry: z.object({when: z.string()})}),
    returns: z.object({status: z.string()}),
}).parse(load(readFileSync(path.resolve(__dirname,
    '../../../packages/scm/workflows/develop/ci/workflow.yaml'), 'utf8')));

void test('CI code repairs require failed job evidence; infrastructure retry respects its separate budget', () => {
    const scope = {inputs: {allowRepair: true, allowInfrastructureRetry: true}, steps: {
        logs: {output: {completed: [{output: {log: 'compiler error'}}]}},
        pipeline: {output: {status: 'failed'}},
        diagnose: {output: {classification: 'code', repairInstructions: 'Fix the type mismatch'}},
    }};
    assert.equal(evaluate(cycle.steps.repair.when, scope), true);
    scope.steps.logs.output.completed = [];
    assert.equal(evaluate(cycle.steps.repair.when, scope), false);
    scope.steps.diagnose.output.classification = 'infrastructure';
    scope.steps.logs.output.completed = [{output: {log: 'runner unavailable'}}];
    assert.equal(evaluate(cycle.steps.repair.when, scope), false);
    assert.equal(evaluate(cycle.steps.retry.when, scope), true);
    scope.steps.pipeline.output.status = 'canceled';
    assert.equal(evaluate(cycle.steps.retry.when, scope), false);
    scope.steps.pipeline.output.status = 'failed';
    scope.inputs.allowInfrastructureRetry = false;
    assert.equal(evaluate(cycle.steps.retry.when, scope), false);
});

void test('CI success must refer to the requested head of an open merge request', () => {
    const scope = {inputs: {expectedHeadSha: 'reviewed'}, steps: {
        wait: {output: {accumulator: {observation: {
            headSha: 'reviewed', state: 'opened', requiredChecksPresent: true, checksStatus: 'success',
        }}}}, repair: {output: null}, retry: {report: {status: 'skipped'}},
    }};
    assert.equal(evaluate(cycle.returns.status, scope), 'passed');
    scope.steps.wait.output.accumulator.observation.headSha = 'changed';
    assert.equal(evaluate(cycle.returns.status, scope), 'blocked');
    scope.steps.wait.output.accumulator.observation.headSha = 'reviewed';
    scope.steps.wait.output.accumulator.observation.state = 'closed';
    assert.equal(evaluate(cycle.returns.status, scope), 'blocked');
});

void test('each resumed CI window forwards the original deadline origin, not its own start', () => {
    const window = z.object({steps: z.object({poll: z.object({repeat: z.object({
        maxIterations: z.number(), with: z.object({startedAt: z.string()}),
    })})})}).parse(load(readFileSync(path.resolve(__dirname,
        '../../../packages/scm/workflows/develop/ci/wait-window/workflow.yaml'), 'utf8')));
    assert.equal(window.steps.poll.repeat.maxIterations, 10);
    assert.equal(evaluate(window.steps.poll.repeat.with.startedAt, {
        inputs: {startedAt: '2026-09-15T10:00:00Z'}, run: {startedAt: '2026-09-15T10:25:00Z'},
    }), '2026-09-15T10:00:00Z');
});
