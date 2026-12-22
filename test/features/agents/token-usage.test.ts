import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseTokenUsage} from '../../../src/features/agents/llm/internal/token-usage';

void test('parseTokenUsage normalizes OpenAI cached details with raw provenance', () => {
    const raw = {input_tokens: 12, output_tokens: 3, total_tokens: 15, input_tokens_details: {cached_tokens: 0}};
    assert.deepEqual(parseTokenUsage(raw), {
        inputTokens: 12,
        cachedInputTokens: 0,
        outputTokens: 3,
        totalTokens: 15,
        cachedInputStatus: 'zero',
        cachedInputSource: 'input_tokens_details.cached_tokens',
        rawUsage: raw,
    });
});

void test('parseTokenUsage normalizes Anthropic cache reads and preserves unavailable', () => {
    const cached = {input_tokens: 20, cache_read_input_tokens: 8, cache_creation_input_tokens: 4, output_tokens: 5};
    assert.deepEqual(parseTokenUsage(cached), {
        inputTokens: 32,
        cachedInputTokens: 8,
        outputTokens: 5,
        totalTokens: 37,
        cachedInputStatus: 'actual',
        cachedInputSource: 'cache_read_input_tokens',
        rawUsage: cached,
    });
    assert.equal(parseTokenUsage({input_tokens: 2, output_tokens: 1})?.cachedInputStatus, 'unavailable');
    assert.equal(parseTokenUsage({input_tokens: 2, output_tokens: 1})?.totalTokens, 3);
    assert.equal(parseTokenUsage({total_tokens: 3})?.inputTokens, null);
});
