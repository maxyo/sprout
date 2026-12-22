import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SlackInteractionService} from '../../../src/features/slack/conversation/slack-interaction.service';
import {
  createSlackPrivatePromptsDouble,
  createTestConfig,
  extractJsonActionValue,
  extractStringActionValue,
  flushMicrotasks,
  wait,
} from './slack-private-prompts.helpers';

void test('SlackInteractionService sends ask_user prompts only to requester and rejects other actors', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackInteractionService(slack.client, createTestConfig());

  const answerPromise = service.askChoice({
    channelId: 'C1',
    threadTs: '171.000',
    requesterId: 'U1',
    question: 'Pick one',
    choices: [{label: 'A', value: 'a'}],
  });
  await flushMicrotasks();

  assert.equal(slack.ephemerals.length, 1);
  assert.equal(slack.ephemerals[0]?.channelId, 'C1');
  assert.equal(slack.ephemerals[0]?.userId, 'U1');
  assert.equal(slack.ephemerals[0]?.threadTs, '171.000');
  assert.equal(slack.replies.length, 0);

  const interactionId = extractJsonActionValue(slack.ephemerals[0]?.blocks).id;
  assert.equal(
    service.resolveInteraction(interactionId, {value: 'a', label: 'A'}, 'U2'),
    'wrong_user',
  );
  assert.equal(
    service.resolveInteraction(interactionId, {value: 'a', label: 'A'}, 'U1'),
    'ok',
  );
  assert.deepEqual(await answerPromise, {value: 'a', label: 'A'});
});

void test('SlackInteractionService replaces ephemeral ask_user prompt via response URL with answer summary', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackInteractionService(slack.client, createTestConfig());

  const answerPromise = service.askChoice({
    channelId: 'C1',
    threadTs: '171.000',
    requesterId: 'U1',
    question: 'Pick one',
    choices: [{label: 'A', value: 'a'}],
  });
  await flushMicrotasks();

  const interactionId = extractJsonActionValue(slack.ephemerals[0]?.blocks).id;
  service.rememberInteractionResponseUrl(interactionId, 'https://slack.test/ask-response');
  assert.equal(service.resolveInteraction(interactionId, {value: 'a', label: 'A'}, 'U1'), 'ok');
  assert.deepEqual(await answerPromise, {value: 'a', label: 'A'});
  assert.equal(slack.replacements.length, 1);
  assert.equal(slack.replacements[0]?.responseUrl, 'https://slack.test/ask-response');
  assert.equal(slack.replacements[0]?.threadTs, '171.000');
  assert.match(slack.replacements[0]?.text ?? '', /Pick one: A/);
});

void test('SlackInteractionService falls back to requester DM when ephemeral delivery fails', async () => {
  const slack = createSlackPrivatePromptsDouble({ephemeralError: new Error('not_in_channel')});
  const service = new SlackInteractionService(slack.client, createTestConfig());

  const answerPromise = service.askText({
    channelId: 'C1',
    threadTs: '171.000',
    requesterId: 'U1',
    question: 'Explain',
  });
  await flushMicrotasks();

  assert.equal(slack.ephemerals.length, 1);
  assert.equal(slack.replies.length, 1);
  assert.equal(slack.replies[0]?.channelId, 'U1');
  assert.equal(slack.replies[0]?.threadTs, undefined);

  const interactionId = extractStringActionValue(slack.replies[0]?.blocks);
  assert.equal(service.resolveInteraction(interactionId, {value: 'done'}, 'U1'), 'ok');
  assert.deepEqual(await answerPromise, {value: 'done'});
});

void test('SlackInteractionService posts ask_user prompts directly in Slack DMs without fake thread', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackInteractionService(slack.client, createTestConfig());

  const answerPromise = service.askText({
    channelId: 'D1',
    requesterId: 'U1',
    question: 'Explain',
  });
  await flushMicrotasks();

  assert.equal(slack.ephemerals.length, 0);
  assert.equal(slack.replies.length, 1);
  assert.equal(slack.replies[0]?.channelId, 'D1');
  assert.equal(slack.replies[0]?.threadTs, undefined);

  const interactionId = extractStringActionValue(slack.replies[0]?.blocks);
  assert.equal(service.resolveInteraction(interactionId, {value: 'done'}, 'U1'), 'ok');
  assert.deepEqual(await answerPromise, {value: 'done'});
});

