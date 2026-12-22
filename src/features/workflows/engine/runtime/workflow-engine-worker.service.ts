import {hostname} from 'node:os';
import {randomUUID} from 'node:crypto';
import {
    Injectable,
    Logger,
    type OnApplicationBootstrap,
    type OnApplicationShutdown,
} from '@nestjs/common';
import {WorkflowEngineFenceError, WorkflowEngineExecutorService} from './workflow-engine-executor.service';

const POLL_INTERVAL_MS = 1_000;
const MAX_RUNS_PER_TICK = 10;
const MAX_CONCURRENT_RUNS = 4;

@Injectable()
export class WorkflowEngineWorkerService
implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(WorkflowEngineWorkerService.name);
    private readonly workerId = `${hostname()}:${process.pid}:${randomUUID()}`;
    private timer: NodeJS.Timeout | null = null;
    private stopped = false;
    private activePoll: Promise<void> | null = null;

    public constructor(private readonly executor: WorkflowEngineExecutorService) {}

    onApplicationBootstrap(): void {
        this.stopped = false;
        this.startPoll();
        this.timer = setInterval(() => { this.startPoll(); }, POLL_INTERVAL_MS);
        this.timer.unref();
    }

    async onApplicationShutdown(): Promise<void> {
        this.stopped = true;
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
        this.executor.stopActiveExecutions();
        await this.activePoll;
    }

    private startPoll(): void {
        if (this.stopped || this.activePoll !== null) return;
        const poll = this.poll();
        this.activePoll = poll;
        void poll.finally(() => {
            if (this.activePoll === poll) this.activePoll = null;
        });
    }

    private async poll(): Promise<void> {
        try {
            let claimedSlots = 0;
            let idleObserved = false;
            const workers = Array.from(
                {length: Math.min(MAX_CONCURRENT_RUNS, MAX_RUNS_PER_TICK)},
                async () => {
                    while (!this.stopped && !idleObserved) {
                        const slot = claimedSlots;
                        claimedSlots += 1;
                        if (slot >= MAX_RUNS_PER_TICK) return;
                        const result = await this.executor.pollOnce(this.workerId);
                        if (result.status === 'idle') {
                            idleObserved = true;
                            return;
                        }
                    }
                },
            );
            const outcomes = await Promise.allSettled(workers);
            const failure = outcomes.find(
                (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected',
            );
            if (failure !== undefined) {
                throw failure.reason;
            }
        } catch (error) {
            if (this.stopped && error instanceof WorkflowEngineFenceError) return;
            this.logger.warn(
                `Workflow engine poll failed and will retry: ${errorMessage(error)}`,
            );
        }
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
