import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {In, type EntityManager, type Repository} from 'typeorm';
import {
    LlmContinuationEntity,
    LlmContinuationRevocationEntity,
} from '../entities/llm-continuation.entity';
import type {
    LlmContinuationAccess,
    LlmContinuationUsage,
} from '../../../features/agents/llm/sessions/llm-continuation.types';

export type LlmContinuationRecord = {
    id: string;
    parentId: string | null;
    usage: string;
    provider: string;
    model: string;
    runtimeMode: string;
    principalUserId: string | null;
    credentialOwnerUserId: string | null;
    teamId: string | null;
    credentialFingerprint: string;
    bindingDigest: string | null;
    compatibilityDigest: string;
    agentName: string;
    scopeId: string | null;
    credentialSource: string | null;
    stateKind: string;
    stateJson: string;
    stateDigest: string;
    createdAt: Date;
    expiresAt: Date;
};

export type CreateLlmContinuationRecord = LlmContinuationRecord;

@Injectable()
export class LlmContinuationRepository {
    constructor(
        @InjectRepository(LlmContinuationEntity)
        private readonly repository: Repository<LlmContinuationEntity>,
        @InjectRepository(LlmContinuationRevocationEntity)
        private readonly revocations: Repository<LlmContinuationRevocationEntity>,
    ) {}

    async findById(id: string, manager?: EntityManager): Promise<LlmContinuationRecord | null> {
        const row = await this.continuations(manager).findOne({where: {id}});
        return row ? toRecord(row) : null;
    }

    async isRevoked(id: string, manager?: EntityManager): Promise<boolean> {
        return await this.revocationRows(manager).exists({where: {continuationId: id}});
    }

    async findLatest(params: {
        agentName: string;
        scopeId: string | null;
        usage?: LlmContinuationUsage;
        access: LlmContinuationAccess;
        now?: Date;
    }, manager?: EntityManager): Promise<LlmContinuationRecord | null> {
        const {
            principalUserId,
            credentialOwnerUserId,
            teamId,
            credentialSource,
        } = params.access;
        const query = this.continuations(manager).createQueryBuilder('continuation')
            .where('continuation.agentName = :agentName', {agentName: params.agentName})
            .andWhere(
                params.scopeId === null
                    ? 'continuation.scopeId IS NULL'
                    : 'continuation.scopeId = :scopeId',
                {scopeId: params.scopeId},
            )
            .andWhere('continuation.usage = :usage', {usage: params.usage ?? 'interactive'})
            .andWhere('continuation.provider = :provider', {
                provider: params.access.provider,
            })
            .andWhere('continuation.model = :model', {model: params.access.model})
            .andWhere('continuation.runtimeMode = :runtimeMode', {
                runtimeMode: params.access.runtimeMode,
            })
            .andWhere(
                principalUserId === null
                    ? 'continuation.principalUserId IS NULL'
                    : 'continuation.principalUserId = :principalUserId',
                {principalUserId},
            )
            .andWhere(
                credentialOwnerUserId === null
                    ? 'continuation.credentialOwnerUserId IS NULL'
                    : 'continuation.credentialOwnerUserId = :credentialOwnerUserId',
                {credentialOwnerUserId},
            )
            .andWhere(
                teamId === null
                    ? 'continuation.teamId IS NULL'
                    : 'continuation.teamId = :teamId',
                {teamId},
            )
            .andWhere(
                credentialSource === null
                    ? 'continuation.credentialSource IS NULL'
                    : 'continuation.credentialSource = :credentialSource',
                {credentialSource},
            )
            .andWhere('continuation.credentialFingerprint = :credentialFingerprint', {
                credentialFingerprint: params.access.credentialFingerprint,
            })
            .andWhere(
                params.access.bindingDigest === null
                    ? 'continuation.bindingDigest IS NULL'
                    : 'continuation.bindingDigest = :bindingDigest',
                {bindingDigest: params.access.bindingDigest},
            )
            .andWhere('continuation.compatibilityDigest = :compatibilityDigest', {
                compatibilityDigest: params.access.compatibilityDigest,
            })
            .andWhere('continuation.expiresAt > :now', {now: params.now ?? new Date()})
            .andWhere(
                'NOT EXISTS (SELECT 1 FROM llm_continuation_revocations AS revoked '
                + 'WHERE revoked.continuationId = continuation.id)',
            );
        const row = await query.orderBy('continuation.createdAt', 'DESC')
            .addOrderBy('continuation.id', 'DESC')
            .getOne();
        return row ? toRecord(row) : null;
    }

