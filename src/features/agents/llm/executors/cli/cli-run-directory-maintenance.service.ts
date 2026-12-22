import {Injectable, Logger, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {AppConfig} from '../../../../../platform/config/app.config';
import {CliRunDirectorySweeper} from '../runtime/cli-run-directory';

@Injectable()
export class CliRunDirectoryMaintenanceService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(CliRunDirectoryMaintenanceService.name);
    private readonly sweeper: CliRunDirectorySweeper;

    constructor(config: AppConfig) {
        this.sweeper = new CliRunDirectorySweeper(config.llmRuntimeSessionsDir);
    }

    async onModuleInit(): Promise<void> {
        try {
            const result = await this.sweeper.start();
            if (result.errors > 0) {
                this.logger.warn(JSON.stringify({
                    event: 'cli_run_directory_sweep_incomplete',
                    errors: result.errors,
                }));
            }
        } catch {
            this.logger.warn(JSON.stringify({event: 'cli_run_directory_sweep_unavailable'}));
        }
    }

    async onModuleDestroy(): Promise<void> {
        await this.sweeper.stop();
    }
}
