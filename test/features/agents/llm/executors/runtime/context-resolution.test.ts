import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    isMutatingDockerRun,
    resolveDockerContext,
} from '../../../../../../src/features/agents/llm/executors/runtime/docker';
import type {WorkerRuntimeConfig} from '../../../../../../src/shared/contracts/app.types';
import {DEFAULT_MANAGED_RUNTIME_POLICY} from '../../../../../../src/features/agents/llm/executors/runtime/runtime-policy';

function dockerRuntime(overrides: Partial<WorkerRuntimeConfig> = {}): WorkerRuntimeConfig {
    return {
        dockerImage: 'registry.example.com/agent:latest',
        proxyUrl: '',
        sessionsDir: '/tmp/agent-sessions',
        mcpBridgeEnabled: false,
        mcpToolNames: ['developer'],
        noProxyHosts: [],
        mcpServers: [],
        policy: DEFAULT_MANAGED_RUNTIME_POLICY,
        ...overrides,
    };
}

void test('isMutatingDockerRun derives mutability from storage mount access', () => {
    assert.equal(isMutatingDockerRun({
        agent: 'mr-review-planner',
        mode: 'agent',
        scopeSource: 'workflow',
        runtimeMounts: [{name: 'repo', target: '/workspace', access: 'readOnly'}],
    }), false);

    assert.equal(isMutatingDockerRun({
        agent: 'mr-review-planner',
        mode: 'agent',
        scopeSource: 'workflow',
        runtimeMounts: [{name: 'repo', target: '/workspace', access: 'readWrite'}],
    }), true);
});

void test('resolveDockerContext validates scope and image', () => {
    assert.throws(
        () => resolveDockerContext(dockerRuntime(), 'codex', {mode: 'agent', agent: 'developer'}, 'prompt', null),
        /requires run scope id/,
    );
    assert.throws(
        () => resolveDockerContext(
            dockerRuntime({dockerImage: '   '}),
            'codex',
            {mode: 'agent', agent: 'developer', scopeId: 'run-1'},
            'prompt',
            null,
        ),
        /image is not configured/,
    );
});