    async insert(params: CreateLlmContinuationRecord, manager?: EntityManager): Promise<void> {
        const repository = this.continuations(manager);
        await repository.insert(repository.create(params));
    }

    async revoke(id: string, manager?: EntityManager): Promise<void> {
        await this.revocationRows(manager).query(
            `INSERT OR IGNORE INTO "llm_continuation_revocations" ("continuationId", "revokedAt")
             SELECT "id", CURRENT_TIMESTAMP FROM "llm_continuations" WHERE "id" = ?`,
            [id],
        );
    }

    async revokeScope(params: {
        agentName: string;
        scopeId: string | null;
        provider?: string | null;
        usage: LlmContinuationUsage;
        principalUserId: string | null;
        credentialOwnerUserId?: string | null;
        teamId?: string | null;
        credentialSource?: string | null;
    }, manager?: EntityManager): Promise<void> {
        const predicates = ['"agentName" = ?', '"usage" = ?'];
        const values: Array<string> = [params.agentName, params.usage];
        appendExactSqlFilter(predicates, values, 'scopeId', params.scopeId);
        appendExactSqlFilter(predicates, values, 'principalUserId', params.principalUserId);
        appendOptionalExactSqlFilter(predicates, values, 'provider', params.provider);
        appendOptionalExactSqlFilter(
            predicates,
            values,
            'credentialOwnerUserId',
            params.credentialOwnerUserId,
        );
        appendOptionalExactSqlFilter(predicates, values, 'teamId', params.teamId);
        appendOptionalExactSqlFilter(
            predicates,
            values,
            'credentialSource',
            params.credentialSource,
        );
        await this.revocationRows(manager).query(
            `INSERT OR IGNORE INTO "llm_continuation_revocations" ("continuationId", "revokedAt")
             SELECT "id", CURRENT_TIMESTAMP FROM "llm_continuations"
             WHERE ${predicates.join(' AND ')}`,
            values,
        );
    }

    async cleanupUnavailable(params: {
        now: Date;
        limit: number;
        protectedIds: readonly string[];
    }, manager?: EntityManager): Promise<number> {
        const protectedClause = params.protectedIds.length > 0
            ? 'AND continuation.id NOT IN (:...protectedIds)'
            : '';
        const repository = this.continuations(manager);
        const candidates = await repository.createQueryBuilder('continuation')
            .select('continuation.id', 'id')
            .where(
                '(continuation.expiresAt <= :now OR EXISTS ('
                + 'SELECT 1 FROM llm_continuation_revocations AS revoked '
                + 'WHERE revoked.continuationId = continuation.id))',
                {now: params.now},
            )
            .andWhere(
                `NOT EXISTS (SELECT 1 FROM llm_continuations AS child WHERE child.parentId = continuation.id) ${protectedClause}`,
                params.protectedIds.length > 0 ? {protectedIds: params.protectedIds} : {},
            )
            .andWhere(
                'NOT EXISTS (SELECT 1 FROM workflow_session_checkpoints AS checkpoint '
                + 'WHERE checkpoint.continuationId = continuation.id)',
            )
            .andWhere(
                'NOT EXISTS (SELECT 1 FROM agent_conversation_bindings AS binding '
                + 'WHERE binding.headContinuationId = continuation.id)',
            )
            .orderBy('continuation.createdAt', 'ASC')
            .limit(params.limit)
            .getRawMany<{id: string}>();
        const ids = candidates.map(({id}) => id);
        if (ids.length === 0) return 0;
        await repository.delete({id: In(ids)});
        return ids.length;
    }

