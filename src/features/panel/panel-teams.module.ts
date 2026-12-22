import {Module} from '@nestjs/common';
import {TeamsModule} from '../identity/users/teams.module';
import {PanelAuthModule} from './panel-auth.module';
import {PanelTeamsController} from './teams/panel-teams.controller';
import {PanelTeamsService} from './teams/panel-teams.service';

@Module({imports: [TeamsModule, PanelAuthModule], controllers: [PanelTeamsController], providers: [PanelTeamsService]})
export class PanelTeamsModule {}
