import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createConnection, createServer} from 'node:net';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {channel} from 'node:diagnostics_channel';
import {AGENT_RUNTIME_DIAGNOSTICS_CHANNEL, AgentRuntimeDiagnosticEventSchema,
  type AgentRuntimeDiagnosticEvent} from '../../../src/platform/diagnostics/agent-runtime-diagnostics';
import {McpServerService} from '../../../src/features/mcp/server/mcp-server.service';
import {ToolActionOccurrenceTracker} from '../../../src/features/mcp/server/tool-action-occurrence';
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
import type {McpSocketHandler, McpSocketHandlerHooks, McpToolDefinition} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {WorkflowDurableActionOutcomeError} from '../../../src/features/workflows/runtime/workflow-recovery-required.error';
import {WORKFLOW_COMMUNICATION_TOOL_NAMES} from '../../../src/features/mcp/contracts/workflow-communication-tools';
import {z} from 'zod';

const BASE_AGENT_CONFIG = {
  schemaVersion: 2,
  name: 'claude-direct-agent',
  identity: {description: 'Claude direct-mode agent', task: 'Do work'},
  inputs: {},
  outputs: {},
  llm: {candidates: [{provider: 'claude', model: 'claude-sonnet-4-5'}]},
  runtime: {mode: 'direct'},
  tools: [],
  requiredIntegrations: [],
  approvalOverrides: {},
  sharedFields: [],
} satisfies AgentConfig;

void test('McpServerService exposes direct mode before candidate selection', async () => {
  const service = createService([BASE_AGENT_CONFIG]);
  service.initialize();

  const config = await service.resolveConfig('claude-direct-agent', {agentName: 'claude-direct-agent'});

  assert.equal(config.mode, 'direct');
});

void test('MCP diagnostics capture the actual initialized tools/list response without tool schemas', async () => {
  const events: AgentRuntimeDiagnosticEvent[] = [];
  const capture = (value: unknown): void => { events.push(AgentRuntimeDiagnosticEventSchema.parse(value)); };
  const diagnostics = channel(AGENT_RUNTIME_DIAGNOSTICS_CHANNEL);
  diagnostics.subscribe(capture);
  const tool = {...createToolDefinition('eval_fetch_widget'), description: 'private-tool-description'};
  const service = createService([{...BASE_AGENT_CONFIG, tools: [tool.name]}], {byNames: () => [tool]});
  const handler = service.createSocketHandler(BASE_AGENT_CONFIG.name, {agentName: BASE_AGENT_CONFIG.name, parentRunId: 82});
  const server = createServer((socket) => { void handler(socket); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const socket = createConnection({host: '127.0.0.1', port: address.port});
  try {
    await new Promise<void>((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error('MCP test response timeout')), 3000);
      socket.on('error', reject);
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
          const message = z.object({id: z.number().optional()}).passthrough().parse(JSON.parse(buffer.slice(0, newline)) as unknown);
          buffer = buffer.slice(newline + 1);
          if (message.id === 1) {
            socket.write(`${JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}\n`);
            socket.write(`${JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/list'})}\n`);
          }
          if (message.id === 2) { clearTimeout(timer); resolve(); }
        }
      });
      socket.write(`${JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2024-11-05', capabilities: {}, clientInfo: {name: 'test', version: '1'},
      }})}\n`);
    });
    assert.ok(events.some((event) => event.kind === 'mcp_initialized' && event.runId === 82));
    assert.deepEqual(events.find((event) => event.kind === 'mcp_tools_list_served'), {
      kind: 'mcp_tools_list_served', runId: 82, toolCount: 1, toolNames: ['eval_fetch_widget'], truncated: false,
    });
    assert.doesNotMatch(JSON.stringify(events), /private-tool-description|inputSchema/u);
  } finally {
    socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    diagnostics.unsubscribe(capture);
  }
});

void test('McpServerService keeps profile-based agents in configured direct mode', async () => {
  const service = createService([{
    ...BASE_AGENT_CONFIG,
    name: 'settings-agent',
    llm: {profile: 'balanced'},
  }]);
  service.initialize();

  const config = await service.resolveConfig('settings-agent', {agentName: 'settings-agent'});

  assert.equal(config.mode, 'direct');
});

void test('McpServerService resolves package tools after package runtime activation', async () => {
  const packageAgent = {
    ...BASE_AGENT_CONFIG,
    name: '@sprout/scm/scm-master',
    tools: ['get_pull_request'],
    requiredIntegrations: ['gitlab'],
  } satisfies AgentConfig;
  const packageTool = createToolDefinition('get_pull_request');
  let packageRuntimeActive = false;
  const service = createService([packageAgent], {
    byNames(names) {
      return packageRuntimeActive && names.includes(packageTool.name) ? [packageTool] : [];
    },
  });

  service.initialize();
  packageRuntimeActive = true;
  const config = await service.resolveConfig(packageAgent.name, {agentName: packageAgent.name});

  assert.deepEqual(config.tools.map(({name}) => name), ['get_pull_request']);
});

