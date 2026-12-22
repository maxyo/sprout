import assert from 'node:assert/strict';
import {test} from 'node:test';
import {WorkflowDslSourceSchema} from '../../../src/features/workflows/engine/dsl';
import {
    analyzeWorkflowExpression,
    parseWorkflowExpression,
} from '../../../src/features/workflows/engine/expression';
import {
    DEFAULT_WORKFLOW_RUNTIME_POLICY,
    reduceWorkflowRuntimePolicy,
} from '../../../src/features/workflows/engine/runtime-policy';

function workflowSource(runtimePolicy: Record<string, unknown>): Record<string, unknown> {
    return {
        dslVersion: 3,
        name: 'runtime-policy-probe',
        inputSchema: 'sprout://contracts/probe-input',
        outputSchema: 'sprout://contracts/probe-output',
        runtimePolicy,
        steps: {only: {value: null}},
        returns: '${steps.only.output}',
    };
}

void test('a workflow may reduce every runtime limit from its YAML', () => {
    const parsed = WorkflowDslSourceSchema.parse(workflowSource({
        limits: {
            parallelSteps: 1,
            agentCalls: 4,
            toolCalls: 128,
            wallClockMs: 600_000,
            loopIterations: 2,
            selectedItems: 10,
        },
    }));
    assert.deepEqual(parsed.runtimePolicy?.limits, {
        parallelSteps: 1,
        agentCalls: 4,
        toolCalls: 128,
        wallClockMs: 600_000,
        loopIterations: 2,
        selectedItems: 10,
    });
});

void test('a workflow still cannot set the host-owned agent output retry', () => {
    const result = WorkflowDslSourceSchema.safeParse(workflowSource({
        retry: {agentOutputRetries: 0},
    }));
    assert.equal(result.success, false);
    assert.match(
        result.error?.issues.map((issue) => issue.message).join('\n') ?? '',
        /agentOutputRetries/u,
    );
});

void test('a declared limit only ever lowers the effective host ceiling', () => {
    const baseline = reduceWorkflowRuntimePolicy(DEFAULT_WORKFLOW_RUNTIME_POLICY, {
        limits: {parallelSteps: 8, agentCalls: 16},
    });
    assert.equal(baseline.limits.parallelSteps, 8);

    const lowered = reduceWorkflowRuntimePolicy(baseline, {
        limits: {parallelSteps: 1},
    });
    assert.equal(lowered.limits.parallelSteps, 1);

    const raiseAttempt = reduceWorkflowRuntimePolicy(lowered, {
        limits: {parallelSteps: 64, agentCalls: 256},
    });
    assert.equal(raiseAttempt.limits.parallelSteps, 1);
    assert.equal(raiseAttempt.limits.agentCalls, 16);
});

void test('zero keeps the host limit rather than pinning it to zero', () => {
    const baseline = reduceWorkflowRuntimePolicy(DEFAULT_WORKFLOW_RUNTIME_POLICY, {
        limits: {parallelSteps: 4},
    });
    const unchanged = reduceWorkflowRuntimePolicy(baseline, {
        limits: {parallelSteps: 0},
    });
    assert.equal(unchanged.limits.parallelSteps, 4);
});

void test('has accepts a literal bracket-indexed step and retains its dependency', () => {
    assert.deepEqual(
        analyzeWorkflowExpression('${has(steps["merge-request-plan"].output)}').stepReferences,
        ['merge-request-plan'],
    );
    assert.throws(
        () => analyzeWorkflowExpression('${has(steps[inputs.stepId].output)}'),
        /must name a literal step/u,
    );
});

void test('the membership form on a bracket-indexed step parses', () => {
    assert.doesNotThrow(
        () => parseWorkflowExpression("${memberOf(\"output\", steps[\"merge-request-plan\"])}"),
    );
});
