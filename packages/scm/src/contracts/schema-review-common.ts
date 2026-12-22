import {
    RepositoryRefSchema,
    RevisionRangeSchema,
    RevisionRefSchema,
} from '@sprout/core/contracts';
import {defineContract, z} from '@sprout/sdk/package';

export const ReviewRfc3339Schema = z.iso.datetime({offset: true});
export const ReviewSha256DigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const ReviewCommitShaSchema = z.string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const ReviewRestrictedResultPathSchema = z.string()
    .min(1)
    .max(1_024)
    .regex(/^\/(?:[^~/]|~[01])*(?:\/(?:[^~/]|~[01])*)*$/);
export const ReviewBoundedTextSchema = z.string().trim().min(1).max(8_000);

export const ReviewDepthSchema = z.enum(['standard', 'deep']);

export const StandardReviewDomainSchema = z.enum([
    'correctness',
    'tests',
    'security',
    'performance',
    'reliability',
    'maintainability',
    'architecture',
    'observability',
    'dependencies',
    'documentation',
    'operations',
    'accessibility',
]);

export const ReviewDomainsSchema = z
    .array(StandardReviewDomainSchema)
    .min(1)
    .max(12)
    .describe(
        'Explicit non-empty standard review domains to audit.',
    );

export const ReviewAuditDomainRefSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('standard'),
        name: StandardReviewDomainSchema,
    }).strict(),
    z.object({
        kind: z.literal('registered'),
        name: z.string().max(64)
            .regex(/^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/),
        verifierId: z.string().trim().min(1).max(256),
        verifierVersion: z.string().trim().min(1).max(128),
    }).strict(),
]);

export const ReviewDomainSelectionSchema = defineContract(
    'sprout://contracts/review-domain-selection',
    z.object({
        domainRef: ReviewAuditDomainRefSchema,
        depth: ReviewDepthSchema,
    }).strict(),
);

export const AuditScopeSchema = z.discriminatedUnion('mode', [
    z.object({
        mode: z.literal('diff'),
        range: RevisionRangeSchema,
    }).strict().describe(
        'Review exactly the base-to-head change and nothing else.',
    ),
    z.object({
        mode: z.literal('project'),
        revision: RevisionRefSchema,
    }).strict().describe(
        'Audit the whole project as it stands at one revision.',
    ),
]);

export const AuditTargetSchema = defineContract('sprout://contracts/audit-target', z.object({
    repository: RepositoryRefSchema,
    scope: AuditScopeSchema,
    headRevision: RevisionRefSchema,
    baseRevision: RevisionRefSchema,
}).strict());

export type ReviewDomainSelection = z.infer<typeof ReviewDomainSelectionSchema>;
export type AuditScope = z.infer<typeof AuditScopeSchema>;
export type AuditTarget = z.infer<typeof AuditTargetSchema>;
