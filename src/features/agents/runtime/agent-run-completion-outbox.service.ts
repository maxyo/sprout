import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {LessThanOrEqual, type EntityManager, type Repository} from 'typeorm';
import {toErrorMessage} from '../../../shared/utils/error-format';
import {
    AgentRunCompletedEventSchema,
    type AgentRunCompletedEvent,
} from './agent-run-completion';
import {
    AgentRunCompletionOutboxEntity,
} from './agent-run-completion-outbox.entity';
import {snapshotMemoryFormationPolicy} from '../../memory/formation/memory-formation-policy';

const MAX_PENDING_BATCH = 100;
const MAX_RETRY_DELAY_MS = 60_000;
const MAX_ERROR_CHARS = 2_000;
const MAX_CAS_RETRIES = 8;

export type AgentRunCompletionOutboxState = Readonly<{
    attempts: number;
    availableAt: Date;
    createdAt: Date;
    updatedAt: Date;
}>;

@Injectable()
export class AgentRunCompletionOutboxService {
    constructor(
        @InjectRepository(AgentRunCompletionOutboxEntity)
        private readonly entries: Repository<AgentRunCompletionOutboxEntity>,
    ) {}

    serialize(event: AgentRunCompletedEvent): string {
        const parsed = AgentRunCompletedEventSchema.parse(event);
        return JSON.stringify(parsed);
    }

    parse(entry: AgentRunCompletionOutboxEntity): AgentRunCompletedEvent {
        const event = AgentRunCompletedEventSchema.parse(
            withLegacyFormationPolicy(
                JSON.parse(entry.payloadJson) as unknown,
            ),
        );
        if (event.runId !== entry.runId) {
            throw new Error('Agent run completion outbox payload does not match its run.');
        }
        return event;
    }

    async listPending(
        now: Date,
        limit = MAX_PENDING_BATCH,
    ): Promise<readonly AgentRunCompletionOutboxEntity[]> {
        return this.entries.find({
            where: {availableAt: LessThanOrEqual(now)},
            order: {createdAt: 'ASC', runId: 'ASC'},
            take: Math.max(1, Math.min(Math.trunc(limit), MAX_PENDING_BATCH)),
        });
    }

    async remove(runId: number): Promise<void> {
        await this.entries.delete({runId});
    }

    async recordFailure(
        runId: number,
        error: unknown,
        now = new Date(),
        manager?: EntityManager,
    ): Promise<Date | null> {
        const repository = this.repository(manager);
        for (let retry = 0; retry < MAX_CAS_RETRIES; retry += 1) {
            const entry = await repository.findOne({where: {runId}});
            if (entry === null) return null;
            const attempts = entry.attempts + 1;
            const delayMs = Math.min(
                MAX_RETRY_DELAY_MS,
                1_000 * (2 ** Math.min(attempts - 1, 6)),
            );
            const availableAt = new Date(now.getTime() + delayMs);
            const result = await repository.update(
                {runId, attempts: entry.attempts},
                {
                    attempts,
                    availableAt,
                    lastError: toErrorMessage(error).slice(0, MAX_ERROR_CHARS),
                },
            );
            if (result.affected === 1) return availableAt;
        }
        throw new Error(`Agent run completion outbox update contention for run ${runId}.`);
    }

    async findPendingState(
        runId: number,
        manager?: EntityManager,
    ): Promise<AgentRunCompletionOutboxState | null> {
        if (!Number.isSafeInteger(runId) || runId <= 0) return null;
        const entry = await this.repository(manager).findOne({where: {runId}});
        if (entry === null) return null;
        return Object.freeze({
            attempts: entry.attempts,
            availableAt: new Date(entry.availableAt),
            createdAt: new Date(entry.createdAt),
            updatedAt: new Date(entry.updatedAt),
        });
    }

    private repository(manager?: EntityManager): Repository<AgentRunCompletionOutboxEntity> {
        return manager?.getRepository(AgentRunCompletionOutboxEntity) ?? this.entries;
    }
}

function withLegacyFormationPolicy(value: unknown): unknown {
    if (
        typeof value !== 'object'
        || value === null
        || Array.isArray(value)
        || 'formationPolicy' in value
    ) return value;
    return {...value, formationPolicy: snapshotMemoryFormationPolicy(undefined)};
}
