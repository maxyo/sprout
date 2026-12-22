import type {RetryContext} from '../../src/shared/utils/retry.utils';

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  DEFAULT_RETRY_POLICY,
  calculateRetryDelay,
  isLikelyTransientError,
  withRetry,
} from '../../src/shared/utils/retry.utils';

void test('withRetry returns immediately on first success', async () => {
  let attempts = 0;
  const delays: number[] = [];

  const result = await withRetry(
    async () => {
      attempts += 1;
      return 'ok';
    },
    {
      ...DEFAULT_RETRY_POLICY,
      sleep: async (ms: number) => {
        delays.push(ms);
      },
    },
  );

  assert.equal(result, 'ok');
  assert.equal(attempts, 1);
  assert.deepEqual(delays, []);
});

void test('withRetry retries until success with expected backoff', async () => {
  let attempts = 0;
  const delays: number[] = [];

  const result = await withRetry(
    async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new Error('temporary timeout');
      }
      return 42;
    },
    {
      maxAttempts: 4,
      initialDelayMs: 10,
      maxDelayMs: 100,
      backoffMultiplier: 2,
      jitterRatio: 0,
      sleep: async (ms: number) => {
        delays.push(ms);
      },
      shouldRetry: () => true,
    },
  );

  assert.equal(result, 42);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [10, 20]);
});

void test('withRetry honors a provider minimum delay within the configured cap', async () => {
  const delays: number[] = [];
  let attempts = 0;

  const result = await withRetry(
    async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('rate limited');
      return 'ok';
    },
    {
      maxAttempts: 3,
      initialDelayMs: 10,
      maxDelayMs: 100,
      backoffMultiplier: 2,
      jitterRatio: 0,
      shouldRetry: () => true,
      minimumDelayMs: (_error, attempt) => attempt === 1 ? 75 : 175,
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );

  assert.equal(result, 'ok');
  assert.deepEqual(delays, [75, 100]);
});

void test('withRetry stops when shouldRetry returns false', async () => {
  let attempts = 0;
  await assert.rejects(
    withRetry(
      async () => {
        attempts += 1;
        throw new Error('fatal');
      },
      {
        maxAttempts: 5,
        initialDelayMs: 1,
        maxDelayMs: 10,
        backoffMultiplier: 2,
        jitterRatio: 0,
        shouldRetry: () => false,
      },
    ),
    /fatal/,
  );

  assert.equal(attempts, 1);
});

void test('withRetry exhausts maxAttempts and rethrows the original error', async () => {
  let attempts = 0;
  const delays: number[] = [];

  await assert.rejects(
    withRetry(
      async () => {
        attempts += 1;
        throw new Error(`temporary timeout #${attempts}`);
      },
      {
        maxAttempts: 3,
        initialDelayMs: 10,
        maxDelayMs: 100,
        backoffMultiplier: 2,
        jitterRatio: 0,
        sleep: async (ms: number) => {
          delays.push(ms);
        },
        shouldRetry: () => true,
      },
    ),
    /temporary timeout #3/,
  );

  assert.equal(attempts, 3);
  assert.deepEqual(delays, [10, 20]);
});

void test('withRetry clamps maxAttempts to at least one attempt', async () => {
  let attempts = 0;

  await assert.rejects(
    withRetry(
      async () => {
        attempts += 1;
        throw new Error('boom');
      },
      {
        maxAttempts: 0,
        initialDelayMs: 1,
        maxDelayMs: 1,
        backoffMultiplier: 2,
        jitterRatio: 0,
        shouldRetry: () => true,
        sleep: async () => {},
      },
    ),
    /boom/,
  );

  assert.equal(attempts, 1);
});

void test('withRetry uses built-in sleep and calls onRetry callback', async () => {
  let attempts = 0;
  const retryEvents: RetryContext[] = [];

  const result = await withRetry(
    async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('temporary network issue');
      }
      return 'done';
    },
    {
      maxAttempts: 2,
      initialDelayMs: 1,
      maxDelayMs: 1,
      backoffMultiplier: 2,
      jitterRatio: 0,
      shouldRetry: () => true,
      onRetry: (context: RetryContext) => {
        retryEvents.push(context);
      },
    },
  );

  assert.equal(result, 'done');
  assert.equal(attempts, 2);
  assert.equal(retryEvents.length, 1);
  assert.equal(retryEvents[0].delayMs, 1);
  assert.equal(retryEvents[0].attempt, 1);
});

void test('calculateRetryDelay applies jitter and clamps to max', () => {
  const options = {
    maxAttempts: 3,
    initialDelayMs: 100,
    maxDelayMs: 120,
    backoffMultiplier: 2,
    jitterRatio: 0.5,
  };

  const delayWithoutJitter = calculateRetryDelay(1, {...options, jitterRatio: 0}, () => 0.75);
  assert.equal(delayWithoutJitter, 100);

  const delayWithMaxClamp = calculateRetryDelay(3, options, () => 1);
  assert.equal(delayWithMaxClamp, 120);
});

void test('isLikelyTransientError recognizes transient signatures', () => {
  assert.equal(isLikelyTransientError(new Error('Request timed out')), true);
  assert.equal(isLikelyTransientError(new Error('ECONNRESET on socket')), true);
  assert.equal(isLikelyTransientError(new Error('network fetch error')), true);
  assert.equal(isLikelyTransientError(new Error('Validation failed')), false);
});

void test('isLikelyTransientError supports string and object message inputs', () => {
  assert.equal(isLikelyTransientError('socket hang up from upstream'), true);
  assert.equal(isLikelyTransientError({message: 'temporarily unavailable'}), true);
  assert.equal(isLikelyTransientError({message: 123}), false);
});
