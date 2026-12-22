import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Brackets, type EntityManager, type Repository} from 'typeorm';
import {AgentConversationBindingEntity} from './agent-conversation-binding.entity';

export type AgentConversationBindingKey = Readonly<{
    callerAgent: string;
    principalUserId: string;
    teamKey: string;
    targetAgent: string;
}>;

export type AgentConversationBindingRecord = AgentConversationBindingKey & Readonly<{
    id: string;
    headContinuationId: string | null;
    revision: number;
    leaseToken: string | null;
    leaseExpiresAt: Date | null;
    expiresAt: Date;
    createdAt: Date;
    updatedAt: Date;
}>;

export type AgentConversationLease = AgentConversationBindingKey & Readonly<{
    bindingId: string;
    revision: number;
    leaseToken: string;
    leaseExpiresAt: Date;
    expiresAt: Date;
    headContinuationId: string | null;
    displacedBindingId: string | null;
    displacedContinuationId: string | null;
}>;

export class AgentConversationBusyError extends Error {
    readonly code = 'agent_conversation_busy' as const;

    constructor() {
        super('The managed agent conversation already has an active turn.');
        this.name = AgentConversationBusyError.name;
    }
}

export class AgentConversationFenceError extends Error {
    readonly code = 'agent_conversation_fence_lost' as const;

    constructor(bindingId: string) {
        super(`Agent conversation binding "${bindingId}" lost its lease.`);
        this.name = AgentConversationFenceError.name;
    }
}

@Injectable()
export class AgentConversationBindingRepository {
    constructor(
        @InjectRepository(AgentConversationBindingEntity)
        private readonly bindings: Repository<AgentConversationBindingEntity>,
    ) {}

    async acquire(input: AgentConversationBindingKey & Readonly<{
        now: Date;
        leaseMs: number;
        sessionTtlMs: number;
    }>, manager?: EntityManager): Promise<AgentConversationLease> {
        return this.withManager(manager, async (transactionManager) => {
            const repository = this.repository(transactionManager);
            let displacedBindingId: string | null = null;
            let displacedContinuationId: string | null = null;
            for (let attempt = 0; attempt < 4; attempt += 1) {
                const current = await repository.findOne({where: bindingWhere(input)});
                if (current === null) {
                    const leaseToken = randomUUID();
                    const leaseExpiresAt = new Date(input.now.getTime() + input.leaseMs);
                    const row = repository.create({
                        id: randomUUID(),
                        callerAgent: input.callerAgent,
                        principalUserId: input.principalUserId,
                        teamKey: input.teamKey,
                        targetAgent: input.targetAgent,
                        headContinuationId: null,
                        revision: 0,
                        leaseToken,
                        leaseExpiresAt,
                        expiresAt: new Date(input.now.getTime() + input.sessionTtlMs),
                    });
                    try {
                        await repository.insert(row);
                        return toLease(row, displacedBindingId, displacedContinuationId);
                    } catch (error) {
                        if (!isBindingScopeConflict(error)) throw error;
                        continue;
                    }
                }
                assertExactKey(current, input);
                if (current.expiresAt <= input.now) {
                    if (hasActiveLease(current, input.now)) {
                        throw new AgentConversationBusyError();
                    }
                    const deleted = await deleteExpiredBinding(repository, current, input.now);
                    if (!deleted) continue;
                    displacedBindingId = current.id;
                    displacedContinuationId = current.headContinuationId;
                    continue;
                }
                if (hasActiveLease(current, input.now)) {
                    throw new AgentConversationBusyError();
                }
                const leaseToken = randomUUID();
                const leaseExpiresAt = new Date(input.now.getTime() + input.leaseMs);
                const update = await repository.createQueryBuilder()
                    .update(AgentConversationBindingEntity)
                    .set({leaseToken, leaseExpiresAt})
                    .where('id = :id', {id: current.id})
                    .andWhere('revision = :revision', {revision: current.revision})
                    .andWhere(new Brackets((available) => {
                        available.where('leaseToken IS NULL')
                            .orWhere('leaseExpiresAt IS NULL')
                            .orWhere('leaseExpiresAt <= :now', {now: input.now});
                    }))
                    .execute();
                if (update.affected !== 1) continue;
                return {
                    bindingId: current.id,
                    callerAgent: current.callerAgent,
                    principalUserId: current.principalUserId,
                    teamKey: current.teamKey,
                    targetAgent: current.targetAgent,
                    revision: current.revision,
                    leaseToken,
                    leaseExpiresAt,
                    expiresAt: new Date(current.expiresAt),
                    headContinuationId: current.headContinuationId,
                    displacedBindingId,
                    displacedContinuationId,
                };
            }
            throw new AgentConversationBusyError();
        });
    }

