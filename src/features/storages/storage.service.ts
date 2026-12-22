import {createHash, randomUUID} from 'node:crypto';
import {Injectable, Logger} from '@nestjs/common';
import {InjectDataSource, InjectRepository} from '@nestjs/typeorm';
import {
    Brackets,
    DataSource,
    IsNull,
    LessThanOrEqual,
    MoreThan,
    Not,
    Repository,
} from 'typeorm';
import {z} from 'zod';
import {
    StorageChangeOwnerInputSchema,
    StorageCheckoutMetadataSchema,
    StorageCreateInputSchema,
    StorageDeleteInputSchema,
    StorageListInputSchema,
    StorageNpmInstallReceiptSchema,
    StorageProjectCheckReceiptSchema,
    StorageOwnerSchema,
    StorageReferenceSchema,
    StorageRepositoryPublicationReceiptSchema,
    StorageRequesterSchema,
    StorageResolveAndPinInputSchema,
    StorageUpdateInputSchema,
    type StorageAccessMode,
    type StorageChangeOwnerInput,
    type StorageCheckoutMetadata,
    type StorageCreateInput,
    type StorageDeleteInput,
    type StorageListInput,
    type StorageListResult,
    type StorageNpmInstallReceipt,
    type StorageProjectCheckReceipt,
    type StorageOwner,
    type StoragePinLease,
    type StorageRecord,
    type StorageReference,
    type StorageRepositoryPublicationReceipt,
    type StorageRequester,
    type StorageResolveAndPinInput,
    type StorageUpdateInput,
} from './contracts/storage.contracts';
import {DockerStorageBackendService} from './docker-storage-backend.service';
import {StorageLifecyclePinEntity} from './entities/storage-lifecycle-pin.entity';
import {StorageEntity} from './entities/storage.entity';

const STORAGE_PIN_LEASE_MS = 90_000;
const STORAGE_PIN_RENEW_INTERVAL_MS = 30_000;
const MAX_PERSISTED_ERROR_LENGTH = 2_000;
const StorageAclSchema = z.array(StorageOwnerSchema).min(1).max(16);

export type StorageServiceErrorCode =
    | 'conflict'
    | 'forbidden'
    | 'invalid_owner'
    | 'not_active'
    | 'not_found';

export class StorageServiceError extends Error {
    constructor(readonly code: StorageServiceErrorCode, message: string) {
        super(message);
        this.name = 'StorageServiceError';
    }
}

@Injectable()
export class StorageService {
    private readonly logger = new Logger(StorageService.name);

    constructor(
        @InjectRepository(StorageEntity)
        private readonly storages: Repository<StorageEntity>,
        @InjectRepository(StorageLifecyclePinEntity)
        private readonly pins: Repository<StorageLifecyclePinEntity>,
        @InjectDataSource()
        private readonly dataSource: DataSource,
        private readonly dockerBackend: DockerStorageBackendService,
    ) {}

    async create(input: StorageCreateInput): Promise<StorageRecord> {
        const parsed = StorageCreateInputSchema.parse(input);
        const requester = parsed.requester;
        const defaultOwner = deriveDefaultOwner(requester);
        const owner = parsed.owner ?? defaultOwner;
        assertDestinationOwnerAllowed(requester, owner);
        if (parsed.postTerminalRetentionMs > 0 && owner.kind !== 'workflow') {
            throw new StorageServiceError('invalid_owner', 'Terminal retention requires a workflow owner.');
        }
        const creator = defaultOwner ?? owner;
        const id = randomUUID();
        const backendRef = this.dockerBackend.getBackendRef(id);
        const backendConfig = this.dockerBackend.getConfig();
        const now = new Date();
        const creationPin = createPinEntity({
            id: randomUUID(),
            storageId: id,
            consumerId: `storage-create:${id}`,
            access: 'readWrite',
            now,
        });
        const entity = this.storages.create({
            id,
            name: parsed.name,
            normalizedName: normalizeStorageName(parsed.name),
            description: parsed.description,
            type: parsed.type,
            ownerKind: owner.kind,
            ownerId: owner.id,
            creatorKind: creator.kind,
            creatorId: creator.id,
            aclJson: encodeAcl(uniqueOwners([...requesterPrincipals(requester), owner])),
            status: 'creating',
            backendRef,
            backendDriver: backendConfig.driver,
            backendConfigDigest: digestBackendConfig(backendConfig),
            lastOperation: 'create',
            lastError: null,
            checkoutMetadataJson: null,
            postTerminalRetentionMs: parsed.postTerminalRetentionMs,
            lastUsedAt: null,
            deletionRequestedAt: null,
            deletedAt: null,
        });

        try {
            await this.dataSource.transaction(async (manager) => {
                await manager.getRepository(StorageEntity).insert(entity);
                await manager.getRepository(StorageLifecyclePinEntity).insert(creationPin);
            });
        } catch (error) {
            if (isUniqueConstraintError(error)) {
                throw new StorageServiceError(
                    'conflict',
                    `Storage "${parsed.name}" already exists for ${owner.kind}:${owner.id}.`,
                );
            }
            throw error;
        }

        try {
            await this.dockerBackend.create(id);
            await this.storages.createQueryBuilder()
                .update(StorageEntity)
                .set({
                    status: 'active',
                    lastOperation: 'create',
                    lastError: null,
                })
                .where('"id" = :id AND "status" = :status', {id, status: 'creating'})
                .execute();
        } catch (error) {
            await this.storages.createQueryBuilder()
                .update(StorageEntity)
                .set({
                    status: 'error',
                    lastOperation: 'create',
                    lastError: persistableError(error),
                })
                .where('"id" = :id AND "status" = :status', {id, status: 'creating'})
                .execute();
            throw error;
        } finally {
            await this.releasePin(creationPin.id);
        }

        const created = await this.storages.findOne({where: {id}});
        if (!created || created.status !== 'active') {
            throw new StorageServiceError('not_active', 'Storage creation did not reach the active state.');
        }
        return toStorageRecord(created);
    }

