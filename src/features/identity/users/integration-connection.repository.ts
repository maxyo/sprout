import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {
    IntegrationConnectionAliasSchema,
    IntegrationConnectionCapabilitySchema,
    IntegrationConnectionPackageBindingSchema,
    IntegrationConnectionRefSchema,
    IntegrationConnectionScopeSchema,
    IntegrationProviderIdSchema,
    type IntegrationConnectionPackageBinding,
    type IntegrationConnectionScope,
} from '@sprout/sdk';
import {EntityManager, Repository} from 'typeorm';
import {z} from 'zod';
import {TokenCipherService} from '../auth/token-cipher.service';
import {
    IntegrationConnectionEntity,
    type IntegrationConnectionState,
} from './entities/integration-connection.entity';

export type ConnectionChangeActor = {userId: string; teamId: string | null};

type JsonPrimitive = boolean | number | string | null;
export type IntegrationCredentialMaterial =
    | JsonPrimitive
    | IntegrationCredentialMaterial[]
    | {[key: string]: IntegrationCredentialMaterial};

export type IntegrationCredentialSnapshot = {
    credential: IntegrationCredentialMaterial;
    updatedAt: Date;
};

const JsonValueSchema: z.ZodType<IntegrationCredentialMaterial> = z.lazy(() => z.union([
    z.string().max(262_144),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema).max(1_024),
    z.record(z.string().min(1).max(128), JsonValueSchema),
]));

export const IntegrationCredentialMaterialSchema = z
    .record(z.string().min(1).max(128), JsonValueSchema)
    .superRefine((value, ctx) => {
        if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 262_144) {
            ctx.addIssue({code: 'custom', message: 'Credential material exceeds the storage limit.'});
        }
    });

// The integration declares the real shape; the repository only guarantees that
// what it stores is bounded JSON, because it cannot know any provider's schema.
export const IntegrationConnectionConfigSchema = z
    .record(z.string().min(1).max(128), JsonValueSchema)
    .superRefine((value, ctx) => {
        if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 262_144) {
            ctx.addIssue({code: 'custom', message: 'Connection config exceeds the storage limit.'});
        }
    });

export type IntegrationConnectionConfigMaterial = z.infer<typeof IntegrationConnectionConfigSchema>;

const ConnectionStateSchema = z.enum(['enabled', 'disabled', 'unavailable']);
const PersistedConnectionStateSchema = z.enum(['enabled', 'disabled', 'unavailable']);
const IdSchema = z.string().trim().min(1).max(128);
const IdempotencyKeySchema = z.string().trim().min(8).max(255);
export const ConnectionGrantsSchema = z.object({
    allowedUserIds: z.array(IdSchema).max(256).default([]),
    allowedWorkflowNames: z.array(z.string().trim().min(1).max(200)).max(256).default([]),
}).strict();
export const CapabilitiesSchema = z.array(IntegrationConnectionCapabilitySchema).max(128)
    .transform((values) => [...new Set(values)].sort());
export {IntegrationConnectionPackageBindingSchema};
export type {IntegrationConnectionPackageBinding};

export const IntegrationConnectionCreateInputSchema = z.object({
    provider: IntegrationProviderIdSchema,
    packageBinding: IntegrationConnectionPackageBindingSchema,
    scope: IntegrationConnectionScopeSchema,
    connectionAlias: IntegrationConnectionAliasSchema,
    state: ConnectionStateSchema.default('enabled'),
    capabilities: CapabilitiesSchema,
    grants: ConnectionGrantsSchema,
    credential: IntegrationCredentialMaterialSchema,
    config: IntegrationConnectionConfigSchema,
    idempotencyKey: IdempotencyKeySchema,
}).strict();

export const IntegrationConnectionUpdateInputSchema = z.object({
    connectionAlias: IntegrationConnectionAliasSchema.optional(),
    state: ConnectionStateSchema.optional(),
    capabilities: CapabilitiesSchema.optional(),
    grants: ConnectionGrantsSchema.optional(),
    credential: IntegrationCredentialMaterialSchema.optional(),
    config: IntegrationConnectionConfigSchema.optional(),
}).strict().refine(value => Object.keys(value).length > 0, 'At least one change is required.');
export type IntegrationConnectionUpdateInput = z.input<typeof IntegrationConnectionUpdateInputSchema>;

