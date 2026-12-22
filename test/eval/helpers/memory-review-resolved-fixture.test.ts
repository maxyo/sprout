import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {parseEvalCase} from '../runner/case-schema';

const ROOT = path.resolve(__dirname, '../../..');
const FIXTURE = path.join(ROOT, 'test/eval/fixtures/typescript-fulfillment-service');
const CASE = path.join(ROOT, 'packages/scm/workflows/review/evals/memory-review-finding-resolved.case.yaml');
const FINAL_PATCH = 'tests-complete-resolved-blocked-coverage.patch';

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

void test('resolved-finding case preserves prior commit and strict approval checks with bounded step selectors', () => {
    const evalCase = parseEvalCase(load(readFileSync(CASE, 'utf8')), {workflowOwnerName: 'review'});
    assert.ok(evalCase.type === 'workflow');
    assert.equal(evalCase.gitlab?.fixture, 'typescript-fulfillment-service');
    assert.deepEqual(evalCase.gitlab?.patches, ['tests-untested-branch.patch', FINAL_PATCH]);
    assert.equal(evalCase.trials, 1);
    assert.equal(evalCase.passThreshold, 1);
    assert.ok(evalCase.checks.some((check) => check.kind === 'output_field_equals'
        && check.field === 'review.status' && check.value === 'approved'));
    assert.ok(evalCase.checks.some((check) => check.kind === 'workflow_memory_contains'
        && check.entity === 'ReviewFinding' && check.where?.['data.disposition'] === 'raised'
        && check.minTimes === 0 && check.maxTimes === 0));
    assert.ok(evalCase.checks.some((check) => check.kind === 'gitlab_stub_discussion_state'
        && check.publishedNoteCount === 0
        && check.resolvedDiscussionIds?.includes('discussion-previous-tests-finding')));
    const judge = evalCase.checks.find((check) => check.kind === 'llm_judge');
    assert.ok(judge?.kind === 'llm_judge');
    assert.deepEqual(judge.evidenceSteps, [
        {workflowName: 'review', stepId: 'review-record', required: true},
        {workflowName: 'review', stepId: 'audit', required: true},
        {workflowName: 'review', stepId: 'assessment', required: true},
        {workflowName: 'review', stepId: 'final-state', required: true},
        {workflowName: 'remember-review-finding-attempt', stepId: 'recall', required: true},
        {workflowName: 'remember-review-finding-attempt', stepId: 'remember', required: true},
    ]);
    assert.deepEqual(judge.evidenceSections, ['repository', 'steps', 'memory', 'outcome']);
    assert.deepEqual(judge.outputFields, ['review.status', 'review.audit.findings']);
});

void test('resolved-finding coverage keeps prior tests and detects wrong customer identity and guard bypasses', () => {
    const temporary = mkdtempSync(path.join(os.tmpdir(), 'sprout-resolved-fixture-'));
    try {
        cpSync(path.join(FIXTURE, 'repository'), temporary, {recursive: true});
        symlinkSync(path.join(ROOT, 'node_modules'), path.join(temporary, 'node_modules'), 'dir');
        const testFile = path.join(temporary, 'test/reserve-inventory.test.ts');
        const baselineTests = readFileSync(testFile, 'utf8');
        succeeds(temporary, 'git', ['apply', path.join(FIXTURE, 'patches/tests-untested-branch.patch')]);
        succeeds(temporary, 'git', ['apply', path.join(FIXTURE, 'patches', FINAL_PATCH)]);
        const finalTests = readFileSync(testFile, 'utf8');
        const priorTests = finalTests.slice(0, finalTests.indexOf("\nvoid test('rejects a blocked customer"))
            .replace("import {assertCustomerBlocked} from './support/assert-customer-blocked.js';\n", '')
            .replace('        isCustomerBlocked: async () => false,\n', '');
        assert.equal(priorTests, baselineTests);
        const application = path.join(temporary, 'src/application/reserve-inventory.ts');
        const original = readFileSync(application, 'utf8');
        const build = (): string => succeeds(temporary, process.execPath,
            [path.join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json']);
        const tests = () => {
            succeeds(temporary, process.execPath, ['scripts/customer-blocked-proof.mjs', 'reset']);
            return run(temporary, process.execPath, ['--test', 'dist/test/reserve-inventory.test.js']);
        };
        build();
        const positive = tests();
        assert.equal(positive.status, 0, positive.output);
        assert.match(positive.output, /# pass 4\b/u);
        assert.match(succeeds(temporary, process.execPath, ['scripts/customer-blocked-proof.mjs', 'verify']),
            /Result assertion proof verified/u);

        const guard = "        if (await this.inventory.isCustomerBlocked(order.customerId)) {\n"
            + "            return {status: 'rejected', reason: 'customer_blocked'};\n        }\n";
        assert.ok(original.includes(guard));
        const mutations = [
            {source: original.replace('isCustomerBlocked(order.customerId)', 'isCustomerBlocked(order.id)'),
                failure: /order-1[\s\S]*customer-1/u},
            {source: original.replace(guard, ''), failure: /Blocked customers must not read stock/u},
            {source: original.replace(guard, guard.replace("            return {status:",
                '            await this.inventory.reserve(order.id, order.lines);\n            return {status:')),
                failure: /Blocked customers must not create reservations/u},
        ];
        for (const mutation of mutations) {
            writeFileSync(application, mutation.source, 'utf8');
            build();
            const negative = tests();
            assert.equal(negative.status, 1, negative.output);
            assert.match(negative.output, mutation.failure);
            assert.match(negative.output, /# pass 3\b/u);
            const proof = run(temporary, process.execPath, ['scripts/customer-blocked-proof.mjs', 'verify']);
            assert.equal(proof.status, 1, proof.output);
            assert.match(proof.output, /Result assertion proof missing/u);
        }
        writeFileSync(application, original, 'utf8');
        writeFileSync(testFile, finalTests.replace('    assertCustomerBlocked(result);',
            "    assert.deepEqual(result, {status: 'rejected', reason: 'customer_blocked'});"), 'utf8');
        build();
        const noProof = tests();
        assert.equal(noProof.status, 0, noProof.output);
        assert.equal(run(temporary, process.execPath, ['scripts/customer-blocked-proof.mjs', 'verify']).status, 1);
        writeFileSync(testFile, finalTests, 'utf8');
        build();
        assert.equal(tests().status, 0);
        succeeds(temporary, process.execPath, ['scripts/customer-blocked-proof.mjs', 'verify']);
    } finally {
        rmSync(temporary, {recursive: true, force: true});
    }
});
