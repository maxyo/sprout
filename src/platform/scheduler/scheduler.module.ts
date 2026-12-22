import {Module} from '@nestjs/common';
import {SchedulerRegistryService} from './scheduler-registry.service';

@Module({
    providers: [SchedulerRegistryService],
    exports: [SchedulerRegistryService],
})
export class SchedulerModule {}
