import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {IsNull, type FindOptionsWhere, Repository} from 'typeorm';
import {z} from 'zod';
import {
    DYNAMIC_WORKFLOW_MAX_DEFINITIONS_PER_BINDING,
    DynamicWorkflowDefinitionIdSchema,
    DynamicWorkflowOwnerSchema,
    DynamicWorkflowSourceSchema,
    type DeleteDynamicWorkflowConversationInput,
    type DynamicWorkflowOwnedGet,
    type DynamicWorkflowOwnedLookup,
    type DynamicWorkflowOwner,
    type DynamicWorkflowSource,
} from './dynamic-workflow.contracts';
import {DynamicWorkflowDefinitionEntity} from './dynamic-workflow-definition.entity';

export type StoredDynamicWorkflowSource = Readonly<{
    id: string;
    ownerUserId: string;
    ownerTeamId: string | null;
    conversationBindingId: string;
    conversationBindingRevision: number;
    source: DynamicWorkflowSource;
    sourceDigest: string;
    workflowName: string;
    description: string | null;
    createdAt: Date;
}>;

export type CreateDynamicWorkflowRecordInput = Omit<StoredDynamicWorkflowSource, 'createdAt'> & {
    createdAt: Date;
};

export class DynamicWorkflowDefinitionRepositoryError extends Error {
    public constructor(
        public readonly code:
            | 'definition_quota_exceeded'
            | 'record_corrupted'
            | 'write_conflict',
        message: string,
        public readonly cause?: unknown,
    ) {
        super(message);
        this.name = 'DynamicWorkflowDefinitionRepositoryError';
    }
}

@Injectable()
export class DynamicWorkflowDefinitionRepository {
    public constructor(
        @InjectRepository(DynamicWorkflowDefinitionEntity)
        private readonly repository: Repository<DynamicWorkflowDefinitionEntity>,
    ) {}

    async create(rawInput: CreateDynamicWorkflowRecordInput | Readonly<{
        envelope: Readonly<Record<string, unknown>>;
        workflowName: string;
        description: string | null;
    }>): Promise<StoredDynamicWorkflowSource> {
        const input = normalizeCreateInput(rawInput);
        const owner = DynamicWorkflowOwnerSchema.parse({
            ownerUserId: input.ownerUserId,
            ownerTeamId: input.ownerTeamId,
        });
        const source = DynamicWorkflowSourceSchema.parse(input.source);
        return this.withRepositoryTransaction(async (repository) => {
            const existing = await this.findExactDefinition(
                repository,
                input.conversationBindingId,
                input.sourceDigest,
            );
            if (existing !== null) return this.decode(existing);
            const definitionCount = await repository.count({
                where: {conversationBindingId: input.conversationBindingId},
            });
            if (definitionCount >= DYNAMIC_WORKFLOW_MAX_DEFINITIONS_PER_BINDING) {
                throw new DynamicWorkflowDefinitionRepositoryError(
                    'definition_quota_exceeded',
                    `A Workflow Master conversation may retain at most `
                    + `${DYNAMIC_WORKFLOW_MAX_DEFINITIONS_PER_BINDING} dynamic definitions.`,
                );
            }
            const entity = repository.create({
                id: DynamicWorkflowDefinitionIdSchema.parse(input.id),
                conversationBindingId: input.conversationBindingId,
                conversationBindingRevision: input.conversationBindingRevision,
                ownerUserId: owner.ownerUserId,
                ownerTeamId: owner.ownerTeamId,
                workflowName: input.workflowName,
                description: input.description,
                sourceDigest: input.sourceDigest,
                sourceJson: JSON.stringify(source),
                createdAt: input.createdAt,
            });
            try {
                await repository.insert(entity);
            } catch (error) {
                if (!isUniqueConstraintError(error)) throw error;
                const collided = await this.findExactDefinition(
                    repository,
                    input.conversationBindingId,
                    input.sourceDigest,
                );
                if (collided !== null) return this.decode(collided);
                throw new DynamicWorkflowDefinitionRepositoryError(
                    'write_conflict',
                    'Dynamic workflow source collided with an unavailable record.',
                    error,
                );
            }
            const inserted = await repository.findOneByOrFail({id: entity.id});
            return this.decode(inserted);
        });
    }

    async listActiveOwned(input: DynamicWorkflowOwnedLookup): Promise<StoredDynamicWorkflowSource[]> {
        return this.withRepositoryTransaction(async (repository) => {
            const rows = await repository.find({
                where: ownerWhere(input),
                order: {createdAt: 'DESC', id: 'DESC'},
            });
            return rows.map((row) => this.decode(row));
        });
    }

