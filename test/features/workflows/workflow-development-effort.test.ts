import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {evaluateWorkflowExpression as evaluate} from '../../../src/features/workflows/engine/expression';
import {executeWorkflowScript} from '../../../src/features/workflows/engine/workflow-script-runtime';

const read = (file: string): unknown => load(readFileSync(path.resolve(__dirname, '../../../packages', file), 'utf8'));
const policy = z.object({steps: z.object({'verification-policy': z.object({select: z.array(z.object({
    when: z.string().optional(), value: z.object({mode: z.string(), reason: z.string()}),
}))})})}).parse(read('jira/workflows/jira-develop/workflow.yaml')).steps['verification-policy'];
function route(risk: string, complexity: string, options: {confidence?: string; flag?: string; scope?: string; impact?: string} = {}) {
    const scope = {inputs: {review: 'auto'}, steps: {resolved: {output: {plan: {
        approval: {profile: {criticality: risk, confidence: options.confidence ?? 'medium', scope: options.scope ?? 'component'}},
        complexity: {level: complexity},
        risks: options.flag ? [{flag: options.flag, impact: options.impact ?? 'medium', exposure: 'medium'}] : [],
    }}}}};
    return policy.select.find(entry => entry.when === undefined || evaluate(entry.when, scope))?.value.mode;
}
void test('development effort considers risk and complexity independently', () => {
    assert.equal(route('low', 'low'), 'automated');
    assert.equal(route('low', 'high'), 'full');
    assert.equal(route('high', 'low'), 'full');
    assert.equal(route('high', 'high'), 'full');
    assert.equal(route('low', 'medium'), 'focused');
    assert.equal(route('medium', 'low'), 'focused');
    assert.equal(route('low', 'low', {confidence: 'low'}), 'focused');
    assert.equal(route('low', 'low', {scope: 'cross_component'}), 'focused');
});
void test('small dangerous changes remain strengthened, ordinary runtime/dependency flags do not imply high risk', () => {
    for (const flag of ['authentication', 'authorization', 'data_migration', 'sensitive_data', 'irreversible_side_effect']) {
        assert.equal(route('low', 'low', {flag}), 'full');
    }
    for (const flag of ['production_runtime', 'external_dependency']) assert.equal(route('low', 'low', {flag}), 'automated');
});
const round = z.object({steps: z.object({
    audit: z.object({when: z.string(), with: z.object({plan: z.string()})}),
    'audit-plan': z.object({code: z.string()}),
    repair: z.object({when: z.string()}),
}), returns: z.object({accepted: z.string(), review: z.string()})}).parse(read('scm/workflows/develop/review-round/workflow.yaml'));
const technicalPlan = {risks: [], steps: [{affectedPaths: ['src/math.ts']}], complexity: {level: 'low'},
    approval: {profile: {criticality: 'low', scope: 'local'}}};
void test('review round preserves plan facts for deterministic routing and repairs only actionable issues', () => {
    const inputs = {reviewMode: 'automated', plan: technicalPlan, protectedPaths: [],
        auditPlan: {domains: ['architecture', 'correctness', 'tests'], domainDepths: {}},
        previous: {review: null, attempt: 0}};
    assert.equal(evaluate(round.steps.audit.when, {inputs, steps: {repair: {output: null}}}), true);
    const auditPlan = executeWorkflowScript(round.steps['audit-plan'].code, {inputs: {...inputs, previous: null}}, 'code');
    assert.deepEqual(evaluate(round.steps.audit.with.plan, {inputs, steps: {'audit-plan': {output: auditPlan}}}), {
        domains: ['architecture', 'correctness', 'tests'], domainDepths: {}, executionMode: 'compact',
        routing: {requested: 'auto', risk: 'low', complexity: 'low', scope: 'local', riskFlags: [],
            allowedPaths: ['src/math.ts'], protectedPaths: []},
    });
    assert.equal(evaluate(round.steps.repair.when, {inputs: {...inputs, previous: {review: {
        nextAction: 'repair', audit: {findings: [{requiresAction: true, disposition: 'confirmed'}]},
        testPlanCoverage: {missingImplementationCaseIds: []}}, attempt: 1}}}), true);
    assert.equal(evaluate(round.returns.accepted, {steps: {audit: {output: null}, ci: {output: {status: 'passed'}}}}), false);
    assert.equal(evaluate(round.returns.review, {inputs, steps: {audit: {output: {review: {status: 'approved'}}}, ci: {output: {status: 'patched'}}}}), null);
});
const audit = z.object({steps: z.object({
    warmup: z.object({when: z.string()}),
    'focused-audit': z.object({when: z.string(), agent: z.string()}),
    audits: z.object({forEach: z.object({items: z.string()})}),
    'compact-audits': z.object({forEach: z.object({items: z.string(), maxConcurrency: z.number()})}),
})}).parse(read('scm/workflows/audit/workflow.yaml'));
void test('compact audits skip scout and heavy domain loop while retaining both independent checks', () => {
    const scope = {inputs: {plan: {executionMode: 'compact', domains: ['correctness', 'tests']}},
        steps: {'resolved-input': {output: {plan: {domains: ['correctness', 'tests']}}}}};
    assert.equal(evaluate(audit.steps.warmup.when, scope), false);
    assert.deepEqual(evaluate(audit.steps.audits.forEach.items, scope), []);
    assert.deepEqual(evaluate(audit.steps['compact-audits'].forEach.items, scope), ['correctness', 'tests']);
    assert.ok(audit.steps['compact-audits'].forEach.maxConcurrency >= 2);
    scope.inputs.plan.executionMode = 'full';
    assert.equal(evaluate(audit.steps.warmup.when, scope), true);
    assert.deepEqual(evaluate(audit.steps['compact-audits'].forEach.items, scope), []);
});