export type IntegrationConnectionCreateInput = z.input<typeof IntegrationConnectionCreateInputSchema>;
export type IntegrationConnectionGrants = z.infer<typeof ConnectionGrantsSchema>;

export type InternalIntegrationConnectionRecord = {
    connectionId: string;
    connectionRef: string;
    provider: string;
    packageBinding: IntegrationConnectionPackageBinding;
    scope: IntegrationConnectionScope;
    normalizedAlias: string;
    state: IntegrationConnectionState;
    stateChangedAt: Date;
    capabilities: readonly string[];
    grants: IntegrationConnectionGrants;
    config: IntegrationConnectionConfigMaterial;
    createdAt: Date;
    updatedAt: Date;
};

export type IntegrationConnectionRepositoryErrorCode = 'connection_conflict' | 'connection_unavailable';

export class IntegrationConnectionRepositoryError extends Error {
    constructor(readonly code: IntegrationConnectionRepositoryErrorCode) {
        super(code === 'connection_conflict'
            ? 'The integration connection conflicts with an existing reserved identity.'
            : 'The integration connection is unavailable.');
        this.name = 'IntegrationConnectionRepositoryError';
    }
}

class ConnectionRefCollisionError extends Error {}

@Injectable()
export class IntegrationConnectionRepository {
    constructor(
        @InjectRepository(IntegrationConnectionEntity)
        private readonly repo: Repository<IntegrationConnectionEntity>,
        private readonly cipher: TokenCipherService,
    ) {}

    async create(input: IntegrationConnectionCreateInput, actor?: ConnectionChangeActor): Promise<InternalIntegrationConnectionRecord> {
        return this.createInternal(input, undefined, actor);
    }

    async importConnection(input: IntegrationConnectionCreateInput & {connectionRef: string}): Promise<InternalIntegrationConnectionRecord> {
        const {connectionRef, ...createInput} = input;
        const ref = IntegrationConnectionRefSchema.parse(connectionRef);
        const record = await this.createInternal(createInput, ref);
        if (record.connectionRef !== ref) throw new IntegrationConnectionRepositoryError('connection_conflict');
        return record;
    }

    private async createInternal(input: IntegrationConnectionCreateInput, importedRef?: string, actor?: ConnectionChangeActor): Promise<InternalIntegrationConnectionRecord> {
        const parsed = IntegrationConnectionCreateInputSchema.parse(input);
        const normalizedAlias = normalizeConnectionAlias(parsed.connectionAlias);
        const requestFingerprint = fingerprintCreateRequest({
            provider: parsed.provider,
            packageBinding: parsed.packageBinding,
            scope: parsed.scope,
            normalizedAlias,
            state: parsed.state,
            capabilities: parsed.capabilities,
            grants: parsed.grants,
            config: parsed.config,
        });
        const credentialCiphertext = this.cipher.encrypt(stableJson(parsed.credential));
        const configCiphertext = this.cipher.encrypt(stableJson(parsed.config));

        for (let refAttempt = 0; refAttempt < 5; refAttempt += 1) {
            const entity = this.repo.create({
                id: randomUUID(),
                connectionRef: importedRef ?? createConnectionRef(),
                provider: parsed.provider,
                packageName: parsed.packageBinding.packageName,
                packageVersion: parsed.packageBinding.packageVersion,
                credentialSchemaVersion: parsed.packageBinding.credentialSchemaVersion,
                configRevision: parsed.packageBinding.configRevision,
                ownerKind: parsed.scope.kind,
                ownerId: parsed.scope.id,
                normalizedAlias,
                state: parsed.state,
                stateChangedAt: new Date(),
                capabilitiesJson: stableJson(parsed.capabilities),
                grantsJson: stableJson(parsed.grants),
                credentialCiphertext,
                configCiphertext,
                idempotencyKey: parsed.idempotencyKey,
                requestFingerprint,
            });
            try {
                return await retrySqliteBusy(() =>
                    this.repo.manager.transaction(async manager => {
                        const result = await this.insertCreateCandidate(entity, stableJson(parsed.credential), manager);
                        if (actor && result.connectionId === entity.id) await recordConnectionChange(manager, result, actor, 'created', Object.keys(parsed));
                        return result;
                    }));
            } catch (error) {
                if (error instanceof ConnectionRefCollisionError) {
                    if (importedRef) throw new IntegrationConnectionRepositoryError('connection_conflict');
                    continue;
                }
                throw error;
            }
        }
        throw new IntegrationConnectionRepositoryError('connection_unavailable');
    }

