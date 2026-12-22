import assert from 'node:assert/strict';
import test from 'node:test';
import type {PlanApproval, TechnicalPlan} from '@sprout/core/contracts';
import {renderBlocks, type AdfBlock} from '../src/domain/jira-adf-document';
import {renderPlanBlocks} from '../src/domain/jira-plan-block';

/**
 * The renderer only reads the fields it renders, so the fixtures declare those
 * and are asserted through the public entry point. Building a whole valid
 * `TechnicalPlan` here would test the core contract, not this renderer.
 */
function plan(overrides: Partial<TechnicalPlan> = {}): TechnicalPlan {
    return {
        summary: 'Add a bounded retry.',
        approach: 'Wrap the publish call.',
        complexity: {level: 'low'},
        steps: [{title: 'Wrap publish', description: 'Add retry with backoff.'}],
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
        questions: [{text: 'Is the endpoint idempotent?', blocking: true}],
        approval: reviewedApproval(),
        ...overrides,
    } as unknown as TechnicalPlan;
}

function reviewedApproval(overrides: Record<string, unknown> = {}): PlanApproval {
    return {
        status: 'approved',
        profile: {kind: 'bug', scope: 'local', criticality: 'low', confidence: 'high'},
        review: {
            status: 'approved',
            reasonCode: 'plan_approved',
            summary: 'The plan is implementable.',
            findings: [],
            coverageComplete: true,
        },
        ...overrides,
    } as unknown as PlanApproval;
}

function exemptApproval(): PlanApproval {
    return {
        status: 'exempt',
        profile: {kind: 'bug', scope: 'local', criticality: 'low', confidence: 'high'},
        review: null,
    } as unknown as PlanApproval;
}

function blockText(blocks: readonly AdfBlock[]): string {
    return blocks.map((block) => {
        switch (block.kind) {
            case 'heading':
                return block.text;
            case 'paragraph':
                return block.runs.map(({text}) => text).join('');
            default:
                return block.items
                    .map((item) => item.map(({text}) => text).join(''))
                    .join('\n');
        }
    }).join('\n');
}

void test('the plan block renders every section as real ADF structure', () => {
    const blocks = renderPlanBlocks(plan());

    // Sections are real headings and steps are a real ordered list, not markdown
    // characters Jira would render literally.
    assert.deepEqual(
        blocks.filter((block) => block.kind === 'heading').map((block) => block.text),
        ['Approach', 'Steps', 'Risks', 'Testing', 'Open questions', 'Review'],
    );
    const steps = blocks.find((block) => block.kind === 'orderedList');
    assert.ok(steps);
    assert.deepEqual(steps.items, [[
        {text: 'Wrap publish', strong: true},
        {text: ' — Add retry with backoff.', strong: false},
    ]]);
    const text = blockText(blocks);
    assert.match(text, /Duplicate publishes \(medium\)/u);
    assert.match(text, /Retries stop after the bound — The publisher gives up after three attempts\. \(unit, automated test required\)/u);
    assert.match(text, /Retries stop after the bound — The publisher gives up after three attempts\. \(unit, automated test required\)/u);
    assert.match(text, /blocking — Is the endpoint idempotent\?/u);
    assert.match(text, /1 blocking question\(s\)/u);
});

void test('the plan block states the basis the plan was admitted on', () => {
    assert.match(
        blockText(renderPlanBlocks(plan())),
        /reviewed and approved/u,
    );

    const changesRequested = renderPlanBlocks(plan({
        approval: reviewedApproval({
            status: 'changes_requested',
            review: {
                status: 'changes_requested',
                reasonCode: 'acceptance_criteria_uncovered',
                summary: 'The test plan is thin.',
                findings: [{severity: 'blocking', summary: 'No coverage for the retry.'}],
                coverageComplete: false,
            },
        }),
    } as unknown as Partial<TechnicalPlan>));
    const changesText = blockText(changesRequested);
    assert.match(changesText, /reviewed — changes requested \(acceptance_criteria_uncovered\)/u);
    // A plan nobody approved must say so where a reader cannot miss it.
    assert.match(changesText, /not approved for implementation/u);
    assert.match(changesText, /blocking: No coverage for the retry\./u);
    assert.match(changesText, /could not inspect enough/u);

    // An exemption is stated with the classification that granted it: a reader
    // who cannot see why a review was skipped cannot judge the skip.
    const exemptText = blockText(renderPlanBlocks(plan({
        approval: exemptApproval(),
    } as unknown as Partial<TechnicalPlan>)));
    assert.match(
        exemptText,
        /exempt from independent review \(scope local, criticality low, confidence high\)/u,
    );
    assert.match(exemptText, /No independent review was run/u);
    assert.doesNotMatch(exemptText, /not approved for implementation/u);
});

void test('the plan block cuts a plan too large for the description and says so', () => {
    const blocks = renderPlanBlocks(plan({
        steps: Array.from({length: 400}, (_item, index) => ({
            title: `Step ${index}`,
            description: 'A description long enough to matter. '.repeat(20),
        })),
    } as unknown as Partial<TechnicalPlan>));

    assert.ok(JSON.stringify(renderBlocks(blocks)).length <= 16_000);
    assert.match(blockText(blocks), /cut here/u);
});
