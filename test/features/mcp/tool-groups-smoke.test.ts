import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {InteractionToolGroup} from '../../../src/features/mcp/tools/groups/interaction-tools.group';
import {
  TOOL_METADATA_KEY,
  type ToolMetadata,
} from '../../../src/features/mcp/tools/tool-group';
import {ChannelRegistryService} from '../../../src/features/channels/core/channel-registry.service';
import {
  CHANNEL_ACCESS_DENIED_TEXT,
  ChannelUserAccessService,
} from '../../../src/features/channels/core/channel-user-access.service';
import type {
  ChannelAdapter,
  ChatContext,
  FormAnswer,
  UserAnswer,
} from '../../../src/features/channels/core/contracts/chat.types';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';
import {createAppConfig} from '../../helpers/config.helper';

function metrics(): AgentMetricsService {
  return {recordChannelDelivery() {}} as unknown as AgentMetricsService;
}

void test('Interaction tool group routes choice prompts through the chat channel adapter', async () => {
  const choices: Array<{
    ctx: ChatContext;
    question: string;
    choices: Array<{label: string; value: string}>;
  }> = [];
  const registry = new ChannelRegistryService(metrics());
  registry.register(createAdapter({
    async askChoice(params) {
      choices.push(params);
      return {value: 'ship', label: 'Ship it'};
    },
  }));
  const group = new InteractionToolGroup(registry);

  const result = await group.askUser({
    question: 'Deploy now?',
    choices: [{label: 'Ship it', value: 'ship'}],
  }, {
    agentName: 'assistant',
    userId: 'user-1',
    chat: {
      channel: 'telegram',
      channelId: 'chat-1',
      threadId: 'topic-1',
      externalUserId: 'tg-1',
      tenantId: 'tenant-1',
      isDirectMessage: true,
    },
  });

  assert.deepEqual(result, {answer: 'ship', label: 'Ship it'});
  assert.deepEqual(choices, [{
    ctx: {
      channel: 'telegram',
      channelId: 'chat-1',
      threadId: 'topic-1',
      externalUserId: 'tg-1',
      userId: 'user-1',
      tenantId: 'tenant-1',
      isDirectMessage: true,
    },
    question: 'Deploy now?',
    choices: [{label: 'Ship it', value: 'ship'}],
  }]);
});

void test('Interaction tool group distinguishes cancelled user prompts from timeouts', async () => {
  const registry = new ChannelRegistryService(metrics());
  registry.register(createAdapter({
    async askText() {
      return {cancelled: true};
    },
    async askForm() {
      return {cancelled: true};
    },
  }));
  const group = new InteractionToolGroup(registry);
  const ctx: McpToolContext = {
    agentName: 'assistant',
    userId: 'user-1',
    chat: {
      channel: 'telegram',
      channelId: 'chat-1',
      threadId: null,
      externalUserId: 'tg-1',
      tenantId: 'tenant-1',
      isDirectMessage: true,
    },
  };

  assert.deepEqual(await group.askUser({question: 'Continue?'}, ctx), {answer: null, cancelled: true});
  assert.deepEqual(await group.askUserForm({
    title: 'Clarify',
    fields: [{id: 'scope', type: 'text', label: 'Scope'}],
  }, ctx), {values: null, cancelled: true});
});

void test('Interaction tool group preserves form field values named like old cancellation metadata', async () => {
  const registry = new ChannelRegistryService(metrics());
  registry.register(createAdapter({
    async askForm() {
      return {__interactionStatus: 'cancelled'};
    },
  }));
  const group = new InteractionToolGroup(registry);
  const ctx: McpToolContext = {
    agentName: 'assistant',
    userId: 'user-1',
    chat: {
      channel: 'telegram',
      channelId: 'chat-1',
      threadId: null,
      externalUserId: 'tg-1',
      tenantId: 'tenant-1',
      isDirectMessage: true,
    },
  };

  assert.deepEqual(await group.askUserForm({
    title: 'Clarify',
    fields: [{id: '__interactionStatus', type: 'text', label: 'Status'}],
  }, ctx), {values: {__interactionStatus: 'cancelled'}});
});

void test('Interaction tool group returns a controlled error without chat context', async () => {
  const group = new InteractionToolGroup(new ChannelRegistryService(metrics()));
  const ctx: McpToolContext = {agentName: 'assistant'};

  const result = await group.askUserForm({
    title: 'Clarify',
    fields: [{id: 'scope', type: 'text', label: 'Scope'}],
  }, ctx);

  assert.deepEqual(result, {values: null, error: 'No chat context.'});
});

