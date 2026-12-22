import {parseLlmApiKey} from '../../../../identity/auth/llm-api-key';

export type ApiTokenKind = 'anthropic-key' | 'openai-key' | 'unknown';
export class LlmCredentialError extends Error {
  constructor(message: string, public readonly tokenKind: ApiTokenKind) { super(message); this.name = 'LlmCredentialError'; }
}
export function classifyApiToken(raw: string | null | undefined): ApiTokenKind {
  if (parseLlmApiKey('anthropic', raw) !== null) return 'anthropic-key';
  if (parseLlmApiKey('openai', raw) !== null) return 'openai-key';
  return 'unknown';
}
export function expectOpenAiApiKey(
  raw: string | null | undefined,
): asserts raw is string {
  const kind = classifyApiToken(raw);
  if (kind !== 'openai-key') {
    throw new LlmCredentialError(
      `Codex requires an OpenAI API key (received token kind "${kind}").`,
      kind,
    );
  }
}
export function expectAnthropicApiKey(
  raw: string | null | undefined,
): asserts raw is string {
  const kind = classifyApiToken(raw);
  if (kind !== 'anthropic-key') {
    throw new LlmCredentialError(
      `Claude requires an Anthropic Console API key (received token kind "${kind}").`,
      kind,
    );
  }
}
