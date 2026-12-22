import {Module} from '@nestjs/common';
import {ChannelsCoreModule} from '../../features/channels/core/channels-core.module';
import {IntegrationsCoreModule} from '../../features/integrations/core/integrations-core.module';
import {MetricsModule} from '../metrics/metrics.module';
import {DatabaseModule} from '../persistence/database.module';
import {ProcessRunnerModule} from '../process-runner/process-runner.module';
import {SchedulerModule} from '../scheduler/scheduler.module';
import {RuntimeResourcesService} from '../diagnostics/runtime-resources.service';
import {HealthController} from './health.controller';
import {HealthProbeRegistry, HealthService} from './health.service';

@Module({
    imports: [
        DatabaseModule,
        ChannelsCoreModule,
        IntegrationsCoreModule,
        MetricsModule,
        ProcessRunnerModule,
        SchedulerModule,
    ],
    controllers: [HealthController],
    providers: [HealthProbeRegistry, HealthService, RuntimeResourcesService],
    exports: [HealthService, RuntimeResourcesService],
})
export class HealthModule {}
