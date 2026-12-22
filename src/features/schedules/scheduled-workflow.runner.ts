import {Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy} from '@nestjs/common';
import {AppConfig} from '../../platform/config/app.config';
import {SchedulerRegistryService} from '../../platform/scheduler/scheduler-registry.service';
import {ScheduledWorkflowService} from './scheduled-workflow.service';

const SCHEDULE_RUNNER_INTERVAL = 'scheduled-workflow-runner';

@Injectable()
export class ScheduledWorkflowRunner implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(ScheduledWorkflowRunner.name);
    private running = false;

    constructor(
        private readonly config: AppConfig,
        private readonly registry: SchedulerRegistryService,
        private readonly schedules: ScheduledWorkflowService,
    ) {}

    async onApplicationBootstrap(): Promise<void> {
        await this.schedules.initializeRuntime();
        const intervalMs = this.config.schedulePollIntervalMs;
        if (intervalMs <= 0) {
            this.logger.log('Scheduled workflow runner disabled.');
            return;
        }
        if (this.registry.doesExist('interval', SCHEDULE_RUNNER_INTERVAL)) return;
        const interval = setInterval(() => {
            void this.tick();
        }, intervalMs);
        interval.unref();
        this.registry.addInterval(SCHEDULE_RUNNER_INTERVAL, interval);
        void this.tick();
        this.logger.log(`Scheduled workflow runner started intervalMs=${intervalMs}`);
    }

    onModuleDestroy(): void {
        this.registry.deleteInterval(SCHEDULE_RUNNER_INTERVAL);
    }

    async tick(now: Date = new Date()): Promise<void> {
        this.registry.recordHeartbeat(SCHEDULE_RUNNER_INTERVAL, false, now);
        if (this.running) return;
        this.running = true;
        try {
            const result = await this.schedules.runDue(now);
            this.registry.recordHeartbeat(SCHEDULE_RUNNER_INTERVAL, true, now);
            if (result.checked > 0) {
                this.logger.log(
                    `Scheduled workflow tick checked=${result.checked} started=${result.started} skipped=${result.skipped} failed=${result.failed}`,
                );
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`Scheduled workflow tick failed: ${message}`);
        } finally {
            this.running = false;
        }
    }
}
