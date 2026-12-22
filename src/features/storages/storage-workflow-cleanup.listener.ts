import {Injectable, Logger} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import type {WorkflowRunEventPayload} from '../workflows/runtime/workflow-run-events';
import {StorageService} from './storage.service';

@Injectable()
export class StorageWorkflowCleanupListener {
    private readonly logger = new Logger(StorageWorkflowCleanupListener.name);

    constructor(private readonly storages: StorageService) {}

    @OnEvent('workflow.run.completed')
    async handleCompleted(payload: WorkflowRunEventPayload): Promise<void> {
        await this.cleanup(payload.workflowRunId);
    }

    @OnEvent('workflow.run.failed')
    async handleFailed(payload: WorkflowRunEventPayload): Promise<void> {
        await this.cleanup(payload.workflowRunId);
    }

    @OnEvent('workflow.run.cancelled')
    async handleCancelled(payload: WorkflowRunEventPayload): Promise<void> {
        await this.cleanup(payload.workflowRunId);
    }

    private async cleanup(workflowRunId: string): Promise<void> {
        try {
            await this.storages.cleanupWorkflowStorages(workflowRunId);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`Workflow storage cleanup failed run=${workflowRunId}: ${message}`);
        }
    }
}
