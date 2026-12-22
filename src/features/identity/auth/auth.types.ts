export type LlmProvider = 'anthropic' | 'openai';

export type StoredCredential = {
    provider: LlmProvider;
    ownerUserId: string;
    accessToken: string;
};