    async get(requester: StorageRequester, reference: StorageReference): Promise<StorageRecord> {
        const parsedRequester = StorageRequesterSchema.parse(requester);
        const parsedReference = StorageReferenceSchema.parse(reference);
        const row = await this.findReferencedStorage(parsedRequester, parsedReference);
        return toStorageRecord(row);
    }

    async getIncludingDeleted(
        requester: StorageRequester,
        reference: StorageReference & {id: string},
    ): Promise<StorageRecord> {
        const parsedRequester = StorageRequesterSchema.parse(requester);
        const parsedReference = StorageReferenceSchema.safeExtend({
            id: z.uuid(),
        }).parse(reference);
        const row = await this.storages.findOne({where: {id: parsedReference.id}});
        if (
            !row
            || (parsedReference.owner !== undefined
                && (
                    row.ownerKind !== parsedReference.owner.kind
                    || row.ownerId !== parsedReference.owner.id
                ))
        ) {
            throw notFound(parsedReference);
        }
        assertStorageAccess(row, parsedRequester);
        return toStorageRecord(row);
    }

    async list(input: StorageListInput): Promise<StorageListResult> {
        const parsed = StorageListInputSchema.parse(input);
        const query = this.storages.createQueryBuilder('storage');
        applyAccessFilter(query, parsed.requester);
        if (parsed.owner) {
            query.andWhere('storage.ownerKind = :ownerKind AND storage.ownerId = :ownerId', {
                ownerKind: parsed.owner.kind,
                ownerId: parsed.owner.id,
            });
        }
        if (parsed.type) query.andWhere('storage.type = :type', {type: parsed.type});
        if (parsed.statuses && parsed.statuses.length > 0) {
            query.andWhere('storage.status IN (:...statuses)', {statuses: parsed.statuses});
        }
        if (parsed.createdAfter) query.andWhere('storage.createdAt >= :createdAfter', {createdAfter: parsed.createdAfter});
        if (parsed.createdBefore) query.andWhere('storage.createdAt <= :createdBefore', {createdBefore: parsed.createdBefore});
        if (parsed.updatedAfter) query.andWhere('storage.updatedAt >= :updatedAfter', {updatedAfter: parsed.updatedAfter});
        if (parsed.updatedBefore) query.andWhere('storage.updatedAt <= :updatedBefore', {updatedBefore: parsed.updatedBefore});
        const totalCount = await query.clone().getCount();
        const rows = await query
            .orderBy('storage.createdAt', 'DESC')
            .addOrderBy('storage.id', 'DESC')
            .skip(parsed.offset)
            .take(parsed.limit)
            .getMany();
        return {
            storages: rows.map(toStorageRecord),
            totalCount,
            limit: parsed.limit,
            offset: parsed.offset,
            hasNextPage: parsed.offset + rows.length < totalCount,
        };
    }

    async update(input: StorageUpdateInput): Promise<StorageRecord> {
        const parsed = StorageUpdateInputSchema.parse(input);
        const row = await this.findReferencedStorage(parsed.requester, parsed.reference);
        assertMutable(row);
        const changes: Partial<StorageEntity> = {};
        if (parsed.name !== undefined) {
            changes.name = parsed.name;
            changes.normalizedName = normalizeStorageName(parsed.name);
        }
        if (parsed.description !== undefined) changes.description = parsed.description;
        changes.lastOperation = 'update';
        changes.lastError = null;
        try {
            await this.storages.update({id: row.id, status: Not('deleted')}, changes);
        } catch (error) {
            if (isUniqueConstraintError(error)) {
                throw new StorageServiceError(
                    'conflict',
                    `Storage "${parsed.name ?? row.name}" already exists for ${row.ownerKind}:${row.ownerId}.`,
                );
            }
            throw error;
        }
        return toStorageRecord(await this.requireStorageById(row.id));
    }

