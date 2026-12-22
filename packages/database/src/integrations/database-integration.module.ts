import {Module} from '@nestjs/common';
import {DatabaseInfrastructureModule} from './database-infrastructure.module';
import {DatabaseIntegrationProvider} from './database-integration.provider';

@Module({
    imports: [DatabaseInfrastructureModule],
    providers: [DatabaseIntegrationProvider],
})
export class DatabaseIntegrationModule {}
