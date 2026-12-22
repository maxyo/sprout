import {Injectable, Logger} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import type {Repository} from 'typeorm';
import {ToolCallLogEntity} from '../entities/tool-call-log.entity';
import type {AuditErrorMetadata} from '../audit-error-metadata';

export type ToolCallLogStatus = 'success' | 'failure' | 'denied' | 'commented' | 'unavailable';

export type ToolCallLogRecord = {
    runId: number | null;
    workflowRunId?: string | null;
    executionPhase?: string;
    rootWorkflowName?: string | null;
    executingWorkflowName?: string | null;
    agentName: string;
    toolName: string;
    params: string | null;
    response: string | null;
    status: ToolCallLogStatus;
    errorType?: string | null;
    failure?: AuditErrorMetadata | null;
    durationMs?: number | null;
};

export type ToolCallLogListInput = {
    workflowRunId: string;
    runId?: number;
    agentName?: string;
    toolName?: string;
    status?: ToolCallLogStatus;
    limit?: number;
    offset?: number;
};

export type ToolCallLogListResult = {
    toolCalls: ToolCallLogEntity[];
    totalCount: number;
    limit: number;
    offset: number;
    hasNextPage: boolean;
};

@Injectable()
export class ToolCallLogRepository {
    private readonly logger = new Logger(ToolCallLogRepository.name);

    constructor(
        @InjectRepository(ToolCallLogEntity)
        private readonly repository: Repository<ToolCallLogEntity>,
    ) {}

    async record(record: ToolCallLogRecord): Promise<void> {
        try {
            const entity = this.repository.create({
                runId: record.runId ?? null,
                workflowRunId: normalizeNullableString(record.workflowRunId ?? null),
                executionPhase: record.executionPhase ?? 'source',
                rootWorkflowName: normalizeNullableString(record.rootWorkflowName ?? null),
                executingWorkflowName: normalizeNullableString(record.executingWorkflowName ?? null),
                agentName: record.agentName,
                toolName: record.toolName,
                params: record.params,
                response: record.response,
                status: record.status,
                errorType: record.errorType ?? null,
                errorCode: record.failure?.errorCode ?? null,
                errorMessage: record.failure?.errorMessage ?? null,
                errorAt: record.failure?.errorAt ?? null,
                durationMs: record.durationMs ?? null,
            });
            await this.repository.save(entity);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`Failed to persist tool call log for ${record.toolName}: ${message}`);
        }
    }

    async findByWorkflowRunId(workflowRunId: string, limit = 100): Promise<ToolCallLogEntity[]> {
        const normalizedWorkflowRunId = normalizeNullableString(workflowRunId);
        if (!normalizedWorkflowRunId) return [];
        return this.repository.find({
            where: {workflowRunId: normalizedWorkflowRunId},
            order: {createdAt: 'DESC', id: 'DESC'},
            take: limit,
        });
    }

    async listByWorkflowRunId(input: ToolCallLogListInput): Promise<ToolCallLogListResult> {
        const limit = clampInteger(input.limit ?? 100, 1, 200);
        const offset = clampInteger(input.offset ?? 0, 0, 100_000);
        const workflowRunId = normalizeNullableString(input.workflowRunId);
        if (!workflowRunId) {
            return {toolCalls: [], totalCount: 0, limit, offset, hasNextPage: false};
        }
        const query = this.repository.createQueryBuilder('log')
            .where('log.workflowRunId = :workflowRunId', {workflowRunId});
        if (typeof input.runId === 'number') {
            query.andWhere('log.runId = :runId', {runId: input.runId});
        }
        const agentName = normalizeNullableString(input.agentName);
        if (agentName) {
            query.andWhere('log.agentName = :agentName', {agentName});
        }
        const toolName = normalizeNullableString(input.toolName);
        if (toolName) {
            query.andWhere('log.toolName = :toolName', {toolName});
        }
        if (input.status) {
            query.andWhere('log.status = :status', {status: input.status});
        }
        const totalCount = await query.clone().getCount();
        const toolCalls = await query
            .orderBy('log.createdAt', 'ASC')
            .addOrderBy('log.id', 'ASC')
            .skip(offset)
            .take(limit)
            .getMany();
        return {
            toolCalls,
            totalCount,
            limit,
            offset,
            hasNextPage: offset + toolCalls.length < totalCount,
        };
    }
}

function normalizeNullableString(value: string | null | undefined): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function clampInteger(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, Math.trunc(value)));
}