    async changeOwner(input: StorageChangeOwnerInput): Promise<StorageRecord> {
        const parsed = StorageChangeOwnerInputSchema.parse(input);
        assertDestinationOwnerAllowed(parsed.requester, parsed.owner);
        const row = await this.findReferencedStorage(parsed.requester, parsed.reference);
        assertMutable(row);
        try {
            await this.dataSource.transaction(async (manager) => {
                const result = await manager.getRepository(StorageEntity).createQueryBuilder()
                    .update(StorageEntity)
                    .set({
                        ownerKind: parsed.owner.kind,
                        ownerId: parsed.owner.id,
                        aclJson: encodeAcl([parsed.owner]),
                        lastOperation: 'change_owner',
                        lastError: null,
                    })
                    .where('"id" = :id AND "status" NOT IN (:...statuses)', {
                        id: row.id,
                        statuses: ['deleting', 'deleted'],
                    })
                    .execute();
                if (result.affected !== 1) {
                    throw new StorageServiceError('not_active', 'Storage can no longer change owner.');
                }
            });
        } catch (error) {
            if (isUniqueConstraintError(error)) {
                throw new StorageServiceError(
                    'conflict',
                    `Storage "${row.name}" already exists for ${parsed.owner.kind}:${parsed.owner.id}.`,
                );
            }
            throw error;
        }
        return toStorageRecord(await this.requireStorageById(row.id));
    }

    async delete(input: StorageDeleteInput): Promise<StorageRecord> {
        const parsed = StorageDeleteInputSchema.parse(input);
        const row = await this.findReferencedStorage(parsed.requester, parsed.reference);
        const requested = await this.requestDeletionById(row.id, {
            kind: row.ownerKind,
            id: row.ownerId,
        });
        if (!requested) {
            throw new StorageServiceError('not_active', 'Storage changed before deletion could start.');
        }
        await this.finalizeDeletion(row.id);
        return toStorageRecord(await this.requireStorageById(row.id));
    }

    async resolveAndPin(input: StorageResolveAndPinInput): Promise<StoragePinLease> {
        const parsed = StorageResolveAndPinInputSchema.parse(input);
        const now = new Date();
        const pinId = randomUUID();
        const result = await this.dataSource.transaction(async (manager) => {
            const row = await findReferencedStorageWithManager(
                manager.getRepository(StorageEntity),
                parsed.requester,
                parsed.reference,
            );
            if (!row) throw notFound(parsed.reference);
            assertStorageAccess(row, parsed.requester);
            if (row.status !== 'active' || !row.backendRef) {
                throw new StorageServiceError(
                    'not_active',
                    `Storage "${parsed.reference.name}" is not active.`,
                );
            }
            if (parsed.access === 'readWrite') {
                const conflicting = await manager.getRepository(StorageLifecyclePinEntity)
                    .findOne({
                        where: {
                            storageId: row.id,
                            access: 'readWrite',
                            consumerId: Not(parsed.consumerId),
                            releasedAt: IsNull(),
                            expiresAt: MoreThan(now),
                        },
                        select: {id: true},
                    });
                if (conflicting) {
                    throw new StorageServiceError(
                        'conflict',
                        `Storage "${parsed.reference.name}" already has an active read-write `
                        + 'lifecycle pin held by another consumer.',
                    );
                }
            }
            await manager.getRepository(StorageLifecyclePinEntity).insert(createPinEntity({
                id: pinId,
                storageId: row.id,
                consumerId: parsed.consumerId,
                access: parsed.access,
                now,
            }));
            await manager.getRepository(StorageEntity).update(
                {id: row.id, status: 'active'},
                {lastUsedAt: now, lastOperation: 'pin', lastError: null},
            );
            return {
                storage: toStorageRecord(row),
                storageId: row.id,
                backendRef: row.backendRef,
            };
        });
        return this.createLease(pinId, result);
    }

    async renewPin(pinId: string): Promise<void> {
        const id = z.uuid().parse(pinId);
        const now = new Date();
        const renewed = await this.pins.createQueryBuilder()
            .update(StorageLifecyclePinEntity)
            .set({expiresAt: new Date(now.getTime() + STORAGE_PIN_LEASE_MS)})
            .where('"id" = :id AND "releasedAt" IS NULL AND "expiresAt" > :now', {id, now})
            .execute();
        if (renewed.affected !== 1) {
            throw new StorageServiceError('not_active', 'Storage lifecycle pin is no longer active.');
        }
    }

    async releasePin(pinId: string): Promise<void> {
        const id = z.uuid().parse(pinId);
        const pin = await this.pins.findOne({where: {id}});
        if (!pin || pin.releasedAt) return;
        const now = new Date();
        await this.pins.createQueryBuilder()
            .update(StorageLifecyclePinEntity)
            .set({releasedAt: now})
            .where('"id" = :id AND "releasedAt" IS NULL', {id})
            .execute();
        await this.finalizeDeletion(pin.storageId);
    }

