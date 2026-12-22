import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    BUILT_IN_LLM_PROFILES,
    listLlmProfileNames,
    resolveLlmCandidates,
} from '../../../src/features/agent-configs/llm-profiles';

void test('built-in LLM profiles define deterministic models for every provider', () => {
    assert.equal(Object.isFrozen(BUILT_IN_LLM_PROFILES), true);
    for (const profile of Object.values(BUILT_IN_LLM_PROFILES)) {
        assert.equal(Object.isFrozen(profile), true);
        assert.equal(Object.isFrozen(profile.candidates), true);
        assert.ok(profile.candidates.length > 0);
        for (const candidate of profile.candidates) {
            assert.equal(Object.isFrozen(candidate), true);
            assert.ok(candidate.model.length > 0);
            assert.ok(candidate.provider === 'codex' || candidate.provider === 'claude');
            if (candidate.provider === 'codex') {
                assert.equal(candidate.reasoningEffort, 'medium');
            } else {
                assert.equal(candidate.reasoningEffort, undefined);
            }
        }
    }
});

void test('resolveLlmCandidates returns ordered copies and applies a generation override', () => {
    const first = resolveLlmCandidates({profile: 'smart', reasoningEffort: 'low'});
    const second = resolveLlmCandidates({profile: 'smart', reasoningEffort: 'low'});

    // The override reaches only the provider that can carry it. Stamping it
    // on the claude candidate would produce a candidate the workflow engine
    // refuses, making every built-in profile unbindable under an override.
    assert.deepEqual(first, [
        {provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'low'},
        {provider: 'claude', model: 'claude-opus-5-5'},
    ]);
    assert.notEqual(first, second);
    assert.notEqual(first?.[0], second?.[0]);
});

void test('built-in LLM profiles map intelligence tiers to exact provider models', () => {
    assert.deepEqual(BUILT_IN_LLM_PROFILES, {
        nano: {candidates: [
            {provider: 'codex', model: 'gpt-6-luna', reasoningEffort: 'medium'},
            {provider: 'claude', model: 'claude-haiku-5-5'},
        ]},
        fast: {candidates: [
            {provider: 'codex', model: 'gpt-6-luna', reasoningEffort: 'medium'},
            {provider: 'claude', model: 'claude-haiku-5-5'},
        ]},
        balanced: {candidates: [
            {provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium'},
            {provider: 'claude', model: 'claude-sonnet-5-5'},
        ]},
        smart: {candidates: [
            {provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium'},
            {provider: 'claude', model: 'claude-opus-5-5'},
        ]},
        'super-smart': {candidates: [
            {provider: 'codex', model: 'gpt-6-astra', reasoningEffort: 'medium'},
            {provider: 'claude', model: 'claude-opus-5-5'},
        ]},
    });
});

void test('resolveLlmCandidates returns null for an unknown profile', () => {
    assert.equal(resolveLlmCandidates({profile: 'missing-profile'}), null);
    assert.deepEqual(listLlmProfileNames(), ['balanced', 'fast', 'nano', 'smart', 'super-smart']);
});
