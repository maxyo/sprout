import {StoragePostTerminalRetentionMsSchema, StorageProjectCheckReportSchema} from '@sprout/sdk';
import {z} from 'zod';

export const STORAGE_OWNER_KINDS = ['workflow', 'user', 'agent', 'team'] as const;
export const STORAGE_STATUSES = ['creating', 'active', 'deleting', 'deleted', 'error'] as const;
export const STORAGE_ACCESS_MODES = ['readOnly', 'readWrite'] as const;

const StorageIdSchema = z.string().trim().min(1).max(255);

export const StorageOwnerSchema = z.object({
    kind: z.enum(STORAGE_OWNER_KINDS),
    id: StorageIdSchema,
}).strict();

export const StorageNameSchema = z.string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Storage name contains unsupported characters.');

export const StorageDescriptionSchema = z.string().trim().min(1).max(1_000);

export const StorageReferenceSchema = z.object({
    id: z.uuid().optional(),
    name: StorageNameSchema,
    owner: StorageOwnerSchema.optional(),
}).strict();

export const StorageExactReferenceSchema = StorageReferenceSchema.safeExtend({
    id: z.uuid(),
    owner: StorageOwnerSchema,
}).strict();

export const StorageRequesterSchema = z.object({
    workflowRunId: StorageIdSchema.optional(),
    userId: StorageIdSchema.optional(),
    teamId: StorageIdSchema.optional(),
    agentId: StorageIdSchema.optional(),
    admin: z.boolean().optional(),
}).strict().refine(
    (value) => value.admin === true
        || value.workflowRunId !== undefined
        || value.userId !== undefined
        || value.teamId !== undefined
        || value.agentId !== undefined,
    {message: 'Storage requester must contain at least one principal.'},
);

export const StorageCreateInputSchema = z.object({
    requester: StorageRequesterSchema,
    name: StorageNameSchema,
    description: StorageDescriptionSchema,
    type: z.literal('docker'),
    owner: StorageOwnerSchema.optional(),
    postTerminalRetentionMs: StoragePostTerminalRetentionMsSchema.default(0),
}).strict();

export const StorageUpdateInputSchema = z.object({
    requester: StorageRequesterSchema,
    reference: StorageReferenceSchema,
    name: StorageNameSchema.optional(),
    description: StorageDescriptionSchema.optional(),
}).strict().refine(
    (value) => value.name !== undefined || value.description !== undefined,
    {message: 'Storage update must change name or description.'},
);

export const StorageChangeOwnerInputSchema = z.object({
    requester: StorageRequesterSchema,
    reference: StorageReferenceSchema,
    owner: StorageOwnerSchema,
}).strict();

export const StorageDeleteInputSchema = z.object({
    requester: StorageRequesterSchema,
    reference: StorageReferenceSchema,
}).strict();

export const StorageListInputSchema = z.object({
    requester: StorageRequesterSchema,
    owner: StorageOwnerSchema.optional(),
    type: z.literal('docker').optional(),
    statuses: z.array(z.enum(STORAGE_STATUSES)).max(STORAGE_STATUSES.length).optional(),
    createdAfter: z.date().optional(),
    createdBefore: z.date().optional(),
    updatedAfter: z.date().optional(),
    updatedBefore: z.date().optional(),
    limit: z.number().int().min(1).max(200).default(100),
    offset: z.number().int().min(0).max(100_000).default(0),
}).strict();

export const StorageResolveAndPinInputSchema = z.object({
    requester: StorageRequesterSchema,
    reference: StorageReferenceSchema,
    consumerId: StorageIdSchema,
    access: z.enum(STORAGE_ACCESS_MODES),
}).strict();

const StorageShaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const StorageDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

export const StorageNpmInstallReceiptSchema = z.object({
    requestDigest: StorageDigestSchema,
    path: z.string().trim().min(1).max(1_024),
    command: z.enum(['ci', 'install', 'skipped']),
    lockfile: z.enum(['package-lock.json', 'npm-shrinkwrap.json']).nullable(),
    inputDigest: StorageDigestSchema,
}).strict();

export const StorageProjectCheckReceiptSchema = z.object({
    requestDigest: StorageDigestSchema,
    path: z.string().trim().min(1).max(1_024),
    workspaceRevision: StorageDigestSchema,
    report: StorageProjectCheckReportSchema,
}).strict();