void test('Interaction tool group routes targeted review prompts to selected user', async () => {
  const forms: Array<{
    ctx: ChatContext;
    title: string;
    description?: string;
  }> = [];
  const registry = new ChannelRegistryService(metrics());
  registry.register(createAdapter({
    async askForm(params) {
      forms.push({ctx: params.ctx, title: params.title, description: params.description});
      return {verdict: 'approved', comments: 'Ready for Jira'};
    },
  }, 'slack'));
  const group = new InteractionToolGroup(registry);

  const result = await group.requestUserReview({
    targetUserId: 'slack:U-reviewer',
    reviewKind: 'tech',
    artifactTitle: 'Discovery page',
    artifactUrl: 'https://confluence.example.com/page',
    summary: 'Please review technical feasibility.',
  }, {
    agentName: 'workflow',
    userId: 'U-requester',
    chat: {
      channel: 'slack',
      channelId: 'C-team',
      threadId: '170000.001',
      externalUserId: 'U-requester',
      tenantId: 'T1',
      isDirectMessage: false,
    },
  });

  assert.deepEqual(result, {
    status: 'approved',
    approved: true,
    comments: 'Ready for Jira',
    targetUserId: 'slack:U-reviewer',
    reviewKind: 'tech',
  });
  assert.equal(forms.length, 1);
  assert.deepEqual(forms[0].ctx, {
    channel: 'slack',
    channelId: 'U-reviewer',
    threadId: null,
    externalUserId: 'U-reviewer',
    userId: 'U-reviewer',
    tenantId: 'T1',
    isDirectMessage: true,
  });
  assert.equal(forms[0].title, 'Tech review');
  assert.match(forms[0].description ?? '', /https:\/\/confluence\.example\.com\/page/);
});

void test('Interaction tool handlers satisfy every exact declared output contract', async () => {
  const registry = new ChannelRegistryService(metrics());
  registry.register(createAdapter({
    async askText() {
      return {value: 'yes'};
    },
    async askForm(params): Promise<FormAnswer | null> {
      if (params.fields.some((field) => field.id === 'verdict')) {
        return {verdict: 'changes_requested', comments: 'Please revise'};
      }
      return {scope: 'repository'};
    },
  }, 'slack'));
  const group = new InteractionToolGroup(registry);
  const ctx: McpToolContext = {
    agentName: 'assistant',
    userId: 'U1',
    chat: {
      channel: 'slack',
      channelId: 'C1',
      threadId: '171.000',
      externalUserId: 'U1',
      tenantId: 'T1',
      isDirectMessage: false,
    },
  };
  const outputs: Array<[keyof InteractionToolGroup, unknown]> = [
    ['askUser', await group.askUser({question: 'Continue?'}, ctx)],
    ['askUserForm', await group.askUserForm({
      title: 'Scope',
      fields: [{id: 'scope', type: 'text', label: 'Scope'}],
    }, ctx)],
    ['requestUserReview', await group.requestUserReview({
      targetUserId: 'slack:U-reviewer',
      reviewKind: 'tech',
      artifactTitle: 'Plan',
      summary: 'Review the plan.',
    }, ctx)],
  ];
  for (const [methodName, value] of outputs) {
    interactionToolMetadata(methodName).output?.parse(value);
  }
});

void test('Interaction tool group denies targeted review prompts for non-whitelisted users', async () => {
  let formCalls = 0;
  const registry = new ChannelRegistryService(metrics());
  registry.register(createAdapter({
    async askForm() {
      formCalls += 1;
      return {verdict: 'approved'};
    },
  }, 'slack'));
  const access = new ChannelUserAccessService(createAppConfig({accessAllowedUsers: ['slack:U-allowed']}));
  const group = new InteractionToolGroup(registry, access);

  const result = await group.requestUserReview({
    targetUserId: 'slack:U-denied',
    reviewKind: 'qa',
    artifactTitle: 'Discovery page',
    summary: 'Please review QA scope.',
  }, {
    agentName: 'workflow',
    userId: 'U-requester',
    chat: {
      channel: 'slack',
      channelId: 'C-team',
      externalUserId: 'U-requester',
      isDirectMessage: false,
    },
  });

  assert.deepEqual(result, {
    status: 'error',
    approved: false,
    comments: '',
    targetUserId: 'slack:U-denied',
    reviewKind: 'qa',
    error: CHANNEL_ACCESS_DENIED_TEXT,
  });
  assert.equal(formCalls, 0);
});

function createAdapter(overrides: Partial<ChannelAdapter['interaction']>, kind: ChannelAdapter['kind'] = 'telegram'): ChannelAdapter {
  return {
    kind,
    client: {
      async postReply() {
        return {messageId: null};
      },
      async postPrivate() {
        return {messageId: null};
      },
      async updateMessage() {},
      async resolveUserProfile() {
        return {};
      },
    },
    interaction: {
      async askChoice(): Promise<UserAnswer | null> {
        return null;
      },
      async askText(): Promise<UserAnswer | null> {
        return null;
      },
      async askForm(): Promise<FormAnswer | null> {
        return null;
      },
      ...overrides,
    },
    approval: {
      async requestApproval() {
        return {action: 'approved'};
      },
    },
  };
}

function interactionToolMetadata(methodName: keyof InteractionToolGroup): ToolMetadata {
  const metadata = Reflect.getMetadata(
    TOOL_METADATA_KEY,
    InteractionToolGroup.prototype,
    methodName,
  ) as ToolMetadata | undefined;
  assert.ok(metadata?.output, `Expected ${String(methodName)} to declare an output schema.`);
  return metadata;
}
