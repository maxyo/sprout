import {
    Injectable,
    Logger,
    type OnApplicationBootstrap,
    type OnApplicationShutdown,
} from '@nestjs/common';
import {WorkflowQuestionSetService} from './workflow-question-set.service';
import {WorkflowSessionCheckpointService} from './workflow-session-checkpoint.service';

const MAINTENANCE_INTERVAL_MS = 60_000;
const SESSION_CLEANUP_BATCH_SIZE = 100;
const QUESTION_EXPIRY_BATCH_SIZE = 100;
const THREAD_BINDING_BATCH_SIZE = 100;

export type WorkflowEngineStateMaintenanceResult = {
    expiredQuestionSets: number;
    purgedSessionCheckpoints: number;
    closedThreadBindings: number;
};

const EMPTY_RESULT: WorkflowEngineStateMaintenanceResult = {
    expiredQuestionSets: 0,
    purgedSessionCheckpoints: 0,
    closedThreadBindings: 0,
};

@Injectable()
export class WorkflowEngineStateMaintenanceService
implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(WorkflowEngineStateMaintenanceService.name);
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    public constructor(
        private readonly sessionCheckpoints: WorkflowSessionCheckpointService,
        private readonly questionSets: WorkflowQuestionSetService,
    ) {}

    onApplicationBootstrap(): void {
        void this.tick();
        this.timer = setInterval(() => void this.tick(), MAINTENANCE_INTERVAL_MS);
        this.timer.unref();
    }

    onApplicationShutdown(): void {
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
    }

    async tick(now = new Date()): Promise<WorkflowEngineStateMaintenanceResult> {
        if (this.running) return {...EMPTY_RESULT};
        this.running = true;
        try {
            const expiredQuestionSets = await this.questionSets.expireDue(
                now,
                QUESTION_EXPIRY_BATCH_SIZE,
            );
            const purgedSessionCheckpoints =
                await this.sessionCheckpoints.cleanupUnavailable({
                now,
                limit: SESSION_CLEANUP_BATCH_SIZE,
            });
            const closedThreadBindings = await this.questionSets.closeThreadBindingsOfTerminalRuns(
                now,
                THREAD_BINDING_BATCH_SIZE,
            );
            return {expiredQuestionSets, purgedSessionCheckpoints, closedThreadBindings};
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`Workflow engine state maintenance failed: ${message}`);
            return {...EMPTY_RESULT};
        } finally {
            this.running = false;
        }
    }
}
