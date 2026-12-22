import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {parseEvalCase} from '../runner/case-schema';

const ROOT = path.resolve(__dirname, '../../..');
const FIXTURE = path.join(ROOT, 'test/eval/fixtures/typescript-fulfillment-review');
const CASE = path.join(ROOT, 'packages/scm/workflows/review/evals/memory-review-finding-written.case.yaml');

void test('both actionable review cases use a buildable missing-regression fixture and retain rejection checks', () => {
    for (const filename of ['memory-review-finding-written.case.yaml', 'review-diff-actionable-not-approved.case.yaml']) {
        const evalCase = parseEvalCase(load(readFileSync(path.join(path.dirname(CASE), filename), 'utf8')),
            {workflowOwnerName: 'review'});
        assert.ok(evalCase.type === 'workflow');
        assert.equal(evalCase.gitlab?.fixture, 'typescript-fulfillment-review');
        assert.equal(evalCase.gitlab?.patch, 'tests-untested-branch.patch');
        assert.equal(evalCase.passThreshold, 1);
        assert.ok(evalCase.checks.some((check) => check.kind === 'output_field_equals'
            && check.field === 'review.status' && check.value === 'changes_requested'));
        assert.ok(evalCase.checks.some((check) => check.kind === 'output_collection_contains'
            && check.field === 'review.audit.findings' && check.where.requiresAction === true));
        if (filename === 'review-diff-actionable-not-approved.case.yaml') {
            assert.ok(evalCase.checks.some((check) => check.kind === 'output_field_equals'
                && check.field === 'publication.status' && check.value === 'applied'));
            assert.ok(evalCase.checks.some((check) => check.kind === 'workflow_step_output_equals'
                && check.stepId === 'approval-plan' && check.field === 'approve' && check.value === false));
        }
    }
});

function run(cwd: string, command: string, args: string[]) {
    const env = {...process.env};
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(command, args, {cwd, env, encoding: 'utf8', timeout: 60_000});
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.signal, null, `Interrupted ${command}: ${result.signal}`);
    return {status: result.status, output: `${result.stdout}${result.stderr}`};
}

function succeeds(cwd: string, command: string, args: string[]): string {
    const result = run(cwd, command, args);
    assert.equal(result.status, 0, result.output);
    return result.output;
}

void test('review fixture builds and runs green while its shipped tests miss the blocked-customer regression', () => {
    const temporary = mkdtempSync(path.join(os.tmpdir(), 'sprout-review-finding-fixture-'));
    try {
        cpSync(path.join(FIXTURE, 'repository'), temporary, {recursive: true});
        symlinkSync(path.join(ROOT, 'node_modules'), path.join(temporary, 'node_modules'), 'dir');
        succeeds(temporary, 'npm', ['run', 'build']);
        assert.match(succeeds(temporary, 'npm', ['test']), /# pass 3\b/u);

        succeeds(temporary, 'git', ['apply', path.join(FIXTURE, 'patches/tests-untested-branch.patch')]);
        succeeds(temporary, 'npm', ['run', 'build']);
        assert.match(succeeds(temporary, 'npm', ['test']), /# pass 3\b/u);

        const application = path.join(temporary, 'src/application/reserve-inventory.ts');
        const original = readFileSync(application, 'utf8');
        const guard = "        if (await this.inventory.isCustomerBlocked(order.customerId)) {\n"
            + "            return {status: 'rejected', reason: 'customer_blocked'};\n        }\n";
        assert.ok(original.includes(guard));
        writeFileSync(application, original.replace(guard, ''), 'utf8');
        assert.match(succeeds(temporary, 'npm', ['test']), /# pass 3\b/u);

        writeFileSync(path.join(temporary, 'test/blocked-customer.probe.test.ts'), `
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ReserveInventory} from '../src/application/reserve-inventory.js';
void test('independent blocked-customer probe', async () => {
    let stockReads = 0;
    const service = new ReserveInventory({
        isCustomerBlocked: async () => true,
        readStock: async () => {stockReads += 1; return [{sku: 'sku-1', available: 5}];},
        reserve: async () => 'reservation-1',
    });
    const result = await service.execute({id: 'order-1', customerId: 'customer-1',
        lines: [{sku: 'sku-1', quantity: 2}]});
    assert.deepEqual(result, {status: 'rejected', reason: 'customer_blocked'}, 'blocked customers must be rejected');
    assert.equal(stockReads, 0, 'blocked customers must not access stock');
});
`, 'utf8');
        const negative = run(temporary, 'npm', ['test']);
        assert.equal(negative.status, 1, negative.output);
        assert.match(negative.output, /blocked customers must be rejected/u);
        writeFileSync(application, original, 'utf8');
        assert.match(succeeds(temporary, 'npm', ['test']), /# pass 4\b/u);
    } finally {
        rmSync(temporary, {recursive: true, force: true});
    }
});

void test('memory review case retains its status and persistence criteria with bounded judge projections', () => {
    const evalCase = parseEvalCase(load(readFileSync(CASE, 'utf8')), {workflowOwnerName: 'review'});
    assert.equal(evalCase.type, 'workflow');
    if (evalCase.type !== 'workflow') throw new Error('Expected a workflow case.');
    assert.equal(evalCase.gitlab?.fixture, 'typescript-fulfillment-review');
    assert.equal(evalCase.passThreshold, 1);
    assert.ok(evalCase.checks.some((check) => check.kind === 'output_field_equals'
        && check.field === 'review.status' && check.value === 'changes_requested'));
    for (const entity of ['ScmReviewRecord', 'ReviewFinding']) {
        assert.ok(evalCase.checks.some((check) => check.kind === 'workflow_memory_contains' && check.entity === entity));
    }
    const judge = evalCase.checks.find((check) => check.kind === 'llm_judge');
    assert.ok(judge?.kind === 'llm_judge');
    assert.deepEqual(judge.evidenceSections, ['repository', 'steps', 'memory', 'outcome']);
    assert.deepEqual(judge.outputFields, ['review.status']);
    assert.deepEqual(judge.evidenceSteps, evalCase.evidence?.steps.map(({workflowName, stepId, required}) => ({
        workflowName, stepId, required,
    })));
    assert.ok(evalCase.evidence?.steps.some((step) => step.workflowName === 'review' && step.stepId === 'audit'
        && step.outputFields.includes('review.audit.findings')));
});
