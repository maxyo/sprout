import {createHash} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import type {McpToolContext} from '../mcp/contracts/mcp-tool.types';
import {Tool, ToolGroup} from '../mcp/tools/tool-group';
import {UserService} from '../identity/users/user.service';
import {
    STORAGE_OWNER_KINDS,
    STORAGE_STATUSES,
    StorageCheckoutMetadataSchema,
    StorageDescriptionSchema,
    StorageNameSchema,
    type StorageOwner,
    type StorageRecord,
    type StorageRequester,
} from '../storages/contracts/storage.contracts';
import {StorageService} from '../storages/storage.service';

const StorageOwnerKindSchema = z.enum(STORAGE_OWNER_KINDS);
const StorageStatusSchema = z.enum(STORAGE_STATUSES);
const StorageOwnerSelectorSchema = z.object({
    kind: StorageOwnerKindSchema,
    id: z.string().trim().min(1).max(255).optional(),
}).strict();
const StorageReferenceInputSchema = z.object({
    name: StorageNameSchema,
    owner: StorageOwnerSelectorSchema.optional(),
}).strict();
const StorageCreateToolInputSchema = z.object({
    name: StorageNameSchema,
    description: StorageDescriptionSchema,
    type: z.literal('docker').default('docker'),
    ownerKind: StorageOwnerKindSchema.default('agent'),
}).strict();
const StorageListToolInputSchema = z.object({
    access: z.enum(['accessible', 'admin']).default('accessible'),
    owner: StorageOwnerSelectorSchema.optional(),
    type: z.literal('docker').optional(),
    statuses: z.array(StorageStatusSchema).max(STORAGE_STATUSES.length).optional(),
    createdAfter: z.iso.datetime({offset: true}).optional(),
    createdBefore: z.iso.datetime({offset: true}).optional(),
    updatedAfter: z.iso.datetime({offset: true}).optional(),
    updatedBefore: z.iso.datetime({offset: true}).optional(),
    limit: z.number().int().min(1).max(200).default(100),
    offset: z.number().int().min(0).max(100_000).default(0),
}).strict();
const StorageUpdateToolInputSchema = z.object({
    access: z.enum(['accessible', 'admin']).default('accessible'),
    storage: StorageReferenceInputSchema,
    name: StorageNameSchema.optional(),
    description: StorageDescriptionSchema.optional(),
}).strict().refine(
    (value) => value.name !== undefined || value.description !== undefined,
    {message: 'Storage update must change name or description.'},
);
const StorageDeleteToolInputSchema = z.object({
    access: z.enum(['accessible', 'admin']).default('accessible'),
    storage: StorageReferenceInputSchema,
}).strict();
const StorageChangeOwnerToolInputSchema = z.object({
    access: z.enum(['accessible', 'admin']).default('accessible'),
    storage: StorageReferenceInputSchema,
    ownerKind: StorageOwnerKindSchema,
}).strict();
const PublicStorageSchema = z.object({
    name: StorageNameSchema,
    description: StorageDescriptionSchema,
    type: z.literal('docker'),
    owner: z.object({
        kind: StorageOwnerKindSchema,
        id: z.string().min(1),
    }).strict(),
    status: StorageStatusSchema,
    createdAt: z.iso.datetime({offset: true}),
    updatedAt: z.iso.datetime({offset: true}),
    deletedAt: z.iso.datetime({offset: true}).nullable(),
    lastUsedAt: z.iso.datetime({offset: true}).nullable(),
    lastError: z.string().nullable(),
    checkoutMetadata: StorageCheckoutMetadataSchema.nullable(),
}).strict();
const StorageListToolOutputSchema = z.object({
    storages: z.array(PublicStorageSchema),
    totalCount: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    offset: z.number().int().nonnegative(),
    hasNextPage: z.boolean(),
}).strict();

const STORAGE_DIAGNOSTICS_VISIBILITY = {
    requiresUserContext: true,
    allowedAgents: ['diagnostics-master'],
} as const;

