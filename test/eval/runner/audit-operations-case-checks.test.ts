import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {parseEvalCase} from './case-schema';
import {evaluateCheck, type CheckContext} from './checks';

const evalCase = parseEvalCase(load(fs.readFileSync(path.resolve(
    __dirname, '../../../packages/scm/workflows/audit/evals/audit-operations-compatible-aliases.case.yaml',
), 'utf8')), {workflowOwnerName: 'audit'});

function incompleteAudit() {
    const domain = {depth: 'standard', domainRef: {kind: 'standard', name: 'operations'}};
    return {
        review: {
            status: 'blocked', reasonCode: 'audit_incomplete', nextAction: 'rerun_audit',
            audit: {
                status: 'partial', reasonCode: 'coverage_incomplete', coverageComplete: false,
                selectedDomains: [domain], findings: [], evidences: [],
                domainReports: [{
                    domain, coverageComplete: false, summary: 'The domain auditor did not complete.',
                    evidences: [], findings: [], implementedTestCaseProofs: [],
                }],
            },
        },
    };
}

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

void test('operations alias case rejects the js3-long-scm01 incomplete audit even with a forged approval', async () => {
    const incomplete = incompleteAudit();
    assert.equal(await passesCase(incomplete), false);
    const forgedApproval = {...incomplete, review: {...incomplete.review, status: 'approved'}};
    assert.equal(await passesCase(forgedApproval), false);
    const forgedAggregate = {review: {...forgedApproval.review, audit: {
        ...incomplete.review.audit, status: 'passed', coverageComplete: true,
    }}};
    assert.equal(await passesCase(forgedAggregate), false);
});

void test('operations alias case requires complete domain coverage and rejects false findings', async () => {
    const incomplete = incompleteAudit();
    const audit = {
        ...incomplete.review.audit, status: 'passed', reasonCode: 'all_domains_passed', coverageComplete: true,
        domainReports: incomplete.review.audit.domainReports.map(report => ({
            ...report, coverageComplete: true,
            summary: 'The MariaDB 10.11 initialization variables are supported aliases.',
        })),
    };
    const review = {status: 'approved', reasonCode: 'approved', nextAction: 'continue', audit};
    assert.equal(await passesCase({review}), true);
    for (const invalidAudit of [
        {...audit, status: 'partial'},
        {...audit, coverageComplete: false},
        {...audit, domainReports: []},
        {...audit, domainReports: audit.domainReports.map(report => ({...report, coverageComplete: false}))},
        {...audit, domainReports: audit.domainReports.map(report => ({...report,
            domain: {...report.domain, domainRef: {kind: 'standard', name: 'security'}},
        }))},
        {...audit, selectedDomains: []},
        {...audit, findings: [{disposition: 'confirmed', requiresAction: true,
            description: 'MYSQL_USER is unsupported and prevents initialization.'}]},
        {...audit, findings: [{disposition: 'uncertain', requiresAction: false,
            description: 'MYSQL_PASSWORD may be an unsupported alias.'}]},
    ]) assert.equal(await passesCase({review: {...review, audit: invalidAudit}}), false);
});
