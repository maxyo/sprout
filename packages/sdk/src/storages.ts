import {Buffer} from 'node:buffer';
import {z} from 'zod';
import {IntegrationProviderIdSchema} from './integrations';

export const STORAGE_INSPECT_WORKSPACE_INPUT_CONTRACT_ID =
    'sprout://contracts/storage-inspect-workspace-input';
export const STORAGE_INSPECT_WORKSPACE_OUTPUT_CONTRACT_ID =
    'sprout://contracts/storage-inspect-workspace-output';
export const STORAGE_READ_WORKSPACE_DIFF_INPUT_CONTRACT_ID =
    'sprout://contracts/storage-read-workspace-diff-input';
export const STORAGE_READ_WORKSPACE_DIFF_OUTPUT_CONTRACT_ID =
    'sprout://contracts/storage-read-workspace-diff-output';
export const STORAGE_RUN_PROJECT_CHECK_REQUEST_CONTRACT_ID =
    'sprout://contracts/storage-run-project-check-request';
export const STORAGE_RUN_PROJECT_CHECK_RESULT_CONTRACT_ID =
    'sprout://contracts/storage-run-project-check-result';
export const STORAGE_CREATE_REQUEST_CONTRACT_ID =
    'sprout://contracts/storage-create-request';
export const STORAGE_CREATE_RESULT_CONTRACT_ID =
    'sprout://contracts/storage-create-result';
export const STORAGE_CHECKOUT_REQUEST_CONTRACT_ID =
    'sprout://contracts/storage-checkout-request';
export const STORAGE_CHECKOUT_RESULT_CONTRACT_ID =
    'sprout://contracts/storage-checkout-result';
export const STORAGE_INSTALL_NPM_DEPENDENCIES_REQUEST_CONTRACT_ID =
    'sprout://contracts/storage-install-npm-dependencies-request';
export const STORAGE_INSTALL_NPM_DEPENDENCIES_RESULT_CONTRACT_ID =
    'sprout://contracts/storage-install-npm-dependencies-result';
export const STORAGE_COMMIT_AND_PUSH_REPOSITORY_REQUEST_CONTRACT_ID =
    'sprout://contracts/storage-commit-and-push-repository-request';
export const STORAGE_COMMIT_AND_PUSH_REPOSITORY_RESULT_CONTRACT_ID =
    'sprout://contracts/storage-commit-and-push-repository-result';
export const STORAGE_UPDATE_REQUEST_CONTRACT_ID =
    'sprout://contracts/storage-update-request';
export const STORAGE_UPDATE_RESULT_CONTRACT_ID =
    'sprout://contracts/storage-update-result';
export const STORAGE_DELETE_REQUEST_CONTRACT_ID =
    'sprout://contracts/storage-delete-request';
export const STORAGE_DELETE_RESULT_CONTRACT_ID =
    'sprout://contracts/storage-delete-result';

export const StorageIdSchema = z.string()
    .regex(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        'must be a canonical lowercase RFC 4122 UUID v4',
    );

export const StorageOwnerKindSchema = z.enum([
    'workflow',
    'user',
    'agent',
    'team',
]);

export const StorageTypeSchema = z.literal('docker');

export const StorageStatusSchema = z.enum([
    'creating',
    'active',
    'deleting',
    'deleted',
    'error',
]);

export const StorageNameSchema = z
    .string()
    .trim()
    .min(1, 'Storage name must not be empty.')
    .max(128, 'Storage name must not exceed 128 characters.')
    .regex(
        /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
        'Storage name must start with a letter or digit and contain only letters, digits, ".", "_" or "-".',
    );

export const StorageDescriptionSchema = z
    .string()
    .trim()
    .min(1, 'Storage description must not be empty.')
    .max(1000, 'Storage description must not exceed 1000 characters.');

export const StorageOwnerSchema = z.object({
    kind: StorageOwnerKindSchema,
    id: z.string().trim().min(1).max(255),
}).strict();

export const StorageOwnerKindSelectorSchema = z.object({
    kind: StorageOwnerKindSchema,
}).strict();

export const StorageReferenceSchema = z.object({
    id: StorageIdSchema,
    name: StorageNameSchema,
    owner: StorageOwnerSchema,
}).strict();

