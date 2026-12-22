import {createModulePolicyFixture} from '../../helpers/team-module-policy.helper';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import {McpToolVisibilityService} from '../../../src/features/mcp/visibility/mcp-tool-visibility.service';
import type {IntegrationRegistryService} from '../../../src/features/integrations/core';
import type {McpAgentConfig, McpToolDefinition, McpToolVisibility} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {IntegrationProviderId as IntegrationProvider} from '@sprout/sdk';
import type {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import type {UserService} from '../../../src/features/identity/users/user.service';
import {TeamModulePolicyService} from '../../../src/features/modules';
import {McpToolVisibilitySchema} from '../../../packages/sdk/src/tools';

const noAdminUsers = {
  async findByUserId() {
    return null;
  },
  isAdmin() {
    return false;
  },
} as unknown as UserService;

void test('McpToolVisibilityService filters per-tool requiredIntegration by connected providers', async () => {
  const integrations = createIntegrationServiceStub({U1: ['jira'], U2: []});
  const service = new McpToolVisibilityService(integrations.service, new TeamModulePolicyService(), noAdminUsers);
  const config = createConfig([
    {name: 'search_jira_issues', requiredIntegration: 'jira'},
    {name: 'list_merge_requests', requiredIntegration: 'gitlab'},
    {name: 'plain_tool'},
  ]);

  const connected = await service.resolveConfig({agentName: 'assistant', config, userId: 'U1'});
  const disconnected = await service.resolveConfig({agentName: 'assistant', config, userId: 'U2'});
  const anonymous = await service.resolveConfig({agentName: 'assistant', config});

  assert.deepEqual(integrations.calls, ['U1', 'U2']);
  assert.deepEqual(toolNames(connected), ['search_jira_issues', 'plain_tool']);
  assert.deepEqual(toolNames(disconnected), ['plain_tool']);
  assert.deepEqual(toolNames(anonymous), ['plain_tool']);
});

void test('McpToolVisibilityService requires every integration of a plural tool binding', async () => {
  const integrations = createIntegrationServiceStub({
    U1: ['jira', 'gitlab'],
    U2: ['jira'],
  });
  const service = new McpToolVisibilityService(
    integrations.service,
    new TeamModulePolicyService(),
    noAdminUsers,
  );
  const config = createConfig([
    {name: 'cross_provider_read', requiredIntegrations: ['gitlab', 'jira']},
    {name: 'plain_tool'},
  ]);

  assert.deepEqual(toolNames(await service.resolveConfig({
    agentName: 'assistant',
    config,
    userId: 'U1',
  })), ['cross_provider_read', 'plain_tool']);
  assert.deepEqual(toolNames(await service.resolveConfig({
    agentName: 'assistant',
    config,
    userId: 'U2',
  })), ['plain_tool']);
});

void test('McpToolVisibilityService uses exact admitted providers without a global lookup', async () => {
  const integrations = createIntegrationServiceStub({U1: ['gitlab']});
  const service = new McpToolVisibilityService(integrations.service, new TeamModulePolicyService(), noAdminUsers);
  const config = createConfig([
    {name: 'search_jira_issues', requiredIntegration: 'jira'},
    {name: 'list_merge_requests', requiredIntegration: 'gitlab'},
    {name: 'plain_tool'},
  ], ['jira']);

  const filtered = await service.resolveConfig({
    agentName: 'catalog-agent',
    config,
    userId: 'U1',
    connectedProviders: new Set(['jira']),
  });

  assert.deepEqual(integrations.calls, []);
  assert.deepEqual(toolNames(filtered), ['search_jira_issues', 'plain_tool']);
});

void test('McpToolVisibilityService hides integration-gated tools when provider lookup fails', async () => {
  const service = new McpToolVisibilityService({
    async listConnectedProvidersForUser() {
      throw new Error('db unavailable');
    },
  } as unknown as IntegrationConnectionService, new TeamModulePolicyService(), noAdminUsers);
  const config = createConfig([
    {name: 'search_jira_issues', requiredIntegration: 'jira'},
    {name: 'plain_tool'},
  ]);

  const filtered = await service.resolveConfig({agentName: 'assistant', config, userId: 'U1'});

  assert.deepEqual(toolNames(filtered), ['plain_tool']);
});

void test('McpToolVisibilityService exposes chat tools for connected integrations only', async () => {
  const integrations = createIntegrationServiceStub(['jira', 'confluence']);
  const service = new McpToolVisibilityService(integrations.service, new TeamModulePolicyService(), noAdminUsers);

  const filtered = await service.resolveConfig({
    agentName: 'custom-chat-agent',
    config: createSlackAssistantConfig(),
    userId: 'U1',
    chat: {
      channel: 'slack',
      channelId: 'C1',
      threadId: '171.000',
      externalUserId: 'U1',
      tenantId: 'T1',
      isDirectMessage: false,
    },
  });

  assert.deepEqual(integrations.calls, []);
  assert.deepEqual(toolNames(filtered), [
    'get_slack_user',
    'add_slack_reaction',
    'get_slack_messages',
    'ask_user',
    'ask_user_form',
    'list_my_integrations',
    'request_user_authorization',
    'list_agents',
    'delegate_run',
    'list_subagent_runs',
  ]);
});

void test('McpToolVisibilityService hides unsafe tools without user or chat context', async () => {
  const integrations = createIntegrationServiceStub(['jira', 'gitlab', 'confluence', 'google']);
  const service = new McpToolVisibilityService(integrations.service, new TeamModulePolicyService(), noAdminUsers);

  const filtered = await service.resolveConfig({
    agentName: 'assistant',
    config: createSlackAssistantConfig(),
  });

  assert.deepEqual(integrations.calls, []);
  assert.deepEqual(toolNames(filtered), [
    'list_agents',
    'delegate_run',
    'list_subagent_runs',
  ]);
});

void test('McpToolVisibilityService hides slack-only tools without explicit chat context', async () => {
  const integrations = createIntegrationServiceStub({U1: ['jira'], U2: []});
  const service = new McpToolVisibilityService(integrations.service, new TeamModulePolicyService(), noAdminUsers);

  const filtered = await service.resolveConfig({
    agentName: 'assistant',
    config: createSlackAssistantConfig(),
    userId: 'U1',
  });

  assert.deepEqual(integrations.calls, []);
  assert.deepEqual(toolNames(filtered), [
    'list_my_integrations',
    'list_agents',
    'delegate_run',
    'list_subagent_runs',
  ]);
});

void test('McpToolVisibilityService hides slack-only tools in telegram chat context', async () => {
  const integrations = createIntegrationServiceStub(['jira', 'gitlab', 'confluence', 'google']);
  const service = new McpToolVisibilityService(integrations.service, new TeamModulePolicyService(), noAdminUsers);

  const filtered = await service.resolveConfig({
    agentName: 'assistant',
    config: createSlackAssistantConfig(),
    userId: 'telegram:42',
    chat: {
      channel: 'telegram',
      channelId: '42',
      threadId: null,
      externalUserId: '42',
      tenantId: null,
      isDirectMessage: true,
    },
  });

  assert.deepEqual(integrations.calls, []);
  assert.deepEqual(toolNames(filtered), [
    'ask_user',
    'ask_user_form',
    'list_my_integrations',
    'list_agents',
    'delegate_run',
    'list_subagent_runs',
  ]);
});

void test('McpToolVisibilityService leaves unscoped tools untouched for any agent name', async () => {
  const integrations = createIntegrationServiceStub([]);
  const service = new McpToolVisibilityService(integrations.service, new TeamModulePolicyService(), noAdminUsers);
  const config = createConfig([
    {name: 'plain_a'},
    {name: 'plain_b'},
  ]);

  const filtered = await service.resolveConfig({
    agentName: '@sprout/jira/jira-master',
    config,
    userId: 'U1',
  });

  assert.deepEqual(integrations.calls, []);
  assert.deepEqual(toolNames(filtered), ['plain_a', 'plain_b']);
});

void test('McpToolVisibilityService uses product teamId and never the chat tenant for module policy', async () => {
  const integrations = createIntegrationServiceStub([]);
  const modules = createModulePolicyFixture({
    'sprout/modules': {
      teams: {
        core: [{id: 'mcp-tools', kind: 'tool', enabled: false}],
        T1: [{id: 'mcp-tools', kind: 'tool', enabled: false}],
      },
    },
  });
  const service = new McpToolVisibilityService(integrations.service, modules, noAdminUsers);
  const config = createConfig([{name: 'protected', module: {
    moduleId: 'mcp-tools',
    kind: 'tool',
    capability: 'protected',
  }}]);
  const chat = {
    channel: 'slack' as const,
    channelId: 'C1',
    threadId: null,
    externalUserId: 'U1',
    tenantId: 'T1',
    isDirectMessage: false,
  };

  const unscoped = await service.resolveConfig({agentName: 'assistant', config, chat});
  const productTeam = await service.resolveConfig({agentName: 'assistant', config, chat, teamId: 'core'});

  assert.deepEqual(toolNames(unscoped), ['protected']);
  assert.deepEqual(toolNames(productTeam), []);
});

void test('McpToolVisibilityService applies external MCP allow lists for agents, users and workflows', async () => {
  const integrations = createIntegrationServiceStub([]);
  const service = new McpToolVisibilityService(integrations.service, new TeamModulePolicyService(), noAdminUsers);
  const config = createConfig([
    {name: 'external_mcp_search_a', visibility: {allowedAgents: ['assistant'], allowedUsers: ['U1']}},
    {name: 'external_mcp_search_b', visibility: {allowedWorkflows: ['release']}},
    {name: 'plain_tool'},
  ]);

  const allowed = await service.resolveConfig({
    agentName: 'assistant',
    config,
    userId: 'U1',
    workflowName: 'release',
  });
  const blocked = await service.resolveConfig({
    agentName: '@sprout/jira/jira-master',
    config,
    userId: 'U2',
    workflowName: 'triage',
  });

  assert.deepEqual(toolNames(allowed), ['external_mcp_search_a', 'external_mcp_search_b', 'plain_tool']);
  assert.deepEqual(toolNames(blocked), ['plain_tool']);
});

void test('McpToolVisibilityService applies agent required integrations', async () => {
  const integrations = createIntegrationServiceStub({U1: ['jira'], U2: []});
  const service = new McpToolVisibilityService(integrations.service, new TeamModulePolicyService(), noAdminUsers);
  const config = createConfig([{name: 'search_jira_issues'}], ['jira']);

  const allowed = await service.resolveConfig({
    agentName: '@sprout/jira/jira-master',
    config,
    userId: 'U1',
  });
  const blocked = await service.resolveConfig({
    agentName: '@sprout/jira/jira-master',
    config,
    userId: 'U2',
  });

  assert.deepEqual(integrations.calls, ['U1', 'U2']);
  assert.deepEqual(toolNames(allowed), ['search_jira_issues']);
  assert.deepEqual(toolNames(blocked), []);
});

void test('McpToolVisibilityService ignores stale connections for unavailable integrations', async () => {
  const integrations = createIntegrationServiceStub(['jira']);
  const activeRegistry = {
    isKnownProvider: () => false,
  } as unknown as IntegrationRegistryService;
  const service = new McpToolVisibilityService(
    integrations.service,
    new TeamModulePolicyService(),
    noAdminUsers,
    activeRegistry,
  );
  const config = createConfig([{name: 'search_jira_issues'}], ['jira']);

  const resolved = await service.resolveConfig({
    agentName: '@sprout/jira/jira-master',
    config,
    userId: 'U1',
  });

  assert.deepEqual(toolNames(resolved), []);
});

void test('McpToolVisibilitySchema accepts only an enabled admin requirement', () => {
  assert.deepEqual(McpToolVisibilitySchema.parse({requiresAdmin: true}), {requiresAdmin: true});
  assert.equal(McpToolVisibilitySchema.safeParse({requiresAdmin: false}).success, false);
});

void test('McpToolVisibilityService exposes admin tools only to a resolved canonical admin', async () => {
  const integrations = createIntegrationServiceStub([]);
  const users = createUserServiceStub({admin: 'admin', member: 'user'});
  const service = new McpToolVisibilityService(
    integrations.service,
    new TeamModulePolicyService(),
    users.service,
  );
  const config = createConfig([
    {name: 'trace_a', visibility: {requiresAdmin: true}},
    {name: 'trace_b', visibility: {requiresAdmin: true, requiresUserContext: true}},
    {name: 'plain_tool'},
  ]);

  const admin = await service.resolveConfig({agentName: 'assistant', config, userId: 'admin'});
  const member = await service.resolveConfig({agentName: 'assistant', config, userId: 'member'});
  const unknown = await service.resolveConfig({agentName: 'assistant', config, userId: 'missing'});
  const anonymous = await service.resolveConfig({agentName: 'assistant', config});

  assert.deepEqual(toolNames(admin), ['trace_a', 'trace_b', 'plain_tool']);
  assert.deepEqual(toolNames(member), ['plain_tool']);
  assert.deepEqual(toolNames(unknown), ['plain_tool']);
  assert.deepEqual(toolNames(anonymous), ['plain_tool']);
  assert.deepEqual(users.calls, ['admin', 'member', 'missing']);
});

void test('McpToolVisibilityService fails admin visibility closed when role lookup fails', async () => {
  const integrations = createIntegrationServiceStub([]);
  const users = createUserServiceStub({}, true);
  const service = new McpToolVisibilityService(
    integrations.service,
    new TeamModulePolicyService(),
    users.service,
  );
  const config = createConfig([
    {name: 'trace', visibility: {requiresAdmin: true}},
    {name: 'plain_tool'},
  ]);

  const resolved = await service.resolveConfig({agentName: 'assistant', config, userId: 'admin'});

  assert.deepEqual(toolNames(resolved), ['plain_tool']);
  assert.deepEqual(users.calls, ['admin']);
});

function createIntegrationServiceStub(providers: IntegrationProvider[] | Record<string, IntegrationProvider[]>): {
  calls: string[];
  service: IntegrationConnectionService;
} {
  const calls: string[] = [];
  const service = {
    async listConnectedProvidersForUser(userId: string) {
      calls.push(userId);
      return Array.isArray(providers) ? providers : providers[userId] ?? [];
    },
  } as unknown as IntegrationConnectionService;
  return {calls, service};
}

function createUserServiceStub(
  roles: Readonly<Record<string, 'admin' | 'user'>>,
  failLookup = false,
): {calls: string[]; service: UserService} {
  const calls: string[] = [];
  const service = {
    async findByUserId(userId: string) {
      calls.push(userId);
      if (failLookup) throw new Error('db unavailable');
      const role = roles[userId];
      return role ? {userId, role} : null;
    },
    isAdmin(user: {role?: string} | null) {
      return user?.role === 'admin';
    },
  } as unknown as UserService;
  return {calls, service};
}

function createSlackAssistantConfig(): McpAgentConfig {
  return createConfig([
    {name: 'get_slack_user', visibility: {channels: ['slack']}},
    {name: 'add_slack_reaction', visibility: {channels: ['slack']}},
    {name: 'get_slack_messages', visibility: {channels: ['slack']}},
    {name: 'ask_user', visibility: {requiresChatContext: true}},
    {name: 'ask_user_form', visibility: {requiresChatContext: true}},
    {name: 'list_my_integrations', visibility: {requiresUserContext: true}},
    {name: 'request_user_authorization', visibility: {channels: ['slack'], requiresUserContext: true}},
    {name: 'list_agents'},
    {name: 'delegate_run'},
    {name: 'list_subagent_runs'},
  ]);
}

function createConfig(
  stubs: Array<{
    name: string;
    requiredIntegration?: IntegrationProvider;
    requiredIntegrations?: readonly IntegrationProvider[];
    visibility?: McpToolVisibility;
    module?: McpToolDefinition['module'];
  }>,
  requiredIntegrations: IntegrationProvider[] = [],
): McpAgentConfig {
  const tools: McpToolDefinition[] = stubs.map((s) => ({
    name: s.name,
    description: s.name,
    parameters: z.object({}),
    requiredIntegration: s.requiredIntegration,
    requiredIntegrations: s.requiredIntegrations,
    visibility: s.visibility,
    module: s.module,
    handler: async () => ({ok: true}),
  }));
  return {tools, mode: 'direct', requiredIntegrations};
}

function toolNames(config: McpAgentConfig): string[] {
  return config.tools.map((tool) => tool.name);
}
