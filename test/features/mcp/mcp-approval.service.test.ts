import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {
  ApprovalDecision,
  ChannelAdapter,
  ChannelKind,
  ChatContext,
  FormAnswer,
  UserAnswer,
} from '../../../src/features/channels/core/contracts/chat.types';
import {ChannelRegistryService} from '../../../src/features/channels/core/channel-registry.service';
import {McpApprovalService} from '../../../src/features/mcp/approvals/mcp-approval.service';
import type {ApprovalService} from '../../../src/features/approvals/approval.service';
import type {ApprovalSubject} from '../../../src/features/approvals/approval-contracts';
import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';

function metrics(): AgentMetricsService {
  return {recordChannelDelivery() {}} as unknown as AgentMetricsService;
}

function makeAdapter(
  kind: ChannelKind,
  onApproval: (ctx: ChatContext) => ApprovalDecision,
): ChannelAdapter {
  return {
    kind,
    client: {
      async postReply() {
        return {messageId: null};
      },
      async postPrivate() {
        return {messageId: null};
      },
      async updateMessage() {
      },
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
    },
    approval: {
      async requestApproval(params) {
        return onApproval(params.context);
      },
    },
  };
}

void test('McpApprovalService denies approval when only legacy Slack fields are present', async () => {
  const channels = new ChannelRegistryService(metrics());
  const calls: ChatContext[] = [];
  channels.register(makeAdapter('slack', (ctx) => {
    calls.push(ctx);
    return {action: 'approved'};
  }));
  const service = new McpApprovalService(channels);

  const decision = await service.requestApproval({
    toolName: 'jira_update_issue',
    args: {key: 'ABC-1'},
    level: 'normal',
    context: {
      agentName: 'assistant',
      userId: 'U1',
      teamId: 'T1',
      channelId: 'C1',
      threadTs: '1710000000.000100',
    },
  });

  assert.deepEqual(decision, {action: 'denied'});
  assert.deepEqual(calls, []);
});

void test('McpApprovalService fails closed without durable authorization even when a channel adapter would approve', async () => {
  const channels = new ChannelRegistryService(metrics());
  const calls: ChatContext[] = [];
  channels.register(makeAdapter('telegram', (ctx) => {
    calls.push(ctx);
    return {action: 'approved'};
  }));
  const service = new McpApprovalService(channels);

  const decision = await service.requestApproval({
    toolName: 'jira_update_issue',
    args: {key: 'ABC-1'},
    level: 'critical',
    context: {
      agentName: 'assistant',
      userId: 'telegram:42',
      chat: {
        channel: 'telegram',
        channelId: '42',
        threadId: '7',
        externalUserId: '42',
        tenantId: null,
        isDirectMessage: true,
      },
    },
  });

  assert.deepEqual(decision, {action: 'denied'});
  assert.deepEqual(calls, []);
});

void test('McpApprovalService rejects direct tool approval inside a catalog workflow', async () => {
  const channels = new ChannelRegistryService(metrics());
  channels.register(makeAdapter('slack', () => ({action: 'approved'})));
  let authorizeCalls = 0;
  const durable = {
    async authorize() {
      authorizeCalls += 1;
      return {authorized: false, waitRequestId: 'approval-1', reason: 'required'} as const;
    },
    async resolve() { return 'resolved' as const; },
  } as unknown as ApprovalService;
  const service = new McpApprovalService(channels, undefined, durable);

  const decision = await service.requestApproval({
    toolName: 'jira_update_issue',
    args: {issueKey: 'SP-1', token: 'exact-secret'},
    level: 'critical',
    policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']},
    capabilityEnvelope: {tool: 'jira_update_issue', capability: 'issue.write'},
    context: {
      agentName: 'developer', userId: 'U1', teamId: 'T1', parentRunId: 42,
      chat: {channel: 'slack', channelId: 'C1', threadId: '171.1', externalUserId: 'U1', tenantId: 'T1', isDirectMessage: false},
      workflowRun: {id: 'nested-run', rootWorkflowRunId: 'root-run', workflowName: 'child', rootWorkflowName: 'root', executingWorkflowName: 'child', nodeId: 'mutate', stepPath: ['root', 'nested.child', 'mutate'], executionEpoch: 7, leaseToken: 'lease-7', executableDigest: 'exec-digest', inputDigest: 'input-digest'},
    },
  });
  assert.deepEqual(decision, {action: 'denied'});
  assert.equal(authorizeCalls, 0);
});