void test('McpServerService fails closed for unknown configured agent tools', async () => {
  const agent = {
    ...BASE_AGENT_CONFIG,
    tools: ['missing_tool'],
  } satisfies AgentConfig;
  const service = createService([agent], {
    byNames() {
      throw new Error('Configured agent tool "missing_tool" is not registered.');
    },
  });

  await assert.rejects(
    service.resolveConfig(agent.name, {agentName: agent.name}),
    /Configured agent tool "missing_tool" is not registered/u,
  );
});

void test('McpServerService preserves host-forbidden policies from a runtime agent snapshot', async () => {
  const service = createService([BASE_AGENT_CONFIG]);
  service.initialize();
  const runtimeAgent = {
    ...BASE_AGENT_CONFIG,
    name: 'commit-reader',
    tools: [{
      list_commits: {
        args: {
          since: {forbidden: true},
          until: {forbidden: true},
        },
      },
    }],
  } satisfies AgentConfig;

  const config = await service.resolveConfig(
    runtimeAgent.name,
    {agentName: runtimeAgent.name},
    {agentConfig: runtimeAgent},
  );

  assert.deepEqual(config.toolPolicies, [{
    name: 'list_commits',
    args: {
      since: {forbidden: true},
      until: {forbidden: true},
    },
  }]);
});

void test('McpServerService carries declared Tool approval overrides into dispatch config', async () => {
  const agent = {
    ...BASE_AGENT_CONFIG,
    tools: ['create_issue'],
    approvalOverrides: {create_issue: 'critical'},
  } satisfies AgentConfig;
  const service = createService([agent], {
    byNames() {
      return [createToolDefinition('create_issue')];
    },
  });

  const config = await service.resolveConfig(agent.name, {agentName: agent.name});

  assert.deepEqual(config.approvalOverrides, {create_issue: 'critical'});
});

void test('McpServerService rejects approval overrides for unconfigured tools', async () => {
  const agent = {
    ...BASE_AGENT_CONFIG,
    approvalOverrides: {create_issue: 'critical'},
  } satisfies AgentConfig;
  const service = createService([agent], {
    byNames() {
      return [];
    },
  });

  await assert.rejects(
    service.resolveConfig(agent.name, {agentName: agent.name}),
    /approval override references unconfigured tool "create_issue"/u,
  );
});

void test('McpServerService does not auto-add external MCP tools outside AgentConfig.tools', async () => {
  const service = createService([BASE_AGENT_CONFIG], {
    byNames(names) {
      assert.deepEqual(names, []);
      return [];
    },
  });

  const config = await service.resolveConfig(
    BASE_AGENT_CONFIG.name,
    {agentName: BASE_AGENT_CONFIG.name},
  );

  assert.deepEqual(config.tools, []);
});

void test('McpServerService admits exact engine communication tools for a workflow room', async () => {
  const service = createService([BASE_AGENT_CONFIG]);
  service.initialize();
  const definitions = WORKFLOW_COMMUNICATION_TOOL_NAMES.map(createToolDefinition);

  const config = await service.resolveConfig(
    BASE_AGENT_CONFIG.name,
    {agentName: BASE_AGENT_CONFIG.name},
    {
      agentConfig: BASE_AGENT_CONFIG,
      toolDefinitions: definitions,
      workflowRun: {
        id: 'debate-run',
        workflowName: 'debate',
        communication: {rooms: ['debate']},
      },
    },
  );

  assert.deepEqual(config.tools.map(({name}) => name), WORKFLOW_COMMUNICATION_TOOL_NAMES);
});

void test('McpServerService rejects engine communication tools without a workflow room', async () => {
  const service = createService([BASE_AGENT_CONFIG]);
  service.initialize();

  await assert.rejects(
    service.resolveConfig(
      BASE_AGENT_CONFIG.name,
      {agentName: BASE_AGENT_CONFIG.name},
      {
        agentConfig: BASE_AGENT_CONFIG,
        toolDefinitions: WORKFLOW_COMMUNICATION_TOOL_NAMES.map(createToolDefinition),
        workflowRun: {id: 'workflow-run', workflowName: 'workflow'},
      },
    ),
    /exact workflow tool definitions do not match its immutable tool names/,
  );
});

void test('McpServerService rejects unknown exact tool extras for a workflow room', async () => {
  const service = createService([BASE_AGENT_CONFIG]);
  service.initialize();

  await assert.rejects(
    service.resolveConfig(
      BASE_AGENT_CONFIG.name,
      {agentName: BASE_AGENT_CONFIG.name},
      {
        agentConfig: BASE_AGENT_CONFIG,
        toolDefinitions: [
          ...WORKFLOW_COMMUNICATION_TOOL_NAMES.map(createToolDefinition),
          createToolDefinition('unknown_extra'),
        ],
        workflowRun: {
          id: 'debate-run',
          workflowName: 'debate',
          communication: {rooms: ['debate']},
        },
      },
    ),
    /exact workflow tool definitions do not match its immutable tool names/,
  );
});

