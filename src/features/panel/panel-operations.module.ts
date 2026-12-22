import {Module} from '@nestjs/common';
import {UsersModule} from '../identity/users/users.module';
import {WorkflowModule} from '../workflows/workflow.module';
import {ChannelsCoreModule} from '../channels/core/channels-core.module';
import {SchedulesModule} from '../schedules/schedules.module';
import {IntegrationsCoreModule} from '../integrations/core';
import {PanelAuthModule} from './panel-auth.module';
import {PanelOperationsController} from './operations/panel-operations.controller';
import {PanelOperationsService} from './operations/panel-operations.service';
import {HealthModule} from '../../platform/health/health.module';
import {DiagnosticsModule} from '../diagnostics/diagnostics.module';
import {AuthModule} from '../identity/auth/auth.module';

@Module({imports: [UsersModule, WorkflowModule, ChannelsCoreModule, SchedulesModule, IntegrationsCoreModule, PanelAuthModule, HealthModule, DiagnosticsModule, AuthModule], providers: [PanelOperationsService], controllers: [PanelOperationsController]})
export class PanelOperationsModule {}
