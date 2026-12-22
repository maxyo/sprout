import {Global, Module} from '@nestjs/common';
import {DatabaseModule} from '../../../platform/persistence/database.module';
import {IntegrationInvocationService} from './integration-invocation.service';

@Global()
@Module({imports: [DatabaseModule], providers: [IntegrationInvocationService], exports: [IntegrationInvocationService]})
export class IntegrationAuditModule {}