    async renewLease(
        lease: AgentConversationLease,
        now: Date,
        leaseMs: number,
        manager?: EntityManager,
    ): Promise<Date> {
        return this.withManager(manager, async (transactionManager) => {
            const leaseExpiresAt = new Date(now.getTime() + leaseMs);
            const result = await this.repository(transactionManager).createQueryBuilder()
                .update(AgentConversationBindingEntity)
                .set({leaseExpiresAt})
                .where(leaseFenceWhere(), leaseFenceParams(lease))
                .andWhere('leaseExpiresAt > :now', {now})
                .execute();
            if (result.affected !== 1) throw new AgentConversationFenceError(lease.bindingId);
            return leaseExpiresAt;
        });
    }

    async advanceHead(
        lease: AgentConversationLease,
        headContinuationId: string,
        now: Date,
        expiresAt: Date,
        manager?: EntityManager,
    ): Promise<AgentConversationBindingRecord> {
        return this.withManager(manager, async (transactionManager) => {
            const repository = this.repository(transactionManager);
            const result = await repository.createQueryBuilder()
                .update(AgentConversationBindingEntity)
                .set({
                    headContinuationId,
                    revision: lease.revision + 1,
                    leaseToken: null,
                    leaseExpiresAt: null,
                    expiresAt,
                })
                .where(leaseFenceWhere(), leaseFenceParams(lease))
                .andWhere('leaseExpiresAt > :now', {now})
                .execute();
            if (result.affected !== 1) throw new AgentConversationFenceError(lease.bindingId);
            const row = await repository.findOne({where: {id: lease.bindingId}});
            if (row === null) throw new AgentConversationFenceError(lease.bindingId);
            return toRecord(row);
        });
    }

    async releaseLease(
        lease: AgentConversationLease,
        manager?: EntityManager,
    ): Promise<boolean> {
        return this.withManager(manager, async (transactionManager) => {
            const result = await this.repository(transactionManager).createQueryBuilder()
                .update(AgentConversationBindingEntity)
                .set({leaseToken: null, leaseExpiresAt: null})
                .where(leaseFenceWhere(), leaseFenceParams(lease))
                .execute();
            return result.affected === 1;
        });
    }

    async deleteLeased(
        lease: AgentConversationLease,
        now: Date,
        manager?: EntityManager,
    ): Promise<boolean> {
        return this.withManager(manager, async (transactionManager) => {
            const result = await this.repository(transactionManager).createQueryBuilder()
                .delete()
                .from(AgentConversationBindingEntity)
                .where(leaseFenceWhere(), leaseFenceParams(lease))
                .andWhere('leaseExpiresAt > :now', {now})
                .execute();
            return result.affected === 1;
        });
    }

    async findActive(
        key: AgentConversationBindingKey,
        now: Date,
        manager?: EntityManager,
    ): Promise<AgentConversationBindingRecord | null> {
        return this.withManager(manager, async (transactionManager) => {
            const row = await this.repository(transactionManager).findOne({where: bindingWhere(key)});
            if (row === null || row.expiresAt <= now) return null;
            assertExactKey(row, key);
            return toRecord(row);
        });
    }

    async findById(
        id: string,
        manager?: EntityManager,
    ): Promise<AgentConversationBindingRecord | null> {
        return this.withManager(manager, async (transactionManager) => {
            const row = await this.repository(transactionManager).findOne({where: {id}});
            return row === null ? null : toRecord(row);
        });
    }

    async findExpired(
        now: Date,
        limit: number,
        manager?: EntityManager,
    ): Promise<readonly AgentConversationBindingRecord[]> {
        return this.withManager(manager, async (transactionManager) => {
            const rows = await this.repository(transactionManager).createQueryBuilder('binding')
                .where('binding.expiresAt <= :now', {now})
                .andWhere(new Brackets((available) => {
                    available.where('binding.leaseToken IS NULL')
                        .orWhere('binding.leaseExpiresAt IS NULL')
                        .orWhere('binding.leaseExpiresAt <= :now', {now});
                }))
                .orderBy('binding.expiresAt', 'ASC')
                .addOrderBy('binding.id', 'ASC')
                .limit(limit)
                .getMany();
            return rows.map(toRecord);
        });
    }

    async deleteExpired(
        binding: Pick<AgentConversationBindingRecord, 'id' | 'revision'>,
        now: Date,
        manager?: EntityManager,
    ): Promise<boolean> {
        return this.withManager(manager, async (transactionManager) => {
            const result = await this.repository(transactionManager).createQueryBuilder()
                .delete()
                .from(AgentConversationBindingEntity)
                .where('id = :id', {id: binding.id})
                .andWhere('revision = :revision', {revision: binding.revision})
                .andWhere('expiresAt <= :now', {now})
                .andWhere(new Brackets((available) => {
                    available.where('leaseToken IS NULL')
                        .orWhere('leaseExpiresAt IS NULL')
                        .orWhere('leaseExpiresAt <= :now', {now});
                }))
                .execute();
            return result.affected === 1;
        });
    }

