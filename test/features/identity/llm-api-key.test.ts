import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {Logger} from '@nestjs/common';
import {CredentialManagerService} from '../../../src/features/identity/auth/credential-manager.service';
import type {LlmCredentialRepository} from '../../../src/features/identity/auth/llm-credential.repository';
import {parseLlmApiKey} from '../../../src/features/identity/auth/llm-api-key';
import type {LlmProvider} from '../../../src/features/identity/auth/auth.types';
import type {UserService} from '../../../src/features/identity/users/user.service';

const ANTHROPIC_KEY = 'sk-ant-api03-Abc_123-def';
const OPENAI_KEYS = ['sk-proj-Abc_123-def', 'sk-svcacct-Abc123', 'sk-Abc123'];
const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl';
const REJECTED_FOR_BOTH = [
    '',
    '   ',
    'sk-ant-oat01-Abc_123-def',
    'sk-ant-ort01-Abc_123-def',
    'sk-ant-admin01-Abc_123-def',
    'sk-ant-',
    'sk-',
    JWT,
    'Bearer sk-Abc123',
    'https://localhost:1455/auth/callback?code=abc',
    `${ANTHROPIC_KEY} and some text`,
    `${OPENAI_KEYS[0]}\n${OPENAI_KEYS[1]}`,
    `sk-ant-api03-${'a'.repeat(600)}`,
    `sk-${'a'.repeat(600)}`,
];

void test('each provider accepts only its own API key and trims it', () => {
    assert.equal(parseLlmApiKey('anthropic', `  ${ANTHROPIC_KEY}\n`), ANTHROPIC_KEY);
    assert.equal(parseLlmApiKey('openai', ANTHROPIC_KEY), null);
    for (const key of OPENAI_KEYS) {
        assert.equal(parseLlmApiKey('openai', ` ${key} `), key);
        assert.equal(parseLlmApiKey('anthropic', key), null);
    }
});

for (const provider of ['anthropic', 'openai'] as const) {
    void test(`${provider}: login tokens, JWTs and malformed values are not API keys`, () => {
        for (const value of [...REJECTED_FOR_BOTH, null, undefined, 42, {}]) {
            assert.equal(parseLlmApiKey(provider, value), null, JSON.stringify(value));
        }
    });
}

void test('saveApiKey stores the trimmed key for the requesting user', async (t) => {
    const logs = captureLogs(t);
    const saved: unknown[][] = [];
    const manager = credentialManager(async (...args) => {
        saved.push(args);
    });

    assert.deepEqual(await manager.saveApiKey('anthropic', ` ${ANTHROPIC_KEY} `, {userId: 'U1'}), {ok: true});
    assert.deepEqual(await manager.saveApiKey('openai', OPENAI_KEYS[0], {userId: 'U1'}), {ok: true});

    assert.deepEqual(saved, [
        ['anthropic', ANTHROPIC_KEY, 'U1'],
        ['openai', OPENAI_KEYS[0], 'U1'],
    ]);
    assert.equal(logs.length, 2);
    assertNoSecret(logs.join('\n'), [ANTHROPIC_KEY, OPENAI_KEYS[0]]);
});

for (const [provider, vendor, keysUrl, foreignKey] of [
    ['anthropic', 'Anthropic', 'https://platform.claude.com/settings/keys', OPENAI_KEYS[0]],
    ['openai', 'OpenAI', 'https://platform.openai.com/api-keys', ANTHROPIC_KEY],
] as const) {
    void test(`${provider}: a rejected value is not stored and the answer names the right key without echoing the input`, async (t) => {
        const logs = captureLogs(t);
        const manager = credentialManager(async () => {
            throw new Error('a rejected value must not reach the repository');
        });

        for (const value of [...REJECTED_FOR_BOTH, foreignKey]) {
            const result = await manager.saveApiKey(provider, value, {userId: 'U1'});
            assert.equal(result.ok, false, value);
            assert.ok(result.error.includes(`API-ключ ${vendor}`), result.error);
            assert.ok(result.error.includes(keysUrl), result.error);
            if (value.trim().length > 'sk-ant-'.length) assertNoSecret(result.error, [value.trim()]);
        }
        assert.deepEqual(logs, []);
    });
}

void test('a storage failure is reported without the key or the internal reason', async (t) => {
    const logs = captureLogs(t);
    const manager = credentialManager(async () => {
        throw new Error('INTEGRATION_ENCRYPTION_KEY is not configured.');
    });

    const result = await manager.saveApiKey('anthropic', ANTHROPIC_KEY, {userId: 'U1'});

    assert.equal(result.ok, false);
    assert.match(result.error, /Не удалось сохранить API-ключ/u);
    assert.equal(result.error.includes('INTEGRATION_ENCRYPTION_KEY'), false);
    assert.match(logs.join('\n'), /INTEGRATION_ENCRYPTION_KEY is not configured/u);
    assertNoSecret([result.error, ...logs].join('\n'), [ANTHROPIC_KEY]);
});

function credentialManager(
    saveCredential: (provider: LlmProvider, accessToken: string, userId: string) => Promise<void>,
): CredentialManagerService {
    return new CredentialManagerService(
        {saveCredential} as unknown as LlmCredentialRepository,
        {} as UserService,
    );
}

function captureLogs(t: TestContext): string[] {
    const lines: string[] = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        t.mock.method(Logger.prototype, level, (...args: unknown[]) => {
            lines.push(args.map(String).join(' '));
        });
    }
    return lines;
}

function assertNoSecret(text: string, secrets: readonly string[]): void {
    for (const secret of secrets) assert.equal(text.includes(secret), false, 'the text contains a key');
}