    async findByRef(connectionRef: string): Promise<InternalIntegrationConnectionRecord | null> {
        const parsedRef = IntegrationConnectionRefSchema.parse(connectionRef);
        const row = await this.repo.findOne({where: {connectionRef: parsedRef}});
        return row ? this.toRecord(row) : null;
    }

    async listActive(
        scope: IntegrationConnectionScope,
        provider: string,
    ): Promise<InternalIntegrationConnectionRecord[]> {
        const parsedScope = IntegrationConnectionScopeSchema.parse(scope);
        const parsedProvider = IntegrationProviderIdSchema.parse(provider);
        const rows = await this.repo.find({
            where: {
                ownerKind: parsedScope.kind,
                ownerId: parsedScope.id,
                provider: parsedProvider,
            },
            order: {createdAt: 'ASC', id: 'ASC'},
        });
        return rows.map((row) => this.toRecord(row));
    }

    async listActiveForUser(userId: string): Promise<InternalIntegrationConnectionRecord[]> {
        const parsedUserId = IdSchema.parse(userId);
        const rows = await this.repo.find({
            where: {
                ownerKind: 'user',
                ownerId: parsedUserId,
            },
            order: {createdAt: 'ASC', id: 'ASC'},
        });
        return rows.map((row) => this.toRecord(row));
    }

    async listForScope(scope: IntegrationConnectionScope): Promise<InternalIntegrationConnectionRecord[]> {
        const parsed = IntegrationConnectionScopeSchema.parse(scope);
        const rows = await this.repo.find({
            where: {ownerKind: parsed.kind, ownerId: parsed.id},
            order: {createdAt: 'ASC', id: 'ASC'},
        });
        return rows.map(row => this.toRecord(row));
    }

    async update(
        connectionRef: string,
        expectedUpdatedAt: Date,
        input: IntegrationConnectionUpdateInput,
        actor?: ConnectionChangeActor,
    ): Promise<InternalIntegrationConnectionRecord | null> {
        const ref = IntegrationConnectionRefSchema.parse(connectionRef);
        const expected = validDate(expectedUpdatedAt);
        const parsed = IntegrationConnectionUpdateInputSchema.parse(input);
        const updatedAt = nextConnectionVersion(expected);
        try {
            const result = await retrySqliteBusy(() => this.repo.manager.transaction(async manager => {
                const result = await manager.getRepository(IntegrationConnectionEntity).createQueryBuilder()
                .update(IntegrationConnectionEntity)
                .set({
                    updatedAt,
                    ...(parsed.connectionAlias === undefined ? {} : {normalizedAlias: normalizeConnectionAlias(parsed.connectionAlias)}),
                    ...(parsed.state === undefined ? {} : {state: parsed.state, stateChangedAt: updatedAt}),
                    ...(parsed.capabilities === undefined ? {} : {capabilitiesJson: stableJson(parsed.capabilities)}),
                    ...(parsed.grants === undefined ? {} : {grantsJson: stableJson(parsed.grants)}),
                    ...(parsed.config === undefined ? {} : {configCiphertext: this.cipher.encrypt(stableJson(parsed.config))}),
                    ...(parsed.credential === undefined ? {} : {credentialCiphertext: this.cipher.encrypt(stableJson(parsed.credential))}),
                })
                .where('"connectionRef" = :ref', {ref})
                .andWhere(`strftime('%Y-%m-%d %H:%M:%f', "updatedAt") = strftime('%Y-%m-%d %H:%M:%f', :expected)`, {expected})
                .execute();
                const record = result.affected === 1 ? await this.findByRef(ref) : null;
                if (record && actor) await recordConnectionChange(manager, record, actor, 'updated', Object.keys(parsed));
                return record;
            }));
            return result;
        } catch (error) {
            if (isUniqueConstraintError(error)) throw new IntegrationConnectionRepositoryError('connection_conflict');
            throw error;
        }
    }

