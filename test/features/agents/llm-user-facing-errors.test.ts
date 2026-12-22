import assert from 'node:assert/strict';
import {test} from 'node:test';
import {formatLlmUserFacingError} from '../../../src/features/agents/llm/user-facing-errors';
import {LlmApiProviderError} from '../../../src/features/agents/llm/executors/api/ax-shared';

function providerError(body: unknown, message = 'HTTP 429 - Too Many Requests'): LlmApiProviderError {
    return new LlmApiProviderError(message, {
        url: 'https://api.openai.com/v1/responses',
        status: 429,
        statusText: 'Too Many Requests',
        responseBody: body,
        providerErrorId: 'provider-error-id',
        originalError: null,
    });
}

void test('formatLlmUserFacingError formats provider usage limit without leaking raw provider details', () => {
    const text = formatLlmUserFacingError(providerError({
        error: {
            type: 'usage_limit_reached',
            message: 'The usage limit has been reached',
            plan_type: 'pro',
            resets_in_seconds: 10160,
        },
    }));

    assert.equal(text, 'Лимит используемого API-ключа LLM исчерпан. Повторите запрос примерно через 2 ч 49 мин или подключите другой API-ключ LLM.');
    assert.doesNotMatch(text ?? '', /usage_limit_reached/);
    assert.doesNotMatch(text ?? '', /api\.openai\.com/);
    assert.doesNotMatch(text ?? '', /provider-error-id/);
});

void test('formatLlmUserFacingError follows wrapped error causes', () => {
    const inner = providerError({
        error: {
            type: 'usage_limit_reached',
            message: 'The usage limit has been reached',
        },
    });
    const outer = new Error('Agent "assistant" execution failed') as Error & {cause?: unknown};
    outer.cause = inner;

    const text = formatLlmUserFacingError(outer);

    assert.match(text ?? '', /Лимит используемого API-ключа LLM исчерпан/);
});

void test('formatLlmUserFacingError extracts usage limit from sanitized text', () => {
    const text = formatLlmUserFacingError(`
        HTTP 429 - Too Many Requests (after 3 retries): The usage limit has been reached
        Provider Response Body: {\\"error\\":{\\"type\\":\\"usage_limit_reached\\",\\"resets_in_seconds\\":10160}}
    `);

    assert.match(text ?? '', /2 ч 49 мин/);
});

void test('formatLlmUserFacingError formats generic rate limit with optional reference', () => {
    const text = formatLlmUserFacingError('HTTP 429 - Too Many Requests', {referenceId: 'event-1'});

    assert.equal(text, 'LLM-сервис временно ограничил запросы. Подождите немного и повторите запрос.\n\n_(reference: event-1)_');
});

void test('formatLlmUserFacingError ignores unrelated errors', () => {
    assert.equal(formatLlmUserFacingError(new Error('executor blew up')), null);
});
