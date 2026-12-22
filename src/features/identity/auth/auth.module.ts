import {Global, Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {UsersModule} from '../users/users.module';
import {DatabaseModule} from '../../../platform/persistence/database.module';
import {IntegrationsCoreModule} from '../../integrations/core';
import {LlmCredentialEntity} from './entities/llm-credential.entity';
import {IntegrationOAuthStateEntity} from './entities/integration-oauth-state.entity';
import {LlmCredentialRepository} from './llm-credential.repository';
import {CredentialManagerService} from './credential-manager.service';
import {IntegrationOAuthService} from './integration-oauth.service';
import {IntegrationCredentialService} from './integration-credential.service';
import {IntegrationOAuthStateRepository} from './integration-oauth-state.repository';
import {RefreshSingleFlight} from './refresh-single-flight';
import {TokenCipherService} from './token-cipher.service';
import {AuthCallbackController} from './auth-callback.controller';
import {TeamCredentialService} from './team-credential.service';

@Global()
@Module({
    imports: [
        DatabaseModule,
        TypeOrmModule.forFeature([LlmCredentialEntity, IntegrationOAuthStateEntity]),
        UsersModule,
        IntegrationsCoreModule,
    ],
    providers: [
        LlmCredentialRepository,
        CredentialManagerService,
        IntegrationOAuthService,
        IntegrationCredentialService,
        IntegrationOAuthStateRepository,
        RefreshSingleFlight,
        TokenCipherService,
        TeamCredentialService,
    ],
    controllers: [AuthCallbackController],
    exports: [
        CredentialManagerService,
        IntegrationCredentialService,
        LlmCredentialRepository,
        TokenCipherService,
        TeamCredentialService,
    ],
})
export class AuthModule {}
