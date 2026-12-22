import {Global, Module} from '@nestjs/common';
import {TeamAccessService} from '../identity/users/team-access.service';
import {UsersModule} from '../identity/users/users.module';
import {PanelAuthController} from './auth/panel-auth.controller';
import {PanelAuthService} from './auth/panel-auth.service';
import {PanelAdminGuard, PanelGlobalAdminGuard} from './auth/panel-admin.guard';
import {PanelPasswordService} from './auth/panel-password.service';
import {PanelPasswordHasher} from './auth/panel-password-hasher';

@Global()
@Module({imports: [UsersModule], providers: [TeamAccessService, PanelAuthService, PanelAdminGuard, PanelGlobalAdminGuard, PanelPasswordService, PanelPasswordHasher], controllers: [PanelAuthController], exports: [PanelAuthService, PanelAdminGuard, PanelGlobalAdminGuard, TeamAccessService]})
export class PanelAuthModule {}