    async recordCheckoutMetadata(input: {
        pinId: string;
        metadata: StorageCheckoutMetadata;
    }): Promise<void> {
        const parsed = StorageCheckoutMetadataSchema.parse(input.metadata);
        const metadata = StorageCheckoutMetadataSchema.parse({
            ...parsed,
            currentHeadSha: parsed.currentHeadSha ?? parsed.headSha,
        });
        await this.mutateCheckoutMetadata(input.pinId, 'checkout', () => metadata);
    }

    async recordNpmInstallReceipt(input: {
        pinId: string;
        receipt: StorageNpmInstallReceipt;
    }): Promise<void> {
        await this.updateCheckoutMetadata(input.pinId, 'install_npm_dependencies', (metadata) => ({
            ...metadata,
            lastNpmInstall: StorageNpmInstallReceiptSchema.parse(input.receipt),
        }));
    }

    async recordProjectCheckReceipt(input: {
        pinId: string;
        receipt: StorageProjectCheckReceipt;
    }): Promise<void> {
        const receipt = StorageProjectCheckReceiptSchema.parse(input.receipt);
        await this.updateCheckoutMetadata(input.pinId, 'run_project_check', (metadata) => ({
            ...metadata,
            lastProjectCheck: receipt,
        }));
    }

    async recordRepositoryPublicationReceipt(input: {
        pinId: string;
        receipt: StorageRepositoryPublicationReceipt;
    }): Promise<void> {
        const receipt = StorageRepositoryPublicationReceiptSchema.parse(input.receipt);
        await this.updateCheckoutMetadata(input.pinId, 'commit_and_push', (metadata) => ({
            ...metadata,
            currentHeadSha: receipt.commitSha,
            lastPublication: receipt,
        }));
    }

    async cleanupWorkflowStorages(workflowRunId: string): Promise<{
        requested: number;
        deleted: number;
        pending: number;
    }> {
        const id = z.string().trim().min(1).max(255).parse(workflowRunId);
        const ownedStorages = await this.storages.find({
            where: {
                ownerKind: 'workflow',
                ownerId: id,
                status: Not('deleted'),
            },
            order: {createdAt: 'ASC'},
        });
        const requestedIds: string[] = [];
        for (const storage of ownedStorages) {
            if (await this.requestDeletionById(storage.id, {kind: 'workflow', id}, true)) {
                requestedIds.push(storage.id);
            }
        }
        for (const storageId of requestedIds) {
            await this.finalizeDeletion(storageId);
        }
        const remaining = requestedIds.length === 0
            ? []
            : await this.storages.createQueryBuilder('storage')
                .where('storage.id IN (:...ids)', {ids: requestedIds})
                .getMany();
        const deleted = remaining.filter((storage) => storage.status === 'deleted').length;
        const requested = requestedIds.length;
        return {requested, deleted, pending: Math.max(0, requested - deleted)};
    }

    async releaseExpiredPins(now = new Date()): Promise<number> {
        const result = await this.pins.createQueryBuilder()
            .update(StorageLifecyclePinEntity)
            .set({releasedAt: now})
            .where('"releasedAt" IS NULL AND "expiresAt" <= :now', {now})
            .execute();
        return result.affected ?? 0;
    }

    async retryPendingDeletes(limit = 100): Promise<number> {
        const rows = await this.storages.find({
            where: {status: 'deleting'},
            order: {deletionRequestedAt: 'ASC', id: 'ASC'},
            take: Math.max(1, Math.min(500, Math.trunc(limit))),
        });
        let deleted = 0;
        for (const row of rows) {
            if (await this.finalizeDeletion(row.id)) deleted += 1;
        }
        return deleted;
    }

    async retryPendingCreates(limit = 100): Promise<number> {
        const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
        const rows = await this.storages.createQueryBuilder('storage')
            .where('storage.status = :creating', {creating: 'creating'})
            .orWhere('(storage.status = :error AND storage.lastOperation = :operation)', {
                error: 'error',
                operation: 'create',
            })
            .orderBy('storage.updatedAt', 'ASC')
            .addOrderBy('storage.id', 'ASC')
            .take(boundedLimit)
            .getMany();
        let activated = 0;
        for (const row of rows) {
            if (await this.retryPendingCreate(row.id)) activated += 1;
        }
        return activated;
    }

    async reconcileTerminalWorkflowStorages(limit = 100): Promise<number> {
        const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
        const rows = await this.dataSource.query<Array<{workflowRunId: unknown}>>(
            `SELECT DISTINCT storage."ownerId" AS "workflowRunId"
             FROM "storages" storage
             INNER JOIN "workflow_runs" workflow_run
               ON workflow_run."id" = storage."ownerId"
             WHERE workflow_run."status" IN ('completed', 'failed', 'cancelled')
               AND storage."ownerKind" = 'workflow'
               AND storage."status" <> 'deleted'
               AND ${terminalRetentionElapsedSql('storage')}
             ORDER BY storage."ownerId" ASC
             LIMIT ?`,
            [new Date().toISOString(), boundedLimit],
        );
        let requested = 0;
        for (const row of rows) {
            if (typeof row.workflowRunId !== 'string') continue;
            const result = await this.cleanupWorkflowStorages(row.workflowRunId);
            requested += result.requested;
        }
        return requested;
    }

