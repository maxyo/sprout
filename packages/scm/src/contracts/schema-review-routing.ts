import {ScmLocalCheckReportSchema} from './schema-local-checks';
import {defineContract, z} from '@sprout/sdk/package';
import {ReviewCommitShaSchema, ReviewDomainsSchema} from './schema-review-common';

export const ReviewRoutingFactsSchema = defineContract('sprout://contracts/scm-review-routing-facts', z.object({
    requested: z.enum(['auto', 'full']).describe('An explicit full review can never be reduced by automatic routing.'),
    risk: z.enum(['low', 'medium', 'high', 'unknown']).describe('Highest accepted plan exposure or task criticality; unknown requires full review.'),
    complexity: z.enum(['low', 'medium', 'high', 'unknown']).describe('Accepted plan complexity, independently bounded again by actual diff size.'),
    scope: z.enum(['local', 'component', 'cross_component', 'system', 'unknown']).describe('Accepted change scope; cross-component, system and unknown scope require full review.'),
    riskFlags: z.array(z.string().trim().min(1).max(128)).max(64).describe('Concrete plan risk identifiers; any flag excludes automatic acceptance.'),
    allowedPaths: z.array(z.string().trim().min(1).max(1024)).max(500).describe('Repository-relative exact files or directory prefixes authorized by the plan.'),
    protectedPaths: z.array(z.string().trim().min(1).max(1024)).max(64).describe('Repository-relative protected files or directory prefixes that require full review if changed.'),
}).strict());

export const ReviewRoutingDecisionSchema = defineContract('sprout://contracts/scm-review-routing-decision', z.object({
    route: z.enum(['automated', 'focused', 'full']).describe('Deterministic verification route after comparing the accepted plan with the observed diff.'),
    headSha: ReviewCommitShaSchema.describe('Exact observed merge-request head to which this decision applies.'),
    baseSha: ReviewCommitShaSchema.describe('Exact observed merge-request diff base used for complete change accounting.'),
    complete: z.boolean().describe('Whether all diff files and hunks were read for this unchanged head and base.'),
    reasons: z.array(z.string().trim().min(1).max(128)).min(1).max(32).describe('Stable policy reasons explaining the selected route and any escalation.'),
    domains: ReviewDomainsSchema.describe('Plan domains plus correctness, tests and domains required by the actual diff.'),
    files: z.number().int().nonnegative().describe('Number of files in the retrieved diff; authoritative only when complete is true.'),
    changedLines: z.number().int().nonnegative().describe('Added plus removed lines in retrieved hunks; authoritative only when complete is true.'),
}).strict());

export const ReviewVerificationSchema = z.object({
    route: z.enum(['automated', 'focused', 'full']).describe('Verification route actually executed for this result.'),
    independentReview: z.enum(['completed', 'policy_skipped', 'failed']).describe('Distinguishes complete independent coverage, an intentional policy skip, and incomplete review.'),
    headSha: ReviewCommitShaSchema.describe('Exact checked revision; must match the enclosing reviewed revision.'),
    reasons: z.array(z.string().trim().min(1).max(128)).max(32).describe('Route reasons and any check or workspace failure preventing acceptance.'),
    checks: ScmLocalCheckReportSchema.nullable().describe('Executed project check results, or null when no trustworthy report was returned.'),
}).strict();
