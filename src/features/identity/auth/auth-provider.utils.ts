import type {LlmProvider} from './auth.types';
import type {LlmAccessProvider} from './llm-access-provider';

export function toLlmProvider(provider: LlmAccessProvider): LlmProvider {
    return provider === 'claude' ? 'anthropic' : 'openai';
}

export function toLlmAccessProvider(provider: LlmProvider): LlmAccessProvider {
    return provider === 'anthropic' ? 'claude' : 'codex';
}
