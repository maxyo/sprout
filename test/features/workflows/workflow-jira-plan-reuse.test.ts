import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';

const definition = z.object({
    steps: z.object({
        'stored-source': z.object({when: z.string()}),
        stored: z.object({value: z.object({usable: z.string()})}),
    }),
}).parse(load(readFileSync(path.resolve(
    __dirname,
    '../../../packages/jira/workflows/jira-develop/workflow.yaml',
), 'utf8')));

const task = {taskKey: 'jira:FUL-701', title: 'Reject blocked reservations'};
const observation = {
    provider: 'gitlab',
    repositoryExternalId: '1',
    repositoryPath: 'sprout/fulfillment',
    targetBranch: 'main',
    baseSha: 'a'.repeat(40),
};
const storedPlan = {
    version: 2,
    task,
    sourceHash: stableSha256(task),
    plan: {
        approval: {status: 'approved'},
        taskSnapshotHash: {digest: stableSha256(task)},
        sourceSnapshotHash: {digest: stableSha256(observation)},
    },
};

function scope(stored: unknown, edited = false, source: unknown = observation) {
    return {
        inputs: {clarificationNotes: ''},
        steps: {
            observe: {
                output: {
                    storedPlan: stored,
                    storedPlanEdits: {edited},
                    guard: {taskSnapshotHash: {digest: stableSha256(task)}},
                },
            },
            'stored-source': {output: source === null ? null : {observation: source}},
        },
    };
}

void test('Jira plan reuse skips absent and legacy plans without optional comparison errors', () => {
    for (const stored of [null, {}, {version: 1}]) {
        const context = scope(stored, false, null);
        assert.equal(evaluateWorkflowExpression(definition.steps['stored-source'].when, context), false);
        assert.equal(evaluateWorkflowExpression(definition.steps.stored.value.usable, context), false);
    }
});

void test('Jira plan reuse admits only an untouched plan matching both task and repository', () => {
    const expression = definition.steps.stored.value.usable;
    assert.equal(evaluateWorkflowExpression(definition.steps['stored-source'].when, scope(storedPlan)), true);
    assert.equal(evaluateWorkflowExpression(expression, scope(storedPlan)), true);
    assert.equal(evaluateWorkflowExpression(expression, scope(storedPlan, true)), false);
    assert.equal(evaluateWorkflowExpression(expression, scope({...storedPlan, sourceHash: 'stale'})), false);
    assert.equal(evaluateWorkflowExpression(expression, scope(storedPlan, false, null)), false);
    assert.equal(evaluateWorkflowExpression(expression, scope(storedPlan, false, {
        ...observation,
        baseSha: 'b'.repeat(40),
    })), false);
    assert.equal(evaluateWorkflowExpression(expression, scope({
        ...storedPlan,
        plan: {...storedPlan.plan, approval: {status: 'changes_requested'}},
    })), false);
});

void test('Jira intake asks for a missing repository and only plans once one is resolved', () => {
    const planning = z.object({
        steps: z.object({
            clarification: z.object({when: z.string()}),
            plannable: z.object({value: z.string()}),
        }),
    }).parse(load(readFileSync(path.resolve(
        __dirname,
        '../../../packages/jira/workflows/jira-plan-task/workflow.yaml',
    ), 'utf8')));
    for (const resolved of [false, true]) {
        const intake = {
            primaryRepository: resolved ? {repository: 'sprout/fulfillment'} : null,
            missingInformation: [],
            statements: [],
        };
        const context = {
            inputs: {repository: null, requireAcceptanceCriteria: false},
            steps: {
                intake: {output: intake},
                'intake-final': {output: intake},
                'source-stable': {output: true},
                task: {output: {description: 'Fix logging', acceptanceCriteria: [], openQuestions: []}},
            },
        };
        assert.equal(evaluateWorkflowExpression(planning.steps.clarification.when, context), !resolved);
        assert.equal(evaluateWorkflowExpression(planning.steps.plannable.value, context), resolved);
        context.steps['source-stable'].output = false;
        assert.equal(evaluateWorkflowExpression(planning.steps.plannable.value, context), false);
    }
});

void test('a retry clarification invalidates an old plan unless the exact clarification is already bound', () => {
    const clarificationNotes = 'Параметр конфигурируемый, значение подбираем позже.';
    assert.equal(evaluateWorkflowExpression(definition.steps.stored.value.usable,
        {...scope(storedPlan), inputs: {clarificationNotes}}), false);
    const clarifiedTask = {...task, constraints: [{id: 'clarification', text: clarificationNotes}]};
    const bound = {...storedPlan, task: clarifiedTask, plan: {...storedPlan.plan,
        taskSnapshotHash: {digest: stableSha256(clarifiedTask)},
    }};
    assert.equal(evaluateWorkflowExpression(definition.steps.stored.value.usable,
        {...scope(bound), inputs: {clarificationNotes}}), true);
});
