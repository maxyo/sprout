import {defineContract, z} from '@sprout/sdk/package';
import {StoragePostTerminalRetentionMsSchema, StorageReferenceSchema} from '@sprout/sdk';
import {
    RepositoryCheckoutSpecSchema,
    ScmWorkspacePlanSchema,
} from './schema-primitives';
import {
    AuditDomainDepthsSchema,
    AuditPlanRequestSchema,
    AuditPlanSchema,
} from './schema-review-authority';
import {
    AuditScopeSchema,
    ReviewDomainsSchema,
} from './schema-review-common';

const AuditChangeContextSchema = z.object({
    title: z.string().trim().min(1).max(1_000).describe(
        'Current merge-request title supplied as untrusted selection context.',
    ),
    description: z.string().max(100_000).describe(
        'Current merge-request description supplied as untrusted selection context.',
    ),
    sourceBranch: z.string().trim().min(1).max(512).describe(
        'Current merge-request source branch.',
    ),
    targetBranch: z.string().trim().min(1).max(512).describe(
        'Current merge-request target branch.',
    ),
}).strict();

export const ScmWorkspacePreparationInputSchema = defineContract(
    'sprout://contracts/scm-workspace-preparation-input',
    z.object({
        workspacePlan: ScmWorkspacePlanSchema,
        source: RepositoryCheckoutSpecSchema,
        readOnly: z.boolean(),
        installDependencies: z.boolean(),
        postTerminalRetentionMs: StoragePostTerminalRetentionMsSchema.default(0),
        meta: z.object({}).catchall(z.json()),
    }).strict(),
);

export const AuditInputSchema = defineContract('sprout://contracts/audit-input', z.object({
    scope: AuditScopeSchema,
    plan: AuditPlanSchema,
}).strict());

export const AuditRequestSchema = defineContract('sprout://contracts/audit-request', z.object({
    scope: AuditScopeSchema.describe('Exact repository revision or diff range to audit.'),
    storage: StorageReferenceSchema.describe(
        'Exact read-only checkout storage used by every audit agent.',
    ),
    plan: AuditPlanRequestSchema.default({domains: 'auto', domainDepths: {}}).describe(
        'Caller-selected audit plan. Omission selects automatic domain discovery.',
    ),
    change: AuditChangeContextSchema.nullable().default(null).describe(
        'Merge-request context for automatic domain selection, or null for a '
        + 'project audit without a provider change.',
    ),
}).strict());

export const AuditResolvedSelectionSchema = defineContract(
    'sprout://contracts/audit-resolved-selection',
    z.object({
        domains: ReviewDomainsSchema.describe(
            'Concrete non-empty domains selected for this audit.',
        ),
        domainDepths: AuditDomainDepthsSchema.describe(
            'Explicit depth overrides for the selected domains.',
        ),
    }).strict(),
);
