import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    buildEvalJudgeRequest,
    MAX_EVAL_JUDGE_REQUEST_BYTES,
    parseJudgeVerdictText,
} from './judge-client';

void test('parseJudgeVerdictText accepts only the strict verdict contract', () => {
    assert.deepEqual(
        parseJudgeVerdictText('{"pass":true,"reason":"all required evidence is present"}'),
        {pass: true, reason: 'all required evidence is present'},
    );
    assert.deepEqual(
        parseJudgeVerdictText('{"pass":false,"reason":"missing widget id"}'),
        {pass: false, reason: 'missing widget id'},
    );
});

void test('parseJudgeVerdictText rejects prose, fences, envelopes and extra keys', () => {
    assert.equal(parseJudgeVerdictText('Pass — the reply satisfies the rubric.'), null);
    assert.equal(parseJudgeVerdictText('```json\n{"pass":true,"reason":"ok"}\n```'), null);
    assert.equal(parseJudgeVerdictText('{"success":true,"result":{"pass":true,"reason":"ok"}}'), null);
    assert.equal(parseJudgeVerdictText('{"pass":true,"reason":"ok","confidence":1}'), null);
    assert.equal(parseJudgeVerdictText('{"pass":true,"reason":""}'), null);
});

void test('buildEvalJudgeRequest bounds the exact serialized JSON body below the default Nest body limit', () => {
    const request = buildEvalJudgeRequest({
        rubric: 'inspect all evidence',
        materials: 'x'.repeat(200_000),
        provider: 'codex',
        credentialKind: 'openai_api_key',
        runtimeMode: 'agent',
    });
    const bodyBytes = Buffer.byteLength(JSON.stringify(request), 'utf8');

    assert.equal(bodyBytes, MAX_EVAL_JUDGE_REQUEST_BYTES);
    assert.ok(MAX_EVAL_JUDGE_REQUEST_BYTES < 100 * 1024);
    assert.match(request.prompt, /judge materials truncated for HTTP request/);
    assert.match(request.prompt, /originalSizeBytes=200000/);
    assert.match(request.prompt, /originalSha256=[a-f0-9]{64}/);
    assert.equal(request.runtimeMode, 'agent');
    assert.equal(request.credentialKind, 'openai_api_key');
    assertSecretFreeRequest(request);
});

void test('buildEvalJudgeRequest accounts for JSON escaping and UTF-8 without splitting code points', () => {
    const materialUnit = 'quoted="value"\\line\nemoji=🧪';
    const materials = materialUnit.repeat(10_000);
    const request = buildEvalJudgeRequest({
        rubric: 'unicode rubric 🧭',
        materials,
        provider: 'claude',
        credentialKind: 'anthropic_api_key',
        runtimeMode: 'agent',
    });
    const bodyBytes = Buffer.byteLength(JSON.stringify(request), 'utf8');

    assert.ok(bodyBytes <= MAX_EVAL_JUDGE_REQUEST_BYTES);
    assert.ok(MAX_EVAL_JUDGE_REQUEST_BYTES - bodyBytes < 16);
    assert.equal(request.prompt.includes('\uFFFD'), false);
    assert.equal(request.prompt.includes('�'), false);
    assert.match(request.prompt, /judge materials truncated for HTTP request/);
    assertSecretFreeRequest(request);
});

void test('required judge evidence fails instead of being truncated to fit HTTP', () => {
    assert.throws(() => buildEvalJudgeRequest({
        rubric: 'inspect required evidence',
        materials: 'x'.repeat(200_000),
        provider: 'codex',
        credentialKind: 'openai_api_key',
        runtimeMode: 'agent',
        requireCompleteMaterials: true,
    }), /Required judge evidence exceeds/);
});

void test('buildEvalJudgeRequest carries the exact read-only workflow workspace authority', () => {
    const request = buildEvalJudgeRequest({
        rubric: 'inspect the mounted repository',
        materials: 'workflow output',
        provider: 'claude',
        credentialKind: 'anthropic_api_key',
        runtimeMode: 'configured',
        workspace: {
            userId: 'eval:workflow:gitlab-run',
            teamId: 'eval',
            workflowRunId: '4a3cfcdc-36a1-4d8d-8955-46cc27e54c60',
            workflowName: 'develop',
            storage: {
                name: 'scm-workspace',
                owner: {
                    kind: 'workflow',
                    id: '4a3cfcdc-36a1-4d8d-8955-46cc27e54c60',
                },
            },
            path: '.',
        },
    });

    assert.deepEqual(request.workspace, {
        userId: 'eval:workflow:gitlab-run',
        workflowRunId: '4a3cfcdc-36a1-4d8d-8955-46cc27e54c60',
        workflowName: 'develop',
        storage: {
            name: 'scm-workspace',
            owner: {
                kind: 'workflow',
                id: '4a3cfcdc-36a1-4d8d-8955-46cc27e54c60',
            },
        },
        path: '.',
    });
    assert.equal(request.runtimeMode, 'configured');
    assert.equal(request.credentialKind, 'anthropic_api_key');
    assert.deepEqual(request.principal, {
        userId: 'eval:workflow:gitlab-run',
        teamId: 'eval',
    });
    assertSecretFreeRequest(request);
});

void test('buildEvalJudgeRequest fails locally when fixed fields alone exceed the request byte limit', () => {
    assert.throws(() => buildEvalJudgeRequest({
        rubric: 'r'.repeat(MAX_EVAL_JUDGE_REQUEST_BYTES),
        materials: 'material',
        provider: 'codex',
        credentialKind: 'openai_api_key',
        runtimeMode: 'agent',
    }), /fixed fields require .* exceeding the .*byte limit/u);
});

function assertSecretFreeRequest(value: object): void {
    for (const field of [
        'accessToken',
        'refreshToken',
        'idToken',
        'accessTokenExpiresAt',
    ]) {
        assert.equal(
            Object.prototype.hasOwnProperty.call(value, field),
            false,
            `request must not contain ${field}`,
        );
    }
}
