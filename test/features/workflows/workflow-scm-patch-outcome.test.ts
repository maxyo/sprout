import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {WorkflowAgentRuntimeMountsSchema} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';

const definition = z.object({
    steps: z.object({
        author: z.object({
            mounts: z.string(),
        }),
        outcome: z.object({
            value: z.object({
                status: z.string(),
                reasonCode: z.string(),
            }),
        }),
    }),
}).parse(load(readFileSync(path.resolve(
    __dirname,
    '../../../packages/scm/workflows/patch/workflow.yaml',
), 'utf8')));

const EXPECTED_HEAD_SHA = 'a'.repeat(40);

function outcome(pushOutput: unknown) {
    const scope = {
        steps: {
            'commit-gate': {output: {gate: {commit: true}}},
            plan: {output: {expectedHeadSha: EXPECTED_HEAD_SHA}},
            push: {report: {status: 'applied'}, output: pushOutput ?? null},
        },
    };
    return {
        status: evaluateWorkflowExpression(definition.steps.outcome.value.status, scope),
        reasonCode: evaluateWorkflowExpression(definition.steps.outcome.value.reasonCode, scope),
    };
}

void test('patch outcome rejects an absent or unchanged push head as not applied', () => {
    assert.deepEqual(outcome(undefined), {
        status: 'not_applied',
        reasonCode: 'push_not_applied',
    });
    assert.deepEqual(outcome({pushed: true, commitSha: EXPECTED_HEAD_SHA}), {
        status: 'not_applied',
        reasonCode: 'push_not_applied',
    });
    assert.deepEqual(outcome({pushed: true, commitSha: 'b'.repeat(40)}), {
        status: 'applied',
        reasonCode: 'patch_pushed',
    });
});

void test('patch author receives the checkout storage as an explicit writable mount', () => {
    const storage = {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'scm-workspace',
        owner: {kind: 'workflow', id: 'nested-patch-run'},
    };
    const mounts = evaluateWorkflowExpression(definition.steps.author.mounts, {
        steps: {'checkout-ready': {output: {storage}}},
    });
    assert.deepEqual(
        WorkflowAgentRuntimeMountsSchema.parse(mounts),
        [{...storage, target: '/workspace', access: 'readWrite'}],
    );
});
