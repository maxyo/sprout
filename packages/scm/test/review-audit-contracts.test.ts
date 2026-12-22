import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    AuditDomainDraftSchema,
    AuditOrientationSchema,
} from '../src/contracts/schema-review-audit';

void test('audit finding requires explicit nullable primary location', () => {
    const finding = {
        confidence: 'high',
        title: 'Documented behavior is stale',
        description: 'The current implementation no longer matches the documented contract.',
        severity: 'medium',
        requiresAction: true,
        disposition: 'confirmed',
        evidence: [{statement: 'The mismatch is visible here.', path: 'docs/api.md', line: 7}],
    };

    const missing = AuditDomainDraftSchema.safeParse({
        coverageComplete: true,
        summary: 'Documentation checked.',
        implementedTestCaseProofs: [],
        findings: [finding],
    });
    assert.equal(missing.success, false);
    if (!missing.success) {
        assert.deepEqual(
            missing.error.issues.filter(({code}) => code === 'invalid_type').map(({path}) => path),
            [['findings', 0, 'path'], ['findings', 0, 'line']],
        );
    }

    assert.equal(AuditDomainDraftSchema.safeParse({
        coverageComplete: true,
        summary: 'Documentation checked.',
        implementedTestCaseProofs: [],
        findings: [{...finding, path: null, line: null}],
    }).success, true);
});

void test('audit orientation requires one tagged context per selected domain', () => {
    const base = {
        summary: 'A service change.',
        observations: ['TypeScript strict mode is enabled.'],
        domainSelection: [{
            domain: 'security',
            depth: 'deep',
            rationale: 'Authentication changed.',
        }],
    };
    assert.equal(AuditOrientationSchema.safeParse({
        ...base,
        domainObservations: [{
            domain: 'security',
            observations: ['Inspect the authentication boundary.'],
        }],
    }).success, true);
    assert.equal(AuditOrientationSchema.safeParse({
        ...base,
        domainObservations: [{
            domain: 'performance',
            observations: ['Inspect the request hot path.'],
        }],
    }).success, false);
});