void test('CLI MCP mutation identities survive unrelated reordered calls and distinguish exact duplicates', () => {
  const firstSession = new ToolActionOccurrenceTracker();
  const firstMutation = firstSession.next('create_issue', {summary: 'same', labels: ['a']});
  const secondMutation = firstSession.next('create_issue', {labels: ['a'], summary: 'same'});
  const restartedSession = new ToolActionOccurrenceTracker();
  restartedSession.next('read_issue', {key: 'PROJ-1'});
  const replayedFirstMutation = restartedSession.next('create_issue', {labels: ['a'], summary: 'same'});
  const replayedSecondMutation = restartedSession.next('create_issue', {summary: 'same', labels: ['a']});

  assert.equal(replayedFirstMutation, firstMutation);
  assert.equal(replayedSecondMutation, secondMutation);
  assert.notEqual(firstMutation, secondMutation);
});

void test('MCP socket delivers the exact durable action outcome to its host hook', async () => {
  const outcome = new WorkflowDurableActionOutcomeError({
    status: 'waiting_approval', actionSetId: 'action-set-1', waitRequestId: 'wait-1',
  }, 'waiting for durable approval');
  const received: WorkflowDurableActionOutcomeError[] = [];
  const tool = {...createToolDefinition('create_issue'), handler: async () => {throw outcome;}};
  const service = createService([{...BASE_AGENT_CONFIG, tools: [tool.name]}], {byNames: () => [tool]});
  const handler = service.createSocketHandler(BASE_AGENT_CONFIG.name, {agentName: BASE_AGENT_CONFIG.name});
  await withSocketClient(handler, {onDurableActionOutcome: (error) => received.push(error)}, async (client) => {
    await assert.rejects(client.callTool({name: tool.name, arguments: {}}), /waiting for durable approval/u);
  });
  assert.equal(received.length, 1);
  assert.equal(received[0], outcome);
});

void test('MCP socket never derives a durable outcome from an ordinary error message', async () => {
  const received: WorkflowDurableActionOutcomeError[] = [];
  const tool = {...createToolDefinition('create_issue'), handler: async () => {
    throw new Error('WorkflowDurableActionOutcomeError: waiting for durable approval');
  }};
  const service = createService([{...BASE_AGENT_CONFIG, tools: [tool.name]}], {byNames: () => [tool]});
  await withSocketClient(service.createSocketHandler(BASE_AGENT_CONFIG.name, {agentName: BASE_AGENT_CONFIG.name}),
    {onDurableActionOutcome: (error) => received.push(error)}, async (client) => {
      const result = await client.callTool({name: tool.name, arguments: {}});
      assert.equal(result.isError, true);
    });
  assert.deepEqual(received, []);
});

for (const abortedSource of ['workflow', 'invocation'] as const) {
  void test(`MCP socket combines workflow and invocation signals and blocks calls after ${abortedSource} abort`, async () => {
    const workflow = new AbortController();
    const invocation = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const tool: McpToolDefinition = {...createToolDefinition('inspect_issue'), handler: async (_args, context) => {
      signals.push(context.signal);
      return {ok: true};
    }};
    const service = createService([{...BASE_AGENT_CONFIG, tools: [tool.name]}], {byNames: () => [tool]});
    const handler = service.createSocketHandler(BASE_AGENT_CONFIG.name, {agentName: BASE_AGENT_CONFIG.name, signal: workflow.signal});
    await withSocketClient(handler, {signal: invocation.signal}, async (client) => {
      await client.callTool({name: tool.name, arguments: {}});
      const reason = new Error(`${abortedSource} stopped`);
      (abortedSource === 'workflow' ? workflow : invocation).abort(reason);
      await assert.rejects(client.callTool({name: tool.name, arguments: {}}), /stopped/u);
      assert.equal(signals.length, 1);
      assert.equal(signals[0]?.aborted, true);
      assert.equal(signals[0]?.reason, reason);
    });
  });
}

async function withSocketClient(
  handler: McpSocketHandler,
  hooks: McpSocketHandlerHooks,
  inspect: (client: Client) => Promise<void>,
): Promise<void> {
  const server = createServer((socket) => {void handler(socket, hooks);});
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const socket = createConnection({host: '127.0.0.1', port: address.port});
  const client = new Client({name: 'durable-outcome-test', version: '1'});
  try {
    await client.connect(new StdioServerTransport(socket, socket));
    await inspect(client);
  } finally {
    await client.close();
    socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function createService(
  agents: AgentConfig[],
  toolRegistry: Pick<ToolRegistryService, 'byNames'> = {
    byNames() {
      return [];
    },
  },
): McpServerService {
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
    toolRegistry as ToolRegistryService,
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
    {mcpToolCallLoggingEnabled: false, mcpToolResultMaxBytes: 262_144,
      approvalPolicyMode: 'approvals_for_all', approvalPolicyAllowedModes: ['approvals_for_all']} as AppConfig,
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

function createToolDefinition(name: string): McpToolDefinition {
  return {
    name,
    description: name,
    parameters: z.object({}),
    handler: async () => ({ok: true}),
  };
}
