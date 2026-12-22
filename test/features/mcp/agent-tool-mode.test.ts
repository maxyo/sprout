import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import type {Logger} from '@nestjs/common';
import {McpServerService} from '../../../src/features/mcp/server/mcp-server.service';
import {dispatchTool, type ToolDispatchDeps} from '../../../src/features/mcp/server/mcp-tool-dispatch';
import type {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';
import type {ToolRegistryService} from '../../../src/features/mcp/tools/tool-registry.service';
import type {McpApprovalService} from '../../../src/features/mcp/approvals/mcp-approval.service';
import type {McpToolVisibilityService} from '../../../src/features/mcp/visibility/mcp-tool-visibility.service';
import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {ToolCallLogService} from '../../../src/platform/persistence/tool-call-log.service';
import type {AgentConfig} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {TeamModulePolicyService} from '../../../src/features/modules';
import {PackageMcpMutationDispatcherRegistry} from '../../../src/features/mcp/server/package-mcp-mutation-dispatcher.service';
import type {
  McpToolDefinition,
  ToolEffect,
} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {
  isToolAllowedInToolMode,
  READ_ONLY_MODE_TOOL_NAMES,
} from '../../../src/features/mcp/tools/tool-mode';

const BASE_AGENT_CONFIG = {
  schemaVersion: 2,
  name: 'jira-reader',
  identity: {description: 'Jira reader', task: 'Read Jira'},
  inputs: {},
  outputs: {},
  llm: {candidates: [{provider: 'claude', model: 'claude-sonnet-4-5'}]},
  runtime: {mode: 'direct'},
  tools: [
    'get_jira_issue',
    'edit_jira_issue',
    'memory_recall',
    'memory_remember',
    'delegate_run',
    'list_agents',
  ],
  requiredIntegrations: [],
  approvalOverrides: {},
  sharedFields: [],
} satisfies AgentConfig;

const REGISTERED_TOOLS: readonly McpToolDefinition[] = [
  createToolDefinition('get_jira_issue', 'read'),
  createToolDefinition('edit_jira_issue', 'mutation'),
  createToolDefinition('memory_recall', 'read'),
  createToolDefinition('memory_remember', 'mutation'),
  createToolDefinition('delegate_run', 'mutation'),
  createToolDefinition('list_agents', 'read'),
];

void test('read_only tool mode publishes reads plus the platform allowlist only', async () => {
  const service = createService([BASE_AGENT_CONFIG]);
  service.initialize();

  const config = await service.resolveConfig(BASE_AGENT_CONFIG.name, {
    agentName: BASE_AGENT_CONFIG.name,
    toolMode: 'read_only',
  });

  assert.deepEqual(config.tools.map(({name}) => name), [
    'get_jira_issue',
    'memory_recall',
    'delegate_run',
    'list_agents',
  ]);
});

void test('full tool mode keeps every configured tool', async () => {
  const service = createService([BASE_AGENT_CONFIG]);
  service.initialize();

  const config = await service.resolveConfig(BASE_AGENT_CONFIG.name, {
    agentName: BASE_AGENT_CONFIG.name,
  });

  assert.deepEqual(
    config.tools.map(({name}) => name),
    REGISTERED_TOOLS.map(({name}) => name),
  );
});

void test('read_only tool mode drops a mutation an unknown effect cannot vouch for', () => {
  assert.equal(
    isToolAllowedInToolMode({name: 'external_mcp_write'}, 'read_only'),
    false,
  );
  assert.equal(
    isToolAllowedInToolMode({name: 'external_mcp_write'}, 'full'),
    true,
  );
  assert.equal(
    isToolAllowedInToolMode(
      {name: 'legacy_read', annotations: {readOnlyHint: true}},
      'read_only',
    ),
    true,
  );
});

void test('dispatch of a tool filtered out by read_only fails closed', async () => {
  const service = createService([BASE_AGENT_CONFIG]);
  service.initialize();
  const config = await service.resolveConfig(BASE_AGENT_CONFIG.name, {
    agentName: BASE_AGENT_CONFIG.name,
    toolMode: 'read_only',
  });

  const result = await dispatchTool({
    agentName: BASE_AGENT_CONFIG.name,
    config,
    toolName: 'edit_jira_issue',
    args: {},
    context: {agentName: BASE_AGENT_CONFIG.name, toolMode: 'read_only'},
    deps: createDispatchDeps(),
  });

  assert.equal(result.isError, true);
  assert.equal(result.status, 'unavailable');
  assert.match(result.content, /not available/u);
});

void test('durable workflow dispatch admits the read_only platform allowlist', async () => {
  const deps = createDispatchDeps();
  deps.runtimeToolBudget = {
    reserve: async () => ({reservationId: 'r-1'}),
    settle: async () => {},
    chargeUnknown: async () => {},
  };
  const tool = createToolDefinition('delegate_run', 'mutation');

  const result = await dispatchTool({
    agentName: BASE_AGENT_CONFIG.name,
    config: {tools: [tool], mode: 'direct'},
    toolName: 'delegate_run',
    args: {},
    context: {
      agentName: BASE_AGENT_CONFIG.name,
      toolMode: 'read_only',
      workflowRun: {
        id: 'wf-1',
        workflowName: 'jira-report',
        rootWorkflowSource: 'catalog-v1',
      },
    },
    deps,
  });

  assert.equal(result.isError, false);
  assert.equal(result.status, 'success');
});

void test('durable workflow dispatch still rejects a host mutation outside the allowlist', async () => {
  const deps = createDispatchDeps();
  deps.runtimeToolBudget = {
    reserve: async () => ({reservationId: 'r-1'}),
    settle: async () => {},
    chargeUnknown: async () => {},
  };

  await assert.rejects(
    dispatchTool({
      agentName: BASE_AGENT_CONFIG.name,
      config: {tools: [createToolDefinition('memory_remember', 'mutation')], mode: 'direct'},
      toolName: 'memory_remember',
      args: {},
      context: {
        agentName: BASE_AGENT_CONFIG.name,
        toolMode: 'read_only',
        workflowRun: {
          id: 'wf-1',
          workflowName: 'jira-report',
          rootWorkflowSource: 'catalog-v1',
        },
      },
      deps,
    }),
    /is not explicitly read-only/u,
  );
});

void test('the read_only platform allowlist stays an exact set', () => {
  assert.deepEqual([...READ_ONLY_MODE_TOOL_NAMES], [
    'ask_user',
    'ask_user_form',
    'memory_recall',
    'delegate_run',
    'list_agents',
    'list_subagent_runs',
    'send_message',
    'read_messages',
    'wait_for_message',
  ]);
});

function createService(agents: AgentConfig[]): McpServerService {
  return new McpServerService(
    {
      byName(name: string) {
        return agents.find((agent) => agent.name === name);
      },
      listAll() {
        return agents;
      },
      onReload() {
        return () => {};
      },
    } as unknown as AgentConfigService,
    {
      byNames(names: readonly string[]) {
        return REGISTERED_TOOLS.filter(({name}) => names.includes(name));
      },
    } as unknown as ToolRegistryService,
    {} as McpApprovalService,
    {
      async resolveConfig(params: {config: unknown}) {
        return params.config;
      },
    } as unknown as McpToolVisibilityService,
    {
      recordToolCall() {},
    } as unknown as AgentMetricsService,
    {
      async findByUserId() {
        return null;
      },
    } as unknown as UserService,
    {mcpToolCallLoggingEnabled: false, mcpToolResultMaxBytes: 262_144} as AppConfig,
    {
      async record() {},
    } as unknown as ToolCallLogService,
    new TeamModulePolicyService(),
    new PackageMcpMutationDispatcherRegistry(),
    {
      async append() {
        return {};
      },
    } as unknown as ConstructorParameters<typeof McpServerService>[10],
  );
}

function createDispatchDeps(): ToolDispatchDeps {
  return {
    logger: {log() {}, warn() {}} as unknown as Logger,
    approvalService: {
      async requestApproval() {
        return {action: 'approved'};
      },
    } as unknown as McpApprovalService,
    approvalPolicy: {
      mode: 'full_auto',
      allowedModes: ['full_auto', 'critical_only', 'approvals_for_all'],
      minimumNoApprovalLevel: 'normal',
    },
    modules: new TeamModulePolicyService(),
    rawTraceEvents: {
      async append() {
        return {};
      },
    } as unknown as ToolDispatchDeps['rawTraceEvents'],
    metrics: {
      recordToolCall() {},
      recordWorkflowOperational() {},
    } as unknown as AgentMetricsService,
    resolveTeamId: async () => null,
    toolResultMaxBytes: 65_536,
    callLog: {
      logToolCalls: false,
      maxBytes: 65_536,
      service: {
        async record() {},
      } as unknown as ToolCallLogService,
    },
  };
}

function createToolDefinition(name: string, effect: ToolEffect): McpToolDefinition {
  return {
    name,
    description: name,
    parameters: z.object({}),
    effect,
    approvalFloor: 'none',
    annotations: {readOnlyHint: effect === 'read'},
    handler: async () => ({ok: true}),
  };
}
