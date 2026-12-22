import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {evaluateWorkflowExpression as evaluate} from '../../../src/features/workflows/engine/expression';
import {resolveWorkflowValue} from '../../../src/features/workflows/engine/data-transfer';
import {executeWorkflowScript} from '../../../src/features/workflows/engine/workflow-script-runtime';
import {redactWorkflowSensitive} from '../../../src/features/workflows/runtime/workflow-redaction';

const read = (file: string): unknown => load(readFileSync(path.resolve(__dirname, '../../../packages', file), 'utf8'));
const jira = z.object({steps: z.object({
    result: z.object({code: z.string(), with: z.record(z.string(), z.string())}),
    comment: z.object({with: z.object({text: z.string()})}),
}), returns: z.object({verificationNotes: z.string()})}).parse(read('jira/workflows/jira-develop/workflow.yaml'));
const round = z.object({returns: z.object({patch: z.string(), repairFailure: z.string()})})
    .parse(read('scm/workflows/develop/review-round/workflow.yaml'));
const cycle = z.object({returns: z.object({repairFailure: z.object({select: z.array(z.object({
    when: z.string().optional(), value: z.object({code: z.string(), message: z.string()}).nullable(),
}))})})})
    .parse(read('scm/workflows/develop/ci/workflow.yaml'));

function commentScope(options: {
    ready?: boolean;
    reviewPolicySkipped?: boolean;
    authorSummary?: string | null;
    implementationState?: string;
    patch?: {status: string; authorSummary: string | null; verificationNotes: string[]} | null;
    repairFailure?: {code: string; message: string} | null;
} = {}) {
    const steps = {
        ready: {output: options.ready ?? false},
        develop: {output: {
            authorSummary: options.authorSummary === undefined ? 'Added configurable photo compression and upload indicators.' : options.authorSummary,
            verificationNotes: ['Gradle was not run: Java is absent.'],
            implementation: {state: options.implementationState ?? 'changed', change: {webUrl: 'https://gitlab.invalid/team/repo/-/merge_requests/1'}, blockers: []},
            checks: {results: [{check: 'build', status: 'blocked'}]},
        }, outcome: {failure: null}},
        'review-loop': {output: {accumulator: {patch: options.patch ?? null, repairFailure: options.repairFailure ?? null,
            checks: null, ci: null, review: {verification: {route: options.reviewPolicySkipped ? 'automated' : 'focused', independentReview: options.reviewPolicySkipped ? 'policy_skipped' : 'completed'}, reasonCode: 'actionable_findings', audit: {findings: [
                {title: 'Missing regression', description: 'Cover non-default compression settings.', requiresAction: true, disposition: 'open'},
            ]}},
        }}},
        'verification-policy': {output: {mode: 'focused', reason: 'moderate_risk_complexity_or_uncertainty'}},
        'confirmed-change': {output: null},
        'final-change': {output: {observation: {checksStatus: 'success'}}},
        'verification-state': {output: {auditAccepted: false, ciReady: false}},
        'source-current': {output: true},
        finalize: {report: {status: 'skipped'}},
        resolved: {output: {source: 'stored', reasonCode: 'stored_plan_reused', plan: {summary: 'UNIMPLEMENTED PLAN: install an unrelated feature.'}}},
    };
    const step = jira.steps.result;
    const result = z.object({reasonCode: z.string(), verificationNotes: z.array(z.string()), commentText: z.string()})
        .parse(executeWorkflowScript(step.code, {inputs: resolveWorkflowValue(step.with, {steps})}, 'code'));
    return {steps: {...steps, result: {output: result}}};
}

void test('Jira comment describes actual changes and published repair, retaining latest verification limitations', () => {
    const scope = commentScope({patch: {status: 'applied', authorSummary: 'Added regression coverage for overridden compression settings.',
        verificationNotes: ['Device tests were not run: no emulator.', 'Gradle was not run: Java is absent.']}});
    const result = String(evaluate(jira.steps.comment.with.text, scope));
    assert.match(result, /Implemented: Added configurable photo compression and upload indicators\./u);
    assert.match(result, /Repair published: Added regression coverage/u);
    assert.match(result, /Device tests were not run: no emulator\./u);
    assert.equal(result.match(/Gradle was not run: Java is absent\./gu)?.length, 1);
    assert.match(result, /build: blocked/u);
    assert.match(result, /This result is not ready to merge/u);
    assert.doesNotMatch(result, /UNIMPLEMENTED PLAN/u);
    assert.deepEqual(evaluate(jira.returns.verificationNotes, scope), scope.steps.result.output.verificationNotes);
});

