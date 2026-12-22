import {Module} from '@nestjs/common';
import {DatabaseInfrastructureModule} from '../integrations/database-infrastructure.module';
import {DatabaseToolGroup} from './database-tool.group';

@Module({
    imports: [DatabaseInfrastructureModule],
    providers: [DatabaseToolGroup],
})
export class DatabaseToolsModule {}