    async replaceCredential(
        connectionId: string,
        expectedUpdatedAt: Date,
        credential: IntegrationCredentialMaterial,
        actor?: ConnectionChangeActor,
    ): Promise<InternalIntegrationConnectionRecord | null> {
        const parsedId = IdSchema.parse(connectionId);
        const parsedCredential = IntegrationCredentialMaterialSchema.parse(credential);
        const parsedExpectedUpdatedAt = validDate(expectedUpdatedAt);
        const updatedAt = nextConnectionVersion(parsedExpectedUpdatedAt);
        return retrySqliteBusy(() => this.repo.manager.transaction(async manager => {
            const repo = manager.getRepository(IntegrationConnectionEntity);
            const result = await repo.createQueryBuilder()
                .update(IntegrationConnectionEntity)
                .set({
                    credentialCiphertext: this.cipher.encrypt(stableJson(parsedCredential)),
                    updatedAt,
                })
                .where('"id" = :id', {id: parsedId})
                .andWhere(
                    `strftime('%Y-%m-%d %H:%M:%f', "updatedAt") = `
                    + `strftime('%Y-%m-%d %H:%M:%f', :expectedUpdatedAt)`,
                    {expectedUpdatedAt: parsedExpectedUpdatedAt},
                )
                .andWhere('"state" = :state', {state: 'enabled'})
                .execute();
            if (result.affected !== 1) return null;
            const row = await repo.findOne({where: {id: parsedId}});
            const record = row ? this.toRecord(row) : null;
            if (record && actor) await recordConnectionChange(manager, record, actor, 'updated', ['credential']);
            return record;
        }));
    }

    /**
     * Disconnecting removes the row outright. A retained marker would keep the
     * owner's alias reserved forever -- the uniqueness index spans every row --
     * so the next connection under the same name could not be created and had
     * to invent a suffixed alias instead.
     */
    async remove(
        connectionRef: string,
        expectedUpdatedAt?: Date,
        actor?: ConnectionChangeActor,
    ): Promise<InternalIntegrationConnectionRecord | null> {
        const parsedRef = IntegrationConnectionRefSchema.parse(connectionRef);
        const parsedExpectedUpdatedAt = expectedUpdatedAt === undefined
            ? undefined
            : validDate(expectedUpdatedAt);
        return retrySqliteBusy(() => this.repo.manager.transaction(async (manager) => {
            const connections = manager.getRepository(IntegrationConnectionEntity);
            const row = await connections.findOne({where: {connectionRef: parsedRef}});
            if (!row) return null;
            const record = this.toRecord(row);
            const deletion = connections.createQueryBuilder()
                .delete()
                .from(IntegrationConnectionEntity)
                .where('"connectionRef" = :connectionRef', {connectionRef: parsedRef});
            if (parsedExpectedUpdatedAt !== undefined) {
                deletion.andWhere(
                    `strftime('%Y-%m-%d %H:%M:%f', "updatedAt") = `
                    + `strftime('%Y-%m-%d %H:%M:%f', :expectedUpdatedAt)`,
                    {expectedUpdatedAt: parsedExpectedUpdatedAt},
                );
            }
            const result = await deletion.execute();
            if (result.affected !== 1) return null;
            if (actor) await recordConnectionChange(manager, record, actor, 'deleted', []);
            return record;
        }));
    }

    async readCredential(connectionId: string): Promise<IntegrationCredentialMaterial> {
        return (await this.readCredentialSnapshot(connectionId)).credential;
    }