    async getActiveOwned(input: DynamicWorkflowOwnedGet): Promise<StoredDynamicWorkflowSource | null> {
        const row = await this.repository.findOne({
            where: {...ownerWhere(input), id: DynamicWorkflowDefinitionIdSchema.parse(input.id)},
        });
        return row === null ? null : this.decode(row);
    }

    async deleteByConversationBinding(input: DeleteDynamicWorkflowConversationInput): Promise<number> {
        return this.withRepositoryTransaction(async (repository) => {
            const result = await repository.delete(ownerWhere(input));
            return result.affected ?? 0;
        });
    }

    private findExactDefinition(
        repository: Repository<DynamicWorkflowDefinitionEntity>,
        conversationBindingId: string,
        sourceDigest: string,
    ): Promise<DynamicWorkflowDefinitionEntity | null> {
        return repository.findOne({where: {conversationBindingId, sourceDigest}});
    }

    private withRepositoryTransaction<TResult>(
        operation: (repository: Repository<DynamicWorkflowDefinitionEntity>) => Promise<TResult>,
    ): Promise<TResult> {
        return this.repository.manager.transaction((manager) =>
            operation(manager.getRepository(DynamicWorkflowDefinitionEntity))
        );
    }

    private decode(row: DynamicWorkflowDefinitionEntity): StoredDynamicWorkflowSource {
        let parsed: unknown;
        try {
            parsed = JSON.parse(row.sourceJson) as unknown;
        } catch (error) {
            throw corrupted('Dynamic workflow source is unreadable.', error);
        }
        const source = DynamicWorkflowSourceSchema.safeParse(parsed);
        if (!source.success) throw corrupted('Dynamic workflow source is invalid.', source.error);
        return Object.freeze({
            id: row.id,
            ownerUserId: row.ownerUserId,
            ownerTeamId: row.ownerTeamId,
            conversationBindingId: row.conversationBindingId,
            conversationBindingRevision: row.conversationBindingRevision,
            source: source.data,
            sourceDigest: row.sourceDigest,
            workflowName: row.workflowName,
            description: row.description,
            createdAt: validDate(row.createdAt),
        });
    }
}

function normalizeCreateInput(
    input: CreateDynamicWorkflowRecordInput | Readonly<{
        envelope: Readonly<Record<string, unknown>>;
        workflowName: string;
        description: string | null;
    }>,
): CreateDynamicWorkflowRecordInput {
    if (!('envelope' in input)) return input;
    const envelope = input.envelope as Readonly<{
        id: string;
        source: DynamicWorkflowSource;
        sourceDigest: string;
        provenance: Readonly<{
            ownerUserId: string;
            ownerTeamId: string | null;
            conversationBindingId: string;
            conversationBindingRevision: number;
            createdAt: string;
        }>;
    }>;
    return {
        id: envelope.id,
        ownerUserId: envelope.provenance.ownerUserId,
        ownerTeamId: envelope.provenance.ownerTeamId,
        conversationBindingId: envelope.provenance.conversationBindingId,
        conversationBindingRevision: envelope.provenance.conversationBindingRevision,
        source: envelope.source,
        sourceDigest: envelope.sourceDigest,
        workflowName: input.workflowName,
        description: input.description,
        createdAt: new Date(envelope.provenance.createdAt),
    };
}

function ownerWhere(input: DynamicWorkflowOwnedLookup): FindOptionsWhere<DynamicWorkflowDefinitionEntity> {
    const owner: DynamicWorkflowOwner = DynamicWorkflowOwnerSchema.parse({
        ownerUserId: input.ownerUserId,
        ownerTeamId: input.ownerTeamId,
    });
    return {
        ownerUserId: owner.ownerUserId,
        ownerTeamId: owner.ownerTeamId === null ? IsNull() : owner.ownerTeamId,
        conversationBindingId: z.string().trim().min(1).max(128).parse(input.conversationBindingId),
    };
}

function validDate(value: Date): Date {
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) throw corrupted('Dynamic workflow timestamp is invalid.');
    return date;
}

function isUniqueConstraintError(error: unknown): boolean {
    return error instanceof Error && /unique|constraint/i.test(error.message);
}

function corrupted(message: string, cause?: unknown): DynamicWorkflowDefinitionRepositoryError {
    return new DynamicWorkflowDefinitionRepositoryError('record_corrupted', message, cause);
}
