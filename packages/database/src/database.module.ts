import {Module} from '@nestjs/common';
import {DatabaseInfrastructureModule} from './integrations/database-infrastructure.module';
import {DatabaseIntegrationModule} from './integrations/database-integration.module';
import {DatabaseToolsModule} from './tools/database-tools.module';

@Module({
    imports: [
        DatabaseInfrastructureModule,
        DatabaseIntegrationModule,
        DatabaseToolsModule,
    ],
})
export class DatabaseModule {}
