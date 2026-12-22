import {Injectable, Optional} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {RunEntity} from '../../../platform/persistence/entities/run.entity';
import {AgentRunCompletionOutboxService} from '../../agents/runtime/agent-run-completion-outbox.service';
import {
    readMemoryFormationTelemetry,
    type MemoryFormationAdmissionTelemetry,
} from '../telemetry/memory-run-telemetry';
import {
    type MemoryFormationAdmissionJobState,
    MemoryFormationJobRepository,
} from './memory-formation-job.repository';
import {MEMORY_CURATOR_VERSION} from './memory-formation.contracts';

export type MemoryFormationLifecycleNotice = Readonly<{
    status: 'pending' | 'deferred' | 'skipped' | 'failed';
    reason: string | null;
    recordedAt: string | null;
    availableAt: string | null;
}>;

@Injectable()
export class MemoryFormationLifecycleService {
    constructor(
        private readonly jobs: MemoryFormationJobRepository,
        @Optional() private readonly dataSource?: DataSource,
        @Optional() private readonly completionOutbox?: AgentRunCompletionOutboxService,
    ) {}

    async noticeForSourceRun(
        sourceRunId: number,
    ): Promise<MemoryFormationLifecycleNotice | null> {
        if (!Number.isSafeInteger(sourceRunId) || sourceRunId <= 0) return null;
        const persisted = await this.jobs.findAdmissionStateBySourceRunId(
            sourceRunId,
            undefined,
            MEMORY_CURATOR_VERSION,
        ) ?? await this.jobs.findAdmissionStateBySourceRunId(sourceRunId);
        const telemetry = readMemoryFormationTelemetry(sourceRunId).admission;

        if (persisted !== null) return noticeFromJob(persisted, telemetry);
        const durable = await this.readDurableAdmission(sourceRunId);
        if (durable !== null) return durable;
        if (telemetry?.status === 'skipped') return noticeFromTelemetry(telemetry);
        const outbox = await this.completionOutbox?.findPendingState(sourceRunId);
        if (outbox !== undefined && outbox !== null) {
            const deferred = outbox.attempts > 0;
            return Object.freeze({
                status: deferred ? 'deferred' : 'pending',
                reason: deferred ? 'formation_retry' : 'formation_pending',
                recordedAt: (deferred ? outbox.updatedAt : outbox.createdAt).toISOString(),
                availableAt: deferred ? outbox.availableAt.toISOString() : null,
            });
        }
        if (telemetry?.status === 'deferred') {
            return Object.freeze({
                status: 'deferred',
                reason: telemetry.reason ?? 'formation_retry',
                recordedAt: telemetry.recordedAt,
                availableAt: telemetry.availableAt,
            });
        }
        return null;
    }

    private async readDurableAdmission(
        sourceRunId: number,
    ): Promise<MemoryFormationLifecycleNotice | null> {
        if (
            this.dataSource === undefined
            || typeof this.dataSource.hasMetadata !== 'function'
            || !this.dataSource.hasMetadata(RunEntity)
        ) return null;
        const run = await this.dataSource.getRepository(RunEntity).findOne({
            select: {
                memoryFormationAdmissionStatus: true,
                memoryFormationAdmissionReason: true,
                memoryFormationAdmissionRecordedAt: true,
                memoryFormationAdmissionAvailableAt: true,
            },
            where: {id: sourceRunId},
        });
        if (
            run === null
            || (
                run.memoryFormationAdmissionStatus !== 'skipped'
                && run.memoryFormationAdmissionStatus !== 'deferred'
            )
        ) return null;
        return Object.freeze({
            status: run.memoryFormationAdmissionStatus,
            reason: run.memoryFormationAdmissionReason,
            recordedAt: run.memoryFormationAdmissionRecordedAt?.toISOString() ?? null,
            availableAt: run.memoryFormationAdmissionAvailableAt?.toISOString() ?? null,
        });
    }
}

function noticeFromJob(
    job: MemoryFormationAdmissionJobState,
    telemetry: MemoryFormationAdmissionTelemetry | null,
): MemoryFormationLifecycleNotice | null {
    switch (job.status) {
        case 'queued':
            return Object.freeze({
                status: 'pending',
                reason: 'formation_pending',
                recordedAt: null,
                availableAt: null,
            });
        case 'running':
            return Object.freeze({
                status: 'pending',
                reason: 'formation_processing',
                recordedAt: null,
                availableAt: null,
            });
        case 'deferred': {
            const matchingTelemetry = telemetry?.status === 'deferred' ? telemetry : null;
            return Object.freeze({
                status: 'deferred',
                reason: matchingTelemetry?.reason ?? 'formation_retry',
                recordedAt: matchingTelemetry?.recordedAt ?? null,
                availableAt: job.availableAt.toISOString(),
            });
        }
        case 'failed':
            return Object.freeze({
                status: 'failed',
                reason: 'formation_failed',
                recordedAt: null,
                availableAt: null,
            });
        case 'completed':
            return null;
    }
}

function noticeFromTelemetry(
    telemetry: MemoryFormationAdmissionTelemetry,
): MemoryFormationLifecycleNotice {
    return Object.freeze({
        status: 'skipped',
        reason: telemetry.reason,
        recordedAt: telemetry.recordedAt,
        availableAt: null,
    });
}
