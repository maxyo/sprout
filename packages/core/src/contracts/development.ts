import {defineContract, z} from '@sprout/sdk/package';
import {UuidSchema} from './core-values';
import {
    FullCommitShaSchema,
    RevisionRefSchema,
} from './core-revisions';
import {MAX_TASK_COLLECTION_ITEMS} from './schema-constraints';
import {assertUnique} from './schema-refinements';

export const MAX_DEVELOPMENT_BLOCKERS = 32;

export const ScmProviderSchema = z.enum(['gitlab', 'github', 'bitbucket']);

/**
 * An exact published change: the pushed branch head plus the provider-side
 * change request when one exists. `pullRequestNumber` is null while the branch
 * is pushed but no change request has been opened yet.
 */
export const ChangeRefSchema = z.object({
    provider: ScmProviderSchema,
    repositoryPath: z.string().trim().min(1).max(1_024),
    sourceBranch: z.string().trim().min(1).max(512),
    targetBranch: z.string().trim().min(1).max(512),
    headSha: FullCommitShaSchema,
    baseSha: FullCommitShaSchema,
    pullRequestNumber: z.number().int().positive().nullable(),
    webUrl: z.string().trim().min(1).max(4_096).nullable(),
}).strict().superRefine((change, context) => {
    if ((change.pullRequestNumber === null) !== (change.webUrl === null)) {
        context.addIssue({
            code: 'custom',
            message: 'pull request number and URL must both be present or both be null',
            path: ['pullRequestNumber'],
        });
    }
    if (change.headSha === change.baseSha) {
        context.addIssue({
            code: 'custom',
            message: 'a change head must differ from its base',
            path: ['headSha'],
        });
    }
});

export const ChangedFileStatusSchema = z.enum([
    'added',
    'modified',
    'deleted',
    'renamed',
    'copied',
    'type_changed',
    'untracked',
]);

export const ChangeSummarySchema = z.object({
    files: z.array(z.object({
        path: z.string().trim().min(1).max(1_024),
        status: ChangedFileStatusSchema,
        insertions: z.number().int().min(0),
        deletions: z.number().int().min(0),
    }).strict()).max(500),
    filesTruncated: z.boolean(),
    totalFiles: z.number().int().min(0),
    totalInsertions: z.number().int().min(0),
    totalDeletions: z.number().int().min(0),
}).strict().superRefine((summary, context) => {
    assertUnique(summary.files.map(({path}) => path), context, ['files']);
    const visibleInsertions = summary.files
        .reduce((total, {insertions}) => total + insertions, 0);
    const visibleDeletions = summary.files
        .reduce((total, {deletions}) => total + deletions, 0);
    const addIssue = (message: string, path: string): void => {
        context.addIssue({code: 'custom', message, path: [path]});
    };
    if (!summary.filesTruncated) {
        if (summary.totalFiles !== summary.files.length) {
            addIssue('a complete summary must report every file', 'totalFiles');
        }
        if (summary.totalInsertions !== visibleInsertions) {
            addIssue('a complete summary insertion total must match its files', 'totalInsertions');
        }
        if (summary.totalDeletions !== visibleDeletions) {
            addIssue('a complete summary deletion total must match its files', 'totalDeletions');
        }
    } else {
        if (summary.totalFiles <= summary.files.length) {
            addIssue('a truncated summary must omit at least one file', 'totalFiles');
        }
        if (summary.totalInsertions < visibleInsertions) {
            addIssue('summary insertions cannot be below the visible total', 'totalInsertions');
        }
        if (summary.totalDeletions < visibleDeletions) {
            addIssue('summary deletions cannot be below the visible total', 'totalDeletions');
        }
    }
    if (
        summary.totalFiles === 0
        && (summary.files.length > 0
            || summary.totalInsertions > 0
            || summary.totalDeletions > 0
            || summary.filesTruncated)
    ) {
        addIssue('an empty summary cannot report file changes or truncation', 'totalFiles');
    }
});

export const ImplementationBlockerReasonSchema = z.enum([
    'task_or_source_changed',
    'unsupported_project',
    'scope_violation',
    'test_plan_incomplete',
    'inspection_failed',
    'inspection_truncated',
    'implementation_incomplete',
    'protected_path_modified',
    'empty_unverified_diff',
    'approval_denied',
    'push_not_applied',
    'project_checks_failed',
    'project_checks_unavailable',
]);

export const ImplementationBlockerSchema = z.object({
    reasonCode: ImplementationBlockerReasonSchema,
    detail: z.string().trim().min(1).max(4_000),
    paths: z.array(z.string().trim().min(1).max(1_024)).max(MAX_TASK_COLLECTION_ITEMS),
}).strict();

export const DevelopmentRecoveryRefSchema = z.object({
    actionSetId: UuidSchema,
    actionId: z.string().trim().min(1).max(256),
    toolId: z.string()
        .regex(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u)
        .max(256),
    requestDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    authoritativeLookup: z.string().trim().min(1).max(512).nullable(),
}).strict();

/**
 * The exact outcome of one implementation attempt. `changed` is the only state
 * that confirms a push. `recovery_required` preserves an outcome-uncertain
 * mutation instead of misreporting it as not applied.
 */
export const ImplementationStageResultSchema = defineContract(
    'sprout://contracts/implementation-stage-result',
    z.discriminatedUnion('state', [
        z.object({
            state: z.literal('changed'),
            change: ChangeRefSchema,
            summary: ChangeSummarySchema,
            commitSha: FullCommitShaSchema,
            externalChangeState: z.enum([
                'linked',
                'not_configured',
                'known_not_applied',
                'recovery_required',
            ]),
            recovery: DevelopmentRecoveryRefSchema.nullable(),
        }).strict(),
        z.object({
            state: z.literal('recovery_required'),
            revision: RevisionRefSchema,
            recovery: DevelopmentRecoveryRefSchema,
        }).strict(),
        z.object({
            state: z.literal('blocked'),
            revision: RevisionRefSchema,
            blockers: z.array(ImplementationBlockerSchema).min(1).max(MAX_DEVELOPMENT_BLOCKERS),
        }).strict(),
    ]).superRefine((result, context) => {
        if (result.state !== 'changed') return;
        if (result.commitSha !== result.change.headSha) {
            context.addIssue({
                code: 'custom',
                message: 'the stage commit must equal the exact change head',
                path: ['commitSha'],
            });
        }
        if (result.summary.totalFiles === 0) {
            context.addIssue({
                code: 'custom',
                message: 'a changed stage must report at least one changed file',
                path: ['summary', 'totalFiles'],
            });
        }
        const linked = result.change.pullRequestNumber !== null;
        if ((result.externalChangeState === 'linked') !== linked) {
            context.addIssue({
                code: 'custom',
                message: 'only linked changes may carry pull request identity',
                path: ['externalChangeState'],
            });
        }
        if ((result.externalChangeState === 'recovery_required') !== (result.recovery !== null)) {
            context.addIssue({
                code: 'custom',
                message: 'external recovery state and recovery reference must agree',
                path: ['recovery'],
            });
        }
    }),
);

export type ChangeRef = z.infer<typeof ChangeRefSchema>;
export type ChangeSummary = z.infer<typeof ChangeSummarySchema>;
export type ImplementationBlocker = z.infer<typeof ImplementationBlockerSchema>;
export type DevelopmentRecoveryRef = z.infer<typeof DevelopmentRecoveryRefSchema>;
export type ImplementationStageResult = z.infer<typeof ImplementationStageResultSchema>;
