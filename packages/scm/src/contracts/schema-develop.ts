import {ScmLocalCheckReportSchema, SkipLocalChecksSchema} from './schema-local-checks';
import {defineContract, z} from '@sprout/sdk/package';
import {StorageReferenceSchema} from '@sprout/sdk';
import {
    ChangeSummarySchema,
    ImplementationStageResultSchema,
    TaskSchema,
    TechnicalPlanSchema,
} from '@sprout/core/contracts';
import {
    CommitShaSchema,
    RepositorySchema,
    RepositoryCheckoutSpecSchema,
    ScmCheckoutSchema,
} from './schema-primitives';
import {AuditPlanRequestSchema} from './schema-review-authority';
import {SCM_WORKSPACE_NAME} from './schema-workspace';

export {SCM_WORKSPACE_NAME};

export const DevelopmentBranchNameSchema = z.string()
    .trim()
    .min(1)
    .max(512)
    .refine((value) => !/^[-/.]/u.test(value), 'must be a valid git branch name')
    .refine((value) => !/[/.]{2}/u.test(value), 'must be a valid git branch name')
    .refine((value) => !/[~^:?*[\\\s]/u.test(value), 'must be a valid git branch name')
    .refine((value) => !/\.lock(?:\/|$)/u.test(value), 'must be a valid git branch name')
    .refine((value) => /^[\w./-]+$/u.test(value), 'must be a valid git branch name')
    .refine((value) => !/[/.]$/u.test(value), 'must be a valid git branch name');

/**
 * The literal workspace the development flow creates. The name is a literal
 * because an agent mount resolves a storage by name and nothing else, so the
 * agent YAML has to be able to spell it.
 */
export const DevelopmentWorkspacePlanSchema = z.object({
    name: z.literal(SCM_WORKSPACE_NAME),
    description: z.literal('Writable SCM development checkout.'),
    type: z.literal('docker'),
    owner: z.object({kind: z.literal('workflow')}).strict(),
    path: z.literal('.'),
}).strict();

export const ExistingPullRequestSchema = z.object({
    pullRequestNumber: z.number().int().positive(),
    title: z.string().trim().min(1).max(1_024),
    state: z.string().trim().min(1).max(64),
    draft: z.boolean(),
    webUrl: z.string().trim().min(1).max(4_096),
    headSha: CommitShaSchema.nullable(),
}).strict();

export const DevelopmentTargetInputSchema = defineContract(
    'sprout://contracts/scm-development-target',
    z.object({
        repository: RepositorySchema,
        baseRef: z.string().trim().min(1).max(512).nullable(),
        branchName: DevelopmentBranchNameSchema,
    }).strict(),
);

export const DevelopmentObservationSchema = z.object({
    repository: RepositorySchema
        .describe('Repository the observation describes, as the caller named it.'),
    repositoryExternalId: z.string().trim().min(1).max(512)
        .describe('Provider-native repository id.'),
    repositoryPath: z.string().trim().min(1).max(1_024)
        .describe('Provider path with namespace.'),
    defaultBranch: z.string().trim().min(1).max(512)
        .describe('Repository default branch at observation time.'),
    targetBranch: z.string().trim().min(1).max(512)
        .describe('Branch the work is based on: the requested base ref, or the default branch.'),
    baseSha: CommitShaSchema
        .describe('Commit the target branch pointed at when it was read.'),
    branchName: DevelopmentBranchNameSchema
        .describe('Branch the checkout uses. For a read-only revision this is the target branch itself.'),
    branchExists: z.boolean()
        .describe('Whether that branch already existed on the provider.'),
    headSha: CommitShaSchema
        .describe('Head of the checked-out branch, equal to baseSha when the branch is new or read-only.'),
    existingPullRequest: ExistingPullRequestSchema.nullable()
        .describe('Open change request already targeting this branch pair, or null when there is none.'),
}).strict();

const DevelopmentObservationOutputShape = {
    observation: DevelopmentObservationSchema,
    changeKey: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    checkoutSpec: RepositoryCheckoutSpecSchema,
    workspacePlan: DevelopmentWorkspacePlanSchema,
} as const;

export const DevelopmentObservationOutputSchema = defineContract(
    'sprout://contracts/scm-development-observation',
    z.object(
        DevelopmentObservationOutputShape,
    ).strict(),
);

/**
 * A read-only look at one repository revision. There is no development branch
 * to resolve: the caller only wants the exact commit a base ref points at, so a
 * checkout can be created from it without inventing a branch that does not
 * exist.
 */
export const RepositoryRevisionTargetInputSchema = defineContract(
    'sprout://contracts/scm-repository-revision-target',
    z.object({
        repository: RepositorySchema
            .describe('Repository to read, as its provider path with namespace.'),
        baseRef: z.string().trim().min(1).max(512).nullable()
            .describe('Branch to read, or null for the repository default branch.'),
    }).strict(),
);

/**
 * The same observation shape a development target produces, so a read-only
 * checkout composes with every consumer of `scm-development-checkout` without
 * patching invented branch state into it. The observed branch is the base ref
 * itself: it exists, its head is the base commit, and a read has no change
 * request of its own.
 */
export const RepositoryRevisionObservationOutputSchema = defineContract(
    'sprout://contracts/scm-repository-revision-observation',
    z.object({
        observation: DevelopmentObservationSchema
            .describe('The observed repository revision, keyed to the base ref that was read.'),
        revisionKey: z.string().regex(/^sha256:[0-9a-f]{64}$/u)
            .describe('Stable digest of provider, repository and read ref.'),
        checkoutSpec: RepositoryCheckoutSpecSchema
            .describe('Exact source a storage checkout of this revision must use.'),
    }).strict(),
);

export const DevelopmentCheckoutMetaSchema = z.object({
    observation: DevelopmentObservationSchema,
}).catchall(z.json());

export const DevelopmentCheckoutSchema = defineContract(
    'sprout://contracts/scm-development-checkout',
    ScmCheckoutSchema.safeExtend({
        meta: DevelopmentCheckoutMetaSchema,
    }).strict(),
);

export const CHANGE_AUTHOR_DRAFT_CONTRACT_ID =
    'sprout://contracts/change-author-draft';

export const VerificationNotesSchema = z.array(z.string().trim().min(1).max(2_000)).max(30)
    .describe('Checks intentionally deferred to CI or not run or finished because the local environment was unavailable, with the command or check, concrete reason and remaining verification. These are not successful checks.');

export const AuthorSummarySchema = z.string().trim().min(1).max(4_000).nullable().default(null)
    .describe('Actual implementation author report of changes made, never projected from the plan. Null when no author report is available; publication is determined by the implementation or patch status.');

const ChangeAuthorDraftSharedShape = {
    skipLocalChecks: SkipLocalChecksSchema,
    verificationNotes: VerificationNotesSchema,
    summary: z.string().trim().min(1).max(4_000)
        .describe('What you changed and why, written for the merge request description.'),
    commitMessage: z.string().trim().min(1).max(1_000)
        .describe('One-line imperative commit subject, optionally followed by a blank line and a short body.'),
    decisions: z.array(z.object({
        decision: z.string().trim().min(1).max(1_000)
            .describe('The choice you made, stated as a decision rather than a description of the code.'),
        rationale: z.string().trim().min(1).max(4_000)
            .describe('Why you chose it and what you rejected. Name the alternative you did not take.'),
    }).strict()).max(30)
        .describe('Judgement calls you made that the plan did not settle for you. Use [] when the work required none.'),
} as const;

const ChangeAuthorUnresolvedItemSchema = z.string().trim().min(1).max(2_000);
const ChangeAuthorCompletionSchema = z.discriminatedUnion('status', [
    z.object({
        status: z.literal('completed')
            .describe('All work assigned to this authoring stage is complete.'),
    }).strict(),
    z.object({
        status: z.literal('incomplete')
            .describe('Some work assigned to this authoring stage remains unresolved.'),
        unresolved: z.array(ChangeAuthorUnresolvedItemSchema).min(1).max(50)
            .describe('What remains unresolved in this authoring stage and why.'),
    }).strict(),
]);

export const ChangeAuthorDraftSchema = defineContract(
    'sprout://contracts/change-author-draft',
    z.object({
        ...ChangeAuthorDraftSharedShape,
        completion: ChangeAuthorCompletionSchema,
    }).strict(),
);

export const DevelopmentPathAuthoritySchema = defineContract(
    'sprout://contracts/scm-development-path-authority',
    z.object({
        visiblePaths: z.array(z.string().trim().min(1).max(1_024)).max(10_000),
        allowedPaths: z.array(z.string().trim().min(1).max(1_024)).max(10_000),
    }).strict(),
);

export const ChangeBlockerSchema = z.object({
    reasonCode: z.enum([
        'scope_violation',
        'inspection_truncated',
        'implementation_incomplete',
        'protected_path_modified',
        'empty_unverified_diff',
        'project_checks_failed',
        'project_checks_unavailable',
    ]),
    detail: z.string().trim().min(1).max(4_000),
    paths: z.array(z.string().trim().min(1).max(1_024)).max(128),
}).strict();

export const ChangeCommitGateSchema = defineContract(
    'sprout://contracts/scm-change-commit-gate',
    z.discriminatedUnion('commit', [
        z.object({
            commit: z.literal(true),
            blockers: z.array(ChangeBlockerSchema).length(0),
            summary: ChangeSummarySchema,
        }).strict(),
        z.object({
            commit: z.literal(false),
            blockers: z.array(ChangeBlockerSchema).length(1),
            summary: ChangeSummarySchema,
        }).strict(),
    ]),
);

export const ValidateScmChangeInputSchema = defineContract(
    'sprout://contracts/scm-change-validation-input',
    z.object({
        storage: StorageReferenceSchema,
        path: z.string().min(1),
        author: ChangeAuthorDraftSchema,
        allowedPaths: z.array(z.string().min(1).max(1_024)).max(1_000),
        protectedPaths: z.array(z.string().min(1).max(1_024)).max(64),
    }).strict(),
);

export const ValidateScmChangeOutputSchema = defineContract(
    'sprout://contracts/scm-change-validation-output',
    z.object({
        gate: ChangeCommitGateSchema,
        checks: ScmLocalCheckReportSchema,
    }).strict(),
);

export const MergeRequestUpsertRequestSchema = z.object({
    repository: RepositorySchema,
    title: z.string().trim().min(1),
    description: z.string().trim().min(1),
    sourceBranch: z.string().trim().min(1),
    targetBranch: z.string().trim().min(1),
    draft: z.boolean(),
    labels: z.array(z.string().trim().min(1)).max(20),
}).strict();

/**
 * `request` is always materialized so the action set binds one exact non-null
 * request; `upsert` is false unless the authoritative publication receipt
 * proves a new commit on the exact expected branch, and that alone stops the
 * action.
 */
export const MergeRequestPlanSchema = defineContract(
    'sprout://contracts/scm-merge-request-plan',
    z.object({
        upsert: z.boolean(),
        request: MergeRequestUpsertRequestSchema,
    }).strict(),
);

export const DevelopmentChangeRequestSchema = defineContract(
    'sprout://contracts/scm-development-change-request',
    z.object({
        title: z.string().trim().min(1).max(1_024),
        draft: z.boolean(),
        labels: z.array(z.string().trim().min(1).max(512)).max(20),
    }).strict(),
);

export const DevelopInputSchema = defineContract('sprout://contracts/develop-input', z.object({
    resumePublishedChange: z.boolean().default(false).describe('Continue a published branch and open merge request without running the implementation author; fresh verification remains required.'),
    task: TaskSchema
        .describe('The exact task snapshot the plan was written against.'),
    plan: TechnicalPlanSchema
        .describe('The plan to implement, carrying the approval decision that admits it.'),
    repository: RepositorySchema,
    baseRef: z.string().trim().min(1).max(512).nullable(),
    branchName: DevelopmentBranchNameSchema,
    change: DevelopmentChangeRequestSchema,
    protectedPaths: z.array(z.string().trim().min(1).max(1_024)).max(64),
}).strict());

/**
 * What one development run hands back: the exact implementation outcome and a
 * ready audit plan request for the follow-up review. `reviewPlan` is a pure
 * projection of the approved plan, so a caller can launch the review without
 * re-deriving domains, depths and required test cases from the plan again.
 */
export const DevelopOutputSchema = defineContract('sprout://contracts/develop-output', z.object({
    authorSummary: AuthorSummarySchema,
    verificationNotes: VerificationNotesSchema.default([]),
    checks: ScmLocalCheckReportSchema,
    implementation: ImplementationStageResultSchema.describe(
        'Exact outcome of the implementation attempt.',
    ),
    reviewPlan: AuditPlanRequestSchema.describe(
        'Audit plan request the follow-up review can be launched with.',
    ),
}).strict());

export const ScmImplementationOutputSchema = defineContract('sprout://contracts/scm-implementation-output', z.object({
    authorSummary: AuthorSummarySchema,
    verificationNotes: VerificationNotesSchema.default([]),
    implementation: ImplementationStageResultSchema,
    checks: ScmLocalCheckReportSchema,
}).strict());

export type DevelopmentObservation = z.infer<typeof DevelopmentObservationSchema>;
export type RepositoryRevisionObservationOutput =
    z.infer<typeof RepositoryRevisionObservationOutputSchema>;
export type DevelopmentObservationOutput =
    z.infer<typeof DevelopmentObservationOutputSchema>;
