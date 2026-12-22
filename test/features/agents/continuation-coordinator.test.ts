import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  ContinuationContractError,
  ContinuationCoordinator,
  ContinuationSourceUnavailableError,
} from '../../../src/features/agents/llm/continuations/continuation-coordinator';
import {
  ContinuationOutcomeSchema,
  ContinuationRequestSchema,
} from '../../../src/features/agents/llm/continuations/continuation.contracts';

const coordinator = new ContinuationCoordinator();

void test('legacy session handles resolve to prefer copy-on-write branches', () => {
  assert.deepEqual(coordinator.resolveRequest({sessionId: 'parent'}), {
    kind: 'branch',
    sourceContinuationId: 'parent',
    policy: 'prefer',
  });
});

void test('continuation capabilities are bounded before persistence or provider dispatch', () => {
  const oversized = 'x'.repeat(257);
  assert.equal(ContinuationRequestSchema.safeParse({
    kind: 'branch',
    sourceContinuationId: oversized,
    policy: 'required',
  }).success, false);
  assert.equal(ContinuationOutcomeSchema.safeParse({
    kind: 'fresh',
    continuationId: oversized,
  }).success, false);
  assert.throws(
    () => coordinator.resolveRequest({sessionId: oversized}),
    ContinuationContractError,
  );
  assert.throws(
    () => coordinator.normalizeOutcome(
      {kind: 'fresh', policy: 'required'},
      {sessionId: oversized},
    ),
    ContinuationContractError,
  );
});

void test('branch outcome must declare exact lineage and a distinct child', () => {
  const request = {
    kind: 'branch',
    sourceContinuationId: 'parent',
    policy: 'required',
  } as const;

  assert.deepEqual(coordinator.normalizeOutcome(request, {
    sessionId: 'child',
    continuation: {
      kind: 'branched',
      sourceContinuationId: 'parent',
      continuationId: 'child',
    },
  }), {
    kind: 'branched',
    sourceContinuationId: 'parent',
    continuationId: 'child',
  });
  assert.throws(
    () => coordinator.normalizeOutcome(request, {
      sessionId: 'parent',
      continuation: {
        kind: 'branched',
        sourceContinuationId: 'parent',
        continuationId: 'parent',
      },
    }),
    ContinuationContractError,
  );
  assert.throws(
    () => coordinator.normalizeOutcome(request, {sessionId: 'child'}),
    ContinuationContractError,
  );
});

void test('prefer branch accepts fresh only through a classified pre-dispatch retry', () => {
  const request = {
    kind: 'branch',
    sourceContinuationId: 'parent',
    policy: 'prefer',
  } as const;
  assert.throws(
    () => coordinator.normalizeOutcome(request, {
      sessionId: 'fresh',
      continuation: {kind: 'fresh', continuationId: 'fresh'},
    }),
    ContinuationContractError,
  );
  assert.equal(
    coordinator.canFallbackFresh(
      request,
      new ContinuationSourceUnavailableError('Unavailable.', 'parent'),
    ),
    true,
  );
  assert.equal(
    coordinator.canFallbackFresh(request, new StaleSessionErrorForTest()),
    false,
  );
  assert.equal(
    coordinator.canFallbackFresh(
      request,
      new ContinuationSourceUnavailableError('Unavailable.', 'different-parent'),
    ),
    false,
  );
});

void test('active fresh execution cannot silently lose its persisted snapshot', () => {
  assert.throws(
    () => coordinator.normalizeOutcome(
      {kind: 'fresh', policy: 'prefer'},
      {sessionId: null, continuation: {kind: 'none'}},
    ),
    ContinuationContractError,
  );
});

void test('active outcome requires a matching ready persisted snapshot', () => {
  const binding = {usage: 'interactive', bindingDigest: null} as const;
  const outcome = {kind: 'fresh', continuationId: 'child'} as const;
  assert.throws(
    () => coordinator.assertSnapshotMatchesOutcome(binding, outcome, undefined),
    /did not return its persisted snapshot/,
  );
  assert.throws(
    () => coordinator.assertSnapshotMatchesOutcome(binding, outcome, {
      id: 'child',
      stateDigest: `sha256:${'a'.repeat(64)}`,
      usage: 'interactive',
      expiresAt: new Date('2100-01-01T00:00:00.000Z'),
    } as never),
    /invalid persisted snapshot/,
  );
  assert.doesNotThrow(() => coordinator.assertSnapshotMatchesOutcome(binding, outcome, {
    id: 'child',
    stateDigest: `sha256:${'a'.repeat(64)}`,
    usage: 'interactive',
    expiresAt: new Date('2100-01-01T00:00:00.000Z'),
    access: {teamId: null},
  }));
  assert.throws(
    () => coordinator.assertSnapshotMatchesOutcome(binding, outcome, {
      id: 'different-child',
      stateDigest: `sha256:${'a'.repeat(64)}`,
      usage: 'interactive',
      expiresAt: new Date('2100-01-01T00:00:00.000Z'),
      access: {teamId: null},
    }),
    /different handles/,
  );
});

void test('continuation usage cannot be downgraded across workflow and interactive contexts', () => {
  assert.deepEqual(coordinator.resolveBinding(undefined, false), {
    usage: 'interactive',
    bindingDigest: null,
  });
  assert.throws(
    () => coordinator.resolveBinding({usage: 'interactive', bindingDigest: null}, true),
    ContinuationContractError,
  );
  assert.throws(
    () => coordinator.resolveBinding({usage: 'workflow', bindingDigest: null}, false),
    ContinuationContractError,
  );
});

void test('active workflow continuation requires its exact subject binding before dispatch', () => {
  assert.throws(
    () => coordinator.assertBindingSupportsRequest(
      {kind: 'fresh', policy: 'required'},
      {usage: 'workflow', bindingDigest: null},
    ),
    ContinuationContractError,
  );
  assert.doesNotThrow(
    () => coordinator.assertBindingSupportsRequest(
      {kind: 'disabled'},
      {usage: 'workflow', bindingDigest: null},
    ),
  );
});

void test('explicit formation continuation is allowed outside workflow and requires binding', () => {
  const binding = {
    usage: 'formation_attempt',
    bindingDigest: `sha256:${'b'.repeat(64)}`,
  } as const;
  assert.deepEqual(coordinator.resolveBinding(binding, false), binding);
  assert.doesNotThrow(() => coordinator.assertBindingSupportsRequest(
    {kind: 'branch', sourceContinuationId: 'seed', policy: 'required'},
    binding,
  ));
  assert.throws(
    () => coordinator.assertBindingSupportsRequest(
      {kind: 'branch', sourceContinuationId: 'seed', policy: 'required'},
      {usage: 'formation_attempt', bindingDigest: null},
    ),
    /requires an exact binding digest/,
  );
});

class StaleSessionErrorForTest extends Error {}