    async purgeDeletedHistory(cutoff: Date, limit = 500): Promise<number> {
        const parsedCutoff = z.date().parse(cutoff);
        const rows = await this.storages.find({
            select: {id: true},
            where: {
                status: 'deleted',
                deletedAt: LessThanOrEqual(parsedCutoff),
            },
            order: {deletedAt: 'ASC', id: 'ASC'},
            take: Math.max(1, Math.min(1_000, Math.trunc(limit))),
        });
        if (rows.length === 0) return 0;
        const ids = rows.map((row) => row.id);
        await this.dataSource.transaction(async (manager) => {
            await manager.getRepository(StorageLifecyclePinEntity).createQueryBuilder()
                .delete()
                .where('"storageId" IN (:...ids)', {ids})
                .execute();
            await manager.getRepository(StorageEntity).createQueryBuilder()
                .delete()
                .where('"id" IN (:...ids) AND "status" = :status AND "deletedAt" <= :cutoff', {
                    ids,
                    status: 'deleted',
                    cutoff: parsedCutoff,
                })
                .execute();
        });
        return ids.length;
    }

    private createLease(
        pinId: string,
        resolved: {storageId: string; backendRef: string; storage: StorageRecord},
    ): StoragePinLease {
        let released = false;
        const leaseLoss = new AbortController();
        const loseLease = (error: unknown): void => {
            clearInterval(timer);
            if (!leaseLoss.signal.aborted) {
                leaseLoss.abort(error instanceof Error
                    ? error
                    : new StorageServiceError(
                        'not_active',
                        'Storage lifecycle pin renewal failed.',
                    ));
            }
        };
        const renew = async (): Promise<void> => {
            if (released) {
                const error = new StorageServiceError(
                    'not_active',
                    'Storage lifecycle pin has already been released.',
                );
                loseLease(error);
                throw error;
            }
            if (leaseLoss.signal.aborted) {
                throw leaseLoss.signal.reason instanceof Error
                    ? leaseLoss.signal.reason
                    : new StorageServiceError(
                        'not_active',
                        'Storage lifecycle pin is no longer active.',
                    );
            }
            try {
                await this.renewPin(pinId);
            } catch (error) {
                loseLease(error);
                throw error;
            }
        };
        const timer = setInterval(() => {
            void renew().catch((error: unknown) => {
                this.logger.warn(`Failed to renew storage lifecycle pin ${pinId}: ${persistableError(error)}`);
            });
        }, STORAGE_PIN_RENEW_INTERVAL_MS);
        timer.unref();
        const release = async (): Promise<void> => {
            if (released) return;
            released = true;
            clearInterval(timer);
            await this.releasePin(pinId);
        };
        return {
            pinId,
            storageId: resolved.storageId,
            backendRef: resolved.backendRef,
            storage: resolved.storage,
            signal: leaseLoss.signal,
            renew,
            release,
        };
    }

    private async findReferencedStorage(
        requester: StorageRequester,
        reference: StorageReference,
    ): Promise<StorageEntity> {
        const row = await findReferencedStorageWithManager(this.storages, requester, reference);
        if (!row) throw notFound(reference);
        assertStorageAccess(row, requester);
        return row;
    }

    private async updateCheckoutMetadata(
        rawPinId: string,
        operation: string,
        update: (metadata: StorageCheckoutMetadata) => StorageCheckoutMetadata,
    ): Promise<void> {
        await this.mutateCheckoutMetadata(rawPinId, operation, (metadata) => {
            if (metadata === null) {
                throw new StorageServiceError(
                    'not_active',
                    `Storage ${operation} requires exact checkout metadata.`,
                );
            }
            return update(metadata);
        });
    }

