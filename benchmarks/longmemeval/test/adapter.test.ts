import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {EvalRunResponseSchema, LongMemEvalDatasetSchema} from '../src/contracts';
import {selectQuestions} from '../src/dataset';
import {BENCHMARK_ROOT, resolveContainedPath} from '../src/paths';
import {buildQuestionPrompt, normalizeBenchmarkDate} from '../src/prompts';
import {buildReplayTurns} from '../src/replay';

const fixture = LongMemEvalDatasetSchema.parse(JSON.parse(fs.readFileSync(
    path.join(BENCHMARK_ROOT, 'test', 'fixtures', 'mini.json'),
    'utf8',
)) as unknown);

void test('replay keeps source messages separate and groups them under a completed turn', () => {
    const turns = buildReplayTurns(fixture[0]!);
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0]?.messages.map(({role, content}) => ({role, content})), [
        {role: 'user', content: 'I prefer tea.'},
        {role: 'assistant', content: 'Understood.'},
    ]);
    assert.equal(turns[0]?.messages[0]?.hasAnswer, true);
    assert.equal(turns[0]?.messages[1]?.hasAnswer, false);
    assert.equal(turns[0]?.observedAt, '2024-01-01T09:30:00Z');
    assert.equal(turns[0]?.completionMode, 'importedAssistant');
    assert.deepEqual(turns[0]?.channel, {
        kind: 'dm',
        provider: 'slack',
        channelId: turns[0]?.channel.channelId,
    });
    assert.match(turns[0]?.channel.channelId ?? '', /^DLM[a-f0-9]{29}$/u);
});

void test('question prompt is an ordinary user message with no benchmark envelope', () => {
    const prompt = buildQuestionPrompt(fixture[0]!);
    assert.equal(prompt, 'Which drink should be ordered?');
    assert.doesNotMatch(prompt, /I prefer tea/u);
    assert.doesNotMatch(prompt, /memory-question|formation-source/u);
});

void test('replay processes oracle sessions chronologically rather than dataset order', () => {
    const question = {
        ...fixture[1]!,
        haystack_dates: [...fixture[1]!.haystack_dates].reverse(),
        haystack_session_ids: [...fixture[1]!.haystack_session_ids].reverse(),
        haystack_sessions: [...fixture[1]!.haystack_sessions].reverse(),
    };
    const turns = buildReplayTurns(question);
    assert.deepEqual(turns.map((turn) => turn.messages[0]?.content), [
        'I live in Nicosia.',
        'I moved to Limassol.',
    ]);
    assert.deepEqual(turns.map((turn) => turn.sessionKey), ['s0', 's1']);
    assert.equal(new Set(turns.map((turn) => turn.channel.channelId)).size, 2);
    assert.deepEqual(
        turns.map((turn) => turn.channel),
        buildReplayTurns(question).map((turn) => turn.channel),
    );
});

void test('replay delegates a trailing user-only source batch to assistant generation', () => {
    const question = {
        ...fixture[0]!,
        haystack_sessions: [[{role: 'user' as const, content: 'Thanks for the help.'}]],
    };
    const turns = buildReplayTurns(question);
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.completionMode, 'generateAssistant');
    assert.deepEqual(turns[0]?.messages.map((message) => message.role), ['user']);
});

void test('date normalization retains ordering without locale parsing', () => {
    assert.equal(normalizeBenchmarkDate('2024/01/02 (Tue) 12:00'), '2024-01-02T12:00:00Z');
    assert.equal(normalizeBenchmarkDate('not-a-date'), null);
});

void test('stratified selection takes a bounded number from each type', () => {
    const selected = selectQuestions(fixture, {
        limit: 500,
        offset: 0,
        questionTypes: [],
        perType: 1,
    });
    assert.deepEqual(selected.map((question) => question.question_id), [
        'fixture_preference',
        'fixture_update',
    ]);
});

void test('bounded default selection is balanced across abilities including abstention', () => {
    const temporal = fixture[1]!;
    const preference = fixture[0]!;
    const abstention = {
        ...fixture[0]!,
        question_id: 'fixture_abs',
    };
    const selected = selectQuestions([
        temporal,
        {...temporal, question_id: 'temporal-2'},
        preference,
        {...preference, question_id: 'preference-2'},
        abstention,
    ], {
        limit: 3,
        offset: 0,
        questionTypes: [],
        perType: null,
    });

    assert.deepEqual(selected.map((question) => question.question_id), [
        'fixture_preference',
        'fixture_update',
        'fixture_abs',
    ]);
});

void test('eval response contract does not depend on result.success', () => {
    const response = EvalRunResponseSchema.parse({
        result: 'tea',
        continuationId: null,
        runId: 1,
        tokenUsage: {inputTokens: 10, cachedInputTokens: 0, outputTokens: 2},
        requestedRuntimeMode: 'configured',
        actualRuntimeMode: 'direct',
    });
    assert.equal(response.result, 'tea');
    assert.equal('success' in response, false);
});

void test('artifact paths cannot escape the benchmark artifact root', () => {
    assert.throws(() => resolveContainedPath('/tmp/benchmark-root', '../outside'));
    assert.equal(
        resolveContainedPath('/tmp/benchmark-root', 'run/hypotheses.jsonl'),
        '/tmp/benchmark-root/run/hypotheses.jsonl',
    );
});
