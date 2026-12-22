import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {In, LessThanOrEqual, type Repository} from 'typeorm';
import {
    LlmRawTraceEventEntity,
    type LlmRawTraceEventKind,
    type LlmRawTraceRuntime,
} from '../entities/llm-raw-trace-event.entity';

export type LlmRawTraceRecord = {
    id: number;
    runId: number | null;
    workflowRunId: string | null;
    exchangeId: string | null;
    kind: LlmRawTraceEventKind;
    sessionId: string | null;
    provider: string | null;
    model: string | null;
    runtime: LlmRawTraceRuntime | null;
    payloadJson: string;
    createdAt: Date;
};

export type LlmRawTraceAppend = Omit<LlmRawTraceRecord, 'id' | 'createdAt'>;

export type LlmRawTraceOwnerFilter = {
    runIds: readonly number[];
    workflowRunIds: readonly string[];
};

@Injectable()
export class LlmRawTraceRepository {
    constructor(
        @InjectRepository(LlmRawTraceEventEntity)
        private readonly events: Repository<LlmRawTraceEventEntity>,
    ) {}

    async append(input: LlmRawTraceAppend): Promise<LlmRawTraceRecord> {
        const row = await this.events.save(this.events.create(input));
        return toRecord(row);
    }

    async listByOwners(input: LlmRawTraceOwnerFilter): Promise<LlmRawTraceRecord[]> {
        const predicates: string[] = [];
        const parameters: Record<string, readonly number[] | readonly string[]> = {};
        if (input.runIds.length > 0) {
            predicates.push('event.runId IN (:...runIds)');
            parameters.runIds = input.runIds;
        }
        if (input.workflowRunIds.length > 0) {
            predicates.push('event.workflowRunId IN (:...workflowRunIds)');
            parameters.workflowRunIds = input.workflowRunIds;
        }
        if (predicates.length === 0) return [];

        const rows = await this.events.createQueryBuilder('event')
            .where(`(${predicates.join(' OR ')})`, parameters)
            .orderBy('event.id', 'ASC')
            .getMany();
        return rows.map(toRecord);
    }

    async purgeBefore(cutoff: Date, limit: number): Promise<number> {
        const candidates = await this.events.find({
            select: {id: true},
            where: {createdAt: LessThanOrEqual(cutoff)},
            order: {createdAt: 'ASC', id: 'ASC'},
            take: limit,
        });
        if (candidates.length === 0) return 0;
        const result = await this.events.delete({
            id: In(candidates.map(({id}) => id)),
            createdAt: LessThanOrEqual(cutoff),
        });
        return result.affected ?? 0;
    }
}

function toRecord(row: LlmRawTraceEventEntity): LlmRawTraceRecord {
    return {
        id: row.id,
        runId: row.runId,
        workflowRunId: row.workflowRunId,
        exchangeId: row.exchangeId,
        kind: row.kind,
        sessionId: row.sessionId,
        provider: row.provider,
        model: row.model,
        runtime: row.runtime,
        payloadJson: row.payloadJson,
        createdAt: row.createdAt,
    };
}
