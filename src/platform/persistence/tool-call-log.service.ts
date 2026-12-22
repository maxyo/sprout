import {Injectable} from '@nestjs/common';
import {
    ToolCallLogRepository,
    type ToolCallLogListInput,
    type ToolCallLogListResult,
    type ToolCallLogRecord,
} from './repositories/tool-call-log.repository';
import type {ToolCallLogEntity} from './entities/tool-call-log.entity';

@Injectable()
export class ToolCallLogService {
    constructor(private readonly repository: ToolCallLogRepository) {}

    async record(record: ToolCallLogRecord): Promise<void> {
        await this.repository.record(record);
    }

    async findByWorkflowRunId(workflowRunId: string, limit = 100): Promise<ToolCallLogEntity[]> {
        return this.repository.findByWorkflowRunId(workflowRunId, limit);
    }

    async listByWorkflowRunId(input: ToolCallLogListInput): Promise<ToolCallLogListResult> {
        return this.repository.listByWorkflowRunId(input);
    }
}
