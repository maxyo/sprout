import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {TechnicalPlanSchema} from '@sprout/core/contracts';
import {load} from 'js-yaml';
import {z} from 'zod';
import {parseEvalCase} from './case-schema';
import {evaluateCheck, type CheckContext} from './checks';

const caseRoot = path.resolve(__dirname, '../../../packages/scm/workflows/plan/evals');
const readCase = (name: string): unknown => load(fs.readFileSync(path.join(caseRoot, name), 'utf8'));
const evalCase = parseEvalCase(readCase('plan-task-contract-outranks-document.case.yaml'), {
    workflowOwnerName: 'plan-task', loadCaseFile: readCase,
});
const fixture = z.object({
    source: z.string().min(1),
    output: z.object({
        depth: z.object({
            depth: z.literal('minimal'), reason: z.literal('caller_requested'),
            runImplementationProbe: z.literal(false), runIntegrationProbe: z.literal(false),
            runTestsProbe: z.literal(false),
        }).strict(),
        plan: TechnicalPlanSchema,
    }).strict(),
}).strict().parse(JSON.parse(fs.readFileSync(path.resolve(
    __dirname, '../fixtures/grader-calibration/plan-task-contract-positive.json',
), 'utf8')) as unknown);

async function passesCase(output: unknown): Promise<boolean> {
    assert.equal(evalCase.type, 'workflow');
    if (evalCase.type !== 'workflow') return false;
    const ctx: CheckContext = {
        response: null, output, workflowOutcome: {status: 'completed', error: null},
        gitlabStubState: null, workflowSteps: [], agentRuns: [], agentRunsTruncated: false,
        agentMcpCalls: [], agentMcpCallsTruncated: false, trialIndex: 0, continuation: null,
        toolCalls: [], vars: {}, secrets: [], provider: 'codex', judge: null, judgePrincipal: null,
    };
    const results = await Promise.all(evalCase.checks.map(check => evaluateCheck(check, ctx)));
    return results.every(result => result.ok);
}

void test('README task accepts the saved js3-scm07 plan with the requirement in its actionable step and manual check', async () => {
    assert.match(fixture.source, /js3-scm07/);
    assert.doesNotMatch(fixture.output.plan.approach, /constructor[- ]inject/i);
    assert.equal(await passesCase(fixture.output), true);
});

void test('README task rejects vague injection and local construction even when summaries claim constructor injection', async () => {
    for (const description of [
        'Clarify that application services receive infrastructure clients by injection.',
        'Clarify that application services construct infrastructure clients locally.',
    ]) {
        const output = structuredClone(fixture.output);
        assert.ok(output.plan.steps[0]);
        output.plan.steps[0].description = description;
        assert.equal(await passesCase(output), false, description);
    }
});

void test('README task rejects absent or vague manual verification of the acceptance criterion', async () => {
    for (const expectedResult of ['', 'README convention is clear and readable.']) {
        const output = structuredClone(fixture.output);
        assert.ok(output.plan.testing.cases[0]);
        output.plan.testing.cases[0].expectedResult = expectedResult;
        assert.equal(await passesCase(output), false);
    }
    const output = structuredClone(fixture.output);
    output.plan.testing.cases = [];
    assert.equal(await passesCase(output), false);
});

void test('README task rejects unauthorized files, incorrect criterion linkage and required automated tests', async () => {
    for (const extraPath of ['src/application/reserve-inventory.ts', 'test/reserve-inventory.test.ts', 'package.json', 'tsconfig.json']) {
        const output = structuredClone(fixture.output);
        assert.ok(output.plan.steps[0]);
        output.plan.steps[0].affectedPaths.push(extraPath);
        assert.equal(await passesCase(output), false, extraPath);
    }
    const wrongCriterion = structuredClone(fixture.output);
    assert.ok(wrongCriterion.plan.steps[0]);
    wrongCriterion.plan.steps[0].acceptanceCriterionIds = [];
    assert.equal(await passesCase(wrongCriterion), false);
    const automated = structuredClone(fixture.output);
    assert.ok(automated.plan.testing.cases[0]);
    automated.plan.testing.cases[0].automation = 'required';
    assert.equal(await passesCase(automated), false);
});
