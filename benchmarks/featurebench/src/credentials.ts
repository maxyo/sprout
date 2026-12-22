import {z} from 'zod';
import type {BenchmarkConfig} from './contracts';

export type CredentialSeed = BenchmarkConfig['sprout'] & {accessToken: string};

const API_KEYS = {
    openai_api_key: {
        variable: 'OPENAI_API_KEY',
        schema: z.string().trim().regex(/^sk-(?!ant-)/u),
    },
    anthropic_api_key: {
        variable: 'ANTHROPIC_API_KEY',
        schema: z.string().trim().startsWith('sk-ant-api'),
    },
} as const;

export function loadCredentialSeed(config: BenchmarkConfig['sprout']): CredentialSeed {
    const {variable, schema} = API_KEYS[config.credentialKind];
    const apiKey = schema.safeParse(process.env[variable]);
    if (!apiKey.success) throw new Error(`${variable} is missing or invalid`);
    return {...config, accessToken: apiKey.data};
}
