import {Global, Module, forwardRef} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {SchedulerModule} from '../../platform/scheduler/scheduler.module';
import {AgentsModule} from '../agents/agents.module';
import {ChannelsCoreModule} from '../channels/core/channels-core.module';
import {UsersModule} from '../identity/users/users.module';
import {TriggersModule} from '../triggers';
import {WorkflowModule} from '../workflows/workflow.module';
import {ScheduleToolGroup} from './schedule-tools.group';
import {ScheduledWorkflowEntity} from './entities/scheduled-workflow.entity';
import {ScheduledWorkflowRunEntity} from './entities/scheduled-workflow-run.entity';
import {ScheduledWorkflowRunner} from './scheduled-workflow.runner';
import {ScheduledWorkflowService} from './scheduled-workflow.service';

@Global()
@Module({
    imports: [
        TypeOrmModule.forFeature([ScheduledWorkflowEntity, ScheduledWorkflowRunEntity]),
        SchedulerModule,
        forwardRef(() => AgentsModule),
        forwardRef(() => ChannelsCoreModule),
        UsersModule,
        forwardRef(() => TriggersModule),
        forwardRef(() => WorkflowModule),
    ],
    providers: [ScheduledWorkflowService, ScheduledWorkflowRunner, ScheduleToolGroup],
    exports: [ScheduledWorkflowService, ScheduleToolGroup],
})
export class SchedulesModule {}