    async deleteEphemeral(
        params: {
            id: string;
            usage: 'formation_seed' | 'formation_attempt';
        },
        manager?: EntityManager,
    ): Promise<boolean> {
        const result = await this.continuations(manager).delete({
            id: params.id,
            usage: params.usage,
        });
        return result.affected === 1;
    }

    async cleanupExpiredFormation(
        params: {now: Date; limit: number},
        manager?: EntityManager,
    ): Promise<number> {
        const repository = this.continuations(manager);
        const candidates = await repository.createQueryBuilder('continuation')
            .select('continuation.id', 'id')
            .where('continuation.usage IN (:...usages)', {
                usages: ['formation_seed', 'formation_attempt'],
            })
            .andWhere('continuation.expiresAt <= :now', {now: params.now})
            .andWhere(
                'NOT EXISTS (SELECT 1 FROM llm_continuations AS child '
                + 'WHERE child.parentId = continuation.id)',
            )
            .andWhere(
                'NOT EXISTS (SELECT 1 FROM workflow_session_checkpoints AS checkpoint '
                + 'WHERE checkpoint.continuationId = continuation.id)',
            )
            .orderBy('continuation.createdAt', 'ASC')
            .addOrderBy('continuation.id', 'ASC')
            .limit(params.limit)
            .getRawMany<{id: string}>();
        const ids = candidates.map(({id}) => id);
        if (ids.length === 0) return 0;
        await repository.delete({id: In(ids)});
        return ids.length;
    }

    transaction<T>(operation: (manager: EntityManager) => Promise<T>): Promise<T> {
        return this.repository.manager.transaction(operation);
    }

    private continuations(manager?: EntityManager): Repository<LlmContinuationEntity> {
        return manager?.getRepository(LlmContinuationEntity) ?? this.repository;
    }

    private revocationRows(manager?: EntityManager): Repository<LlmContinuationRevocationEntity> {
        return manager?.getRepository(LlmContinuationRevocationEntity) ?? this.revocations;
    }
}

function toRecord(row: LlmContinuationEntity): LlmContinuationRecord {
    return {
        id: row.id,
        parentId: row.parentId,
        usage: row.usage,
        provider: row.provider,
        model: row.model,
        runtimeMode: row.runtimeMode,
        principalUserId: row.principalUserId,
        credentialOwnerUserId: row.credentialOwnerUserId,
        teamId: row.teamId,
        credentialFingerprint: row.credentialFingerprint,
        bindingDigest: row.bindingDigest,
        compatibilityDigest: row.compatibilityDigest,
        agentName: row.agentName,
        scopeId: row.scopeId,
        credentialSource: row.credentialSource,
        stateKind: row.stateKind,
        stateJson: row.stateJson,
        stateDigest: row.stateDigest,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
    };
}

function appendOptionalExactSqlFilter(
    predicates: string[],
    parameters: string[],
    column: 'provider' | 'credentialOwnerUserId' | 'teamId' | 'credentialSource',
    value: string | null | undefined,
): void {
    if (value === undefined) return;
    appendExactSqlFilter(predicates, parameters, column, value);
}

function appendExactSqlFilter(
    predicates: string[],
    parameters: string[],
    column: 'scopeId' | 'principalUserId' | 'provider' | 'credentialOwnerUserId' | 'teamId' | 'credentialSource',
    value: string | null,
): void {
    if (value === null) {
        predicates.push(`"${column}" IS NULL`);
        return;
    }
    predicates.push(`"${column}" = ?`);
    parameters.push(value);
}
