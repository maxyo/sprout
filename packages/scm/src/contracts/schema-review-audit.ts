import {
    EvidenceSchema,
    HashValueSchema,
    RevisionRefSchema,
    TaskKeySchema,
    UuidSchema as CoreUuidSchema,
} from '@sprout/core/contracts';
import {defineContract, z} from '@sprout/sdk/package';
import {
    AuditTargetSchema,
    ReviewAuditDomainRefSchema,
    ReviewBoundedTextSchema,
    AuditScopeSchema,
    ReviewDepthSchema,
    ReviewDomainSelectionSchema,
    ReviewRfc3339Schema,
    ReviewSha256DigestSchema,
    StandardReviewDomainSchema,
} from './schema-review-common';
import {ReviewAuthoritySchema} from './schema-review-authority';
import {AuditPlanSchema} from './schema-review-authority';
import {ReviewVerificationSchema} from './schema-review-routing';

const AUDIT_REPOSITORY_PATH_PATTERN =
    /^(?:[^/\\]*[^./\\][^/\\]*|\.{3,})(?:\/(?:[^/\\]*[^./\\][^/\\]*|\.{3,}))*$/u;

const AuditLocationPathSchema = z.string()
    .trim()
    .min(1)
    .max(1_024)
    .regex(
        AUDIT_REPOSITORY_PATH_PATTERN,
        'must be a repository-relative POSIX path without empty or dot segments',
    );
const AuditLocationLineSchema = z.number().int().positive();
const AuditEvidenceSummarySchema = z.string().trim().min(1).max(2_000);

export const AuditOrientationSchema = defineContract(
    'sprout://contracts/audit-orientation',
    z.object({
        summary: z.string().trim().min(1).max(8_000).describe(
            'What the project and reviewed change are, and the apparent blast radius.',
        ),
        observations: z.array(z.string().trim().min(1).max(2_000)).max(48).describe(
            'Repository conventions and affected boundaries shared by every selected domain.',
        ),
        domainObservations: z.array(z.object({
            domain: StandardReviewDomainSchema,
            observations: z.array(z.string().trim().min(1).max(2_000)).min(1).max(24),
        }).strict()).min(1).max(12).superRefine((contexts, context) => {
            const domains = contexts.map(({domain}) => domain);
            if (new Set(domains).size !== domains.length) {
                context.addIssue({
                    code: 'custom',
                    message: 'domain observations must contain unique domains',
                });
            }
        }).describe(
            'Domain-tagged entry points and risks passed only to the matching auditor.',
        ),
        domainSelection: z.array(z.object({
            domain: StandardReviewDomainSchema.describe(
                'One standard review domain justified by the exact review scope.',
            ),
            depth: ReviewDepthSchema.describe(
                'Standard for a local concern, deep for cross-boundary or high-risk analysis.',
            ),
            rationale: z.string().trim().min(1).max(2_000).describe(
                'Why this domain and depth are relevant to the reviewed change.',
            ),
        }).strict()).min(1).max(12).superRefine((selection, context) => {
            const domains = selection.map(({domain}) => domain);
            if (new Set(domains).size !== domains.length) {
                context.addIssue({
                    code: 'custom',
                    message: 'domain selection must contain unique domains',
                });
            }
        }).describe(
            'Recommended domain set. Manual plans are copied exactly; auto plans '
            + 'contain only domains materially relevant to the inspected scope.',
        ),
    }).strict().superRefine((orientation, context) => {
        const selected = new Set(orientation.domainSelection.map(({domain}) => domain));
        const observed = new Set(orientation.domainObservations.map(({domain}) => domain));
        if (
            selected.size !== observed.size
            || [...selected].some((domain) => !observed.has(domain))
        ) {
            context.addIssue({
                code: 'custom',
                path: ['domainObservations'],
                message: 'domain observations must exactly cover domain selection',
            });
        }
    }),
);

const AuditDraftEvidenceSchema = z.object({
    statement: AuditEvidenceSummarySchema,
    path: AuditLocationPathSchema.nullable(),
    line: AuditLocationLineSchema.nullable(),
}).strict();

export const AuditAgentInputSchema = defineContract('sprout://contracts/audit-agent-input', z.object({
    scope: AuditScopeSchema,
    plan: AuditPlanSchema,
    orientation: z.object({
        summary: AuditOrientationSchema.shape.summary,
        observations: z.array(z.string()).max(96),
        domainObservations: z.array(AuditOrientationSchema.shape.domainObservations.element).max(12),
        domainSelection: z.array(AuditOrientationSchema.shape.domainSelection.element).max(12),
    }).strict(),
}).strict());

