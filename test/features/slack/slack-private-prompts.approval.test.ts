import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SlackApprovalGateway} from '../../../src/features/channels/slack/slack-approval.gateway';
import {
  chatCtx,
  collectBlockText,
  createSlackPrivatePromptsDouble,
  createTestConfig,
  dmCtx,
  extractStringActionValue,
  flushMicrotasks,
  wait,
} from './slack-private-prompts.helpers';

void test('SlackApprovalGateway sends approval prompts only to requester and rejects other actors', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackApprovalGateway(slack.client, createTestConfig());

  const decisionPromise = service.requestApproval({
    toolName: 'danger_tool',
    args: {id: 42},
    level: 'critical',
    context: chatCtx('U1', 'C1', '171.000'),
  });
  await flushMicrotasks();

  assert.equal(slack.ephemerals.length, 1);
  assert.equal(slack.ephemerals[0]?.channelId, 'C1');
  assert.equal(slack.ephemerals[0]?.userId, 'U1');
  assert.equal(slack.replies.length, 0);

  const approvalId = extractStringActionValue(slack.ephemerals[0]?.blocks);
  assert.equal(await service.resolveApproval(approvalId, {action: 'approved'}, 'U2'), 'wrong_user');
  assert.equal(await service.resolveApproval(approvalId, {action: 'approved'}, 'U1'), 'ok');
  assert.deepEqual(await decisionPromise, {action: 'approved'});
});

void test('SlackApprovalGateway replaces ephemeral approval prompt through Slack response URL', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackApprovalGateway(slack.client, createTestConfig());

  const decisionPromise = service.requestApproval({
    toolName: 'critical_tool',
    args: {id: 42},
    level: 'critical',
    context: chatCtx('U1', 'C1', '171.000'),
  });
  await flushMicrotasks();

  const approvalId = extractStringActionValue(slack.ephemerals[0]?.blocks);
  assert.equal(
    await service.resolveApproval(
      approvalId,
      {action: 'denied'},
      'U1',
      'https://slack.test/response',
    ),
    'ok',
  );

  assert.deepEqual(await decisionPromise, {action: 'denied'});
  assert.equal(slack.replacements.length, 1);
  assert.equal(slack.replacements[0]?.responseUrl, 'https://slack.test/response');
  assert.equal(slack.replacements[0]?.text, '❌ critical_tool');
  assert.equal(slack.replacements[0]?.threadTs, '171.000');
  assert.match(collectBlockText(slack.replacements[0]?.blocks), /critical_tool/);
  const details = await service.getDetails(approvalId, 'U1');
  assert.equal(details.status, 'ok');
  assert.ok(details.status === 'ok' && details.details.includes('"toolName": "critical_tool"'));
  assert.ok(details.status === 'ok' && details.details.includes('"approvalLevel": "critical"'));
});

void test('SlackApprovalGateway remembers comment response URL for modal submissions', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackApprovalGateway(slack.client, createTestConfig());

  const decisionPromise = service.requestApproval({
    toolName: 'commented_tool',
    args: {},
    level: 'normal',
    context: chatCtx('U1', 'C1', '171.000'),
  });
  await flushMicrotasks();

  const approvalId = extractStringActionValue(slack.ephemerals[0]?.blocks);
  await service.rememberInteractionResponseUrl(approvalId, 'https://slack.test/comment-response');
  assert.equal(
    await service.resolveApproval(approvalId, {action: 'commented', comment: 'use another branch'}, 'U1'),
    'ok',
  );

  assert.deepEqual(await decisionPromise, {action: 'commented', comment: 'use another branch'});
  assert.equal(slack.replacements.length, 1);
  assert.equal(slack.replacements[0]?.responseUrl, 'https://slack.test/comment-response');
  assert.equal(slack.replacements[0]?.text, '💬 commented_tool');
  assert.equal(slack.replacements[0]?.threadTs, '171.000');
});

void test('SlackApprovalGateway does not fall back to a separate DM thread when approval ephemeral delivery fails', async () => {
  const slack = createSlackPrivatePromptsDouble({ephemeralError: new Error('not_in_channel')});
  const service = new SlackApprovalGateway(slack.client, createTestConfig());

  const decision = await service.requestApproval({
    toolName: 'critical_tool',
    args: {},
    level: 'critical',
    context: chatCtx('U1', 'C1', '171.000'),
  });

  assert.deepEqual(decision, {action: 'denied'});
  assert.equal(slack.ephemerals.length, 1);
  assert.equal(slack.replies.length, 0);
});

void test('SlackApprovalGateway posts approval prompts directly inside Slack DMs', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackApprovalGateway(slack.client, createTestConfig());

  const decisionPromise = service.requestApproval({
    toolName: 'dm_tool',
    args: {id: 42},
    level: 'normal',
    context: dmCtx('U1', 'D1'),
  });
  await flushMicrotasks();

  assert.equal(slack.ephemerals.length, 0);
  assert.equal(slack.replies.length, 1);
  assert.equal(slack.replies[0]?.channelId, 'D1');
  assert.equal(slack.replies[0]?.threadTs, undefined);

  const approvalId = extractStringActionValue(slack.replies[0]?.blocks);
  assert.equal(await service.resolveApproval(approvalId, {action: 'approved'}, 'U1'), 'ok');
  assert.deepEqual(await decisionPromise, {action: 'approved'});
  assert.equal(slack.updates.length, 1);
  assert.equal(slack.updates[0]?.channelId, 'D1');
});

