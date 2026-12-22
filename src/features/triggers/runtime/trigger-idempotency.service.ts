import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository} from 'typeorm';
import {TriggerIdempotencyEntity, type TriggerIdempotencyStatus} from '../entities/trigger-idempotency.entity';

export type TriggerIdempotencyEntry = {
    idempotencyKey: string;
    triggerId: string;
    provider: string;
    type: string;
    eventId: string;
    correlationId: string;
    status: TriggerIdempotencyStatus;
    workflowRunId: string | null;
    error: string | null;
};

export type TriggerIdempotencyReservation = {
    reserved: boolean;
    entry: TriggerIdempotencyEntry;
};

export type TriggerIdempotencyReserveInput = {
    idempotencyKey: string;
    triggerId: string;
    provider: string;
    type: string;
    eventId: string;
    correlationId: string;
};

export interface TriggerIdempotencyStore {
    reserve(input: TriggerIdempotencyReserveInput): Promise<TriggerIdempotencyReservation>;
    complete(idempotencyKey: string, workflowRunId: string): Promise<void>;
    fail(idempotencyKey: string, error: string): Promise<void>;
}

@Injectable()
export class TriggerIdempotencyService implements TriggerIdempotencyStore {
    constructor(
        @InjectRepository(TriggerIdempotencyEntity)
        private readonly repo: Repository<TriggerIdempotencyEntity>,
    ) {}

    async reserve(input: TriggerIdempotencyReserveInput): Promise<TriggerIdempotencyReservation> {
        const row = this.repo.create({
            ...input,
            status: 'pending',
            workflowRunId: null,
            error: null,
            finishedAt: null,
        });
        try {
            await this.repo.insert(row);
            return {reserved: true, entry: toEntry(row)};
        } catch (error) {
            const existing = await this.repo.findOneBy({idempotencyKey: input.idempotencyKey});
            if (existing) return {reserved: false, entry: toEntry(existing)};
            throw error;
        }
    }

    async complete(idempotencyKey: string, workflowRunId: string): Promise<void> {
        await this.repo.update(
            {idempotencyKey},
            {status: 'completed', workflowRunId, error: null, finishedAt: new Date()},
        );
    }

    async fail(idempotencyKey: string, error: string): Promise<void> {
        await this.repo.update(
            {idempotencyKey},
            {status: 'failed', error, finishedAt: new Date()},
        );
    }
}

export class InMemoryTriggerIdempotencyStore implements TriggerIdempotencyStore {
    private readonly entries = new Map<string, TriggerIdempotencyEntry>();

    reserve(input: TriggerIdempotencyReserveInput): Promise<TriggerIdempotencyReservation> {
        const existing = this.entries.get(input.idempotencyKey);
        if (existing) return Promise.resolve({reserved: false, entry: existing});
        const entry: TriggerIdempotencyEntry = {
            ...input,
            status: 'pending',
            workflowRunId: null,
            error: null,
        };
        this.entries.set(input.idempotencyKey, entry);
        return Promise.resolve({reserved: true, entry});
    }

    complete(idempotencyKey: string, workflowRunId: string): Promise<void> {
        const entry = this.entries.get(idempotencyKey);
        if (entry) this.entries.set(idempotencyKey, {...entry, status: 'completed', workflowRunId, error: null});
        return Promise.resolve();
    }

    fail(idempotencyKey: string, error: string): Promise<void> {
        const entry = this.entries.get(idempotencyKey);
        if (entry) this.entries.set(idempotencyKey, {...entry, status: 'failed', error});
        return Promise.resolve();
    }
}

function toEntry(row: TriggerIdempotencyEntity): TriggerIdempotencyEntry {
    return {
        idempotencyKey: row.idempotencyKey,
        triggerId: row.triggerId,
        provider: row.provider,
        type: row.type,
        eventId: row.eventId,
        correlationId: row.correlationId,
        status: row.status,
        workflowRunId: row.workflowRunId,
        error: row.error,
    };
}