    private async mutateCheckoutMetadata(
        rawPinId: string,
        operation: string,
        update: (metadata: StorageCheckoutMetadata | null) => StorageCheckoutMetadata,
    ): Promise<void> {
        const pinId = z.uuid().parse(rawPinId);
        const now = new Date();
        const pin = await this.pins.createQueryBuilder('pin')
            .where('pin.id = :pinId', {pinId})
            .andWhere('pin.releasedAt IS NULL')
            .andWhere('pin.expiresAt > :now', {now})
            .getOne();
        if (!pin) {
            throw new StorageServiceError('not_active', 'Storage lifecycle pin is no longer active.');
        }
        if (pin.access !== 'readWrite') {
            throw new StorageServiceError(
                'forbidden',
                'A read-only storage lifecycle pin cannot mutate checkout metadata.',
            );
        }
        let expectedCheckout: string | null | undefined;
        for (let attempt = 0; attempt < 3; attempt++) {
            const storage = await this.storages.findOne({where: {id: pin.storageId}});
            if (storage === null || !isMetadataMutableStatus(storage.status)) {
                throw new StorageServiceError('not_active', 'Storage is no longer available.');
            }
            const metadata = decodeCheckoutMetadata(storage.checkoutMetadataJson);
            const checkout = metadata === null ? null : checkoutMetadataIdentity(metadata);
            if (expectedCheckout !== undefined && checkout !== expectedCheckout) {
                throw new StorageServiceError(
                    'conflict',
                    `Storage ${operation} cannot attach a receipt to a changed checkout.`,
                );
            }
            expectedCheckout = checkout;
            const next = StorageCheckoutMetadataSchema.parse(update(metadata));
            const previousJson = storage.checkoutMetadataJson;
            const query = this.storages.createQueryBuilder()
                .update(StorageEntity)
                .set({
                    checkoutMetadataJson: JSON.stringify(next),
                    lastOperation: operation,
                    lastError: null,
                    lastUsedAt: now,
                })
                .where('"id" = :storageId AND "status" IN (:...statuses)', {
                    storageId: pin.storageId,
                    statuses: ['active', 'deleting'],
                })
                .andWhere(
                    `EXISTS (
                        SELECT 1
                        FROM "storage_lifecycle_pins" AS "pin"
                        WHERE "pin"."id" = :pinId
                          AND "pin"."storageId" = "storages"."id"
                          AND "pin"."access" = :access
                          AND "pin"."releasedAt" IS NULL
                          AND "pin"."expiresAt" > :now
                    )`,
                    {pinId, access: 'readWrite', now},
                );
            if (previousJson === null) {
                query.andWhere('"checkoutMetadataJson" IS NULL');
            } else {
                query.andWhere('"checkoutMetadataJson" = :previousJson', {previousJson});
            }
            const result = await query.execute();
            if (result.affected === 1) return;
        }
        throw new StorageServiceError(
            'conflict',
            `Storage ${operation} metadata changed concurrently; retry the action from its durable journal.`,
        );
    }

    private async requestDeletionById(
        storageId: string,
        expectedOwner?: StorageOwner,
        workflowCleanup = false,
    ): Promise<boolean> {
        const now = new Date();
        const query = this.storages.createQueryBuilder()
            .update(StorageEntity)
            .set({
                status: 'deleting',
                deletionRequestedAt: now,
                lastOperation: 'delete',
                lastError: null,
            })
            .where('"id" = :storageId AND "status" <> :deleted', {
                storageId,
                deleted: 'deleted',
            });
        if (expectedOwner) {
            query.andWhere('"ownerKind" = :ownerKind AND "ownerId" = :ownerId', {
                ownerKind: expectedOwner.kind,
                ownerId: expectedOwner.id,
            });
        }
        if (workflowCleanup) {
            query.andWhere(terminalRetentionElapsedSql('storages', ':retentionNow'), {
                retentionNow: now.toISOString(),
            });
        }
        const result = await query.execute();
        return result.affected === 1;
    }

    private async retryPendingCreate(storageId: string): Promise<boolean> {
        const now = new Date();
        const pinId = randomUUID();
        const pinned = await this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(StorageEntity);
            const row = await repository.findOne({where: {id: storageId}});
            if (!row || (row.status !== 'creating' && !(row.status === 'error' && row.lastOperation === 'create'))) {
                return false;
            }
            const currentDigest = digestBackendConfig(this.dockerBackend.getConfig());
            if (row.backendConfigDigest !== currentDigest) {
                await repository.update(
                    {id: storageId},
                    {
                        status: 'error',
                        lastOperation: 'create_config_mismatch',
                        lastError: 'Docker storage configuration changed before creation reconciliation.',
                    },
                );
                return false;
            }
            await repository.update(
                {id: storageId},
                {status: 'creating', lastOperation: 'create', lastError: null},
            );
            await manager.getRepository(StorageLifecyclePinEntity).insert(createPinEntity({
                id: pinId,
                storageId,
                consumerId: `storage-create-reconcile:${storageId}`,
                access: 'readWrite',
                now,
            }));
            return true;
        });
        if (!pinned) return false;
        try {
            await this.dockerBackend.create(storageId);
            const result = await this.storages.createQueryBuilder()
                .update(StorageEntity)
                .set({status: 'active', lastOperation: 'create', lastError: null})
                .where('"id" = :storageId AND "status" = :status', {
                    storageId,
                    status: 'creating',
                })
                .execute();
            return result.affected === 1;
        } catch (error) {
            await this.storages.createQueryBuilder()
                .update(StorageEntity)
                .set({status: 'error', lastOperation: 'create', lastError: persistableError(error)})
                .where('"id" = :storageId AND "status" = :status', {
                    storageId,
                    status: 'creating',
                })
                .execute();
            return false;
        } finally {
            await this.releasePin(pinId);
        }
    }

    private async finalizeDeletion(storageId: string): Promise<boolean> {
        await this.releaseExpiredPins();
        const row = await this.storages.findOne({where: {id: storageId}});
        if (!row || row.status !== 'deleting') return row?.status === 'deleted';
        const activePins = await this.pins.createQueryBuilder('pin')
            .where('pin.storageId = :storageId', {storageId})
            .andWhere('pin.releasedAt IS NULL')
            .andWhere('pin.expiresAt > :now', {now: new Date()})
            .getCount();
        if (activePins > 0) return false;
        try {
            if (row.backendRef) await this.dockerBackend.delete(row.backendRef, row.id);
        } catch (error) {
            await this.storages.createQueryBuilder()
                .update(StorageEntity)
                .set({lastOperation: 'delete', lastError: persistableError(error)})
                .where('"id" = :storageId AND "status" = :status', {
                    storageId,
                    status: 'deleting',
                })
                .execute();
            return false;
        }
        const now = new Date();
        const result = await this.storages.createQueryBuilder()
            .update(StorageEntity)
            .set({
                status: 'deleted',
                deletedAt: now,
                lastOperation: 'delete',
                lastError: null,
            })
            .where('"id" = :storageId AND "status" = :status', {
                storageId,
                status: 'deleting',
            })
            .execute();
        return result.affected === 1;
    }

    private async requireStorageById(id: string): Promise<StorageEntity> {
        const row = await this.storages.findOne({where: {id}});
        if (!row) throw new StorageServiceError('not_found', 'Storage no longer exists.');
        return row;
    }
}

