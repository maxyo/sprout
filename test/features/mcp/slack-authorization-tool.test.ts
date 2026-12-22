import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {McpToolContext} from '@sprout/sdk';
import {SlackToolGroup} from '../../../src/features/mcp/tools/groups/slack-tools.group';
import {
  TOOL_METADATA_KEY,
  type ToolMetadata,
} from '../../../src/features/mcp/tools/tool-group';
import type {SlackClientService} from '../../../src/features/slack/client/slack-client.service';
import type {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';

type SentEphemeral = {
  channelId: string;
  userId: string;
  text: string;
  threadTs?: string;
  blocks?: unknown[];
};

type SentReply = {
  channelId: string;
  text: string;
  threadTs?: string;
  blocks?: unknown[];
};

void test('request_user_authorization posts an ephemeral prompt only to the requesting Slack user', async () => {
  const calls = createAuthorizationDeps();
  const group = new SlackToolGroup(calls.slack, calls.credentials);

  const result = await group.requestUserAuthorization(
    {provider: 'gitlab', reason: 'чтобы посмотреть твои MR-ы'},
    {agentName: 'assistant', userId: 'U1', channelId: 'C1', threadTs: '171.000'},
  );

  assert.deepEqual(result, {status: 'prompt_sent', provider: 'gitlab', delivery: 'ephemeral'});
  assert.equal(calls.replies.length, 0);
  assert.equal(calls.ephemerals.length, 1);
  assert.equal(calls.ephemerals[0]?.channelId, 'C1');
  assert.equal(calls.ephemerals[0]?.userId, 'U1');
  assert.equal(calls.ephemerals[0]?.threadTs, '171.000');
  assert.match(calls.ephemerals[0]?.text ?? '', /Нужна авторизация/);
  assert.ok(calls.ephemerals[0]?.blocks && calls.ephemerals[0].blocks.length > 0);
});

void test('list_my_integrations exposes exact personal refs and display aliases without credential material', async () => {
  const calls = createAuthorizationDeps();
  calls.credentials.listConnections = async () => [{
    provider: 'jira',
    connectionRef: 'jira-connection-ref-1',
    connectionAlias: 'Customer Jira',
    authType: 'pat_bearer',
    accountId: 'account-1',
    expiresAt: null,
  }];
  const group = new SlackToolGroup(calls.slack, calls.credentials);

  assert.deepEqual(await group.listMyIntegrations({}, {
    agentName: 'assistant',
    userId: 'U1',
  }), {
    connected: [{
      provider: 'jira',
      connectionRef: 'jira-connection-ref-1',
      connectionAlias: 'Customer Jira',
      authType: 'pat_bearer',
      accountId: 'account-1',
      expiresAt: null,
    }],
  });
  assert.deepEqual(await group.listMyIntegrations({}, {agentName: 'assistant'}), {
    connected: [],
    note: 'No Slack userId in context.',
  });
});

void test('request_user_authorization falls back to a direct message when ephemeral delivery fails', async () => {
  const calls = createAuthorizationDeps({ephemeralError: new Error('not_in_channel')});
  const group = new SlackToolGroup(calls.slack, calls.credentials);

  const result = await group.requestUserAuthorization(
    {provider: 'jira'},
    {agentName: 'assistant', userId: 'U1', channelId: 'C1', threadTs: '171.000'},
  );

  assert.deepEqual(result, {status: 'prompt_sent', provider: 'jira', delivery: 'direct_message_fallback'});
  assert.equal(calls.ephemerals.length, 1);
  assert.deepEqual(calls.replies.map(({channelId, threadTs}) => ({channelId, threadTs})), [
    {channelId: 'U1', threadTs: undefined},
  ]);
});

void test('SlackToolGroup handlers satisfy exact outputs and reaction retries remain non-idempotent', async () => {
  const calls = createAuthorizationDeps();
  calls.credentials.listConnections = async () => [];
  const slack = calls.slack as unknown as Record<string, unknown>;
  slack.getUserInfo = async () => ({
    id: 'U1',
    name: 'max',
    realName: 'Max',
    email: 'max@example.test',
    timezone: 'Europe/Nicosia',
    isBot: false,
  });
  slack.addReaction = async () => undefined;
  slack.fetchDirectMessages = async () => [{
    ts: '171.000',
    text: 'hello',
    userId: 'U1',
    botId: null,
  }];
  const group = new SlackToolGroup(calls.slack, calls.credentials, {
    listSetupTargets() {
      return [{provider: 'jira'}];
    },
  } as never);
  const context: McpToolContext = {
    agentName: 'assistant',
    userId: 'U1',
    channelId: 'C1',
    threadTs: '171.000',
  };
  const outputs: Array<[keyof SlackToolGroup, unknown]> = [
    ['getSlackUser', await group.getSlackUser({userId: 'U1'})],
    ['addReaction', await group.addReaction({
      channelId: 'C1',
      timestamp: '171.000',
      emoji: 'thumbsup',
    })],
    ['getMessages', await group.getMessages({channelId: 'C1'})],
    ['offerIntegrationSetup', await group.offerIntegrationSetup({}, context)],
    ['listMyIntegrations', await group.listMyIntegrations({}, context)],
    ['requestUserAuthorization', await group.requestUserAuthorization({provider: 'jira'}, context)],
  ];
  for (const [methodName, value] of outputs) {
    slackToolMetadata(methodName).output?.parse(value);
  }
  assert.equal(slackToolMetadata('addReaction').idempotent, false);
});

function createAuthorizationDeps(options: {ephemeralError?: Error} = {}): {
  slack: SlackClientService;
  credentials: IntegrationCredentialService;
  ephemerals: SentEphemeral[];
  replies: SentReply[];
} {
  const ephemerals: SentEphemeral[] = [];
  const replies: SentReply[] = [];
  const slack = {
    async postEphemeral(channelId: string, userId: string, text: string, threadTs?: string, blocks?: unknown[]): Promise<void> {
      ephemerals.push({channelId, userId, text, threadTs, blocks});
      if (options.ephemeralError) throw options.ephemeralError;
    },
    async postReply(channelId: string, text: string, threadTs?: string, blocks?: unknown[]): Promise<void> {
      replies.push({channelId, text, threadTs, blocks});
    },
  } as unknown as SlackClientService;
  const credentials = {
    async listConnections() { return []; },
    isProviderAvailable() { return true; },
    getProviderLabel(provider: string) { return provider === 'gitlab' ? 'GitLab' : provider === 'jira' ? 'Jira' : provider; },
    async startAuth() { return {authUrl: 'https://oauth.example.test/authorize'}; },
  } as unknown as IntegrationCredentialService;

  return {slack, credentials, ephemerals, replies};
}

function slackToolMetadata(methodName: keyof SlackToolGroup): ToolMetadata {
  const metadata = Reflect.getMetadata(
    TOOL_METADATA_KEY,
    SlackToolGroup.prototype,
    methodName,
  ) as ToolMetadata | undefined;
  assert.ok(metadata?.output, `Expected ${String(methodName)} to declare an output schema.`);
  return metadata;
}
