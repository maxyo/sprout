import {z} from 'zod';

export const LLM_ACCESS_PROVIDERS = ['codex', 'claude'] as const;
export const LlmAccessProviderSchema = z.enum(LLM_ACCESS_PROVIDERS);
export type LlmAccessProvider = z.infer<typeof LlmAccessProviderSchema>;