function deriveDefaultOwner(requester: StorageRequester): StorageOwner | null {
    if (requester.workflowRunId) return {kind: 'workflow', id: requester.workflowRunId};
    if (requester.agentId) return {kind: 'agent', id: requester.agentId};
    if (requester.userId) return {kind: 'user', id: requester.userId};
    if (requester.teamId) return {kind: 'team', id: requester.teamId};
    return null;
}

function requesterPrincipals(requester: StorageRequester): StorageOwner[] {
    const principals: StorageOwner[] = [];
    if (requester.workflowRunId) principals.push({kind: 'workflow', id: requester.workflowRunId});
    if (requester.agentId) principals.push({kind: 'agent', id: requester.agentId});
    if (requester.userId) principals.push({kind: 'user', id: requester.userId});
    if (requester.teamId) principals.push({kind: 'team', id: requester.teamId});
    return principals;
}

function assertDestinationOwnerAllowed(requester: StorageRequester, owner: StorageOwner | null): asserts owner is StorageOwner {
    if (!owner) {
        throw new StorageServiceError('invalid_owner', 'Storage owner cannot be inferred from the requester.');
    }
    if (requester.admin === true) return;
    if (!requesterPrincipals(requester).some((principal) => ownerKey(principal) === ownerKey(owner))) {
        throw new StorageServiceError(
            'invalid_owner',
            `Storage owner ${owner.kind}:${owner.id} is outside the requester context.`,
        );
    }
}

function applyAccessFilter(
    query: ReturnType<Repository<StorageEntity>['createQueryBuilder']>,
    requester: StorageRequester,
): void {
    if (requester.admin === true) return;
    const principals = requesterPrincipals(requester);
    if (principals.length === 0) {
        query.andWhere('1 = 0');
        return;
    }
    query.andWhere(new Brackets((acl) => {
        principals.forEach((principal, index) => {
            const condition = `EXISTS (
                SELECT 1
                FROM json_each(storage.aclJson) AS storage_acl_${index}
                WHERE json_extract(storage_acl_${index}.value, '$.kind') = :aclKind${index}
                  AND json_extract(storage_acl_${index}.value, '$.id') = :aclId${index}
            )`;
            const parameters = {
                [`aclKind${index}`]: principal.kind,
                [`aclId${index}`]: principal.id,
            };
            if (index === 0) acl.where(condition, parameters);
            else acl.orWhere(condition, parameters);
        });
    }));
}

async function findReferencedStorageWithManager(
    repository: Repository<StorageEntity>,
    requester: StorageRequester,
    reference: StorageReference,
): Promise<StorageEntity | null> {
    const owner = reference.owner ?? deriveDefaultOwner(requester);
    if (!owner) {
        throw new StorageServiceError('invalid_owner', 'Storage owner cannot be inferred from the requester.');
    }
    const query = repository.createQueryBuilder('storage')
        .where('storage.ownerKind = :ownerKind', {ownerKind: owner.kind})
        .andWhere('storage.ownerId = :ownerId', {ownerId: owner.id})
        .andWhere('storage.normalizedName = :normalizedName', {
            normalizedName: normalizeStorageName(reference.name),
        })
        .andWhere('storage.status <> :deleted', {deleted: 'deleted'});
    if (reference.id !== undefined) {
        query.andWhere('storage.id = :storageId', {storageId: reference.id});
    }
    return query
        .orderBy('storage.createdAt', 'DESC')
        .addOrderBy('storage.id', 'DESC')
        .getOne();
}

