import {Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {UserEntity} from './user.entity';
import {TeamEntity} from './team.entity';
import {UserIdentityEntity} from './entities/user-identity.entity';
import {UserService} from './user.service';
import {UserIdentityService} from './user-identity.service';
import {DatabaseModule} from '../../../platform/persistence/database.module';
import {IntegrationConnectionEntity} from './entities/integration-connection.entity';
import {IntegrationConnectionRepository} from './integration-connection.repository';
import {IntegrationConnectionService} from './integration-connection.service';
import {TeamsModule} from './teams.module';

@Module({
    imports: [
        DatabaseModule,
        TeamsModule,
        TypeOrmModule.forFeature([
            UserEntity,
            TeamEntity,
            IntegrationConnectionEntity,
            UserIdentityEntity,
        ]),
    ],
    providers: [
        UserService,
        UserIdentityService,
        IntegrationConnectionRepository,
        IntegrationConnectionService,
    ],
    exports: [
        UserService,
        TeamsModule,
        UserIdentityService,
        IntegrationConnectionService,
    ],
})
export class UsersModule {}
