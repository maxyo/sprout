import assert from 'node:assert/strict';
import test from 'node:test';
import type {PlanApproval, TechnicalPlan} from '@sprout/core/contracts';
import {
    blockTextLines,
    buildSproutExpandNode,
    sproutExpandTextLines,
} from '../src/domain/jira-adf-document';
import {
    comparePlanBlockText,
    DIFF_CHAR_BUDGET,
    normalizeDiffLines,
    TRUNCATION_LINE,
} from '../src/domain/jira-line-diff';
import {renderPlanBlocks} from '../src/domain/jira-plan-block';

/**
 * The renderer is asserted through its own entry point, so the plan declares
 * only the fields it renders. Building a whole valid `TechnicalPlan` here would
 * test the core contract instead of the comparison.
 */
function plan(overrides: Partial<TechnicalPlan> = {}): TechnicalPlan {
    return {
        summary: 'Add a bounded retry.',
        approach: 'Wrap the publish call.',
        complexity: {level: 'low'},
        steps: [
            {title: 'Wrap publish', description: 'Add retry with backoff.'},
            {title: 'Bound the retry', description: 'Give up after three attempts.'},
        ],
        risks: [{description: 'Duplicate publishes', exposure: 'medium'}],
        testing: {
            strategy: 'Unit test the retry boundary.',
            cases: [{
                title: 'Retries stop after the bound',
                objective: 'The publisher gives up after three attempts.',
                level: {kind: 'standard', value: 'unit'},
                automation: 'required',
            }],
        },
        questions: [],
        approval: approval(),
        ...overrides,
    } as unknown as TechnicalPlan;
}

function approval(): PlanApproval {
    return {
        status: 'approved',
        profile: {kind: 'bug', scope: 'local', criticality: 'low', confidence: 'high'},
        review: {
            status: 'approved',
            reasonCode: 'plan_approved',
            summary: 'The plan matches the ticket.',
            findings: [],
            coverageComplete: true,
        },
    } as unknown as PlanApproval;
}

function renderedLines(technicalPlan: TechnicalPlan = plan()): string[] {
    return blockTextLines(renderPlanBlocks(technicalPlan));
}

/**
 * The block as a reader sees it: rendered, published into a description, and
 * read back. Going through the real node is what proves the two text
 * extractions agree — a comparison against a hand-written line list would pass
 * while the published block read back differently.
 */
function publishedLines(technicalPlan: TechnicalPlan = plan()): string[] {
    const description = {
        type: 'doc',
        version: 1,
        content: [
            {type: 'paragraph', content: [{type: 'text', text: 'The publisher gives up.'}]},
            buildSproutExpandNode(renderPlanBlocks(technicalPlan)),
        ],
    };
    const lines = sproutExpandTextLines(description);
    assert.ok(lines);
    return lines;
}

void test('a published block that nobody touched is not an edit', () => {
    const edits = comparePlanBlockText(renderedLines(), publishedLines());

    assert.deepEqual(edits, {edited: false, diff: ''});
});

void test('the marker paragraph is not read back as a line of the plan', () => {
    // The recognition token is Sprout's own and appears in no rendering, so
    // leaving it in would make every published block read as edited.
    assert.equal(
        publishedLines().some((line) => line.includes('[sprout:technical-plan]')),
        false,
    );
});

void test('a rewritten step is an edit, and the diff carries the changed lines', () => {
    const published = publishedLines().map((line) =>
        line.startsWith('Bound the retry')
            ? 'Bound the retry — give up after ten attempts, not three.'
            : line);

    const edits = comparePlanBlockText(renderedLines(), published);

    assert.equal(edits.edited, true);
    assert.ok(edits.diff.includes('-Bound the retry — Give up after three attempts.'));
    assert.ok(edits.diff.includes('+Bound the retry — give up after ten attempts, not three.'));
    // Unchanged plan around the change is context, not a change.
    assert.ok(edits.diff.includes(' Steps'));
    assert.match(edits.diff, /^@@ -\d+,\d+ \+\d+,\d+ @@$/mu);
    // Nothing far from the edit is carried along: a one-step edit produces a
    // diff about that step, not about the plan.
    assert.equal(edits.diff.includes('Add a bounded retry.'), false);
});

void test('an added line reads as an addition rather than as a rewritten tail', () => {
    const published = [...publishedLines()];
    const index = published.findIndex((line) => line.startsWith('Bound the retry'));
    published.splice(index + 1, 0, 'Add a metric — count the give-ups.');

    const edits = comparePlanBlockText(renderedLines(), published);

    assert.equal(edits.edited, true);
    const changed = edits.diff.split('\n').filter((line) => /^[+-]/u.test(line));
    assert.deepEqual(changed, ['+Add a metric — count the give-ups.']);
});

void test('whitespace, blank lines and reflow are not edits', () => {
    const published = publishedLines().flatMap((line) => [
        '   ',
        `  ${line.replace(/ /gu, '   ')}\t`,
    ]);

    const edits = comparePlanBlockText(renderedLines(), published);

    assert.deepEqual(edits, {edited: false, diff: ''});
});

void test('case is content: changing a word is an edit even when only its case moved', () => {
    const published = publishedLines().map((line) =>
        line === 'Steps' ? 'STEPS' : line);

    assert.equal(comparePlanBlockText(renderedLines(), published).edited, true);
});

// Not the same thing as "the description carries no block": that case is
// decided in the observation, which reports no edit at all. Here the block is
// present and its plan text is gone, which is a person deleting a plan they
// disagree with.
void test('an emptied block is an edit whose diff removes the whole plan', () => {
    const rendered = renderedLines();
    const edits = comparePlanBlockText(rendered, []);

    assert.equal(edits.edited, true);
    const lines = edits.diff.split('\n');
    assert.equal(lines[0], `@@ -1,${normalizeDiffLines(rendered).length} +0,0 @@`);
    assert.deepEqual(
        lines.slice(1),
        normalizeDiffLines(rendered).map((line) => `-${line}`),
    );
});

void test('an oversized diff is cut with the cut declared', () => {
    const rendered = Array.from({length: 400}, (_line, index) =>
        `Step ${index} — ${'prose about the change '.repeat(4)}`);
    const published = rendered.map((line) => `${line} rewritten`);

    const edits = comparePlanBlockText(rendered, published);

    assert.equal(edits.edited, true);
    assert.ok(edits.diff.length <= DIFF_CHAR_BUDGET + TRUNCATION_LINE.length + 1);
    assert.ok(edits.diff.endsWith(`\n${TRUNCATION_LINE}`));
});

void test('a diff that fits is not marked as cut', () => {
    const edits = comparePlanBlockText(['one', 'two'], ['one', 'three']);

    assert.equal(edits.diff.includes(TRUNCATION_LINE), false);
    assert.deepEqual(edits.diff.split('\n'), [
        '@@ -1,2 +1,2 @@',
        ' one',
        '-two',
        '+three',
    ]);
});
