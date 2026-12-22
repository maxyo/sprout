import type {WorkerRuntimeConfig} from '../../src/shared/contracts/app.types';
import {DEFAULT_MANAGED_RUNTIME_POLICY} from '../../src/features/agents/llm/executors/runtime/runtime-policy';

export function createTestDockerRuntime(
    overrides: Partial<WorkerRuntimeConfig> = {},
): WorkerRuntimeConfig {
    return {
        dockerImage: 'registry.example.com/sprout-worker:test',
        proxyUrl: '',
        sessionsDir: '/tmp/sprout-test-sessions',
        mcpBridgeEnabled: false,
        mcpToolNames: ['developer'],
        noProxyHosts: [],
        mcpServers: [],
        policy: DEFAULT_MANAGED_RUNTIME_POLICY,
        ...overrides,
    };
}