    async readCredentialSnapshot(
        connectionId: string,
        expectedBinding?: IntegrationConnectionPackageBinding,
    ): Promise<IntegrationCredentialSnapshot> {
        const parsedId = IdSchema.parse(connectionId);
        const parsedBinding = expectedBinding === undefined
            ? undefined
            : IntegrationConnectionPackageBindingSchema.parse(expectedBinding);
        const row = await this.repo.findOne({
            select: {
                id: true,
                credentialCiphertext: true,
                updatedAt: true,
                packageName: true,
                packageVersion: true,
                credentialSchemaVersion: true,
                configRevision: true,
            },
            where: {id: parsedId, state: 'enabled'},
        });
        if (!row) throw new IntegrationConnectionRepositoryError('connection_unavailable');
        if (
            parsedBinding !== undefined
            && (
                row.packageName !== parsedBinding.packageName
                || row.packageVersion !== parsedBinding.packageVersion
                || row.credentialSchemaVersion !== parsedBinding.credentialSchemaVersion
                || row.configRevision !== parsedBinding.configRevision
            )
        ) {
            await retrySqliteBusy(() => this.repo.createQueryBuilder()
                .delete()
                .from(IntegrationConnectionEntity)
                .where('"id" = :id', {id: parsedId})
                .andWhere('"state" = :state', {state: 'enabled'})
                .execute());
            throw new IntegrationConnectionRepositoryError('connection_unavailable');
        }
        const plaintext = this.cipher.decrypt(row.credentialCiphertext);
        return {
            credential: IntegrationCredentialMaterialSchema.parse(parseJson(plaintext)),
            updatedAt: validDate(row.updatedAt),
        };
    }

    private async insertCreateCandidate(
        entity: IntegrationConnectionEntity,
        credentialPlaintext: string,
        manager: EntityManager,
    ): Promise<InternalIntegrationConnectionRecord> {
        const connections = manager.getRepository(IntegrationConnectionEntity);
        try {
            await connections.insert(entity);
            const inserted = await connections.findOneByOrFail({id: entity.id});
            return this.toRecord(inserted);
        } catch (error) {
            if (!isUniqueConstraintError(error)) throw error;
            const idempotent = await connections.findOne({
                where: {
                    ownerKind: entity.ownerKind,
                    ownerId: entity.ownerId,
                    provider: entity.provider,
                    idempotencyKey: entity.idempotencyKey,
                },
            });
            if (idempotent) {
                if (idempotent.requestFingerprint !== entity.requestFingerprint) {
                    throw new IntegrationConnectionRepositoryError('connection_conflict');
                }
                const persistedCredential = this.cipher.decrypt(idempotent.credentialCiphertext);
                if (!sameSecretValue(persistedCredential, credentialPlaintext)) {
                    throw new IntegrationConnectionRepositoryError('connection_conflict');
                }
                return this.toRecord(idempotent);
            }
            const aliasReserved = await connections.existsBy({
                ownerKind: entity.ownerKind,
                ownerId: entity.ownerId,
                provider: entity.provider,
                normalizedAlias: entity.normalizedAlias,
            });
            if (aliasReserved) {
                throw new IntegrationConnectionRepositoryError('connection_conflict');
            }
            const refReserved = await connections.existsBy({connectionRef: entity.connectionRef});
            if (refReserved) throw new ConnectionRefCollisionError();
            throw new IntegrationConnectionRepositoryError('connection_conflict');
        }
    }