export const StorageWorkflowReferenceSchema = StorageReferenceSchema;

export const StoragePostTerminalRetentionMsSchema = z.number().int().min(0).max(604_800_000)
    .describe('Milliseconds to retain a workflow-owned storage after its owner terminates; '
        + 'zero permits immediate cleanup, maximum seven days. Explicit deletion can end retention early.');

export const StoragePublicRecordSchema = z.object({
    id: StorageIdSchema,
    name: StorageNameSchema,
    description: StorageDescriptionSchema,
    type: StorageTypeSchema,
    owner: StorageOwnerSchema,
    status: StorageStatusSchema,
    createdAt: z.string().datetime({offset: true}),
    updatedAt: z.string().datetime({offset: true}),
    deletedAt: z.string().datetime({offset: true}).nullable(),
    lastUsedAt: z.string().datetime({offset: true}).nullable(),
    error: z.string().max(2000).nullable(),
    postTerminalRetentionMs: StoragePostTerminalRetentionMsSchema.optional(),
}).strict();

export const StorageCreateInputSchema = z.object({
    name: StorageNameSchema,
    description: StorageDescriptionSchema,
    type: StorageTypeSchema.default('docker'),
    owner: StorageOwnerKindSelectorSchema.optional(),
    postTerminalRetentionMs: StoragePostTerminalRetentionMsSchema.optional(),
}).strict();

export const StorageCreateOutputSchema = z.object({
    storage: StoragePublicRecordSchema,
}).strict();

export const StorageUpdateInputSchema = z.object({
    storage: StorageWorkflowReferenceSchema,
    name: StorageNameSchema.optional(),
    description: StorageDescriptionSchema.optional(),
}).strict().superRefine((value, ctx) => {
    if (value.name === undefined && value.description === undefined) {
        ctx.addIssue({
            code: 'custom',
            path: ['name'],
            message: 'Storage update requires name and/or description.',
        });
    }
});

export const StorageUpdateOutputSchema = z.object({
    storage: StoragePublicRecordSchema,
}).strict();

export const StorageDeleteInputSchema = z.object({
    storage: StorageWorkflowReferenceSchema,
}).strict();

export const StorageDeleteOutputSchema = z.object({
    storage: StoragePublicRecordSchema,
}).strict();

export const StorageRelativePathSchema = z
    .string()
    .trim()
    .min(1, 'Storage path must not be empty.')
    .max(1024, 'Storage path must not exceed 1024 characters.')
    .superRefine((value, ctx) => {
        if (value === '.') return;
        if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
            ctx.addIssue({
                code: 'custom',
                message: 'Storage path must be a portable relative POSIX path.',
            });
            return;
        }
        const segments = value.split('/');
        if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
            ctx.addIssue({
                code: 'custom',
                message: 'Storage path must be "." for the storage root, or a '
                    + 'relative path without empty, "." or ".." segments.',
            });
        }
    });

export const StorageConnectionBindingRefSchema = z.string()
    .regex(/^sha256:[a-f0-9]{64}$/);

export const StorageGitShaSchema = z.string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

export const StorageGitRefSchema = z.object({
    ref: z.string().trim().min(1).max(512),
    sha: StorageGitShaSchema,
}).strict();