@ToolGroup()
@Injectable()
export class StorageDiagnosticsToolGroup {
    constructor(
        private readonly storages: StorageService,
        private readonly users: UserService,
    ) {}

    @Tool({
        name: 'create_storage',
        description: 'Create a persistent Docker storage with a logical name, required purpose description, and a context-bound owner.',
        input: StorageCreateToolInputSchema,
        output: PublicStorageSchema,
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent'],
        approvalFloor: 'normal',
        annotations: {readOnlyHint: false},
        visibility: STORAGE_DIAGNOSTICS_VISIBILITY,
    })
    async createStorage(
        input: z.infer<typeof StorageCreateToolInputSchema>,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof PublicStorageSchema>> {
        const requester = await this.resolveRequester(ctx, false);
        const owner = resolveContextOwner(input.ownerKind, requester);
        return PublicStorageSchema.parse(toPublicStorage(await this.storages.create({
            requester,
            name: input.name,
            description: input.description,
            type: input.type,
            owner,
        })));
    }

    @Tool({
        name: 'list_storages',
        description: 'List persistent storages visible to the current context, with bounded owner, type, status, creation-time, and update-time filters. Global access requires an administrator.',
        input: StorageListToolInputSchema,
        output: StorageListToolOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: STORAGE_DIAGNOSTICS_VISIBILITY,
    })
    async listStorages(
        input: z.infer<typeof StorageListToolInputSchema>,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof StorageListToolOutputSchema>> {
        const requester = await this.resolveRequester(ctx, input.access === 'admin');
        const result = await this.storages.list({
            requester,
            ...(input.owner ? {owner: resolveSelectedOwner(input.owner, requester)} : {}),
            ...(input.type ? {type: input.type} : {}),
            ...(input.statuses ? {statuses: input.statuses} : {}),
            ...(input.createdAfter ? {createdAfter: new Date(input.createdAfter)} : {}),
            ...(input.createdBefore ? {createdBefore: new Date(input.createdBefore)} : {}),
            ...(input.updatedAfter ? {updatedAfter: new Date(input.updatedAfter)} : {}),
            ...(input.updatedBefore ? {updatedBefore: new Date(input.updatedBefore)} : {}),
            limit: input.limit,
            offset: input.offset,
        });
        return StorageListToolOutputSchema.parse({
            ...result,
            storages: result.storages.map(toPublicStorage),
        });
    }

    @Tool({
        name: 'update_storage',
        description: 'Rename a storage and/or update its purpose description without changing its contents or owner.',
        input: StorageUpdateToolInputSchema,
        output: PublicStorageSchema,
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent'],
        approvalFloor: 'normal',
        annotations: {readOnlyHint: false},
        visibility: STORAGE_DIAGNOSTICS_VISIBILITY,
    })
    async updateStorage(
        input: z.infer<typeof StorageUpdateToolInputSchema>,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof PublicStorageSchema>> {
        const requester = await this.resolveRequester(ctx, input.access === 'admin');
        const record = await this.storages.update({
            requester,
            reference: {
                name: input.storage.name,
                ...(input.storage.owner
                    ? {owner: resolveSelectedOwner(input.storage.owner, requester)}
                    : {}),
            },
            ...(input.name ? {name: input.name} : {}),
            ...(input.description ? {description: input.description} : {}),
        });
        return PublicStorageSchema.parse(toPublicStorage(record));
    }

    @Tool({
        name: 'delete_storage',
        description: 'Request deletion of a storage. New consumers are rejected immediately; backend deletion waits for active lifecycle pins to drain.',
        input: StorageDeleteToolInputSchema,
        output: PublicStorageSchema,
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent'],
        approvalFloor: 'critical',
        annotations: {readOnlyHint: false},
        visibility: STORAGE_DIAGNOSTICS_VISIBILITY,
    })
    async deleteStorage(
        input: z.infer<typeof StorageDeleteToolInputSchema>,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof PublicStorageSchema>> {
        const requester = await this.resolveRequester(ctx, input.access === 'admin');
        const record = await this.storages.delete({
            requester,
            reference: {
                name: input.storage.name,
                ...(input.storage.owner
                    ? {owner: resolveSelectedOwner(input.storage.owner, requester)}
                    : {}),
            },
        });
        return PublicStorageSchema.parse(toPublicStorage(record));
    }

    @Tool({
        name: 'change_storage_owner',
        description: 'Transfer a storage to another owner in the current workflow, user, agent, or team context. Arbitrary destination owner IDs are not accepted.',
        input: StorageChangeOwnerToolInputSchema,
        output: PublicStorageSchema,
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent'],
        approvalFloor: 'critical',
        annotations: {readOnlyHint: false},
        visibility: STORAGE_DIAGNOSTICS_VISIBILITY,
    })
    async changeStorageOwner(
        input: z.infer<typeof StorageChangeOwnerToolInputSchema>,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof PublicStorageSchema>> {
        const requester = await this.resolveRequester(ctx, input.access === 'admin');
        const record = await this.storages.changeOwner({
            requester,
            reference: {
                name: input.storage.name,
                ...(input.storage.owner
                    ? {owner: resolveSelectedOwner(input.storage.owner, requester)}
                    : {}),
            },
            owner: resolveContextOwner(input.ownerKind, requester),
        });
        return PublicStorageSchema.parse(toPublicStorage(record));
    }

    private async resolveRequester(ctx: McpToolContext, requireAdmin: boolean): Promise<StorageRequester> {
        if (!ctx.userId) throw new Error('Storage diagnostics tools require a user context.');
        const user = await this.users.getOrCreateCanonical(ctx.userId);
        const admin = user.role === 'admin';
        if (requireAdmin && !admin) throw new Error('Global storage access requires an admin user.');
        const rootWorkflowRunId = ctx.workflowRun?.rootWorkflowRunId ?? ctx.workflowRun?.id;
        return {
            userId: ctx.userId,
            agentId: resolveAgentOwnerId(ctx),
            ...(ctx.teamId ? {teamId: ctx.teamId} : {}),
            ...(rootWorkflowRunId ? {workflowRunId: rootWorkflowRunId} : {}),
            ...(requireAdmin && admin ? {admin: true} : {}),
        };
    }
}

function resolveAgentOwnerId(ctx: McpToolContext): string {
    const {agentName, userId} = ctx;
    if (!agentName || !userId) {
        throw new Error('Storage diagnostics tools require an agent and user context.');
    }
    const principalDigest = createHash('sha256')
        .update(`${agentName}\0${userId}`)
        .digest('hex');
    return `${agentName}:user:${principalDigest}`;
}

function resolveContextOwner(kind: StorageOwner['kind'], requester: StorageRequester): StorageOwner {
    const id = ownerIdFromRequester(kind, requester);
    if (!id) throw new Error(`The current context has no ${kind} owner.`);
    return {kind, id};
}

function resolveSelectedOwner(
    owner: z.infer<typeof StorageOwnerSelectorSchema>,
    requester: StorageRequester,
): StorageOwner {
    if (!owner.id) return resolveContextOwner(owner.kind, requester);
    return {kind: owner.kind, id: owner.id};
}

function ownerIdFromRequester(kind: StorageOwner['kind'], requester: StorageRequester): string | undefined {
    if (kind === 'workflow') return requester.workflowRunId;
    if (kind === 'user') return requester.userId;
    if (kind === 'agent') return requester.agentId;
    return requester.teamId;
}

function toPublicStorage(storage: StorageRecord): z.infer<typeof PublicStorageSchema> {
    return {
        name: storage.name,
        description: storage.description,
        type: storage.type,
        owner: storage.owner,
        status: storage.status,
        createdAt: storage.createdAt.toISOString(),
        updatedAt: storage.updatedAt.toISOString(),
        deletedAt: storage.deletedAt?.toISOString() ?? null,
        lastUsedAt: storage.lastUsedAt?.toISOString() ?? null,
        lastError: storage.lastError,
        checkoutMetadata: storage.checkoutMetadata,
    };
}
