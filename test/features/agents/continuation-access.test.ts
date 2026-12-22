import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {
  INTERACTIVE_CONTINUATION_INPUT_FORMAT,
  buildContinuationAccess,
  buildRuntimeContinuationAccess,
} from '../../../src/features/agents/llm/continuations/continuation-access';

const DIGEST = `sha256:${'a'.repeat(64)}`;

void test('continuation access is stable and separates credential and runtime identities', () => {
  const input = {
    provider: 'codex' as const,
    model: 'gpt-5.6',
    runtimeMode: 'api' as const,
    continuationBinding: {usage: 'interactive' as const, bindingDigest: null},
    principalUserId: 'U-requester',
    credentialOwnerUserId: 'U-owner',
    teamId: 'T1',
    credentialSource: 'personal' as const,
    backend: 'openai-public',
    stateFormat: 'openai-responses-v1',
  };
  const first = buildContinuationAccess(input);
  const second = buildContinuationAccess(input);

  assert.deepEqual(first, second);
  assert.match(first.credentialFingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.match(first.compatibilityDigest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(INTERACTIVE_CONTINUATION_INPUT_FORMAT, 'conversation-prompt.v2');
  assert.notEqual(
    first.compatibilityDigest,
    legacyCompatibilityDigest([
      input.provider,
      input.model,
      input.runtimeMode,
      input.backend,
      input.stateFormat,
    ]),
  );
  assert.notEqual(
    first.compatibilityDigest,
    buildContinuationAccess({...input, backend: 'another-backend'}).compatibilityDigest,
  );
  assert.notEqual(
    first.credentialFingerprint,
    buildContinuationAccess({...input, credentialOwnerUserId: 'U-other-owner'}).credentialFingerprint,
  );
  assert.equal(
    first.credentialFingerprint,
    versionedDigest(['llm_continuation_credential', 1, 'codex', 'personal', 'U-owner', null]),
    'stored continuations are looked up by this exact fingerprint',
  );
  assert.equal(
    first.credentialFingerprint,
    buildContinuationAccess({...input, principalUserId: 'U-other-requester'}).credentialFingerprint,
  );
});

void test('workflow continuation access requires an exact subject binding', () => {
  const base = {
    provider: 'claude' as const,
    model: 'claude-sonnet',
    runtimeMode: 'cli' as const,
    principalUserId: 'U-requester',
    credentialOwnerUserId: 'U-owner',
    credentialSource: 'team' as const,
    backend: 'claude-code',
    stateFormat: 'claude-jsonl-v1',
  };
  assert.throws(
    () => buildContinuationAccess({
      ...base,
      continuationBinding: {usage: 'workflow', bindingDigest: null},
    }),
    /requires an exact binding digest/,
  );
  const workflowAccess = buildContinuationAccess({
    ...base,
    continuationBinding: {usage: 'workflow', bindingDigest: DIGEST},
  });
  assert.equal(workflowAccess.bindingDigest, DIGEST);
  assert.equal(
    workflowAccess.compatibilityDigest,
    legacyCompatibilityDigest([
      base.provider,
      base.model,
      base.runtimeMode,
      base.backend,
      base.stateFormat,
    ]),
  );
});

void test('runtime continuation access uses the same canonical provider profiles', () => {
  const principal = {
    continuationBinding: {usage: 'interactive' as const, bindingDigest: null},
    principalUserId: 'U-requester',
    credentialOwnerUserId: 'U-owner',
    teamId: 'T1',
    credentialSource: 'personal' as const,
  };
  for (const provider of ['openai', 'codex']) {
    const openAi = buildRuntimeContinuationAccess({
      ...principal,
      provider,
      model: 'gpt-test',
      mode: 'direct',
    });
    assert.deepEqual(openAi, buildContinuationAccess({
      ...principal,
      provider: 'codex',
      model: 'gpt-test',
      runtimeMode: 'api',
      backend: 'openai-public',
      stateFormat: 'openai_responses_input.v1',
    }));
  }

  const claudeApi = buildRuntimeContinuationAccess({
    ...principal,
    provider: 'anthropic',
    model: 'claude-test',
    mode: 'direct',
  });
  assert.deepEqual(claudeApi, buildContinuationAccess({
    ...principal,
    provider: 'claude',
    model: 'claude-test',
    runtimeMode: 'api',
    backend: 'anthropic',
    stateFormat: 'anthropic_messages.v1',
  }));

  for (const provider of ['codex', 'claude'] as const) {
    const cli = buildRuntimeContinuationAccess({
      ...principal,
      provider,
      model: `${provider}-cli-test`,
      mode: 'agent',
    });
    assert.deepEqual(cli, buildContinuationAccess({
      ...principal,
      provider,
      model: `${provider}-cli-test`,
      runtimeMode: 'cli',
      backend: provider === 'codex' ? 'codex-cli-app-server' : 'claude-code-cli',
      stateFormat: 'executor-state-v2',
    }));
  }
});

function legacyCompatibilityDigest(values: readonly string[]): string {
  return versionedDigest(['llm_continuation_compatibility', 1, ...values]);
}

function versionedDigest(payload: readonly unknown[]): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex')}`;
}
