import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    WorkflowLocalAgentDefinitionSchema,
} from '../../../src/features/workflows/engine/agent-llm-resolution';
import {
    WorkflowAgentRuntimeMountsSchema,
} from '../../../src/features/agent-configs/schemas/agent-config.schema';

function definition(runtime: Record<string, unknown>): Record<string, unknown> {
    return {
        name: 'change-author',
        identity: {
            description: 'Implements an approved plan inside a mounted checkout.',
            task: 'Implement the requested change.',
        },
        runtime,
        tools: [],
        requiredIntegrations: [],
    };
}

void test('workflow-local managed agent may mount storage read-write', () => {
    const parsed = WorkflowLocalAgentDefinitionSchema.parse(definition({
        mode: 'agent',
        cwd: '/workspace',
        mcplsEnabled: true,
        mounts: [{name: 'scm-development-workspace', target: '/workspace', access: 'readWrite'}],
    }));
    assert.equal(parsed.runtime.mode, 'agent');
    assert.deepEqual(
        parsed.runtime.mode === 'agent' ? parsed.runtime.mounts : [],
        [{name: 'scm-development-workspace', target: '/workspace', access: 'readWrite'}],
    );
    assert.equal(parsed.delegation.delegable, false);
});

void test('workflow-local managed agent still accepts read-only mounts', () => {
    const parsed = WorkflowLocalAgentDefinitionSchema.parse(definition({
        mode: 'agent',
        cwd: '/workspace',
        mounts: [{name: 'scm-review-workspace', target: '/workspace', access: 'readOnly'}],
    }));
    assert.equal(parsed.runtime.mode, 'agent');
});

void test('managed runtime cwd must stay inside a declared mount', () => {
    const result = WorkflowLocalAgentDefinitionSchema.safeParse(definition({
        mode: 'agent',
        cwd: '/elsewhere',
        mounts: [{name: 'scm-development-workspace', target: '/workspace', access: 'readWrite'}],
    }));
    assert.equal(result.success, false);
    assert.match(
        result.error?.issues.map((issue) => issue.message).join('\n') ?? '',
        /managed runtime cwd must be located inside a declared mount/u,
    );
});

void test('managed runtime rejects duplicate mount targets', () => {
    const result = WorkflowLocalAgentDefinitionSchema.safeParse(definition({
        mode: 'agent',
        cwd: '/workspace',
        mounts: [
            {name: 'first', target: '/workspace', access: 'readWrite'},
            {name: 'second', target: '/workspace', access: 'readOnly'},
        ],
    }));
    assert.equal(result.success, false);
    assert.match(
        result.error?.issues.map((issue) => issue.message).join('\n') ?? '',
        /mount target must be unique within an agent runtime/u,
    );
});

void test('workflow-local direct runtime does not accept mounts', () => {
    const result = WorkflowLocalAgentDefinitionSchema.safeParse(definition({
        mode: 'direct',
        mounts: [{name: 'scm-development-workspace', target: '/workspace', access: 'readWrite'}],
    }));
    assert.equal(result.success, false);
});

void test('workflow agent dynamic mounts require exact unique references and explicit access', () => {
    const mount = {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'scm-planning-primary',
        owner: {kind: 'workflow' as const, id: 'run-1'},
        target: '/workspace/repositories/primary',
        access: 'readOnly' as const,
    };
    assert.deepEqual(WorkflowAgentRuntimeMountsSchema.parse([mount]), [mount]);
    assert.equal(WorkflowAgentRuntimeMountsSchema.safeParse([{
        ...mount,
        access: 'readWrite',
    }]).success, true);
    assert.equal(WorkflowAgentRuntimeMountsSchema.safeParse([{
        ...mount,
        id: undefined,
    }]).success, false);
    assert.equal(WorkflowAgentRuntimeMountsSchema.safeParse([
        mount,
        {...mount, id: '22222222-2222-4222-8222-222222222222'},
    ]).success, false);
});
