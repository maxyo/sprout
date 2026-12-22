import {z} from 'zod';

export type CredentialSeed = {
    kind: 'codex';
    accessToken: string;
};

const OpenAiApiKeySchema = z.string().trim().regex(/^sk-(?!ant-)/u);

export function loadCodexCredentialSeed(
    env: Readonly<Record<string, string | undefined>> = process.env,
): CredentialSeed {
    const apiKey = OpenAiApiKeySchema.safeParse(env.OPENAI_API_KEY);
    if (!apiKey.success) {
        throw new Error('No usable Codex credential: set OPENAI_API_KEY to an OpenAI API key (sk-…)');
    }
    return {kind: 'codex', accessToken: apiKey.data};
}