export const StorageRepositoryPublicationReceiptSchema = z.object({
    requestDigest: StorageDigestSchema,
    path: z.string().trim().min(1).max(1_024),
    branch: z.string().trim().min(1).max(512),
    committed: z.boolean(),
    pushed: z.boolean(),
    commitSha: StorageShaSchema,
    connectionBindingRef: StorageDigestSchema,
}).strict();

export const StorageCheckoutMetadataSchema = z.object({
    repositoryIdentity: z.object({
        provider: z.string().regex(/^[a-z][a-z0-9._:-]{0,62}$/),
        externalId: z.string().trim().min(1).max(512),
        path: z.string().trim().min(1).max(1_024),
    }).strict(),
    repositoryUrl: z.url().max(2_000),
    baseRef: z.string().trim().min(1).max(512),
    baseSha: StorageShaSchema,
    headRef: z.string().trim().min(1).max(512),
    headSha: StorageShaSchema,
    connectionBindingRef: StorageDigestSchema.optional(),
    /**
     * The commit the working tree currently sits on. It starts equal to
     * `headSha` and advances with every applied publication, whereas `headSha`
     * stays the exact checkout identity: it is part of the compare-and-swap key
     * and of the checkout replay comparison, so moving it would make an applied
     * checkout look stale and trigger a re-checkout over the agent's work.
     */
    currentHeadSha: StorageShaSchema.optional(),
    lastNpmInstall: StorageNpmInstallReceiptSchema.optional(),
    lastProjectCheck: StorageProjectCheckReceiptSchema.optional(),
    lastPublication: StorageRepositoryPublicationReceiptSchema.optional(),
}).strict();

export const StorageRecordSchema = z.object({
    id: z.uuid(),
    name: StorageNameSchema,
    description: StorageDescriptionSchema,
    type: z.literal('docker'),
    owner: StorageOwnerSchema,
    creator: StorageOwnerSchema,
    status: z.enum(STORAGE_STATUSES),
    createdAt: z.date(),
    updatedAt: z.date(),
    deletedAt: z.date().nullable(),
    lastUsedAt: z.date().nullable(),
    lastError: z.string().nullable(),
    checkoutMetadata: StorageCheckoutMetadataSchema.nullable(),
    postTerminalRetentionMs: StoragePostTerminalRetentionMsSchema.optional(),
}).strict();

export type StorageOwner = z.infer<typeof StorageOwnerSchema>;
export type StorageStatus = z.infer<typeof StorageRecordSchema>['status'];
export type StorageAccessMode = z.infer<typeof StorageResolveAndPinInputSchema>['access'];
export type StorageReference = z.infer<typeof StorageReferenceSchema>;
export type StorageExactReference = z.infer<typeof StorageExactReferenceSchema>;
export type StorageRequester = z.infer<typeof StorageRequesterSchema>;
export type StorageCreateInput = z.input<typeof StorageCreateInputSchema>;
export type StorageUpdateInput = z.input<typeof StorageUpdateInputSchema>;
export type StorageChangeOwnerInput = z.input<typeof StorageChangeOwnerInputSchema>;
export type StorageDeleteInput = z.input<typeof StorageDeleteInputSchema>;
export type StorageListInput = z.input<typeof StorageListInputSchema>;
export type StorageResolveAndPinInput = z.input<typeof StorageResolveAndPinInputSchema>;
export type StorageCheckoutMetadata = z.infer<typeof StorageCheckoutMetadataSchema>;
export type StorageNpmInstallReceipt = z.infer<typeof StorageNpmInstallReceiptSchema>;
export type StorageProjectCheckReceipt = z.infer<typeof StorageProjectCheckReceiptSchema>;
export type StorageRepositoryPublicationReceipt =
    z.infer<typeof StorageRepositoryPublicationReceiptSchema>;
export type StorageRecord = z.infer<typeof StorageRecordSchema>;

export type StorageListResult = {
    storages: StorageRecord[];
    totalCount: number;
    limit: number;
    offset: number;
    hasNextPage: boolean;
};

export type StoragePinLease = {
    pinId: string;
    storageId: string;
    backendRef: string;
    storage: StorageRecord;
    signal: AbortSignal;
    renew(): Promise<void>;
    release(): Promise<void>;
};
