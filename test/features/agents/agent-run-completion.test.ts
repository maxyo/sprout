import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  createAgentRunCompletionObservation,
} from '../../../src/features/agents/runtime/agent-run-lifecycle';
import {AgentRunCompletionTurnSchema} from '../../../src/features/agents/runtime/agent-run-completion';

void test('completion observation prefers a stable trusted event id', () => {
  const observation = createAgentRunCompletionObservation({
    channel: 'slack',
    scopeId: 'slack:C1:1710000000.000',
    messageId: '1710000000.001',
    eventId: ' Ev/1 ',
    channelId: 'C1',
    threadId: '1710000000.000',
    externalUserId: 'U1',
    userId: 'user-1',
    tenantId: 'T1',
    isDirectMessage: false,
  });

  assert.equal(observation.eventId, 'Ev/1');
  assert.equal(observation.observationKey, 'slack:event:Ev%2F1');
  assert.equal(observation.messageId, '1710000000.001');
});

void test('completion observation has a stable message fallback without message content', () => {
  const observation = createAgentRunCompletionObservation({
    channel: 'telegram',
    scopeId: 'telegram:chat:-100:7',
    messageId: '8',
    channelId: '-100',
    threadId: '7',
    externalUserId: '42',
    userId: 'telegram:42',
    tenantId: null,
    isDirectMessage: false,
  });

  assert.equal(observation.observationKey, 'telegram:message::-100:7:8');
  assert.equal('latestUserText' in observation, false);
});

void test('completion turn keeps a backward-compatible joined text and exact message boundaries', () => {
  assert.deepEqual(AgentRunCompletionTurnSchema.parse({
    userText: 'first\nsecond',
    userMessages: ['first', 'second'],
    outputText: 'answer',
  }), {
    userText: 'first\nsecond',
    userMessages: ['first', 'second'],
    outputText: 'answer',
  });
  assert.equal(AgentRunCompletionTurnSchema.safeParse({
    userText: 'first second',
    userMessages: ['first', 'second'],
    outputText: 'answer',
  }).success, false);
  assert.equal(AgentRunCompletionTurnSchema.safeParse({
    userText: 'legacy single message',
    outputText: 'answer',
  }).success, true);
});