const AuditTestCaseProofDraftSchema = z.object({
    caseId: CoreUuidSchema,
    evidence: z.array(z.object({
        statement: AuditEvidenceSummarySchema,
        path: AuditLocationPathSchema,
        line: AuditLocationLineSchema,
    }).strict()).min(1).max(32),
}).strict();

const AuditDraftFindingBaseSchema = z.object({
    confidence: z.enum(['low', 'medium', 'high', 'very_high']).describe(
        'Confidence in the complete causal claim, including exact-version external '
        + 'behavior. Unverified decisive premises require low or medium confidence; '
        + 'severity alone never increases confidence.',
    ),
    title: z.string().trim().min(1).max(300),
    description: ReviewBoundedTextSchema.describe(
        'Explain the trigger, necessary behavioral premises, supporting evidence '
        + 'and impact. Explicitly identify missing external-contract verification.',
    ),
}).strict();

const AuditDraftFindingEvidenceSchema = z.array(AuditDraftEvidenceSchema).max(32);

const AuditDraftFindingSchema = AuditDraftFindingBaseSchema.extend({
    severity: z.enum(['low', 'medium', 'high', 'critical']),
    requiresAction: z.boolean(),
    disposition: z.enum(['confirmed', 'uncertain', 'refuted']),
    evidence: AuditDraftFindingEvidenceSchema,
    path: AuditLocationPathSchema.nullable().describe(
        'Primary current-head repository location, or null when no single location applies.',
    ),
    line: AuditLocationLineSchema.nullable().describe(
        'One-based line paired with path, or null when path is null.',
    ),
}).superRefine((finding, context) => {
    if ((finding.path === null) !== (finding.line === null)) {
        context.addIssue({
            code: 'custom',
            path: ['line'],
            message: 'path and line must either both be present or both be null',
        });
    }
    if (finding.disposition === 'confirmed' && finding.evidence.length === 0) {
        context.addIssue({
            code: 'custom',
            path: ['evidence'],
            message: 'confirmed findings require evidence',
        });
    }
    if (
        finding.disposition === 'confirmed'
        && ['high', 'critical'].includes(finding.severity)
        && !finding.requiresAction
    ) {
        context.addIssue({
            code: 'custom',
            path: ['requiresAction'],
            message: 'confirmed high-severity findings require action',
        });
    }
});

export const AuditDomainDraftSchema = defineContract(
    'sprout://contracts/audit-domain-draft',
    z.object({
        coverageComplete: z.boolean(),
        summary: ReviewBoundedTextSchema,
        implementedTestCaseProofs: z.array(AuditTestCaseProofDraftSchema).max(256),
        findings: z.array(AuditDraftFindingSchema).max(12),
    }).strict(),
);

export const FocusedAuditDraftSchema = defineContract('sprout://contracts/scm-focused-audit-draft', z.object({
    correctness: AuditDomainDraftSchema,
    tests: AuditDomainDraftSchema,
}).strict());

const AuditFindingBaseSchema = z.object({
    id: CoreUuidSchema,
    identity: ReviewSha256DigestSchema,
    domainRef: ReviewAuditDomainRefSchema,
    confidence: z.enum(['low', 'medium', 'high', 'very_high']),
    title: z.string().trim().min(1).max(300),
    description: ReviewBoundedTextSchema,
}).strict();

const AuditFindingEvidenceIdsSchema = z.array(CoreUuidSchema).max(64);

export const AuditFindingSchema = AuditFindingBaseSchema.extend({
    severity: z.enum(['low', 'medium', 'high', 'critical']),
    requiresAction: z.boolean(),
    disposition: z.enum(['confirmed', 'uncertain', 'refuted']),
    evidenceIds: AuditFindingEvidenceIdsSchema,
    path: AuditLocationPathSchema.nullable(),
    line: AuditLocationLineSchema.nullable(),
}).strict().superRefine((finding, context) => {
    if ((finding.path === null) !== (finding.line === null)) {
        context.addIssue({
            code: 'custom',
            path: ['line'],
            message: 'path and line must either both be present or both be null',
        });
    }
    if (finding.disposition === 'confirmed' && finding.evidenceIds.length === 0) {
        context.addIssue({
            code: 'custom',
            path: ['evidenceIds'],
            message: 'confirmed findings require evidence',
        });
    }
    if (
        finding.disposition === 'confirmed'
        && ['high', 'critical'].includes(finding.severity)
        && !finding.requiresAction
    ) {
        context.addIssue({
            code: 'custom',
            path: ['requiresAction'],
            message: 'confirmed high-severity findings require action',
        });
    }
});

