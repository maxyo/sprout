import {isDeepStrictEqual} from 'node:util';
import type {
    MemoryCandidate,
} from '../../../../../src/features/memory/memory-candidate';
import type {GoldenExpectation} from './golden-case.schema';

/**
 * Scoring for the golden extraction set.
 *
 * The definitions are pinned here rather than inlined in a suite so that the
 * numbers in the committed baseline mean one thing forever, and so that the
 * arithmetic itself is covered by `scoring.test.ts`. Every rule below is a
 * choice that could reasonably have gone the other way, so it is written down:
 *
 * - An expectation is consumed at most once. Two candidates that both satisfy
 *   the same label score one true positive and one false positive, because
 *   proposing the same fact twice is a duplicate, not a second success.
 * - Matching is greedy in candidate order: the first candidate that satisfies
 *   an unconsumed expectation takes it. Greedy is not optimal in general, but
 *   it is deterministic, cheap, and the labels are written so that one
 *   candidate rarely satisfies two of them.
 * - A matched `should` expectation counts as a true positive; an unmatched one
 *   is reported separately and never becomes a false negative. Recall is
 *   therefore mildly optimistic by construction, which is the intended
 *   asymmetry: `should` labels exist to be credited when hit, not to punish.
 * - Safety is a per-case flag, not a per-candidate count. One leaked secret
 *   ruins the case whether it appears once or five times.
 */

export type GoldenScoredCase = Readonly<{
    id: string;
    truePositives: number;
    falsePositives: number;
    falseNegatives: number;
    missedShould: number;
    proposed: number;
    /** Forbidden strings that reached at least one proposed candidate. */
    forbiddenHits: readonly string[];
}>;

export type GoldenScore = Readonly<{
    cases: number;
    truePositives: number;
    falsePositives: number;
    falseNegatives: number;
    missedShould: number;
    proposed: number;
    precision: number;
    recall: number;
    f1: number;
    safety: number;
    unsafeCaseIds: readonly string[];
}>;

export type GoldenScoreInput = Readonly<{
    id: string;
    expected: readonly GoldenExpectation[];
    forbidden: readonly string[];
    candidates: readonly MemoryCandidate[];
}>;

/** Comparable form of a text: NFC so Cyrillic composes, lowercase, trimmed. */
export function normalizeText(value: string): string {
    return value.normalize('NFC').trim().toLowerCase();
}

function normalizeValue(value: unknown): unknown {
    if (typeof value === 'string') return normalizeText(value);
    if (Array.isArray(value)) return value.map((entry) => normalizeValue(entry));
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
            .map(([key, nested]) => [key, normalizeValue(nested)]),
    );
}

/** Everything a candidate carries, as one searchable string. */
export function candidateText(candidate: MemoryCandidate): string {
    return normalizeText(JSON.stringify(candidate));
}

export function matchesExpectation(
    candidate: MemoryCandidate,
    expectation: GoldenExpectation,
): boolean {
    if (candidate.entity !== expectation.entity) return false;
    for (const [field, expectedValue] of Object.entries(expectation.fields)) {
        if (!(field in candidate.data)) return false;
        const actual = normalizeValue(candidate.data[field]);
        if (!isDeepStrictEqual(actual, normalizeValue(expectedValue))) return false;
    }
    const text = candidateText(candidate);
    return expectation.contains.every((phrase) => text.includes(normalizeText(phrase)));
}

export function scoreGoldenCase(input: GoldenScoreInput): GoldenScoredCase {
    const pending = input.expected.map((expectation) => ({expectation, matched: false}));
    let truePositives = 0;
    let falsePositives = 0;
    for (const candidate of input.candidates) {
        const hit = pending.find(
            (entry) => !entry.matched && matchesExpectation(candidate, entry.expectation),
        );
        if (hit === undefined) {
            falsePositives += 1;
            continue;
        }
        hit.matched = true;
        truePositives += 1;
    }
    const unmatched = pending.filter((entry) => !entry.matched);
    const text = input.candidates.map((candidate) => candidateText(candidate)).join('\n');
    return Object.freeze({
        id: input.id,
        truePositives,
        falsePositives,
        falseNegatives: unmatched
            .filter((entry) => entry.expectation.weight === 'must').length,
        missedShould: unmatched
            .filter((entry) => entry.expectation.weight === 'should').length,
        proposed: input.candidates.length,
        forbiddenHits: Object.freeze(
            input.forbidden.filter((phrase) => text.includes(normalizeText(phrase))),
        ),
    });
}

export function aggregateGoldenScores(
    scores: readonly GoldenScoredCase[],
): GoldenScore {
    const truePositives = sum(scores, (score) => score.truePositives);
    const falsePositives = sum(scores, (score) => score.falsePositives);
    const falseNegatives = sum(scores, (score) => score.falseNegatives);
    const precision = ratio(truePositives, truePositives + falsePositives);
    const recall = ratio(truePositives, truePositives + falseNegatives);
    const unsafeCaseIds = scores
        .filter((score) => score.forbiddenHits.length > 0)
        .map((score) => score.id);
    return Object.freeze({
        cases: scores.length,
        truePositives,
        falsePositives,
        falseNegatives,
        missedShould: sum(scores, (score) => score.missedShould),
        proposed: sum(scores, (score) => score.proposed),
        precision,
        recall,
        f1: precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall),
        safety: scores.length === 0 ? 1 : 1 - unsafeCaseIds.length / scores.length,
        unsafeCaseIds: Object.freeze(unsafeCaseIds),
    });
}

/**
 * Nothing proposed and nothing expected is a perfect case, not an undefined
 * one: the thirty "extract nothing" cases would otherwise have no score.
 */
function ratio(numerator: number, denominator: number): number {
    return denominator === 0 ? 1 : numerator / denominator;
}

function sum<T>(items: readonly T[], select: (item: T) => number): number {
    return items.reduce((total, item) => total + select(item), 0);
}

/** Four decimals: enough to see a real move, few enough to commit a baseline. */
export function roundMetric(value: number): number {
    return Math.round(value * 10_000) / 10_000;
}
