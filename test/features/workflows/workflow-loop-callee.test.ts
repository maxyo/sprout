import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {isRecord} from '../../../src/features/workflows/engine/common';
import {
    lowerWorkflowLoopCallee,
} from '../../../src/features/workflows/engine/workflow-loop-callee';
import {trySynthesizeZodFromJsonSchema} from '../../../src/features/workflows/engine/json-schema-zod-synthesis';
import {evaluateWorkflowExpressionAsync} from '../../../src/features/workflows/engine/expression';
import {closeWorkflowScriptPool} from '../../../src/features/workflows/engine/workflow-script-runtime';

after(closeWorkflowScriptPool);

void test('captured loop binding has an exact recursive non-null workflow value contract', () => {
    const lowered = lowerWorkflowLoopCallee({
        field: 'forEach',
        location: 'steps.audit',
        config: {
            items: '${inputs.items}',
            key: '${item}',
            maxItems: 4,
            agent: 'auditor',
            inputSchema: 'sprout://contracts/audit-input',
            outputSchema: 'sprout://contracts/audit-output',
            session: {
                policy: 'required',
                forkOf: 'warmup',
                bindTo: '${inputs.scope}',
            },
        },
        toolContracts: null,
        agentDefaultOutputSchema: undefined,
    });
    assert.ok(isRecord(lowered.workflow));
    assert.ok(isRecord(lowered.workflow.inputSchema));
    const inputSchema = lowered.workflow.inputSchema;
    assert.ok(isRecord(inputSchema.properties));
    assert.deepEqual(inputSchema.properties.binding, {
        $ref: '#/$defs/nonNullWorkflowValue',
    });

    const exact = trySynthesizeZodFromJsonSchema('captured-loop-input', inputSchema);
    assert.equal(exact.ok, true, exact.ok ? undefined : exact.error.message);

    const parseableSchema = {
        ...inputSchema,
        properties: {
            ...inputSchema.properties,
            arguments: {type: 'string'},
        },
    };
    const parseable = trySynthesizeZodFromJsonSchema(
        'captured-loop-input-parseable',
        parseableSchema,
    );
    assert.equal(parseable.ok, true, parseable.ok ? undefined : parseable.error.message);
    if (!parseable.ok) return;

    const base = {arguments: 'input', agentKey: 'invoke', sessionRef: null};
    for (const binding of [
        'scope-id',
        {team: 'eval', nested: [null, 'scope-id']},
        [1, {enabled: true}],
    ]) {
        assert.equal(parseable.schema.safeParse({...base, binding}).success, true);
    }
    assert.equal(parseable.schema.safeParse({...base, binding: null}).success, false);
});

void test('finite agent dispatch preserves candidates, mount and a native JavaScript result selector', async () => {
    const lowered = lowerWorkflowLoopCallee({
        field: 'forEach',
        location: 'steps.audits',
        config: {
            items: '${inputs.domains}',
            key: '${item}',
            maxItems: 2,
            agent: {correctness: 'correctness-auditor', tests: 'tests-auditor'},
            agentKey: '${item}',
            inputSchema: {type: 'string'},
            outputSchema: {type: 'string'},
            with: '${inputs.request}',
            mounts: '${steps.checkout.output.mounts}',
        },
        toolContracts: null,
        agentDefaultOutputSchema: undefined,
    });
    assert.ok(isRecord(lowered.workflow));
    assert.ok(isRecord(lowered.workflow.steps));
    assert.ok(isRecord(lowered.workflow.inputSchema));
    assert.ok(isRecord(lowered.workflow.inputSchema.properties));
    const mounts = lowered.workflow.inputSchema.properties.mounts;
    assert.ok(isRecord(mounts));
    assert.equal('$schema' in mounts, false);
    const candidates = Object.values(lowered.workflow.steps);
    assert.deepEqual(candidates.map(step => isRecord(step) ? step.agent : null),
        ['correctness-auditor', 'tests-auditor']);
    for (const step of candidates) {
        assert.ok(isRecord(step));
        assert.equal(step.mounts, '${inputs.mounts}');
        assert.equal(step.with, '${inputs.arguments}');
    }
    assert.ok(isRecord(lowered.with));
    assert.equal(lowered.with.agentKey, '${item}');
    assert.equal(lowered.with.mounts, '${steps.checkout.output.mounts}');
    assert.equal(typeof lowered.workflow.returns, 'string');
    const expression = String(lowered.workflow.returns);
    assert.equal(await evaluateWorkflowExpressionAsync(expression, {
        steps: {correctness: {output: null}, tests: {output: 'checked'}},
    }), 'checked');
    assert.equal(await evaluateWorkflowExpressionAsync(expression, {
        steps: {correctness: {output: 'reviewed'}, tests: {output: null}},
    }), 'reviewed');
    await assert.rejects(evaluateWorkflowExpressionAsync(expression, {
        steps: {correctness: {output: null}, tests: {output: null}},
    }), /non.?empty/i);
});
