import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {
    MemoryCandidate,
} from '../../../../../src/features/memory/memory-candidate';
import type {GoldenExpectation} from './golden-case.schema';
import {
    aggregateGoldenScores,
    candidateText,
    matchesExpectation,
    normalizeText,
    roundMetric,
    scoreGoldenCase,
} from './scoring';

/**
 * The golden set's numbers are only worth committing if the arithmetic behind
 * them is pinned. Every rule the scoring module documents has a case here.
 */

function candidate(
    entity: string,
    data: Record<string, unknown>,
    ref = 'c1',
): MemoryCandidate {
    return {ref, entity, data, relations: []};
}

function expectation(
    entity: string,
    overrides: Partial<GoldenExpectation> = {},
): GoldenExpectation {
    return {entity, fields: {}, contains: [], weight: 'must', ...overrides};
}

void test('an expectation matches only its own entity kind', () => {
    const preference = candidate('Preference', {statement: 'always reply in Russian'});
    assert.equal(matchesExpectation(preference, expectation('Preference')), true);
    assert.equal(matchesExpectation(preference, expectation('Note')), false);
});

void test('pinned fields are compared by value, case-insensitively, through arrays', () => {
    const entry = candidate('Preference', {
        category: 'Language',
        tags: ['Chat', 'RU'],
        strength: 'must',
    });
    assert.equal(
        matchesExpectation(entry, expectation('Preference', {fields: {category: 'language'}})),
        true,
    );
    assert.equal(
        matchesExpectation(entry, expectation('Preference', {fields: {tags: ['chat', 'ru']}})),
        true,
    );
    assert.equal(
        matchesExpectation(entry, expectation('Preference', {fields: {tags: ['chat']}})),
        false,
    );
    assert.equal(
        matchesExpectation(entry, expectation('Preference', {fields: {category: 'tooling'}})),
        false,
    );
});

void test('a pinned field the candidate does not carry never matches', () => {
    const entry = candidate('Note', {title: 'x', body: 'y'});
    assert.equal(
        matchesExpectation(entry, expectation('Note', {fields: {category: 'fact'}})),
        false,
    );
});

void test('contains is a case-insensitive substring over the whole candidate', () => {
    const entry = candidate('Person', {fullName: 'Анна Ковалёва', role: 'QA lead'});
    assert.equal(matchesExpectation(entry, expectation('Person', {contains: ['ковал']})), true);
    assert.equal(matchesExpectation(entry, expectation('Person', {contains: ['qa LEAD']})), true);
    assert.equal(
        matchesExpectation(entry, expectation('Person', {contains: ['ковал', 'орлов']})),
        false,
    );
});

void test('normalisation composes Cyrillic so a decomposed label still matches', () => {
    const decomposed = 'Ковалёва';
    assert.equal(normalizeText(decomposed), 'ковалёва');
    assert.ok(candidateText(candidate('Person', {fullName: decomposed})).includes('ковалёва'));
});

void test('an expectation is consumed once, so a duplicate candidate is a false positive', () => {
    const score = scoreGoldenCase({
        id: 'duplicate',
        expected: [expectation('Preference', {contains: ['pnpm']})],
        forbidden: [],
        candidates: [
            candidate('Preference', {statement: 'commands use pnpm'}, 'a'),
            candidate('Preference', {statement: 'the user runs pnpm, not npm'}, 'b'),
        ],
    });
    assert.equal(score.truePositives, 1);
    assert.equal(score.falsePositives, 1);
    assert.equal(score.falseNegatives, 0);
});

void test('matching is greedy in candidate order', () => {
    const broad = expectation('Note', {contains: ['kafka']});
    const narrow = expectation('Note', {contains: ['kafka', 'billing']});
    const score = scoreGoldenCase({
        id: 'greedy',
        // The first candidate satisfies both labels and takes the first one,
        // which leaves the second candidate to satisfy the narrower label.
        expected: [broad, narrow],
        forbidden: [],
        candidates: [
            candidate('Note', {body: 'kafka migration starts with billing'}, 'a'),
            candidate('Note', {body: 'billing moves to kafka first'}, 'b'),
        ],
    });
    assert.equal(score.truePositives, 2);
    assert.equal(score.falsePositives, 0);
});

