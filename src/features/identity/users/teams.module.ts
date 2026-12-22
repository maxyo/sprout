import {Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {DatabaseModule} from '../../../platform/persistence/database.module';
import {TeamEntity} from './team.entity';
import {TeamService} from './team.service';
import {TeamAccessService} from './team-access.service';

@Module({
    imports: [DatabaseModule, TypeOrmModule.forFeature([TeamEntity])],
    providers: [TeamService, TeamAccessService],
    exports: [TeamService, TeamAccessService],
})
export class TeamsModule {}
