import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    EvalCredentialReferenceSchema,
    EvalCredentialSeedRequestSchema,
    evalActualRuntimeModeMatchesRequest,
} from '../overlay/src/eval/eval-request-contracts';

const SEEDS = [
    {provider: 'codex', credentialKind: 'openai_api_key', accessToken: 'sk-proj-key'},
    {provider: 'claude', credentialKind: 'anthropic_api_key', accessToken: 'sk-ant-api03-key'},
] as const;

void test('eval credential contract accepts each vendor key in both runtime modes', () => {
    for (const seed of SEEDS) {
        for (const runtimeMode of ['configured', 'agent'] as const) {
            assert.equal(EvalCredentialSeedRequestSchema.safeParse({...seed, runtimeMode}).success, true);
        }
    }
});

void test('eval credential contract rejects provider and credential-kind mismatches', () => {
    const [codex, claude] = SEEDS;
    for (const mismatch of [
        {...codex, provider: 'claude'},
        {...claude, provider: 'codex'},
    ]) {
        const result = EvalCredentialSeedRequestSchema.safeParse({...mismatch, runtimeMode: 'agent'});
        assert.equal(result.success, false);
        assert.deepEqual(result.error.issues.map((issue) => issue.path.join('.')), ['credentialKind']);
    }
});

void test('eval credential contract rejects anything but the API key of the provider', () => {
    const [codex, claude] = SEEDS;
    for (const seed of [
        {...codex, accessToken: 'sk-ant-api03-key'},
        {...codex, accessToken: 'header.payload.signature'},
        {...claude, accessToken: 'sk-ant-oat01-token'},
        {...claude, accessToken: 'sk-proj-key'},
    ]) {
        const result = EvalCredentialSeedRequestSchema.safeParse({...seed, runtimeMode: 'agent'});
        assert.equal(result.success, false, seed.accessToken);
        assert.deepEqual(result.error.issues.map((issue) => issue.path.join('.')), ['accessToken']);
    }
});

void test('eval run credential references are secret-free and strict', () => {
    const reference = {provider: 'claude', runtimeMode: 'agent', credentialKind: 'anthropic_api_key'};
    assert.equal(EvalCredentialReferenceSchema.safeParse(reference).success, true);
    assert.equal(EvalCredentialReferenceSchema.safeParse({
        ...reference,
        accessToken: 'sk-ant-api03-must-not-be-sent',
    }).success, false);
});

void test('agent runtime provenance fails closed on missing or non-agent actual mode', () => {
    assert.equal(evalActualRuntimeModeMatchesRequest('agent', 'agent'), true);
    assert.equal(evalActualRuntimeModeMatchesRequest('agent', 'direct'), false);
    assert.equal(evalActualRuntimeModeMatchesRequest('agent', null), false);
    assert.equal(evalActualRuntimeModeMatchesRequest('configured', 'direct'), true);
    assert.equal(evalActualRuntimeModeMatchesRequest('configured', 'agent'), true);
    assert.equal(evalActualRuntimeModeMatchesRequest('configured', null), true);
});
