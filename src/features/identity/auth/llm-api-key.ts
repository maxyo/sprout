import {z} from 'zod';
import type {LlmProvider} from './auth.types';

const MAX_API_KEY_LENGTH = 512;

type LlmApiKeyVendor = Readonly<{
    name: string;
    keyPrefix: string;
    keysUrl: string;
    schema: z.ZodType<string>;
}>;

export const LLM_API_KEY_VENDORS: Readonly<Record<LlmProvider, LlmApiKeyVendor>> = {
    anthropic: {
        name: 'Anthropic',
        keyPrefix: 'sk-ant-api',
        keysUrl: 'https://platform.claude.com/settings/keys',
        schema: apiKeySchema(/^sk-ant-api[A-Za-z0-9_-]+$/u),
    },
    openai: {
        name: 'OpenAI',
        keyPrefix: 'sk-',
        keysUrl: 'https://platform.openai.com/api-keys',
        schema: apiKeySchema(/^sk-(?!ant-)[A-Za-z0-9_-]+$/u),
    },
};

export function parseLlmApiKey(provider: LlmProvider, input: unknown): string | null {
    const parsed = LLM_API_KEY_VENDORS[provider].schema.safeParse(input);
    return parsed.success ? parsed.data : null;
}

function apiKeySchema(pattern: RegExp): z.ZodType<string> {
    return z.string().trim().max(MAX_API_KEY_LENGTH).regex(pattern);
}
