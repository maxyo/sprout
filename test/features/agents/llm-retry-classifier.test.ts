import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isRetryableCodexTransportError} from '../../../src/features/agents/llm/executors/api/codex.executor';
import {LlmApiProviderError} from '../../../src/features/agents/llm/executors/api/ax-shared';

function providerError(status: number | null): LlmApiProviderError {
  return new LlmApiProviderError('LLM API request failed', {
    url: 'https://api.example.com/v1/responses',
    status,
    statusText: null,
    responseBody: {},
    providerErrorId: null,
    originalError: null,
  });
}

void test('Codex transport retry accepts transient HTTP statuses', () => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    assert.equal(isRetryableCodexTransportError(providerError(status)), true);
  }
});

void test('Codex transport retry rejects permanent HTTP statuses', () => {
  for (const status of [400, 401, 403, 404]) {
    assert.equal(isRetryableCodexTransportError(providerError(status)), false);
  }
});

void test('Codex transport retry accepts network TypeErrors and known network failures', () => {
  assert.equal(isRetryableCodexTransportError(new TypeError('terminated')), true);
  assert.equal(isRetryableCodexTransportError(new Error('Network Error: fetch failed')), true);
  assert.equal(isRetryableCodexTransportError(new Error('socket hang up')), true);
  assert.equal(isRetryableCodexTransportError(new Error('Request timed out')), true);
});

void test('Codex transport retry fails closed for aborts and permanent validation failures', () => {
  const aborted = new Error('This operation was aborted');
  aborted.name = 'AbortError';
  assert.equal(isRetryableCodexTransportError(aborted), false);
  assert.equal(isRetryableCodexTransportError(new Error('invalid api key')), false);
  assert.equal(isRetryableCodexTransportError(new Error('fatal validation error')), false);
});