void test('SlackInteractionService times out pending text interaction and returns not_found afterwards', async () => {
  const slack = createSlackPrivatePromptsDouble({ephemeralError: new Error('not_in_channel')});
  const service = new SlackInteractionService(slack.client, createTestConfig({mcpApprovalTimeoutMs: 20}));

  const answerPromise = service.askText({
    channelId: 'C1',
    threadTs: '171.000',
    requesterId: 'U1',
    question: 'Explain',
  });
  await flushMicrotasks();

  const interactionId = extractStringActionValue(slack.replies[0]?.blocks);
  await wait(40);
  assert.equal(await answerPromise, null);
  assert.equal(service.resolveInteraction(interactionId, {value: 'late'}, 'U1'), 'not_found');
  assert.equal(slack.updates.length, 1);
  assert.equal(slack.updates[0]?.channelId, 'U1');
  assert.match(slack.updates[0]?.text ?? '', /время ожидания истекло/);
});

void test('SlackInteractionService times out pending form interaction and clears modal lookup', async () => {
  const slack = createSlackPrivatePromptsDouble({ephemeralError: new Error('not_in_channel')});
  const service = new SlackInteractionService(slack.client, createTestConfig({mcpApprovalTimeoutMs: 20}));

  const answerPromise = service.askForm({
    channelId: 'C1',
    threadTs: '171.000',
    requesterId: 'U1',
    title: 'Profile',
    fields: [{id: 'summary', type: 'text', label: 'Summary', required: true}],
  });
  await flushMicrotasks();

  const interactionId = extractStringActionValue(slack.replies[0]?.blocks);
  assert.ok(service.getFormModal(interactionId));

  await wait(40);

  assert.equal(await answerPromise, null);
  assert.equal(service.getFormModal(interactionId), undefined);
  assert.equal(service.resolveForm(interactionId, {summary: 'late'}, 'U1'), 'not_found');
  assert.equal(slack.updates.length, 1);
  assert.equal(slack.updates[0]?.channelId, 'U1');
  assert.match(slack.updates[0]?.text ?? '', /время ожидания истекло/);
});

void test('SlackInteractionService replaces ephemeral form prompt via remembered response URL', async () => {
  const slack = createSlackPrivatePromptsDouble();
  const service = new SlackInteractionService(slack.client, createTestConfig());

  const answerPromise = service.askForm({
    channelId: 'C1',
    threadTs: '171.000',
    requesterId: 'U1',
    title: 'Profile',
    fields: [{id: 'summary', type: 'text', label: 'Summary', required: true}],
  });
  await flushMicrotasks();

  const interactionId = extractStringActionValue(slack.ephemerals[0]?.blocks);
  service.rememberInteractionResponseUrl(interactionId, 'https://slack.test/form-response');
  assert.equal(service.resolveForm(interactionId, {summary: 'Ready '.repeat(80)}, 'U1'), 'ok');
  assert.deepEqual(await answerPromise, {summary: 'Ready '.repeat(80)});
  assert.equal(slack.replacements.length, 1);
  assert.equal(slack.replacements[0]?.responseUrl, 'https://slack.test/form-response');
  assert.equal(slack.replacements[0]?.threadTs, '171.000');
  assert.match(slack.replacements[0]?.text ?? '', /Profile/);
  assert.match(collectContextText(slack.replacements[0]?.blocks), /summary: Ready/);
  assert.ok(collectContextText(slack.replacements[0]?.blocks).length <= 320);
});

function collectContextText(blocks: unknown[] | undefined): string {
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  for (const block of blocks) {
    if (typeof block !== 'object' || block === null) continue;
    const elements = (block as {elements?: unknown[]}).elements;
    if (!Array.isArray(elements)) continue;
    for (const element of elements) {
      if (typeof element === 'object' && element !== null) {
        const text = (element as {text?: unknown}).text;
        if (typeof text === 'string') parts.push(text);
      }
    }
  }
  return parts.join('\n');
}