export const AuditDomainExecutionResultSchema = z.object({
    domain: ReviewDomainSelectionSchema,
    coverageComplete: z.boolean(),
    summary: ReviewBoundedTextSchema,
    findings: z.array(AuditFindingSchema).max(12),
    evidences: z.array(EvidenceSchema).max(128),
    implementedTestCaseProofs: z.array(z.object({
        caseId: CoreUuidSchema,
        evidenceIds: z.array(CoreUuidSchema).min(1).max(32),
    }).strict()).max(256),
}).strict();

export const AuditResultSchema = defineContract('sprout://contracts/audit-result', z.object({
    status: z.enum(['passed', 'failed', 'partial', 'policy_skipped']),
    reasonCode: z.enum([
        'all_domains_passed',
        'actionable_findings',
        'verification_uncertain',
        'coverage_incomplete',
        'automated_policy',
    ]),
    subject: AuditTargetSchema,
    selectedDomains: z.array(ReviewDomainSelectionSchema).max(12),
    coverageComplete: z.boolean(),
    domainReports: z.array(AuditDomainExecutionResultSchema).max(12),
    findings: z.array(AuditFindingSchema).max(144),
    evidences: z.array(EvidenceSchema).max(512),
}).strict().superRefine((audit, context) => {
    if (audit.status === 'policy_skipped') {
        if (audit.reasonCode !== 'automated_policy' || audit.selectedDomains.length !== 0
            || audit.domainReports.length !== 0 || audit.findings.length !== 0 || audit.evidences.length !== 0) {
            context.addIssue({code: 'custom', message: 'Policy skips must not contain fabricated domain reviews or evidence.'});
        }
    } else if (audit.reasonCode === 'automated_policy' || audit.selectedDomains.length === 0 || audit.domainReports.length === 0) {
        context.addIssue({code: 'custom', message: 'An independent audit requires selected domains and reports.'});
    }
}));

export const AuditDomainReportSetSchema = defineContract(
    'sprout://contracts/audit-domain-report-set',
    z.object({reports: z.array(AuditDomainExecutionResultSchema).min(1).max(12)}).strict(),
);

export const AuditTestPlanCoverageSchema = defineContract(
    'sprout://contracts/audit-test-plan-coverage',
    z.object({
        applicability: z.enum(['planned', 'not_applicable']),
        requiredCaseIds: z.array(CoreUuidSchema).max(256),
        implementedCaseIds: z.array(CoreUuidSchema).max(256),
        missingImplementationCaseIds: z.array(CoreUuidSchema).max(256),
        caseProofs: z.array(z.object({
            caseId: CoreUuidSchema,
            evidenceIds: z.array(CoreUuidSchema).min(1).max(128),
        }).strict()).max(256),
    }).strict(),
);

export const ReviewResultSchema = defineContract('sprout://contracts/review-result', z.object({
    status: z.enum(['approved', 'changes_requested', 'blocked']),
    reasonCode: z.enum([
        'approved',
        'actionable_findings',
        'audit_incomplete',
        'verification_uncertain',
        'required_test_implementation_missing',
        'automated_checks_passed',
        'project_checks_failed',
        'head_changed',
    ]),
    nextAction: z.enum(['continue', 'repair', 'rerun_audit', 'retry_review']),
    subject: z.object({
        taskKey: TaskKeySchema,
        taskSnapshotHash: HashValueSchema,
        scope: AuditScopeSchema,
        selectedDomains: z.array(ReviewDomainSelectionSchema).max(12),
        domainSelectionHash: HashValueSchema,
    }).strict(),
    target: AuditTargetSchema,
    reviewedRevision: RevisionRefSchema,
    authority: ReviewAuthoritySchema,
    audit: AuditResultSchema,
    testPlanCoverage: AuditTestPlanCoverageSchema,
    reviewedAt: ReviewRfc3339Schema,
    verification: ReviewVerificationSchema.optional(),
}).strict().superRefine((review, context) => {
    if (review.audit.status === 'policy_skipped' && (
        review.verification?.route !== 'automated'
        || review.verification.independentReview !== 'policy_skipped'
        || review.testPlanCoverage.requiredCaseIds.length !== 0
        || review.subject.selectedDomains.length !== 0
    )) {
        context.addIssue({code: 'custom', message: 'Automated review must explicitly record the policy skip and cannot attest semantic test-case proof.'});
    }
    if (review.verification !== undefined && review.reviewedRevision.kind === 'git'
        && review.verification.headSha !== review.reviewedRevision.commitSha) {
        context.addIssue({code: 'custom', message: 'Verification must refer to the exact reviewed SHA.'});
    }
}));

export const AuditOutputSchema = defineContract('sprout://contracts/audit-output', z.object({
    review: ReviewResultSchema,
}).strict());

export type AuditOutput = z.infer<typeof AuditOutputSchema>;
export type ReviewResult = z.infer<typeof ReviewResultSchema>;
