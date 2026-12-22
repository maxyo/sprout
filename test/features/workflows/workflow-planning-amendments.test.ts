import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {PlanningAmendmentsSchema, PlanTaskInputSchema} from '../../../packages/scm/src/contracts/schema-planning';
import {resolveWorkflowValue} from '../../../src/features/workflows/engine/data-transfer';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';

function yaml(relativePath: string): unknown {
    return load(readFileSync(path.resolve(__dirname, '../../../packages', relativePath), 'utf8'));
}

const BoundInput = z.object({with: z.object({task: z.string(), amendments: z.string()})});
const attempt = z.object({steps: z.object({
    'draft-full': BoundInput,
    'draft-light': BoundInput,
    'draft-expanded': BoundInput,
    review: BoundInput,
})}).parse(yaml('scm/workflows/plan/attempt/workflow.yaml'));
const review = z.object({
    inputSchema: z.object({properties: z.object({amendments: z.object({
        $ref: z.literal('sprout://contracts/scm-planning-amendments'),
        default: PlanningAmendmentsSchema,
    })})}),
    steps: z.object({
        draft: BoundInput,
        decision: z.object({select: z.array(z.object({when: z.string().optional(), value: z.object({status: z.string()})}))}),
    }),
}).parse(yaml('scm/workflows/plan/review/workflow.yaml'));

void test('human plan edits reach every planner path and the independent reviewer unchanged', () => {
    const jira = z.object({steps: z.object({plan: z.object({with: z.object({
        amendments: z.record(z.string(), z.string()),
    })})})}).parse(yaml('jira/workflows/jira-plan-task/workflow.yaml'));
    const edits = {
        summary: 'Rename the injected lookup while preserving its production behavior.',
        requirements: ['Use isCustomerSuspended for the injected lookup.'],
        constraints: ['Preserve the customer_blocked result and the focused test.'],
        removedIntent: ['Do not add isCustomerBlocked.'],
    };
    const amendments = PlanningAmendmentsSchema.parse(resolveWorkflowValue(jira.steps.plan.with.amendments,
        {inputs: {planEdits: edits}}));
    assert.deepEqual(amendments, {requirements: edits.requirements, constraints: edits.constraints, removedIntent: edits.removedIntent});
    const task = {description: 'Reject customers the inventory service reports as blocked.', acceptanceCriteria: [{id: 'original', description: 'Reject blocked customers.'}]};
    const request = {task, amendments};
    for (const step of Object.values(attempt.steps)) {
        const delivered = resolveWorkflowValue(step.with, {inputs: {request}});
        assert.deepEqual(structuredClone(delivered), request);
    }
    const reviewInput = resolveWorkflowValue(attempt.steps.review.with, {inputs: {request}});
    assert.deepEqual(structuredClone(resolveWorkflowValue(review.steps.draft.with, {inputs: reviewInput})), request);
    assert.deepEqual(task.acceptanceCriteria, [{id: 'original', description: 'Reject blocked customers.'}]);
});

void test('planning and standalone review agree on empty amendments and reject unbounded or unknown edits', () => {
    const {task} = z.object({task: z.unknown()}).parse(yaml('scm/workflows/develop/evals/develop-full-cycle.inputs.yaml'));
    const request = PlanTaskInputSchema.parse({task, repository: 'group/repository', baseRef: null,
        documents: [], notes: '', repositoryContext: {related: [], gaps: []}, researchDepth: 'auto'});
    const empty = {requirements: [], constraints: [], removedIntent: []};
    assert.deepEqual(request.amendments, empty);
    assert.deepEqual(review.inputSchema.properties.amendments.default, empty);
    assert.deepEqual(structuredClone(resolveWorkflowValue(review.steps.draft.with, {inputs: {task, amendments: empty}})), {task, amendments: empty});
    const maximal = {requirements: Array<string>(32).fill('x'.repeat(4000)), constraints: ['Keep the API.'], removedIntent: ['Remove the prior rename.']};
    assert.deepEqual(PlanningAmendmentsSchema.parse(maximal), maximal);
    for (const invalid of [{...maximal, requirements: Array<string>(33).fill('x')},
        {...empty, constraints: ['x'.repeat(4001)]}, {...empty, removedIntent: ['']}, {...empty, overrideTask: true}]) {
        assert.equal(PlanningAmendmentsSchema.safeParse(invalid).success, false);
    }
});

void test('amendments do not waive conflicting tasks or blocking independent review findings', () => {
    const prompt = z.object({identity: z.object({task: z.string()})})
        .parse(yaml('scm/workflows/plan/agents/plan-reviewer.yaml')).identity.task;
    assert.match(prompt, /real conflict with its\s+requirements or constraints remains a blocking question/u);
    assert.match(prompt, /claim appearing only in the draft is not an amendment/u);
    const questions: Array<{blocking: boolean}> = [];
    const scope = {inputs: {draft: {questions, complexityLevel: 'low'}, task: {openQuestions: []}, repositoryGaps: [],
        amendments: {requirements: ['Contradict the task.'], constraints: [], removedIntent: []}},
    steps: {draft: {output: {coverageComplete: true, missingAuditDomainRefs: [], assessedComplexityLevel: 'low',
        findings: [{severity: 'blocking'}], approvable: false}}, coverage: {output: {uncoveredAcceptanceCriterionIds: []}}}};
    const decision = review.steps.decision.select.find((rule) => rule.when === undefined
        || evaluateWorkflowExpression(rule.when, scope) === true);
    assert.equal(decision?.value.status, 'changes_requested');
    questions.push({blocking: true});
    const blocked = review.steps.decision.select.find((rule) => rule.when === undefined
        || evaluateWorkflowExpression(rule.when, scope) === true);
    assert.equal(blocked?.value.status, 'blocked');
});