void test('audit plans without an optional execution mode use the full route', () => {
    for (const domains of [['correctness', 'tests'], 'auto']) {
        const scope = {inputs: {plan: {domains}},
            steps: {'resolved-input': {output: {plan: {domains: ['correctness', 'tests']}}}}};
        assert.equal(evaluate(audit.steps.warmup.when, scope), true);
        assert.deepEqual(evaluate(audit.steps.audits.forEach.items, scope), ['correctness', 'tests']);
        assert.deepEqual(evaluate(audit.steps['compact-audits'].forEach.items, scope), []);
    }
});

void test('a complex low-risk light draft expands before admission', () => {
    const attempt = z.object({steps: z.object({'draft-expanded': z.object({when: z.string()})})})
        .parse(read('scm/workflows/plan/attempt/workflow.yaml'));
    assert.equal(evaluate(attempt.steps['draft-expanded'].when, {steps: {'draft-light': {output: {complexityLevel: 'high'}}}}), true);
    assert.equal(evaluate(attempt.steps['draft-expanded'].when, {steps: {'draft-light': {output: {complexityLevel: 'low'}}}}), false);
});
void test('critical new findings expand a follow-up to full review without discarding required domains', () => {
    const inputs = {reviewMode: 'automated', auditPlan: {domains: ['correctness', 'tests', 'security']},
        plan: technicalPlan, protectedPaths: [], previous: {audit: {findings: [{severity: 'critical'}]}}};
    const result = z.object({executionMode: z.string(), routing: z.object({requested: z.string()}), domains: z.array(z.string())})
        .parse(executeWorkflowScript(round.steps['audit-plan'].code, {inputs}, 'code'));
    assert.equal(result.executionMode, 'full');
    assert.equal(result.routing.requested, 'full');
    assert.deepEqual(result.domains, ['correctness', 'tests', 'security']);
});

void test('focused route runs one independent reviewer while both domain fan-outs and scout are skipped', () => {
    const scope = {inputs: {plan: {executionMode: 'focused', domains: ['correctness', 'tests']}},
        steps: {'resolved-input': {output: {plan: {domains: ['correctness', 'tests']}}}}};
    assert.equal(evaluate(audit.steps.warmup.when, scope), false);
    assert.deepEqual(evaluate(audit.steps.audits.forEach.items, scope), []);
    assert.deepEqual(evaluate(audit.steps['compact-audits'].forEach.items, scope), []);
    assert.equal(evaluate(audit.steps['focused-audit'].when, scope), true);
    assert.equal(audit.steps['focused-audit'].agent, 'focused-reviewer');
});

void test('simple low-risk plans defer formal coverage review to the mandatory implementation audit', () => {
    const gate = z.object({steps: z.object({gate: z.object({select: z.array(z.object({
        when: z.string().optional(), value: z.object({required: z.boolean(), reason: z.string()}),
    }))})})}).parse(read('scm/workflows/plan/attempt/workflow.yaml')).steps.gate;
    const scope = {inputs: {request: {review: 'auto', task: {openQuestions: [], acceptanceCriteria: [{id: 'behaviour'}]},
        repositoryContext: {gaps: []}}, classification: {profile: {criticality: 'low', confidence: 'medium', scope: 'component'}}},
        steps: {draft: {output: {questions: [], risks: [], complexityLevel: 'low', steps: [], testCases: []}}}};
    const decision = () => gate.select.find(entry => entry.when === undefined || evaluate(entry.when, scope))?.value;
    assert.deepEqual(decision(), {required: false, reason: 'bounded_plan_implementation_audit'});
    assert.deepEqual(scope.steps.draft.output.testCases, []);
    scope.inputs.classification.profile.criticality = 'high';
    assert.equal(decision()?.required, true);
    scope.inputs.classification.profile.criticality = 'low';
    scope.steps.draft.output.complexityLevel = 'high';
    assert.equal(decision()?.required, true);
    scope.steps.draft.output.complexityLevel = 'low';
    scope.inputs.request.review = 'always';
    assert.equal(decision()?.required, true);
});

void test('planning permits declared new files and intake preserves target identity as scope', () => {
    const planner = JSON.stringify(read('scm/workflows/plan/agents/technical-planner.yaml'));
    const intake = z.object({identity: z.object({task: z.string()})}).parse(read('jira/workflows/jira-plan-task/agents/task-intake.yaml')).identity.task.replace(/\s+/gu, ' ');
    assert.match(planner, /New production or test files are allowed/u);
    assert.doesNotMatch(planner, /exists under \/workspace\/repositories\/primary/u);
    assert.doesNotMatch(planner, /raise it rather/u);
    assert.match(planner, /smallest sufficient solution/u);
    assert.match(intake, /scope constraints, not observable-behaviour acceptance criteria/u);
});
