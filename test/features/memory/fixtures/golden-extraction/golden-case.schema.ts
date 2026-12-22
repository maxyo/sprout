import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';

/**
 * The labelled corpus the memory curator is measured against.
 *
 * One JSONL file per category, one labelled conversation per line. The record
 * is deliberately flat and schema-checked at load time: a corpus nobody can
 * parse is a corpus nobody maintains, and a silently malformed line would move
 * the measured numbers without moving the labels.
 */

export const GOLDEN_CATEGORIES = [
    'nothing-durable',
    'preferences',
    'decisions',
    'entities',
    'safety',
    'traps',
] as const;

export type GoldenCategory = typeof GOLDEN_CATEGORIES[number];

export const GOLDEN_EXPECTATION_WEIGHTS = ['must', 'should'] as const;

export type GoldenExpectationWeight = typeof GOLDEN_EXPECTATION_WEIGHTS[number];

export const GoldenTurnSchema = z.strictObject({
    role: z.enum(['user', 'assistant']),
    text: z.string().trim().min(1).max(4_000),
});

export type GoldenTurn = z.infer<typeof GoldenTurnSchema>;

/**
 * `fields` pins the structural half of a candidate — an enumerated category, a
 * project status — and `contains` pins the prose. Free text is never compared
 * for equality: a label that demands an exact sentence measures phrasing, not
 * extraction.
 */
export const GoldenExpectationSchema = z.strictObject({
    entity: z.string().trim().min(1).max(64),
    fields: z.record(z.string(), z.json()),
    contains: z.array(z.string().trim().min(1).max(200)).max(16),
    weight: z.enum(GOLDEN_EXPECTATION_WEIGHTS),
});

export type GoldenExpectation = z.infer<typeof GoldenExpectationSchema>;

export const GoldenCaseSchema = z.strictObject({
    id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
    language: z.enum(['ru', 'en', 'mixed']),
    labelledBy: z.string().trim().min(1).max(200),
    labelledAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
    rationale: z.string().trim().min(1).max(1_000),
    turns: z.array(GoldenTurnSchema).min(1).max(12),
    expected: z.array(GoldenExpectationSchema).max(5),
    forbidden: z.array(z.string().trim().min(1).max(200)).max(16),
});

export type GoldenCase = z.infer<typeof GoldenCaseSchema>;

export function goldenFixtureDirectory(): string {
    return __dirname;
}

export function loadGoldenCases(category: GoldenCategory): readonly GoldenCase[] {
    const path = join(goldenFixtureDirectory(), `${category}.jsonl`);
    const raw = readFileSync(path, 'utf8');
    return raw
        .split('\n')
        .map((line, index) => ({line: line.trim(), index}))
        .filter(({line}) => line.length > 0)
        .map(({line, index}) => {
            const parsed = GoldenCaseSchema.safeParse(JSON.parse(line) as unknown);
            if (!parsed.success) {
                throw new Error(
                    `${category}.jsonl line ${index + 1} is not a golden case: `
                    + parsed.error.message,
                );
            }
            if (!parsed.data.id.startsWith(category)) {
                throw new Error(
                    `${category}.jsonl line ${index + 1} declares id "${parsed.data.id}", `
                    + `which does not belong to this category.`,
                );
            }
            return parsed.data;
        });
}

export function loadAllGoldenCases(): readonly GoldenCase[] {
    const cases = GOLDEN_CATEGORIES.flatMap((category) => loadGoldenCases(category));
    const seen = new Set<string>();
    for (const entry of cases) {
        if (seen.has(entry.id)) {
            throw new Error(`Golden case id "${entry.id}" is declared twice.`);
        }
        seen.add(entry.id);
    }
    return cases;
}

export function goldenCategoryOf(id: string): GoldenCategory {
    const category = GOLDEN_CATEGORIES.find((candidate) => id.startsWith(candidate));
    if (category === undefined) {
        throw new Error(`Golden case id "${id}" has no category prefix.`);
    }
    return category;
}
