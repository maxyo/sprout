import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {after, test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {
    ReviewRoutingDecisionSchema,
    ReviewRoutingFactsSchema,
} from '../../../packages/scm/src/contracts/schema-review-routing';
import {ReviewResultSchema} from '../../../packages/scm/src/contracts/schema-review-audit';
import {countDiffLines} from '../../../packages/scm/src/integrations/gitlab/gitlab-api-contracts';
import {isCompleteUnifiedDiff} from '../../../packages/scm/src/integrations/gitlab/gitlab-diff';
import {executeWorkflowScriptAsync, closeWorkflowScriptPool} from '../../../src/features/workflows/engine/workflow-script-runtime';
import {evaluateWorkflowExpressionAsync} from '../../../src/features/workflows/engine/expression';

const workflow = z.object({steps: z.record(z.string(), z.object({
    code: z.string().optional(), value: z.unknown().optional(),
}).loose())}).loose().parse(load(readFileSync('packages/scm/workflows/review/workflow.yaml', 'utf8')));
function script(step: string): string {
    const code = workflow.steps[step]?.code;
    assert.ok(code);
    return code;
}
const headSha = 'b'.repeat(40);
const baseSha = 'a'.repeat(40);
const facts = ReviewRoutingFactsSchema.parse({requested: 'auto', risk: 'low', complexity: 'low',
    scope: 'local', riskFlags: [], allowedPaths: ['src', 'test'], protectedPaths: []});
const file = {filename: 'src/math.ts', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+new'};
const diff = {headSha, baseSha, complete: true, files: [file]};
const plan = {domains: ['correctness', 'tests'], domainDepths: {}, routing: facts};

async function route(overrides: Readonly<Record<string, unknown>> = {}) {
    return ReviewRoutingDecisionSchema.parse(await executeWorkflowScriptAsync(script('review-route'), {
        inputs: {plan, diff, headSha, baseSha, checks: checkReport(), ...overrides},
    }, 'code'));
}

after(() => { closeWorkflowScriptPool(); });

void test('review route uses exact inclusive file and line limits and escalates actual diff growth', async () => {
    assert.equal((await route()).route, 'automated');
    assert.equal((await route({diff: {...diff, files: [file, {...file, filename: 'test/math.test.ts'},
        {...file, filename: 'src/format.ts', additions: 73, deletions: 1}]}})).route, 'automated');
    assert.equal((await route({diff: {...diff, files: [{...file, additions: 80, deletions: 1}]}})).route, 'focused');
    assert.equal((await route({diff: {...diff, files: Array.from({length: 4}, (_, index) => ({...file, filename: `src/file${index}.ts`}))}})).route, 'focused');
    assert.equal((await route({diff: {...diff, files: [{...file, additions: 500, deletions: 1}]}})).route, 'full');
    assert.equal((await route({diff: {...diff, files: Array.from({length: 16}, (_, index) => ({...file, filename: `src/file${index}.ts`}))}})).route, 'full');
});

void test('unknown, incomplete, stale, broad and explicitly full changes cannot take the cheap route', async () => {
    const inputs = [
        {diff: null}, {diff: {...diff, complete: false}}, {diff: {...diff, headSha: 'c'.repeat(40)}},
        {diff: {...diff, baseSha: 'c'.repeat(40)}}, {diff: {...diff, files: []}},
        {plan: {domains: 'auto', domainDepths: {}}},
        ...[{risk: 'high'}, {risk: 'unknown'}, {complexity: 'high'}, {scope: 'system'}, {requested: 'full'},
            {riskFlags: ['authentication']}, {protectedPaths: ['src']}, {allowedPaths: ['test']}]
            .map(change => ({plan: {...plan, routing: {...facts, ...change}}})),
    ];
    for (const input of inputs) assert.equal((await route(input)).route, 'full', JSON.stringify(input));
    assert.equal((await route({plan: {...plan, routing: {...facts, risk: 'medium'}}})).route, 'focused');
    assert.equal((await route({plan: {...plan, requiredTestCaseIds: ['00000000-0000-4000-8000-000000000001']}})).route, 'focused');
});

void test('actual risky files and behavior select full review with relevant domains', async () => {
    for (const changed of [
        {...file, status: 'removed'}, {...file, status: 'renamed'},
        {...file, filename: 'src/security/check.ts'}, {...file, filename: 'migrations/001.sql'},
        {...file, filename: 'package.json'}, {...file, filename: 'src/contracts/input.ts'},
        {...file, patch: '@@ -1 +1 @@\n+await transaction.commit();'},
    ]) assert.equal((await route({diff: {...diff, files: [changed]}})).route, 'full', JSON.stringify(changed));
    assert.ok((await route({diff: {...diff, files: [{...file, filename: 'src/auth/check.ts'}]}})).domains.includes('security'));
    assert.equal((await route({plan: {...plan, domains: ['correctness', 'tests', 'security']}})).route, 'full');
});

function checkReport(status = 'passed') {
    return {schemaVersion: 1, results: ['build', 'lint', 'typecheck', 'test'].map(check => ({
        check, status, exitCode: status === 'passed' ? 0 : null, durationMs: 1, outputTail: '', outputTruncated: false,
    }))};
}

async function automatedResult(overrides: Readonly<Record<string, unknown>> = {}) {
    const decision = await route();
    const repository = {kind: 'sprout_storage', storageId: '00000000-0000-4000-8000-000000000001'};
    const head = {kind: 'git', repository, commitSha: headSha};
    const base = {...head, commitSha: baseSha};
    const scope = {mode: 'diff', range: {base, head}};
    const hash = {algorithm: 'sha256', canonicalization: 'rfc8785', digest: `sha256:${'a'.repeat(64)}`,
        valueType: 'object', normalization: 'raw_json', effectiveSchemaId: null};
    const output = await executeWorkflowScriptAsync(script('reviewResult'), {inputs: {
        route: decision, audit: null, plan, repository, checks: checkReport(),
        workspace: {head: headSha, dirty: false, errors: [], changedPathsTruncated: false},
        startedAt: '2026-09-16T00:00:00.000Z', target: {repository, scope, headRevision: head, baseRevision: base},
        taskHash: hash, domainsHash: {...hash, valueType: 'array'}, ...overrides,
    }}, 'code');
    return ReviewResultSchema.parse(z.object({review: z.unknown()}).parse(output).review);
}

void test('automated acceptance records a SHA-bound policy skip without fabricated audit evidence', async () => {
    const result = await automatedResult();
    assert.equal(result.status, 'approved');
    assert.equal(result.reasonCode, 'automated_checks_passed');
    assert.equal(result.audit.status, 'policy_skipped');
    assert.deepEqual(result.audit.domainReports, []);
    assert.deepEqual(result.audit.evidences, []);
    assert.equal(result.verification?.independentReview, 'policy_skipped');
    assert.equal(result.verification?.headSha, headSha);
    assert.equal(result.verification?.checks?.results.length, 4);
    assert.equal(ReviewResultSchema.safeParse({...result, verification: {...result.verification, headSha: baseSha}}).success, false);
    assert.equal(ReviewResultSchema.safeParse({...result, verification: {...result.verification, independentReview: 'completed'}}).success, false);
    assert.equal(ReviewResultSchema.safeParse({...result, audit: {...result.audit, status: 'passed'}}).success, false);
});

void test('missing, failed, inapplicable checks and changed workspaces block automated acceptance', async () => {
    for (const checks of [null, checkReport('failed'), checkReport('not_configured'),
        {schemaVersion: 1, results: checkReport().results.slice(0, 3)}]) {
        assert.equal((await automatedResult({checks})).status, 'blocked');
    }
    for (const workspace of [null, {head: baseSha, dirty: false, errors: [], changedPathsTruncated: false},
        {head: headSha, dirty: true, errors: [], changedPathsTruncated: false}]) {
        assert.equal((await automatedResult({workspace})).status, 'blocked');
    }
});

void test('failed or unavailable local checks escalate automated review to an independent audit', async () => {
    for (const checks of [null, checkReport('failed'), checkReport('not_configured'), {
        schemaVersion: 1, results: checkReport().results.map(check => ({...check, status: 'skipped',
            exitCode: null, durationMs: 0, outputTail: 'Covered by the CI test job.'})),
    }]) {
        const decision = await route({checks});
        assert.equal(decision.route, 'focused');
        assert.ok(decision.reasons.includes('local_checks_require_independent_review'));
    }
});

void test('independent review preserves failed local checks without blocking CI or hiding findings', async () => {
    const checks = checkReport('failed');
    const decision = {...await route(), route: 'focused'};
    const run = async (status: string, dirty = false) => z.object({review: z.object({
        status: z.string(), nextAction: z.string(), verification: z.object({
            checks: z.unknown(), reasons: z.array(z.string()),
        }),
    })}).parse(await executeWorkflowScriptAsync(script('reviewResult'), {inputs: {
        route: decision, checks, workspace: {head: headSha, dirty, errors: [], changedPathsTruncated: false},
        audit: {review: {status, nextAction: status === 'approved' ? 'continue' : 'repair', audit: {coverageComplete: true}}},
    }}, 'code')).review;
    const approved = await run('approved');
    assert.equal(approved.status, 'approved');
    assert.deepEqual(approved.verification.checks, checks);
    assert.ok(approved.verification.reasons.includes('local_checks_not_passed'));
    assert.equal((await run('blocked')).nextAction, 'repair');
    assert.equal((await run('approved', true)).status, 'blocked');
});

void test('final readback revokes review approval after the merge request head changes', async () => {
    const review = await automatedResult();
    const expression = z.object({review: z.string()}).loose().parse(workflow.steps.outcome?.value).review;
    const result = ReviewResultSchema.parse(await evaluateWorkflowExpressionAsync(expression, {steps: {
        reviewResult: {output: {review}}, 'final-state': {output: {observation: {headSha: baseSha}}},
    }}));
    assert.equal(result.status, 'blocked');
    assert.equal(result.reasonCode, 'head_changed');
    assert.equal(result.nextAction, 'rerun_audit');
});

void test('repair requires an actionable issue or a missing planned case and remains bounded', async () => {
    const round = z.object({steps: z.object({repair: z.object({when: z.string()}).loose()}).loose()}).loose()
        .parse(load(readFileSync('packages/scm/workflows/develop/review-round/workflow.yaml', 'utf8')));
    const review = {nextAction: 'repair', audit: {findings: []}, testPlanCoverage: {missingImplementationCaseIds: []}};
    const allowed = async (candidate: unknown, attempt = 1) => evaluateWorkflowExpressionAsync(round.steps.repair.when,
        {inputs: {previous: {review: candidate, attempt}}});
    assert.equal(await allowed(null), false);
    assert.equal(await allowed(review), false);
    const finding = {...review, audit: {findings: [{requiresAction: true, disposition: 'confirmed'}]}};
    assert.equal(await allowed(finding), true);
    assert.equal(await allowed(finding, 3), false);
    assert.equal(await allowed({...finding, nextAction: 'retry_review'}), false);
    assert.equal(await allowed({...review, audit: {findings: [{requiresAction: true, disposition: 'refuted'}]}}), false);
    assert.equal(await allowed({...review, testPlanCoverage: {missingImplementationCaseIds: ['missing-case']}}), true);
});

void test('planning preserves requested audit domains and adds each mandatory domain once', async () => {
    const planWorkflow = z.object({steps: z.object({plan: z.object({value: z.object({implementation: z.object({
        auditFocus: z.string(),
    }).loose()}).loose()}).loose()}).loose()}).loose()
        .parse(load(readFileSync('packages/scm/workflows/plan/workflow.yaml', 'utf8')));
    const expression = planWorkflow.steps.plan.value.implementation.auditFocus;
    const focus = {domainRef: {kind: 'standard', domain: 'security'}, depth: 'deep', reason: 'Authentication changed'};
    const run = async (auditFocus: unknown[]) => z.array(z.object({domainRef: z.object({domain: z.string()}).loose(),
        depth: z.string(), reason: z.string(), riskIds: z.array(z.string()), stepIds: z.array(z.string())}))
        .parse(await evaluateWorkflowExpressionAsync(expression, {steps: {'plan-loop': {output: {accumulator: {draft: {auditFocus}}}}}}));
    const result = await run([focus]);
    assert.deepEqual(result.map(entry => entry.domainRef.domain), ['security', 'correctness', 'tests']);
    assert.equal(result[0]?.depth, 'deep');
    assert.equal(result[0]?.reason, 'Authentication changed');
    assert.deepEqual((await run([{...focus, domainRef: {kind: 'standard', domain: 'tests'}}]))
        .map(entry => entry.domainRef.domain), ['tests', 'correctness']);
});

void test('diff line counts include source lines starting with double plus or minus within hunks', () => {
    assert.deepEqual(countDiffLines('--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- source\n+++ source\n-old\n+new'), {additions: 2, deletions: 2});
});

void test('truncated hunks and binary-only patches cannot establish complete diff evidence', () => {
    assert.equal(isCompleteUnifiedDiff('@@ -1,2 +1,2 @@\n context\n-old\n+new\n'), true);
    assert.equal(isCompleteUnifiedDiff('@@ -1,2 +1,2 @@\n context\n-old\n'), false);
    assert.equal(isCompleteUnifiedDiff('Binary files a/a.png and b/a.png differ'), false);
    assert.equal(isCompleteUnifiedDiff('@@ -0,0 +1,2 @@\n+one\n+two\n'), true);
});

void test('discussion aggregation preserves failure precedence, missing batches and original action references', async () => {
    const report = (status: string, errorCode: string | null = null) => ({status, errorCode,
        errorMessage: errorCode === null ? null : `Details for ${errorCode}`, actionRefs: [status]});
    for (const step of ['resolution-report', 'replies-report']) {
        const run = async (reports: unknown[], missing = 0) => z.object({status: z.string(), errorCode: z.string().nullable(),
            errorMessage: z.string().nullable(), actionRefs: z.array(z.string()), reasonCode: z.string()})
            .parse(await executeWorkflowScriptAsync(script(step), {inputs: {reports, missing}}, 'code'));
        assert.equal((await run([])).status, 'skipped');
        assert.equal((await run([report('applied')])).status, 'applied');
        assert.equal((await run([report('applied')], 1)).reasonCode, 'discussion_batch_incomplete');
        assert.equal((await run([report('applied'), report('not_applied', 'conflict')])).status, 'not_applied');
        const recovery = await run([report('applied'), report('not_applied', 'conflict'), report('recovery_required', 'uncertain')], 1);
        assert.equal(recovery.status, 'recovery_required');
        assert.equal(recovery.errorCode, 'conflict');
        assert.equal(recovery.errorMessage, 'Details for conflict');
        assert.deepEqual(recovery.actionRefs, ['applied', 'not_applied', 'recovery_required']);
        assert.equal(recovery.reasonCode, 'discussion_batch_incomplete');
    }
});
