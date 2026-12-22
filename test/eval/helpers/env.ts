import fs from 'node:fs';
import path from 'node:path';
import {
    LLM_API_KEY_VENDORS,
    parseLlmApiKey,
} from '../../../src/features/identity/auth/llm-api-key';
import {toLlmProvider} from '../../../src/features/identity/auth/auth-provider.utils';
import {
    EvalRuntimeModeSchema,
    type EvalRuntimeMode,
} from '../overlay/src/eval/eval-request-contracts';

const ENV_FILE = path.resolve(__dirname, '..', '.env');

export const EVAL_API_KEY_ENV = {
    codex: 'OPENAI_API_KEY',
    claude: 'ANTHROPIC_API_KEY',
} as const;

export type EvalRuntimeModeResult =
    | {status: 'valid'; value: EvalRuntimeMode}
    | {status: 'invalid'; reason: string};

export type EvalApiKeyResult =
    | {status: 'valid'; value: string}
    | {status: 'missing'}
    | {status: 'invalid'; reason: string};

let loaded = false;

/**
 * Pull KEY=value lines from test/eval/.env into process.env. The file is
 * gitignored, and a missing one is a soft no-op. Variables that are already
 * set win.
 */
export function loadEvalEnv(): void {
    if (loaded) return;
    loaded = true;
    loadDotEnv();
}

function loadDotEnv(): void {
    if (!fs.existsSync(ENV_FILE)) return;
    const text = fs.readFileSync(ENV_FILE, 'utf8');
    for (const rawLine of text.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx < 0) continue;
        const key = line.slice(0, eqIdx).trim();
        let value = line.slice(eqIdx + 1).trim();
        if (
            (value.startsWith('"') && value.endsWith('"'))
            || (value.startsWith('\'') && value.endsWith('\''))
        ) {
            value = value.slice(1, -1);
        }
        if (!(key in process.env)) {
            process.env[key] = value;
        }
    }
}

export function getOptionalEnv(name: string, fallback: string): string {
    loadEvalEnv();
    const value = process.env[name]?.trim();
    return value ? value : fallback;
}

export function getEvalApiKey(provider: keyof typeof EVAL_API_KEY_ENV): EvalApiKeyResult {
    loadEvalEnv();
    return parseEvalApiKey(provider, process.env[EVAL_API_KEY_ENV[provider]]);
}

export function parseEvalApiKey(
    provider: keyof typeof EVAL_API_KEY_ENV,
    value: unknown,
): EvalApiKeyResult {
    if (typeof value !== 'string' || value.trim().length === 0) return {status: 'missing'};
    const vendor = toLlmProvider(provider);
    const apiKey = parseLlmApiKey(vendor, value);
    if (apiKey !== null) return {status: 'valid', value: apiKey};
    const {name, keyPrefix, keysUrl} = LLM_API_KEY_VENDORS[vendor];
    return {
        status: 'invalid',
        reason: `${EVAL_API_KEY_ENV[provider]} must contain an ${name} API key (${keyPrefix}…); `
            + `create one at ${keysUrl}`,
    };
}

export function getEvalRuntimeMode(): EvalRuntimeModeResult {
    loadEvalEnv();
    return parseEvalRuntimeMode(process.env.EVAL_RUNTIME_MODE);
}

export function parseEvalRuntimeMode(value: unknown): EvalRuntimeModeResult {
    if (value === undefined || value === null || value === '') {
        return {status: 'valid', value: 'configured'};
    }
    const parsed = EvalRuntimeModeSchema.safeParse(
        typeof value === 'string' ? value.trim() : value,
    );
    return parsed.success
        ? {status: 'valid', value: parsed.data}
        : {
            status: 'invalid',
            reason: 'EVAL_RUNTIME_MODE must be exactly "configured" or "agent"',
        };
}
