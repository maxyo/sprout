import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolveRuntimeMode} from '../../../src/features/agents/runtime/agent-mode';

void test('resolveRuntimeMode prefers an explicit mode over the configured mode', () => {
  assert.equal(resolveRuntimeMode({
    agentName: 'developer',
    configuredMode: 'agent',
    explicitMode: 'direct',
  }), 'direct');
});

void test('resolveRuntimeMode uses the configured mode when there is no override', () => {
  assert.equal(resolveRuntimeMode({
    agentName: 'assistant',
    configuredMode: 'direct',
  }), 'direct');
});

void test('resolveRuntimeMode fails closed when no mode is available', () => {
  assert.throws(
    () => resolveRuntimeMode({agentName: 'assistant'}),
    /has no configured runtime mode/,
  );
});
