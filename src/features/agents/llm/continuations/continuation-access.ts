import {createHash} from 'node:crypto';
import type {
  LlmCredentialSource,
  RunMode,
} from '../../../../shared/contracts/app.types';
import {
  normalizeProviderName,
  type LlmProvider,
} from '../contracts/provider';
import {
  ContinuationBindingSchema,
  type ContinuationBinding,
} from './continuation.contracts';
import {
  LlmContinuationAccessSchema,
  type LlmContinuationAccess,
  type LlmContinuationRuntimeMode,
} from '../sessions/llm-continuation.types';

export type BuildContinuationAccessInput = {
  provider: LlmProvider;
  model: string;
  runtimeMode: LlmContinuationRuntimeMode;
  continuationBinding: ContinuationBinding;
  principalUserId?: string | null;
  credentialOwnerUserId?: string | null;
  teamId?: string | null;
  credentialSource?: LlmCredentialSource | null;
  backend: string;
  stateFormat: string;
};

export type BuildRuntimeContinuationAccessInput = Omit<
  BuildContinuationAccessInput,
  'provider' | 'runtimeMode' | 'backend' | 'stateFormat'
> & {
  provider: string;
  mode: RunMode;
};

type ContinuationRuntimeProfile = {
  provider: LlmProvider;
  runtimeMode: LlmContinuationRuntimeMode;
  backend: string;
  stateFormat: string;
};

export const INTERACTIVE_CONTINUATION_INPUT_FORMAT = 'conversation-prompt.v2';

export function buildContinuationAccess(
  input: BuildContinuationAccessInput,
): LlmContinuationAccess {
  const model = requiredIdentity(input.model, 'LLM model');
  const backend = requiredIdentity(input.backend, 'continuation backend');
  const stateFormat = requiredIdentity(input.stateFormat, 'continuation state format');
  const binding = ContinuationBindingSchema.parse(input.continuationBinding);
  if (binding.usage !== 'interactive' && binding.bindingDigest === null) {
    throw new Error(`${binding.usage} continuation access requires an exact binding digest.`);
  }
  const principalUserId = optionalIdentity(input.principalUserId);
  const credentialOwnerUserId = optionalIdentity(input.credentialOwnerUserId);
  const teamId = optionalIdentity(input.teamId);
  const credentialSource = optionalIdentity(input.credentialSource);
  return LlmContinuationAccessSchema.parse({
    provider: input.provider,
    model,
    runtimeMode: input.runtimeMode,
    principalUserId,
    credentialOwnerUserId,
    teamId,
    credentialSource,
    credentialFingerprint: versionedDigest('llm_continuation_credential', [
      input.provider,
      credentialSource,
      credentialOwnerUserId,
      // Reserved slot: removing it would change the fingerprint of every stored continuation.
      null,
    ]),
    bindingDigest: binding.bindingDigest,
    compatibilityDigest: versionedDigest(
      'llm_continuation_compatibility',
      [
        input.provider,
        model,
        input.runtimeMode,
        backend,
        stateFormat,
        ...(binding.usage === 'workflow' ? [] : [INTERACTIVE_CONTINUATION_INPUT_FORMAT]),
      ],
    ),
  });
}

export function buildRuntimeContinuationAccess(
  input: BuildRuntimeContinuationAccessInput,
): LlmContinuationAccess {
  const profile = resolveContinuationRuntimeProfile(input);
  return buildContinuationAccess({
    provider: profile.provider,
    model: input.model,
    runtimeMode: profile.runtimeMode,
    continuationBinding: input.continuationBinding,
    principalUserId: input.principalUserId,
    credentialOwnerUserId: input.credentialOwnerUserId,
    teamId: input.teamId,
    credentialSource: input.credentialSource,
    backend: profile.backend,
    stateFormat: profile.stateFormat,
  });
}

function resolveContinuationRuntimeProfile(
  input: BuildRuntimeContinuationAccessInput,
): ContinuationRuntimeProfile {
  const provider = normalizeProviderName(input.provider);
  if (provider === null) {
    throw new Error(`Unsupported continuation provider "${input.provider}".`);
  }
  if (input.mode === 'agent') {
    return {
      provider,
      runtimeMode: 'cli',
      backend: provider === 'codex' ? 'codex-cli-app-server' : 'claude-code-cli',
      stateFormat: 'executor-state-v2',
    };
  }
  if (provider === 'claude') {
    return {
      provider,
      runtimeMode: 'api',
      backend: 'anthropic',
      stateFormat: 'anthropic_messages.v1',
    };
  }
  return {
    provider,
    runtimeMode: 'api',
    backend: 'openai-public',
    stateFormat: 'openai_responses_input.v1',
  };
}

function requiredIdentity(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required for continuation access.`);
  return normalized;
}

function optionalIdentity(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

function versionedDigest(
  kind: string,
  values: readonly (string | null)[],
): string {
  const payload = JSON.stringify([kind, 1, ...values]);
  return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
}