export const StorageRepositoryUrlSchema = z.string()
    .trim()
    .min(1)
    .max(2_000)
    .superRefine((value, ctx) => {
        let parsed: URL;
        try {
            parsed = new URL(value);
        } catch {
            ctx.addIssue({
                code: 'custom',
                message: 'Repository URL must be an absolute HTTP(S) URL.',
            });
            return;
        }
        if (
            (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
            || parsed.username.length > 0
            || parsed.password.length > 0
            || parsed.search.length > 0
            || parsed.hash.length > 0
        ) {
            ctx.addIssue({
                code: 'custom',
                message: 'Repository URL must be credential-free HTTP(S) without query or fragment.',
            });
        }
    });

export const StorageRepositoryIdentitySchema = z.object({
    provider: IntegrationProviderIdSchema,
    externalId: z.string().trim().min(1).max(512),
    path: z.string().trim().min(1).max(1_024),
}).strict();

export const StorageCheckoutSourceSchema = z.object({
    repository: StorageRepositoryIdentitySchema,
    repositoryUrl: StorageRepositoryUrlSchema,
    base: StorageGitRefSchema,
    head: StorageGitRefSchema,
    connectionBindingRef: StorageConnectionBindingRefSchema.optional(),
}).strict();

export const StorageCheckoutInputSchema = z.object({
    storage: StorageWorkflowReferenceSchema,
    path: StorageRelativePathSchema,
    source: StorageCheckoutSourceSchema,
}).strict();

export const StorageCheckoutOutputSchema = z.object({
    storage: StorageReferenceSchema,
    path: StorageRelativePathSchema,
    repository: StorageRepositoryIdentitySchema,
    repositoryUrl: StorageRepositoryUrlSchema,
    base: StorageGitRefSchema,
    head: StorageGitRefSchema,
    connectionBindingRef: StorageConnectionBindingRefSchema.optional(),
}).strict();

export const StorageInstallNpmDependenciesInputSchema = z.object({
    storage: StorageWorkflowReferenceSchema,
    path: StorageRelativePathSchema,
    useCache: z.boolean()
        .default(true)
        .describe(
            'Reuse the shared host npm package cache so repeated installs skip already downloaded'
            + ' tarballs. Set false to force every package to be downloaded from the registry,'
            + ' for example when reproducing a clean-machine install.',
        ),
}).strict();

export const StorageInstallNpmDependenciesOutputSchema = z.object({
    storage: StorageReferenceSchema,
    path: StorageRelativePathSchema,
    command: z.enum(['ci', 'install', 'skipped']),
    lockfile: z.enum(['package-lock.json', 'npm-shrinkwrap.json']).nullable(),
    inputDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();

export const StorageCommitAndPushRepositoryInputSchema = z.object({
    storage: StorageWorkflowReferenceSchema,
    path: StorageRelativePathSchema,
    message: z.string().trim().min(1).max(4000),
    connectionBindingRef: StorageConnectionBindingRefSchema,
    branch: z.string().trim().min(1).max(512).optional(),
    authorName: z.string().trim().min(1).max(256).optional(),
    authorEmail: z.string().trim().email().max(320).optional(),
}).strict();

export const StorageCommitAndPushRepositoryOutputSchema = z.object({
    storage: StorageReferenceSchema,
    path: StorageRelativePathSchema,
    branch: z.string().min(1),
    committed: z.boolean(),
    pushed: z.boolean(),
    commitSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
}).strict();

export const StorageInspectWorkspaceInputSchema = z.object({
    storage: StorageWorkflowReferenceSchema,
    path: StorageRelativePathSchema,
    baseBranch: z.string().trim().min(1).max(512).optional(),
}).strict();

export const StorageWorkspaceInspectionSchema = z.object({
    schemaVersion: z.literal(1),
    head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).nullable(),
    dirty: z.boolean(),
    statusEntries: z.array(z.object({
        status: z.string().regex(/^[ MADRCUT?!]{2}$/),
        path: StorageRelativePathSchema,
        originalPath: StorageRelativePathSchema.nullable(),
    }).strict()).max(500),
    statusTruncated: z.boolean(),
    changedPaths: z.array(StorageRelativePathSchema).max(500),
    changedPathsTruncated: z.boolean(),
    diffCheck: z.object({
        ok: z.boolean(),
        errors: z.array(z.string().min(1).max(384)).max(64),
        truncated: z.boolean(),
    }).strict(),
    errors: z.array(z.string().min(1).max(384)).max(4),
}).strict();

export const StorageInspectWorkspaceOutputSchema = z.object({
    storage: StorageReferenceSchema,
    path: StorageRelativePathSchema,
    inspection: StorageWorkspaceInspectionSchema,
}).strict();

export const STORAGE_WORKSPACE_DIFF_MAX_FILES = 200;
export const STORAGE_WORKSPACE_DIFF_MAX_FILE_PATCH_BYTES = 262_144;
export const STORAGE_WORKSPACE_DIFF_MAX_TOTAL_PATCH_BYTES = 1_048_576;
export const STORAGE_WORKSPACE_DIFF_MAX_SERIALIZED_BYTES = 2_097_152;

export const StorageWorkspaceDiffFileStatusSchema = z.enum([
    'added',
    'modified',
    'deleted',
    'renamed',
    'copied',
    'type_changed',
    'untracked',
]);

export const StorageWorkspaceDiffFileSchema = z.object({
    path: StorageRelativePathSchema,
    originalPath: StorageRelativePathSchema.nullable(),
    status: StorageWorkspaceDiffFileStatusSchema,
    binary: z.boolean(),
    insertions: z.number().int().min(0),
    deletions: z.number().int().min(0),
    patch: z.string().max(STORAGE_WORKSPACE_DIFF_MAX_FILE_PATCH_BYTES),
    patchTruncated: z.boolean(),
}).strict();

export const StorageWorkspaceDiffSchema = z.object({
    schemaVersion: z.literal(1),
    head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).nullable(),
    files: z.array(StorageWorkspaceDiffFileSchema).max(STORAGE_WORKSPACE_DIFF_MAX_FILES),
    filesTruncated: z.boolean(),
    totalFiles: z.number().int().min(0),
    totalInsertions: z.number().int().min(0),
    totalDeletions: z.number().int().min(0),
    patchBudgetExhausted: z.boolean(),
    errors: z.array(z.string().min(1).max(384)).max(4),
}).strict().refine(
    (value) => Buffer.byteLength(JSON.stringify(value), 'utf8')
        <= STORAGE_WORKSPACE_DIFF_MAX_SERIALIZED_BYTES,
    `Expected workspace diff metadata not to exceed ${STORAGE_WORKSPACE_DIFF_MAX_SERIALIZED_BYTES} serialized UTF-8 bytes.`,
);

export const StorageReadWorkspaceDiffInputSchema = z.object({
    storage: StorageWorkflowReferenceSchema,
    path: StorageRelativePathSchema,
    maxFiles: z.number().int().min(1).max(STORAGE_WORKSPACE_DIFF_MAX_FILES).optional(),
    maxFilePatchBytes: z.number().int().min(256)
        .max(STORAGE_WORKSPACE_DIFF_MAX_FILE_PATCH_BYTES).optional(),
    maxTotalPatchBytes: z.number().int().min(1_024)
        .max(STORAGE_WORKSPACE_DIFF_MAX_TOTAL_PATCH_BYTES).optional(),
    paths: z.array(StorageRelativePathSchema).max(STORAGE_WORKSPACE_DIFF_MAX_FILES).optional(),
}).strict();

export const StorageReadWorkspaceDiffOutputSchema = z.object({
    storage: StorageReferenceSchema,
    path: StorageRelativePathSchema,
    diff: StorageWorkspaceDiffSchema,
}).strict();

export const STORAGE_PROJECT_CHECK_MAX_OUTPUT_BYTES = 65_536;

/**
 * The closed set of project checks. Only a script the project itself declares
 * under one of these names can run: the request never carries a command, so a
 * workflow cannot turn this into arbitrary execution inside the checkout.
 */
export const StorageProjectCheckSchema = z.enum([
    'build',
    'test',
    'lint',
    'typecheck',
]);

export const StorageProjectCheckStatusSchema = z.enum([
    'passed',
    'failed',
    'not_configured',
]);

export const StorageProjectCheckResultSchema = z.object({
    check: StorageProjectCheckSchema,
    status: StorageProjectCheckStatusSchema,
    exitCode: z.number().int().nullable(),
    durationMs: z.number().int().min(0),
    outputTail: z.string().max(STORAGE_PROJECT_CHECK_MAX_OUTPUT_BYTES),
    outputTruncated: z.boolean(),
}).strict();

export const StorageProjectCheckReportSchema = z.object({
    schemaVersion: z.literal(1),
    results: z.array(StorageProjectCheckResultSchema).min(1).max(4),
}).strict();

export const StorageRunProjectCheckInputSchema = z.object({
    storage: StorageWorkflowReferenceSchema,
    path: StorageRelativePathSchema,
    checks: z.array(StorageProjectCheckSchema).min(1).max(4),
    timeoutMs: z.number().int().min(1_000).max(1_800_000).optional(),
    maxOutputBytes: z.number().int().min(1_024)
        .max(STORAGE_PROJECT_CHECK_MAX_OUTPUT_BYTES).optional(),
}).strict().superRefine((value, context) => {
    if (new Set(value.checks).size !== value.checks.length) {
        context.addIssue({
            code: 'custom',
            path: ['checks'],
            message: 'each project check may be requested at most once',
        });
    }
});

export const StorageRunProjectCheckOutputSchema = z.object({
    storage: StorageReferenceSchema,
    path: StorageRelativePathSchema,
    report: StorageProjectCheckReportSchema,
}).strict();

export type StorageOwnerKind = z.infer<typeof StorageOwnerKindSchema>;
export type StorageId = z.infer<typeof StorageIdSchema>;
export type StorageType = z.infer<typeof StorageTypeSchema>;
export type StorageStatus = z.infer<typeof StorageStatusSchema>;
export type StorageOwner = z.infer<typeof StorageOwnerSchema>;
export type StorageOwnerKindSelector = z.infer<typeof StorageOwnerKindSelectorSchema>;
export type StorageReference = z.infer<typeof StorageReferenceSchema>;
export type StorageWorkflowReference = z.infer<typeof StorageWorkflowReferenceSchema>;
export type StoragePublicRecord = z.infer<typeof StoragePublicRecordSchema>;
export type StorageCreateInput = z.infer<typeof StorageCreateInputSchema>;
export type StorageCreateOutput = z.infer<typeof StorageCreateOutputSchema>;
export type StorageUpdateInput = z.infer<typeof StorageUpdateInputSchema>;
export type StorageUpdateOutput = z.infer<typeof StorageUpdateOutputSchema>;
export type StorageDeleteInput = z.infer<typeof StorageDeleteInputSchema>;
export type StorageDeleteOutput = z.infer<typeof StorageDeleteOutputSchema>;
export type StorageConnectionBindingRef = z.infer<typeof StorageConnectionBindingRefSchema>;
export type StorageGitRef = z.infer<typeof StorageGitRefSchema>;
export type StorageRepositoryIdentity = z.infer<typeof StorageRepositoryIdentitySchema>;
export type StorageRepositoryUrl = z.infer<typeof StorageRepositoryUrlSchema>;
export type StorageCheckoutSource = z.infer<typeof StorageCheckoutSourceSchema>;
export type StorageCheckoutInput = z.infer<typeof StorageCheckoutInputSchema>;
export type StorageCheckoutOutput = z.infer<typeof StorageCheckoutOutputSchema>;
export type StorageInstallNpmDependenciesInput = z.infer<typeof StorageInstallNpmDependenciesInputSchema>;
export type StorageInstallNpmDependenciesOutput = z.infer<typeof StorageInstallNpmDependenciesOutputSchema>;
export type StorageCommitAndPushRepositoryInput = z.infer<typeof StorageCommitAndPushRepositoryInputSchema>;
export type StorageCommitAndPushRepositoryOutput = z.infer<typeof StorageCommitAndPushRepositoryOutputSchema>;
export type StorageInspectWorkspaceInput = z.infer<typeof StorageInspectWorkspaceInputSchema>;
export type StorageInspectWorkspaceOutput = z.infer<typeof StorageInspectWorkspaceOutputSchema>;
export type StorageWorkspaceInspection = z.infer<typeof StorageWorkspaceInspectionSchema>;
export type StorageWorkspaceDiffFileStatus = z.infer<typeof StorageWorkspaceDiffFileStatusSchema>;
export type StorageWorkspaceDiffFile = z.infer<typeof StorageWorkspaceDiffFileSchema>;
export type StorageWorkspaceDiff = z.infer<typeof StorageWorkspaceDiffSchema>;
export type StorageReadWorkspaceDiffInput = z.infer<typeof StorageReadWorkspaceDiffInputSchema>;
export type StorageReadWorkspaceDiffOutput = z.infer<typeof StorageReadWorkspaceDiffOutputSchema>;
export type StorageProjectCheck = z.infer<typeof StorageProjectCheckSchema>;
export type StorageProjectCheckResult = z.infer<typeof StorageProjectCheckResultSchema>;
export type StorageProjectCheckReport = z.infer<typeof StorageProjectCheckReportSchema>;
export type StorageRunProjectCheckInput = z.infer<typeof StorageRunProjectCheckInputSchema>;
export type StorageRunProjectCheckOutput = z.infer<typeof StorageRunProjectCheckOutputSchema>;