void test('missing author output never turns the plan into a completion claim; unpublished attempts are labelled', () => {
    const missing = String(evaluate(jira.steps.comment.with.text, commentScope({authorSummary: null})));
    assert.doesNotMatch(missing, /Implemented:|UNIMPLEMENTED PLAN/u);
    const blocked = String(evaluate(jira.steps.comment.with.text, commentScope({implementationState: 'blocked', patch: {
        status: 'blocked', authorSummary: 'Added a partial test; the implementation remains incomplete.', verificationNotes: [],
    }})));
    assert.match(blocked, /Implementation attempt \(publication not confirmed\):/u);
    assert.match(blocked, /Repair attempt \(publication not confirmed\):/u);
    assert.doesNotMatch(blocked, /Repair published:|\nImplemented:/u);
});

void test('a failed repair keeps the previous published work and exposes the observed capacity cause', () => {
    const previousPatch = {status: 'applied', authorSummary: 'Connected both photo routes to the spinner.', verificationNotes: ['Device tests require an emulator.']};
    const failure = redactWorkflowSensitive({code: 'Error', message: 'Codex exited with code 1\nAuthorization: Bearer fake-token-123456\n'
        + 'Diagnostic line.\n'.repeat(300)
        + '{"type":"turn.failed","error":{"message":"Selected model is at capacity. Please try a different model."}}'});
    const repairScope = {inputs: {previous: {patch: previousPatch}}, steps: {repair: {output: null, outcome: {failure}}, ci: {output: null}}};
    const repairFailure = z.object({code: z.string(), message: z.string()}).parse(evaluate(round.returns.repairFailure, repairScope));
    assert.match(repairFailure.message, /Selected model is at capacity/u);
    assert.doesNotMatch(repairFailure.message, /fake-token-123456/u);
    assert.deepEqual(JSON.parse(JSON.stringify(evaluate(round.returns.patch, repairScope))), previousPatch);
    const result = String(evaluate(jira.steps.comment.with.text, commentScope({patch: previousPatch, repairFailure})));
    assert.match(result, /Repair published: Connected both photo routes/u);
    assert.match(result, /Repair failed \(Error\): Selected model is at capacity\. The repair did not complete\./u);
    assert.match(result, /Device tests require an emulator\./u);
    assert.match(result, /Missing regression: Cover non-default compression settings\./u);
    assert.doesNotMatch(result, /fake-token-123456|Authorization:|turn.failed/u);
});

void test('CI repair failures propagate through the review round and successful readiness hides stale failures', () => {
    const failure = {code: 'agent.runtime_unavailable', message: 'The coding worker could not start.'};
    const scope = {steps: {repair: {outcome: {failure}}}};
    const value = cycle.returns.repairFailure.select.find(row => row.when === undefined || evaluate(row.when, scope))?.value;
    assert.ok(value);
    const repairFailure = {code: String(evaluate(value.code, scope)), message: String(evaluate(value.message, scope))};
    const forwarded = evaluate(round.returns.repairFailure, {steps: {repair: {outcome: {failure: null}}, ci: {output: {repairFailure}}}});
    assert.deepEqual(JSON.parse(JSON.stringify(forwarded)), failure);
    assert.match(String(evaluate(jira.steps.comment.with.text, commentScope({repairFailure}))), /Repair failed \(agent.runtime_unavailable\): The coding worker could not start\./u);
    assert.doesNotMatch(String(evaluate(jira.steps.comment.with.text, commentScope({ready: true, repairFailure}))), /Repair failed/u);
    assert.equal(evaluate(round.returns.repairFailure, {steps: {repair: {outcome: {failure: null}}, ci: {output: null}}}), null);
});

void test('implementation and patch exports use the actual author answer, with no plan substitution', () => {
    const implementation = z.object({returns: z.object({authorSummary: z.string(), verificationNotes: z.string()})})
        .parse(read('scm/workflows/develop/implement/workflow.yaml'));
    const patch = z.object({steps: z.object({outcome: z.object({value: z.object({authorSummary: z.string(), verificationNotes: z.string()})})})})
        .parse(read('scm/workflows/patch/workflow.yaml')).steps.outcome.value;
    const author = {summary: 'Actually changed the upload indicators.', verificationNotes: ['No device is available.']};
    const scope = {steps: {author: {output: author}}, inputs: {plan: {summary: 'Unimplemented plan'}}};
    for (const output of [implementation.returns, patch]) {
        assert.equal(evaluate(output.authorSummary, scope), author.summary);
        assert.deepEqual(evaluate(output.verificationNotes, scope), author.verificationNotes);
    }
});

void test('automated policy skip is explicit and never claims independent review completed', () => {
    const result = String(evaluate(jira.steps.comment.with.text, commentScope({ready: true, reviewPolicySkipped: true})));
    assert.match(result, /Independent review was skipped under the low-risk policy/u);
    assert.match(result, /Verification route: automated/u);
    assert.doesNotMatch(result, /independent code review are complete/u);
});