void test('SlackApprovalGateway denies timed out approvals and replaces prompt via remembered response URL', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackApprovalGateway(
    slack.client,
    createTestConfig({mcpApprovalTimeoutMs: 20}),
  );

  const decisionPromise = service.requestApproval({
    toolName: 'critical_tool',
    args: {},
    level: 'critical',
    context: chatCtx('U1', 'C1', '171.000'),
  });
  await flushMicrotasks();

  const approvalId = extractStringActionValue(slack.ephemerals[0]?.blocks);
  await service.rememberInteractionResponseUrl(approvalId, 'https://slack.test/timeout-response');
  await wait(150);

  assert.deepEqual(await decisionPromise, {action: 'denied'});
  assert.equal(await service.resolveApproval(approvalId, {action: 'approved'}, 'U1'), 'not_found');
  assert.equal(slack.replacements.length, 1);
  assert.equal(slack.replacements[0]?.responseUrl, 'https://slack.test/timeout-response');
  assert.match(slack.replacements[0]?.text ?? '', /время ожидания истекло/);
  assert.equal(slack.replacements[0]?.threadTs, '171.000');
});

void test('SlackApprovalGateway denies approvals without requester or thread context', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackApprovalGateway(slack.client, createTestConfig());

  const noRequester = await service.requestApproval({
    toolName: 'danger_tool',
    args: {},
    level: 'critical',
    context: {...chatCtx('U1', 'C1', '171.000'), externalUserId: ''},
  });
  const noThread = await service.requestApproval({
    toolName: 'danger_tool',
    args: {},
    level: 'critical',
    context: {...chatCtx('U1', 'C1', '171.000'), threadId: null},
  });

  assert.deepEqual(noRequester, {action: 'denied'});
  assert.deepEqual(noThread, {action: 'denied'});
  assert.equal(slack.ephemerals.length, 0);
});

void test('SlackApprovalGateway rejects approval resolution without actor id', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackApprovalGateway(slack.client, createTestConfig());

  const decisionPromise = service.requestApproval({
    toolName: 'danger_tool',
    args: {},
    level: 'critical',
    context: chatCtx('U1', 'C1', '171.000'),
  });
  await flushMicrotasks();

  const approvalId = extractStringActionValue(slack.ephemerals[0]?.blocks);
  assert.equal(await service.resolveApproval(approvalId, {action: 'approved'}, undefined), 'wrong_user');
  assert.equal(await service.resolveApproval(approvalId, {action: 'approved'}, 'U1'), 'ok');
  assert.deepEqual(await decisionPromise, {action: 'approved'});
});

void test('SlackApprovalGateway shows full approval arguments without silent truncation', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackApprovalGateway(slack.client, createTestConfig());
  const body = 'x'.repeat(3200);

  const decisionPromise = service.requestApproval({
    toolName: 'long_tool',
    args: {body},
    level: 'normal',
    context: chatCtx('U1', 'C1', '171.000'),
  });
  await flushMicrotasks();

  assert.equal(slack.ephemerals.length, 1);
  const text = collectBlockText(slack.ephemerals[0]?.blocks);
  assert.match(text, /"body"/);
  assert.equal((text.match(/x/g) ?? []).length, body.length);
  assert.equal(text.includes('…'), false);
  const approvalId = extractStringActionValue(slack.ephemerals[0]?.blocks);
  assert.equal(await service.resolveApproval(approvalId, {action: 'denied'}, 'U1'), 'ok');
  assert.deepEqual(await decisionPromise, {action: 'denied'});
});

void test('SlackApprovalGateway denies approval when arguments are too large to display safely', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackApprovalGateway(slack.client, createTestConfig());

  const decision = await service.requestApproval({
    toolName: 'huge_tool',
    args: {body: 'x'.repeat(12000)},
    level: 'critical',
    context: chatCtx('U1', 'C1', '171.000'),
  });

  assert.deepEqual(decision, {action: 'denied'});
  assert.equal(slack.ephemerals.length, 0);
});

void test('SlackApprovalGateway exposes redacted details only to approval requester after resolution', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackApprovalGateway(slack.client, createTestConfig());

  const decisionPromise = service.requestApproval({
    toolName: 'secret_tool',
    args: {token: 'plain-token', nested: {password: 'plain-password'}, note: 'api_key=plain-key'},
    level: 'normal',
    context: chatCtx('U1', 'C1', '171.000'),
  });
  await flushMicrotasks();

  const approvalId = extractStringActionValue(slack.ephemerals[0]?.blocks);
  assert.equal(await service.resolveApproval(approvalId, {action: 'approved'}, 'U1', 'https://slack.test/response'), 'ok');
  assert.deepEqual(await decisionPromise, {action: 'approved'});

  assert.deepEqual(await service.getDetails(approvalId, 'U2'), {status: 'wrong_user'});
  const details = await service.getDetails(approvalId, 'U1');
  assert.equal(details.status, 'ok');
  assert.ok(details.status === 'ok' && details.details.includes('[redacted]'));
  assert.ok(details.status === 'ok' && !details.details.includes('plain-token'));
  assert.ok(details.status === 'ok' && !details.details.includes('plain-password'));
  assert.ok(details.status === 'ok' && !details.details.includes('plain-key'));
});
