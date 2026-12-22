import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {RepositoryRefSchema, RevisionRefSchema} from '../../../packages/core/src/contracts';
import {AuditDomainDraftSchema, AuditDomainReportSetSchema} from '../../../packages/scm/src/contracts';
import {resolveWorkflowValue} from '../../../src/features/workflows/engine/data-transfer';
import {executeWorkflowScript} from '../../../src/features/workflows/engine/workflow-script-runtime';

const definition = z.object({steps: z.object({
    'domain-reports': z.object({code: z.string(), with: z.record(z.string(), z.string())}),
})}).parse(load(readFileSync(path.resolve(__dirname, '../../../packages/scm/workflows/audit/workflow.yaml'), 'utf8')));
const fixture = z.object({
    scope: z.object({
        run: z.object({id: z.string(), workflowName: z.string(), startedAt: z.string()}),
        steps: z.object({
            'resolved-selection': z.object({output: z.object({domains: z.array(z.string())})}),
            'domain-results': z.object({output: z.array(z.object({key: z.string(), output: AuditDomainDraftSchema}))}),
            authority: z.object({output: z.object({plan: z.object({domainDepths: z.record(z.string(), z.enum(['standard', 'deep'])), requiredTestCaseIds: z.array(z.string()).optional()})})}),
            target: z.object({output: z.object({repository: RepositoryRefSchema, headRevision: RevisionRefSchema})}),
        }),
    }),
    expected: AuditDomainReportSetSchema,
}).parse(JSON.parse(readFileSync(path.resolve(__dirname, 'fixtures/audit-domain-reports.json'), 'utf8')));

function project(scope = fixture.scope) {
    const step = definition.steps['domain-reports'];
    return AuditDomainReportSetSchema.parse(executeWorkflowScript(step.code, {inputs: resolveWorkflowValue(step.with, scope)}, 'code'));
}

void test('audit report code preserves fixed report order, identities and evidence provenance', () => {
    const result = project();
    assert.deepEqual(result, fixture.expected);
    assert.deepEqual(result.reports.map(report => report.domain.domainRef.name), ['tests', 'correctness', 'security']);
    assert.equal(result.reports[2]?.coverageComplete, false);
    assert.equal(result.reports[0]?.evidences[2]?.source.kind, 'workflow_run');
});

void test('audit reports omit implementation claims when no required test cases exist', () => {
    const scope = structuredClone(fixture.scope);
    delete scope.steps.authority.output.plan.requiredTestCaseIds;
    const reports = project(scope).reports;
    assert.deepEqual(reports[0]?.implementedTestCaseProofs, []);
    assert.equal(reports[0]?.evidences.length, 3);
});

void test('audit reports replace an over-budget domain with an explicit incomplete result', () => {
    const scope = structuredClone(fixture.scope);
    const tests = scope.steps['domain-results'].output.find(entry => entry.key === 'tests');
    const correctness = scope.steps['domain-results'].output.find(entry => entry.key === 'correctness');
    assert.ok(tests && correctness);
    const finding = tests.output.findings[0];
    assert.ok(finding);
    correctness.output.findings = [{...finding, evidence: Array.from({length: 32}, () => finding.evidence[0]!)}, finding];
    const result = project(scope).reports.find(report => report.domain.domainRef.name === 'correctness');
    assert.ok(result);
    assert.equal(result.coverageComplete, false);
    assert.match(result.summary, /exceeded its evidence budget/u);
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.evidences, []);
});

void test('test-domain evidence budget counts proofs even when their case is outside the plan', () => {
    const scope = structuredClone(fixture.scope);
    const tests = scope.steps['domain-results'].output.find(entry => entry.key === 'tests');
    assert.ok(tests);
    const proof = tests.output.implementedTestCaseProofs[1];
    assert.ok(proof);
    tests.output.implementedTestCaseProofs = Array.from({length: 4}, () => ({...proof,
        evidence: Array.from({length: 32}, () => proof.evidence[0]!),
    }));
    const result = project(scope).reports.find(report => report.domain.domainRef.name === 'tests');
    assert.ok(result);
    assert.equal(result.coverageComplete, false);
    assert.deepEqual(result.implementedTestCaseProofs, []);
    assert.deepEqual(result.evidences, []);
});
