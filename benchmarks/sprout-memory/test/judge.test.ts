import assert from 'node:assert/strict';
import test from 'node:test';
import type {SproutHttpClient} from '../../shared/src/sprout-client';
import {buildJudgePrompt, parseJudgeVerdict, runJudgeCheck} from '../src/judge';
import {runResponse, traceResponse} from './helpers';

void test('judge prompt keeps the rubric separate from bounded materials', () => {
    const prompt = buildJudgePrompt({
        pass: ['names PostgreSQL', 'attributes the answer to Alice'],
        fail: ['claims Redis is current'],
        probePrompt: 'What database does Atlas use?',
        answer: 'Alice said Atlas uses PostgreSQL.',
    });

    assert.match(prompt, /^RUBRIC:/u);
    assert.match(prompt, /PASS: names PostgreSQL/u);
    assert.match(prompt, /FAIL: claims Redis is current/u);
    assert.match(prompt, /MATERIALS:\n\{/u);
    assert.match(prompt, /Alice said Atlas uses PostgreSQL/u);
});

void test('judge verdict parser accepts only the strict two-field contract', () => {
    assert.deepEqual(
        parseJudgeVerdict('{"pass":true,"reason":"The answer names PostgreSQL."}'),
        {pass: true, reason: 'The answer names PostgreSQL.'},
    );
    assert.throws(
        () => parseJudgeVerdict('{"pass":true,"reason":"ok","score":1}'),
        /invalid verdict/u,
    );
    assert.throws(() => parseJudgeVerdict('```json\n{}\n```'), /non-JSON/u);
});

void test('judge prompt truncates oversized material without splitting utf8', () => {
    const prompt = buildJudgePrompt({
        pass: ['is correct'],
        fail: ['is incorrect'],
        probePrompt: 'в'.repeat(80_000),
        answer: 'ok',
    });

    assert.match(prompt, /materials truncated/u);
    assert.ok(Buffer.byteLength(prompt, 'utf8') < 70 * 1_024);
    assert.doesNotMatch(prompt, /�/u);
});

void test('judge check runs through Sprout and records model, verdict and tokens', async () => {
    const client = {
        run: async () => runResponse({
            result: '{"pass":true,"reason":"The answer satisfies the rubric."}',
            runId: 1,
        }),
        trace: async () => ({
            ...traceResponse(),
            run: {
                id: 1,
                status: 'completed',
                provider: 'codex',
                model: 'gpt-5.6-sol',
                reasoningEffort: 'high',
            },
        }),
    } as unknown as SproutHttpClient;

    const result = await runJudgeCheck({
        client,
        runId: 'smoke-run',
        caseId: 1,
        trial: 1,
        probeId: 'probe',
        layer: 'answer',
        checkIndex: 0,
        check: {kind: 'llm_judge', pass: ['correct'], fail: ['fabricated']},
        modelBinding: {
            provider: 'codex',
            profile: 'smart',
            model: 'gpt-5.6-sol',
            reasoningEffort: 'high',
        },
        probePrompt: 'What is the value?',
        answer: '42',
    });

    assert.equal(result.pass, true);
    assert.equal(result.model, 'gpt-5.6-sol');
    assert.equal(result.reasoningEffort, 'high');
    assert.deepEqual(result.tokens, {input: 100, cachedInput: 10, output: 20});
    assert.deepEqual(result.runIds, [1]);
});

void test('judge model mismatch is fail-closed and is not retried', async () => {
    let calls = 0;
    const client = {
        run: async () => {
            calls += 1;
            return runResponse({
                result: '{"pass":true,"reason":"The answer satisfies the rubric."}',
                runId: 1,
            });
        },
        trace: async () => ({
            ...traceResponse(),
            run: {
                id: 1,
                status: 'completed',
                provider: 'codex',
                model: 'gpt-5.6-luna',
                reasoningEffort: 'high',
            },
        }),
    } as unknown as SproutHttpClient;

    await assert.rejects(runJudgeCheck({
        client,
        runId: 'smoke-run',
        caseId: 1,
        trial: 1,
        probeId: 'probe',
        layer: 'answer',
        checkIndex: 0,
        check: {kind: 'llm_judge', pass: ['correct'], fail: ['fabricated']},
        modelBinding: {
            provider: 'codex',
            profile: 'smart',
            model: 'gpt-5.6-sol',
            reasoningEffort: 'high',
        },
        probePrompt: 'What is the value?',
        answer: '42',
    }), /judge model verification failed.*model mismatch/u);
    assert.equal(calls, 1);
});
