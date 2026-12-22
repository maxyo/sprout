import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseEvalApiKey, parseEvalRuntimeMode} from './env';

void test('parseEvalApiKey accepts and trims the key of the selected provider', () => {
    assert.deepEqual(parseEvalApiKey('claude', '  sk-ant-api03-test  '), {
        status: 'valid',
        value: 'sk-ant-api03-test',
    });
    assert.deepEqual(parseEvalApiKey('codex', ' sk-proj-test\n'), {
        status: 'valid',
        value: 'sk-proj-test',
    });
});

void test('parseEvalApiKey rejects other credentials without exposing them', () => {
    for (const [provider, value, variable] of [
        ['claude', 'sk-ant-oat01-sensitive-value', 'ANTHROPIC_API_KEY'],
        ['claude', 'sk-proj-sensitive-value', 'ANTHROPIC_API_KEY'],
        ['codex', 'sk-ant-api03-sensitive-value', 'OPENAI_API_KEY'],
        ['codex', 'header.sensitive-value.signature', 'OPENAI_API_KEY'],
    ] as const) {
        const result = parseEvalApiKey(provider, value);
        assert.equal(result.status, 'invalid', value);
        assert.ok(result.reason.startsWith(`${variable} must contain`), result.reason);
        assert.doesNotMatch(result.reason, /sensitive-value/u);
    }
});

void test('parseEvalApiKey reports an absent key as missing', () => {
    assert.deepEqual(parseEvalApiKey('claude', '  '), {status: 'missing'});
    assert.deepEqual(parseEvalApiKey('codex', undefined), {status: 'missing'});
});

void test('parseEvalRuntimeMode defaults to configured and accepts only exact supported modes', () => {
    assert.deepEqual(parseEvalRuntimeMode(undefined), {status: 'valid', value: 'configured'});
    assert.deepEqual(parseEvalRuntimeMode(' configured '), {status: 'valid', value: 'configured'});
    assert.deepEqual(parseEvalRuntimeMode('agent'), {status: 'valid', value: 'agent'});
    const invalid = parseEvalRuntimeMode('direct');
    assert.equal(invalid.status, 'invalid');
    assert.match(invalid.reason, /configured.*agent/u);
});