    private toRecord(row: IntegrationConnectionEntity): InternalIntegrationConnectionRecord {
        const scope = IntegrationConnectionScopeSchema.parse({kind: row.ownerKind, id: row.ownerId});
        const provider = IntegrationProviderIdSchema.parse(row.provider);
        const normalizedAlias = IntegrationConnectionAliasSchema.parse(row.normalizedAlias);
        const state = PersistedConnectionStateSchema.parse(row.state);
        const capabilities = CapabilitiesSchema.parse(parseJson(row.capabilitiesJson));
        const grants = ConnectionGrantsSchema.parse(parseJson(row.grantsJson));
        return {
            connectionId: IdSchema.parse(row.id),
            connectionRef: IntegrationConnectionRefSchema.parse(row.connectionRef),
            provider,
            packageBinding: IntegrationConnectionPackageBindingSchema.parse({
                packageName: row.packageName,
                packageVersion: row.packageVersion,
                credentialSchemaVersion: row.credentialSchemaVersion,
                configRevision: row.configRevision,
            }),
            scope,
            normalizedAlias,
            state,
            stateChangedAt: validDate(row.stateChangedAt),
            capabilities,
            grants,
            config: IntegrationConnectionConfigSchema.parse(
                parseJson(this.cipher.decrypt(row.configCiphertext)),
            ),
            createdAt: validDate(row.createdAt),
            updatedAt: validDate(row.updatedAt),
        };
    }
}

export function normalizeConnectionAlias(alias: string): string {
    return IntegrationConnectionAliasSchema.parse(alias)
        .normalize('NFKC')
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

function createConnectionRef(): string {
    return `conn_${randomBytes(24).toString('base64url')}`;
}

function fingerprintCreateRequest(value: {
    provider: string;
    packageBinding: IntegrationConnectionPackageBinding;
    scope: IntegrationConnectionScope;
    normalizedAlias: string;
    state: IntegrationConnectionState;
    capabilities: readonly string[];
    grants: IntegrationConnectionGrants;
    config: IntegrationConnectionConfigMaterial;
}): string {
    return createHash('sha256').update(stableJson(value)).digest('hex');
}

function stableJson(value: IntegrationCredentialMaterial | object): string {
    return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortJson);
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([key, item]) => [key, sortJson(item)]),
        );
    }
    return value;
}

function parseJson(value: string): unknown {
    try {
        return JSON.parse(value) as unknown;
    } catch {
        throw new IntegrationConnectionRepositoryError('connection_unavailable');
    }
}

function validDate(value: Date): Date {
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
        throw new IntegrationConnectionRepositoryError('connection_unavailable');
    }
    return value;
}

function nextConnectionVersion(expectedUpdatedAt?: Date): Date {
    const currentTime = Date.now();
    if (expectedUpdatedAt === undefined) return new Date(currentTime);
    return new Date(Math.max(currentTime, expectedUpdatedAt.getTime() + 1));
}

async function retrySqliteBusy<T>(operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await operation();
        } catch (error) {
            if (!isSqliteBusy(error) || attempt >= 4) throw error;
            await new Promise<void>((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
        }
    }
}

function isSqliteBusy(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as Record<string, unknown>;
    return record.code === 'SQLITE_BUSY'
        || (typeof record.message === 'string' && record.message.includes('SQLITE_BUSY'));
}

function isUniqueConstraintError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as Record<string, unknown>;
    const code = typeof record.code === 'string' ? record.code : '';
    const message = typeof record.message === 'string' ? record.message : '';
    return code === 'SQLITE_CONSTRAINT'
        || code === 'SQLITE_CONSTRAINT_UNIQUE'
        || /unique constraint/i.test(message);
}

function sameSecretValue(left: string, right: string): boolean {
    const leftDigest = createHash('sha256').update(left).digest();
    const rightDigest = createHash('sha256').update(right).digest();
    return timingSafeEqual(leftDigest, rightDigest);
}

async function recordConnectionChange(
    manager: EntityManager,
    record: InternalIntegrationConnectionRecord,
    actor: ConnectionChangeActor,
    operation: string,
    fields: readonly string[],
): Promise<void> {
    await manager.query(`INSERT INTO integration_connection_changes
        (id, createdAt, actorUserId, teamId, connectionRef, provider, operation, changedFieldsJson, version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [randomUUID(), new Date().toISOString(), actor.userId,
        record.scope.kind === 'team' ? record.scope.id : actor.teamId,
        record.connectionRef, record.provider, operation, JSON.stringify(fields.filter(field => field !== 'idempotencyKey')),
        record.updatedAt.toISOString()]);
}
