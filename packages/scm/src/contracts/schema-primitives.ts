import {defineContract, z} from '@sprout/sdk/package';
import {
    StorageCheckoutOutputSchema,
    StorageCheckoutSourceSchema,
    StorageReferenceSchema,
    type SproutInvocationContext,
} from '@sprout/sdk';

export const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
export const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const RepositorySchema = z.string().trim().min(1).max(1024);
export const ScmProviderSchema = z.enum(['gitlab', 'github', 'bitbucket']);
export const CommitShaSchema = z.string().regex(SHA_PATTERN);
export const DigestSchema = z.string().regex(DIGEST_PATTERN);
export const UuidSchema = z.string().regex(UUID_PATTERN);
export const JsonPointerSchema = z.string()
    .trim()
    .min(1)
    .max(1024)
    .regex(/^\/(?:[^~/]|~[01])*(?:\/(?:[^~/]|~[01])*)*$/u);
export type InvocationContext = SproutInvocationContext;

export type WebhookContext = Readonly<{
    signal: AbortSignal;
    host: InvocationContext['host'];
    integration?: InvocationContext['integration'];
}>;

export const RepositoryCheckoutSpecSchema = StorageCheckoutSourceSchema;
export const StorageCheckoutResultSchema = StorageCheckoutOutputSchema.extend({
    path: z.literal('.'),
}).strict();
export const ScmCheckoutSchema = defineContract(
    'sprout://contracts/scm-prepared-workspace',
    StorageCheckoutResultSchema.safeExtend({
        connectionBindingRef: DigestSchema,
        readOnly: z.boolean(),
        meta: z.object({}).catchall(z.json()),
    }).strict(),
);
export const ScmWorkspacePlanSchema = z.object({
    name: z.string().trim().min(1).max(128),
    description: z.string().trim().min(1).max(1_000),
    type: z.literal('docker'),
    owner: z.object({kind: z.literal('workflow')}).strict(),
    path: z.literal('.'),
}).strict();
export const WorkflowStorageReferenceSchema = StorageReferenceSchema.extend({
    owner: z.object({
        kind: z.literal('workflow'),
        id: z.string().trim().min(1).max(255),
    }).strict(),
}).strict();
