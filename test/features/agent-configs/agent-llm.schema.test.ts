import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AgentLlmSelectionSchema} from '../../../src/features/agent-configs/schemas/agent-llm.schema';

void test('AgentLlmSelectionSchema accepts a profile with a reasoning override', () => {
    assert.deepEqual(AgentLlmSelectionSchema.parse({
        profile: 'smart',
        reasoningEffort: 'low',
    }), {
        profile: 'smart',
        reasoningEffort: 'low',
    });
});

void test('AgentLlmSelectionSchema accepts ordered provider candidates', () => {
    const parsed = AgentLlmSelectionSchema.parse({
        candidates: [
            {provider: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'high'},
            {provider: 'claude', model: 'claude-sonnet-4-5'},
        ],
    });
    assert.ok('candidates' in parsed);
    assert.deepEqual(parsed.candidates, [
        {provider: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'high'},
        {provider: 'claude', model: 'claude-sonnet-4-5'},
    ]);
});

void test('AgentLlmSelectionSchema requires a provider and model for every candidate', () => {
    assert.throws(() => AgentLlmSelectionSchema.parse({
        candidates: [{provider: 'codex'}],
    }));
    assert.throws(() => AgentLlmSelectionSchema.parse({
        candidates: [{model: 'gpt-5.6-sol'}],
    }));
    assert.throws(() => AgentLlmSelectionSchema.parse({
        candidates: [{provider: 'codex', model: '   '}],
    }));
});

void test('AgentLlmSelectionSchema trims candidate and reasoning strings', () => {
    assert.deepEqual(AgentLlmSelectionSchema.parse({
        candidates: [{provider: 'codex', model: ' gpt-5.6-sol ', reasoningEffort: ' high '}],
        reasoningEffort: ' medium ',
    }), {
        candidates: [{provider: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'high'}],
        reasoningEffort: 'medium',
    });
});

void test('AgentLlmSelectionSchema rejects unsupported generation fields', () => {
    assert.throws(() => AgentLlmSelectionSchema.parse({profile: 'balanced', temperature: 0.2}));
    assert.throws(() => AgentLlmSelectionSchema.parse({profile: 'balanced', maxTokens: 10_000}));
});

void test('AgentLlmSelectionSchema rejects user-resolved model templates', () => {
    assert.throws(
        () => AgentLlmSelectionSchema.parse({
            candidates: [{provider: 'codex', model: '${inputs.model}'}],
        }),
        /model must be a literal identifier/,
    );
});

void test('AgentLlmSelectionSchema rejects direct and user-selected providers', () => {
    assert.throws(() => AgentLlmSelectionSchema.parse({provider: 'codex', model: 'gpt-5.6-sol'}));
    assert.throws(() => AgentLlmSelectionSchema.parse({provider: '$userSettings.provider'}));
});

void test('AgentLlmSelectionSchema rejects profile and candidates together', () => {
    assert.throws(() => AgentLlmSelectionSchema.parse({
        profile: 'smart',
        candidates: [{provider: 'codex', model: 'gpt-5.6-sol'}],
    }));
});

void test('AgentLlmSelectionSchema rejects profiles outside the immutable registry', () => {
    assert.throws(
        () => AgentLlmSelectionSchema.parse({profile: 'missing-profile'}),
        /unknown LLM profile/,
    );
});