    transaction<T>(operation: (manager: EntityManager) => Promise<T>): Promise<T> {
        return this.bindings.manager.transaction(operation);
    }

    private repository(manager?: EntityManager): Repository<AgentConversationBindingEntity> {
        return manager?.getRepository(AgentConversationBindingEntity) ?? this.bindings;
    }

    private withManager<T>(
        manager: EntityManager | undefined,
        operation: (transactionManager: EntityManager) => Promise<T>,
    ): Promise<T> {
        return manager ? operation(manager) : this.transaction(operation);
    }
}

function bindingWhere(key: AgentConversationBindingKey): AgentConversationBindingKey {
    return {
        callerAgent: key.callerAgent,
        principalUserId: key.principalUserId,
        teamKey: key.teamKey,
        targetAgent: key.targetAgent,
    };
}

function hasActiveLease(row: AgentConversationBindingEntity, now: Date): boolean {
    return row.leaseToken !== null
        && row.leaseExpiresAt !== null
        && row.leaseExpiresAt > now;
}

async function deleteExpiredBinding(
    repository: Repository<AgentConversationBindingEntity>,
    row: AgentConversationBindingEntity,
    now: Date,
): Promise<boolean> {
    const result = await repository.createQueryBuilder()
        .delete()
        .from(AgentConversationBindingEntity)
        .where('id = :id', {id: row.id})
        .andWhere('revision = :revision', {revision: row.revision})
        .andWhere('expiresAt <= :now', {now})
        .andWhere(new Brackets((available) => {
            available.where('leaseToken IS NULL')
                .orWhere('leaseExpiresAt IS NULL')
                .orWhere('leaseExpiresAt <= :now', {now});
        }))
        .execute();
    return result.affected === 1;
}

function leaseFenceWhere(): string {
    return 'id = :bindingId AND revision = :revision AND leaseToken = :leaseToken';
}

function leaseFenceParams(lease: AgentConversationLease): Readonly<Record<string, unknown>> {
    return {
        bindingId: lease.bindingId,
        revision: lease.revision,
        leaseToken: lease.leaseToken,
    };
}

function toLease(
    row: AgentConversationBindingEntity,
    displacedBindingId: string | null,
    displacedContinuationId: string | null,
): AgentConversationLease {
    if (row.leaseToken === null || row.leaseExpiresAt === null) {
        throw new Error(`Agent conversation binding "${row.id}" has no lease.`);
    }
    return {
        bindingId: row.id,
        callerAgent: row.callerAgent,
        principalUserId: row.principalUserId,
        teamKey: row.teamKey,
        targetAgent: row.targetAgent,
        revision: row.revision,
        leaseToken: row.leaseToken,
        leaseExpiresAt: new Date(row.leaseExpiresAt),
        expiresAt: new Date(row.expiresAt),
        headContinuationId: row.headContinuationId,
        displacedBindingId,
        displacedContinuationId,
    };
}

function toRecord(row: AgentConversationBindingEntity): AgentConversationBindingRecord {
    return Object.freeze({
        id: row.id,
        callerAgent: row.callerAgent,
        principalUserId: row.principalUserId,
        teamKey: row.teamKey,
        targetAgent: row.targetAgent,
        headContinuationId: row.headContinuationId,
        revision: row.revision,
        leaseToken: row.leaseToken,
        leaseExpiresAt: row.leaseExpiresAt === null ? null : new Date(row.leaseExpiresAt),
        expiresAt: new Date(row.expiresAt),
        createdAt: new Date(row.createdAt),
        updatedAt: new Date(row.updatedAt),
    });
}

function assertExactKey(
    row: AgentConversationBindingEntity,
    expected: AgentConversationBindingKey,
): void {
    if (
        row.callerAgent !== expected.callerAgent
        || row.principalUserId !== expected.principalUserId
        || row.teamKey !== expected.teamKey
        || row.targetAgent !== expected.targetAgent
    ) {
        throw new Error(`Agent conversation binding "${row.id}" key mismatch.`);
    }
}

function isBindingScopeConflict(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes('UQ_agent_conversation_bindings_scope')
        || message.includes(
            'UNIQUE constraint failed: agent_conversation_bindings.callerAgent, '
            + 'agent_conversation_bindings.principalUserId, '
            + 'agent_conversation_bindings.teamKey, '
            + 'agent_conversation_bindings.targetAgent',
        );
}