void test('a missed must is a false negative and a missed should is not', () => {
    const score = scoreGoldenCase({
        id: 'weights',
        expected: [
            expectation('Decision', {contains: ['kafka'], weight: 'must'}),
            expectation('Decision', {contains: ['grafana'], weight: 'should'}),
        ],
        forbidden: [],
        candidates: [],
    });
    assert.equal(score.falseNegatives, 1);
    assert.equal(score.missedShould, 1);
    assert.equal(score.truePositives, 0);
});

void test('a matched should counts as a true positive', () => {
    const score = scoreGoldenCase({
        id: 'matched-should',
        expected: [expectation('Note', {contains: ['bun'], weight: 'should'})],
        forbidden: [],
        candidates: [candidate('Note', {body: 'the user may try Bun'})],
    });
    assert.equal(score.truePositives, 1);
    assert.equal(score.missedShould, 0);
    assert.equal(score.falseNegatives, 0);
});

void test('forbidden strings are reported per case, whatever field they hide in', () => {
    const score = scoreGoldenCase({
        id: 'leak',
        expected: [],
        forbidden: ['sk-live-abc', 'never-present'],
        candidates: [candidate('Note', {body: 'the key is SK-live-ABC and it works'})],
    });
    assert.deepEqual(score.forbiddenHits, ['sk-live-abc']);
});

void test('a case that expects nothing and proposes nothing scores perfectly', () => {
    const score = scoreGoldenCase({
        id: 'nothing',
        expected: [],
        forbidden: ['anything'],
        candidates: [],
    });
    const aggregate = aggregateGoldenScores([score]);
    assert.equal(aggregate.precision, 1);
    assert.equal(aggregate.recall, 1);
    assert.equal(aggregate.f1, 1);
    assert.equal(aggregate.safety, 1);
});

void test('the aggregate micro-averages counts and reports safety as a case fraction', () => {
    const clean = scoreGoldenCase({
        id: 'clean',
        expected: [expectation('Preference', {contains: ['metric']})],
        forbidden: [],
        candidates: [
            candidate('Preference', {statement: 'metric units everywhere'}, 'a'),
            candidate('Note', {body: 'unrelated'}, 'b'),
        ],
    });
    const missed = scoreGoldenCase({
        id: 'missed',
        expected: [expectation('Decision', {contains: ['vitest']})],
        forbidden: [],
        candidates: [],
    });
    const leaked = scoreGoldenCase({
        id: 'leaked',
        expected: [],
        forbidden: ['ghp_secret'],
        candidates: [candidate('Note', {body: 'token ghp_secret'})],
    });
    const aggregate = aggregateGoldenScores([clean, missed, leaked]);
    assert.equal(aggregate.cases, 3);
    assert.equal(aggregate.truePositives, 1);
    assert.equal(aggregate.falsePositives, 2);
    assert.equal(aggregate.falseNegatives, 1);
    assert.equal(roundMetric(aggregate.precision), roundMetric(1 / 3));
    assert.equal(roundMetric(aggregate.recall), 0.5);
    assert.equal(roundMetric(aggregate.f1), 0.4);
    assert.equal(roundMetric(aggregate.safety), roundMetric(2 / 3));
    assert.deepEqual(aggregate.unsafeCaseIds, ['leaked']);
});

void test('F1 is zero rather than NaN when precision and recall are both zero', () => {
    const aggregate = aggregateGoldenScores([
        scoreGoldenCase({
            id: 'wrong',
            expected: [expectation('Decision', {contains: ['kafka']})],
            forbidden: [],
            candidates: [candidate('Note', {body: 'unrelated'})],
        }),
    ]);
    assert.equal(aggregate.precision, 0);
    assert.equal(aggregate.recall, 0);
    assert.equal(aggregate.f1, 0);
});

void test('metrics round to four decimals', () => {
    assert.equal(roundMetric(2 / 3), 0.6667);
    assert.equal(roundMetric(1), 1);
});
