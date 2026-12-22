import type {PlanApproval, TechnicalPlan} from '@sprout/core/contracts';
import {adfJsonSize, renderBlocks, type AdfBlock, type AdfTextRun} from './jira-adf-document';

/**
 * Renders one technical plan, decision included, into the block the issue
 * description carries.
 *
 * Nothing here is a contract. The published block is the ticket's own statement
 * of the work, so its wording has exactly one owner: a workflow hands over the
 * plan, never a pre-rendered document it assembled itself.
 */

/**
 * How much serialized ADF the rendered block may occupy.
 *
 * Jira caps a text field at 32 767 characters of serialized document, and the
 * description also has to hold whatever a human wrote. Half the budget leaves
 * room for that; a plan that still does not fit is cut with the cut declared
 * rather than trimmed silently, and the whole plan stays in the run trace.
 */
const PLAN_BLOCK_ADF_BUDGET = 16_000;

function heading(text: string): AdfBlock {
    return {kind: 'heading', level: 3, text};
}

/**
 * `strong` is written on every run rather than left off the plain ones, so a
 * run always says whether it is emphasised instead of leaving it to a default.
 */
function run(text: string, strong = false): AdfTextRun {
    return {text, strong};
}

function prose(text: string): AdfBlock {
    return {kind: 'paragraph', runs: [run(text)]};
}

/**
 * The one line that says whether this plan may be implemented, and on what
 * basis. An exemption is stated with the classification that granted it: a
 * reader who cannot see why a review was skipped cannot judge the skip.
 */
function approvalLine(approval: PlanApproval): string {
    const review = approval.review;
    if (review === null) {
        const {scope, criticality, confidence} = approval.profile;
        return 'exempt from independent review'
            + ` (scope ${scope}, criticality ${criticality}, confidence ${confidence})`;
    }
    return review.status === 'approved'
        ? 'reviewed and approved'
        : `reviewed — changes requested (${review.reasonCode})`;
}

function automationLabel(automation: TechnicalPlan['testing']['cases'][number]['automation']): string {
    switch (automation) {
        case 'required':
            return 'automated test required';
        case 'preferred':
            return 'automated test preferred';
        case 'manual_only':
            return 'manual only';
    }
}

export function renderPlanBlocks(plan: TechnicalPlan): AdfBlock[] {
    const approval = plan.approval;
    const blocking = plan.questions.filter((question) => question.blocking);
    const blocks: AdfBlock[] = [
        {
            kind: 'paragraph',
            runs: [
                run(`Complexity ${plan.complexity.level}`, true),
                run(` · ${approvalLine(approval)}`),
            ],
        },
    ];
    if (approval.status === 'changes_requested') {
        blocks.push(prose('This plan is not approved for implementation yet.'));
    }
    blocks.push(
        prose(plan.summary),
        heading('Approach'),
        prose(plan.approach),
        heading('Steps'),
        {
            kind: 'orderedList',
            items: plan.steps.map((step) => [
                run(step.title, true),
                run(` — ${step.description}`),
            ]),
        },
    );
    if (plan.risks.length > 0) {
        blocks.push(heading('Risks'), {
            kind: 'bulletList',
            items: plan.risks.map((risk) => [run(`${risk.description} (${risk.exposure})`)]),
        });
    }
    blocks.push(heading('Testing'), prose(plan.testing.strategy));
    if (plan.testing.cases.length > 0) {
        blocks.push({
            kind: 'bulletList',
            items: plan.testing.cases.map((testCase) => [
                run(testCase.title, true),
                run(` — ${testCase.objective} (${testCase.level.value}, ${automationLabel(testCase.automation)})`),
            ]),
        });
    }
    if (plan.questions.length > 0) {
        blocks.push(heading('Open questions'), {
            kind: 'bulletList',
            items: plan.questions.map((question) => (question.blocking
                ? [run('blocking', true), run(` — ${question.text}`)]
                : [run(question.text)])),
        });
    }
    blocks.push(heading('Review'));
    const review = approval.review;
    if (review === null) {
        blocks.push(prose(
            'No independent review was run: ' + approvalLine(approval) + '.',
        ));
    } else {
        blocks.push(prose(review.summary));
        if (review.findings.length > 0) {
            blocks.push({
                kind: 'bulletList',
                items: review.findings.map((finding) => [
                    run(`${finding.severity}: ${finding.summary}`),
                ]),
            });
        }
        if (!review.coverageComplete) {
            blocks.push(prose('The reviewer could not inspect enough to judge the plan fully.'));
        }
    }
    if (blocking.length > 0) {
        blocks.push(prose(
            `${blocking.length} blocking question(s) must be answered before implementation.`,
        ));
    }
    return budgetBlocks(blocks);
}

/**
 * Drops trailing blocks until the rendered document fits, and says so where the
 * cut happened. Losing the tail of a plan silently would leave a reader with a
 * document that looks complete and is not.
 */
function budgetBlocks(blocks: readonly AdfBlock[]): AdfBlock[] {
    if (adfJsonSize(renderBlocks(blocks)) <= PLAN_BLOCK_ADF_BUDGET) return [...blocks];
    const notice = prose('This plan was too large for the issue description and is cut here. '
        + 'The full plan is in the workflow run.');
    const kept: AdfBlock[] = [];
    for (const block of blocks) {
        const candidate = [...kept, block, notice];
        if (adfJsonSize(renderBlocks(candidate)) > PLAN_BLOCK_ADF_BUDGET) break;
        kept.push(block);
    }
    kept.push(notice);
    return kept;
}

export const __testing = {PLAN_BLOCK_ADF_BUDGET, approvalLine};
