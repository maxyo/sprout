import {Module} from '@nestjs/common';
import {UsersModule} from '../../identity/users/users.module';
import {AuthModule} from '../../identity/auth/auth.module';
import {IntegrationsCoreModule} from '../../integrations/core';
import {IntegrationAuditModule} from '../../integrations/audit/integration-audit.module';
import {PanelConnectionsController} from './panel-connections.controller';
import {PanelConnectionsService} from './panel-connections.service';

@Module({imports: [UsersModule, AuthModule, IntegrationsCoreModule, IntegrationAuditModule], controllers: [PanelConnectionsController], providers: [PanelConnectionsService]})
export class PanelConnectionsModule {}
