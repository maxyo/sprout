import {Global, Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {AppConfigModule} from '../../../platform/config/app-config.module';
import {
    AgentActionEventEntity,
} from '../../../platform/persistence/entities/agent-action-event.entity';
import {ToolCallLogsModule} from '../../../platform/persistence/tool-call-logs.module';
import {SchedulesModule} from '../../schedules/schedules.module';
import {AuthModule} from '../../identity/auth/auth.module';
import {UsersModule} from '../../identity/users/users.module';
import {WorkflowModule} from '../workflow.module';
import {WorkflowRunRelationEntity} from '../entities/workflow-engine-state.entities';
import {WorkflowRunEntity} from '../entities/workflow-run.entity';
import {WorkflowStepStateEntity} from '../entities/workflow-step-state.entity';
import {
    IntegrationHttpHostCapabilityService,
} from './integration-http-host-capability.service';
import {PackageRuntimeBridgeService} from './package-runtime-bridge.service';
import {PackageWebhookHostService} from './package-webhook-host.service';
import {PackageWebhookController} from './package-webhook.controller';
import {REPOSITORY_AUTH_RESOLVER} from './repository-auth-resolver';
import {
    TraceToolCallsHostCapabilityService,
} from './trace-tool-calls-host-capability.service';

@Global()
@Module({
    imports: [
        TypeOrmModule.forFeature([
            AgentActionEventEntity,
            WorkflowRunEntity,
            WorkflowRunRelationEntity,
            WorkflowStepStateEntity,
        ]),
        AppConfigModule,
        AuthModule,
        UsersModule,
        WorkflowModule,
        SchedulesModule,
        ToolCallLogsModule,
    ],
    controllers: [PackageWebhookController],
    providers: [
        {
            provide: REPOSITORY_AUTH_RESOLVER,
            useExisting: PackageRuntimeBridgeService,
        },
        PackageWebhookHostService,
        IntegrationHttpHostCapabilityService,
        TraceToolCallsHostCapabilityService,
    ],
    exports: [
        REPOSITORY_AUTH_RESOLVER,
        WorkflowModule,
    ],
})
export class PackageRuntimeHostModule {}
