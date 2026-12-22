import {Module} from '@nestjs/common';
import {DatabaseClientService} from './database-client.service';
import {DatabaseDataSourceFactory} from './database-data-source.factory';
import {DatabaseDataSourceRegistry} from './database-data-source.registry';
import {DatabaseQueryService} from './database-query.service';
import {DatabaseReadService} from './database-read.service';

@Module({
    providers: [
        DatabaseDataSourceFactory,
        DatabaseDataSourceRegistry,
        DatabaseReadService,
        DatabaseQueryService,
        DatabaseClientService,
    ],
    exports: [DatabaseClientService],
})
export class DatabaseInfrastructureModule {}