function assertStorageAccess(row: StorageEntity, requester: StorageRequester): void {
    if (requester.admin === true) return;
    const allowed = new Set(decodeAcl(row.aclJson).map(ownerKey));
    if (requesterPrincipals(requester).some((principal) => allowed.has(ownerKey(principal)))) return;
    throw new StorageServiceError('forbidden', 'Storage is outside the requester access scope.');
}

function assertMutable(row: StorageEntity): void {
    if (row.status === 'deleting' || row.status === 'deleted' || row.status === 'creating') {
        throw new StorageServiceError('not_active', `Storage "${row.name}" cannot be modified in status ${row.status}.`);
    }
}

function createPinEntity(input: {
    id: string;
    storageId: string;
    consumerId: string;
    access: StorageAccessMode;
    now: Date;
}): StorageLifecyclePinEntity {
    const pin = new StorageLifecyclePinEntity();
    pin.id = input.id;
    pin.storageId = input.storageId;
    pin.consumerId = input.consumerId;
    pin.access = input.access;
    pin.acquiredAt = input.now;
    pin.expiresAt = new Date(input.now.getTime() + STORAGE_PIN_LEASE_MS);
    pin.releasedAt = null;
    return pin;
}

function toStorageRecord(row: StorageEntity): StorageRecord {
    return {
        id: row.id,
        name: row.name,
        description: row.description,
        type: row.type,
        owner: {kind: row.ownerKind, id: row.ownerId},
        creator: {kind: row.creatorKind, id: row.creatorId},
        status: row.status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
        lastUsedAt: row.lastUsedAt,
        lastError: row.lastError,
        checkoutMetadata: decodeCheckoutMetadata(row.checkoutMetadataJson),
        postTerminalRetentionMs: row.postTerminalRetentionMs,
    };
}

function terminalRetentionElapsedSql(
    storageAlias: 'storage' | 'storages',
    nowParameter = '?',
): string {
    return `("${storageAlias}"."postTerminalRetentionMs" = 0 OR EXISTS (
        SELECT 1 FROM "workflow_runs" retention_run
        WHERE retention_run."id" = "${storageAlias}"."ownerId"
          AND retention_run."status" IN ('completed', 'failed', 'cancelled')
          AND julianday(retention_run."finishedAt")
              + "${storageAlias}"."postTerminalRetentionMs" / 86400000.0 <= julianday(${nowParameter})
    ))`;
}

function decodeCheckoutMetadata(value: string | null): StorageCheckoutMetadata | null {
    if (!value) return null;
    try {
        return StorageCheckoutMetadataSchema.parse(JSON.parse(value) as unknown);
    } catch {
        return null;
    }
}

function checkoutMetadataIdentity(metadata: StorageCheckoutMetadata): string {
    return JSON.stringify({
        repositoryIdentity: metadata.repositoryIdentity,
        repositoryUrl: metadata.repositoryUrl,
        baseRef: metadata.baseRef,
        baseSha: metadata.baseSha,
        headRef: metadata.headRef,
        headSha: metadata.headSha,
        connectionBindingRef: metadata.connectionBindingRef ?? null,
    });
}

function isMetadataMutableStatus(status: StorageEntity['status']): boolean {
    return status === 'active' || status === 'deleting';
}

function encodeAcl(owners: readonly StorageOwner[]): string {
    return JSON.stringify(uniqueOwners(owners).sort((left, right) => ownerKey(left).localeCompare(ownerKey(right))));
}

function decodeAcl(value: string): StorageOwner[] {
    try {
        return StorageAclSchema.parse(JSON.parse(value) as unknown);
    } catch {
        return [];
    }
}

function uniqueOwners(owners: readonly StorageOwner[]): StorageOwner[] {
    const unique = new Map<string, StorageOwner>();
    for (const owner of owners) unique.set(ownerKey(owner), owner);
    return [...unique.values()];
}

function ownerKey(owner: StorageOwner): string {
    return `${owner.kind}:${owner.id}`;
}

function normalizeStorageName(name: string): string {
    return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

function digestBackendConfig(value: unknown): string {
    return createHash('sha256').update(stableJson(value)).digest('hex');
}

function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.entries(value as Record<string, unknown>)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
            .join(',')}}`;
    }
    const serialized: unknown = JSON.stringify(value);
    return typeof serialized === 'string' ? serialized : 'null';
}

function persistableError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.slice(0, MAX_PERSISTED_ERROR_LENGTH);
}

function notFound(reference: StorageReference): StorageServiceError {
    return new StorageServiceError('not_found', `Storage "${reference.name}" was not found.`);
}

function isUniqueConstraintError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    return /UNIQUE constraint failed|SQLITE_CONSTRAINT.*UNIQUE/i.test(error.message);
}
