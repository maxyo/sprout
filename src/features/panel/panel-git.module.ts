import {Module} from '@nestjs/common';
import {UsersModule} from '../identity/users/users.module';
import {AuthModule} from '../identity/auth/auth.module';
import {InstalledSproutPackagesModule} from '../integrations/packages';
import {PanelAuthModule} from './panel-auth.module';
import {PanelEditingModule} from './panel-editing.module';
import {PanelGitController} from './git/panel-git.controller';
import {PanelGitService} from './git/panel-git.service';

@Module({imports: [UsersModule, AuthModule, InstalledSproutPackagesModule, PanelAuthModule, PanelEditingModule], controllers: [PanelGitController], providers: [PanelGitService]})
export class PanelGitModule {}
