import {z} from '@sprout/sdk/package';
import {CommitShaSchema} from '../../contracts/schema-primitives';
import {ScmReviewObservationSchema} from '../../contracts/schema-observation';

export const HttpUrlSchema = z.url().superRefine((value, context) => {
    const parsed = new URL(value);
    if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        || parsed.username.length > 0
        || parsed.password.length > 0
        || parsed.search.length > 0
        || parsed.hash.length > 0
    ) {
        context.addIssue({
            code: 'custom',
            message: 'Expected a credential-free HTTP(S) URL.',
        });
    }
});

export const GitLabIntegrationConfigSchema = z.object({
    baseUrl: HttpUrlSchema,
    oauth: z.object({
        clientId: z.string().trim().min(1).max(512),
        clientSecret: z.string().min(1).max(8192),
        scopes: z.array(z.string().trim().min(1).max(128)).min(1).max(32),
    }).strict().optional(),
    webhookToken: z.string().min(1).max(8192).optional(),
    requestTimeoutMs: z.number().int().positive().max(120_000).default(30_000),
}).strict();

export const GitLabCredentialSchema = z.object({
    authType: z.enum(['oauth', 'pat_bearer', 'pat_basic']),
    accessToken: z.string().min(1).max(32_768),
    refreshToken: z.string().min(1).max(32_768).nullable().default(null),
    expiresAt: z.iso.datetime({offset: true}).nullable().default(null),
    scopes: z.string().max(8192).nullable().default(null),
    accountId: z.string().trim().min(1).max(512).nullable().default(null),
}).strict();

export const IntegrationConnectionSchema = z.object({
    ref: z.string().trim().min(1).max(256),
    packageName: z.string().trim().min(1).max(214),
    packageVersion: z.string().trim().min(1).max(128),
    credentialSchemaVersion: z.number().int().positive(),
    configRevision: z.string().trim().min(1).max(256),
}).strict();

export const GitLabNoteSchema = z.object({
    id: z.union([z.number(), z.string()]),
    body: z.string().max(100_000).default(''),
    resolvable: z.boolean().optional(),
    resolved: z.boolean().optional(),
    system: z.boolean().optional(),
}).loose();

export const GitLabDiscussionSchema = z.object({
    id: z.string().trim().min(1).max(512),
    notes: z.array(GitLabNoteSchema).max(100),
}).loose();

export const GitLabPipelineSchema = z.object({
    id: z.union([z.number(), z.string()]),
    status: z.string().trim().min(1).max(128),
    sha: CommitShaSchema.nullable().optional(),
    ref: z.string().max(512).nullable().optional(),
    web_url: z.string().max(4096).nullable().optional(),
    updated_at: z.string().max(128).nullable().optional(),
}).loose();

export const GitLabRepositorySchema = z.object({
    id: z.number().int().positive(),
    name: z.string().trim().min(1).max(1000),
    path_with_namespace: z.string().trim().min(1).max(1024),
    description: z.string().max(100_000).nullable(),
    web_url: z.string().max(4096),
    default_branch: z.string().trim().min(1).max(512),
    visibility: z.string().trim().min(1).max(128),
}).loose();

export const GitLabRepositorySearchItemSchema = GitLabRepositorySchema.extend({
    default_branch: GitLabRepositorySchema.shape.default_branch.nullish().transform((value) => value ?? null),
});

export const GitLabBranchSchema = z.object({
    name: z.string().trim().min(1).max(512),
    merged: z.boolean().optional(),
    protected: z.boolean().optional(),
    default: z.boolean().optional(),
    web_url: z.string().max(4096).optional(),
    commit: z.object({
        id: CommitShaSchema,
        short_id: z.string().trim().min(1).max(64).optional(),
        title: z.string().max(1000).optional(),
        committed_date: z.string().max(128).nullable().optional(),
        web_url: z.string().max(4096).optional(),
    }).loose(),
}).loose();

export const GitLabMergeRequestSchema = z.object({
    changes_count: z.string().max(32).optional(),
    iid: z.number().int().positive().optional(),
    project_id: z.number().int().positive(),
    title: z.string().trim().min(1).max(1000),
    description: z.string().max(100_000).nullable().default(''),
    state: z.string().trim().min(1).max(64),
    draft: z.boolean().optional(),
    work_in_progress: z.boolean().optional(),
    has_conflicts: z.boolean().optional(),
    detailed_merge_status: z.string().trim().min(1).max(128).optional(),
    merged_at: z.string().max(128).nullable().optional(),
    source_branch: z.string().trim().min(1).max(512),
    target_branch: z.string().trim().min(1).max(512),
    web_url: z.string().max(4096).optional(),
    diff_refs: z.object({
        base_sha: CommitShaSchema,
        start_sha: CommitShaSchema,
        head_sha: CommitShaSchema,
    }).strict().nullable(),
}).loose();

export const GitLabMergeRequestSummarySchema = GitLabMergeRequestSchema
    .omit({diff_refs: true})
    .extend({
        iid: z.number().int().positive(),
        project_id: z.number().int().positive(),
        web_url: z.string().max(4096),
        labels: z.array(z.string().max(512)).max(1000).optional(),
        created_at: z.string().max(128).optional(),
        updated_at: z.iso.datetime({offset: true}),
    })
    .loose();

export const GitLabReviewObservationSchema = ScmReviewObservationSchema;