void test('McpApprovalService consumes an explicit one-shot grant before requiring live chat context', async () => {
  const channels = new ChannelRegistryService(metrics());
  const consumed: {value: {grantId: string; idempotencyKey: string; scope?: string; subject: ApprovalSubject} | null} = {value: null};
  const durable = {
    async consumeGrant(input: {grantId: string; idempotencyKey: string; scope?: string; subject: ApprovalSubject}) { consumed.value = input; return 'consumed' as const; },
  } as unknown as ApprovalService;
  const service = new McpApprovalService(channels, undefined, durable);

  const decision = await service.requestApproval({
    toolName: 'delegate_run', args: {agent: 'developer'}, level: 'critical',
    context: {agentName: 'assistant', userId: 'U1', parentRunId: 43, approvalId: 'approval-1'},
  });

  assert.deepEqual(decision, {action: 'approved', grantId: 'approval-1'});
  assert.ok(consumed.value);
  assert.equal(consumed.value.grantId, 'approval-1');
  assert.equal(consumed.value.idempotencyKey, `dispatch:${consumed.value.subject.key}`);
  assert.equal(consumed.value.scope, undefined);
  assert.equal(consumed.value.subject.agentRunId, '43');
});

void test('McpApprovalService does not re-authorize an already consumed standalone grant', async () => {
  const durable = {
    async consumeGrant() { return 'duplicate' as const; },
  } as unknown as ApprovalService;
  const service = new McpApprovalService(new ChannelRegistryService(metrics()), undefined, durable);

  const decision = await service.requestApproval({
    toolName: 'delegate_run', args: {agent: 'developer'}, level: 'critical',
    context: {agentName: 'assistant', userId: 'U1', approvalId: 'approval-1'},
  });

  assert.deepEqual(decision, {action: 'denied'});
});

void test('McpApprovalService gives independent standalone mutations distinct approval subjects', async () => {
  const channels = new ChannelRegistryService(metrics());
  channels.register(makeAdapter('slack', () => ({action: 'approved'})));
  const subjects: ApprovalSubject[] = [];
  const durable = {
    async authorize(input: {subject: ApprovalSubject}) {
      subjects.push(input.subject);
      return {authorized: false, waitRequestId: `approval-${subjects.length}`, reason: 'required'} as const;
    },
    async resolve() { return 'resolved' as const; },
    async consumeGrant() { return 'consumed' as const; },
  } as unknown as ApprovalService;
  const service = new McpApprovalService(channels, undefined, durable);
  const request = (actionInstanceId: string) => service.requestApproval({
    toolName: 'jira_update_issue',
    args: {issueKey: 'SP-1'},
    level: 'critical',
    context: {
      agentName: 'assistant',
      userId: 'U1',
      actionInstanceId,
      chat: {channel: 'slack', channelId: 'C1', threadId: null, externalUserId: 'U1', tenantId: 'T1', isDirectMessage: false},
    },
  });

  assert.deepEqual(await request('occurrence-1'), {action: 'approved', grantId: 'approval-1'});
  assert.deepEqual(await request('occurrence-2'), {action: 'approved', grantId: 'approval-2'});
  assert.equal(subjects.length, 2);
  assert.notEqual(subjects[0]?.key, subjects[1]?.key);
});

void test('McpApprovalService preserves explicit idempotency retry dedupe across occurrences', async () => {
  const channels = new ChannelRegistryService(metrics());
  channels.register(makeAdapter('slack', () => ({action: 'approved'})));
  const subjects: ApprovalSubject[] = [];
  const durable = {
    async authorize(input: {subject: ApprovalSubject}) {
      subjects.push(input.subject);
      return {authorized: false, waitRequestId: `approval-${subjects.length}`, reason: 'required'} as const;
    },
    async resolve() { return 'resolved' as const; },
    async consumeGrant() { return 'consumed' as const; },
  } as unknown as ApprovalService;
  const service = new McpApprovalService(channels, undefined, durable);
  const request = (actionInstanceId: string) => service.requestApproval({
    toolName: 'jira_update_issue',
    args: {issueKey: 'SP-1'},
    level: 'critical',
    context: {
      agentName: 'assistant',
      userId: 'U1',
      actionInstanceId,
      idempotencyKey: 'retry-request-1',
      chat: {channel: 'slack', channelId: 'C1', threadId: null, externalUserId: 'U1', tenantId: 'T1', isDirectMessage: false},
    },
  });

  assert.deepEqual(await request('occurrence-1'), {action: 'approved', grantId: 'approval-1'});
  assert.deepEqual(await request('occurrence-2'), {action: 'approved', grantId: 'approval-2'});
  assert.deepEqual(subjects.map(({key}) => key), ['retry-request-1', 'retry-request-1']);
});

void test('McpApprovalService preserves a terminal durable denial reason', async () => {
  const channels = new ChannelRegistryService(metrics());
  channels.register(makeAdapter('slack', () => ({action: 'approved'})));
  const durable = {
    async authorize() {
      return {authorized: false, waitRequestId: 'approval-expired', reason: 'approval_expired', terminal: true} as const;
    },
  } as unknown as ApprovalService;
  const service = new McpApprovalService(channels, undefined, durable);

  const decision = await service.requestApproval({
    toolName: 'jira_update_issue',
    args: {issueKey: 'SP-1'},
    level: 'critical',
    context: {
      agentName: 'developer',
      userId: 'U1',
      chat: {channel: 'slack', channelId: 'C1', threadId: '171.1', externalUserId: 'U1', tenantId: 'T1', isDirectMessage: false},
    },
  });

  assert.deepEqual(decision, {action: 'denied', reason: 'expired'});
});
