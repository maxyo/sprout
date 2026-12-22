import {Module} from '@nestjs/common';
import {AppConfig} from '../../platform/config/app.config';
import {HealthModule} from '../../platform/health/health.module';
import {MetricsModule} from '../../platform/metrics/metrics.module';
import {ApplicationFileLogStatusService} from '../../platform/observability/application-file-log-status.service';
import {
    APPLICATION_LOG_FILE_PREFIX,
    resolveApplicationLogDirectory,
} from '../../platform/observability/application-log-paths';
import {ApplicationLogReader} from '../../platform/observability/application-log-reader';
import {ApplicationInfoService} from './application-info.service';
import {ApplicationStatusService} from './application-status.service';
import {DiagnosticsToolGroup} from './diagnostics-tools.group';
import {APPLICATION_LOG_READER} from './diagnostics.tokens';
import {StorageDiagnosticsToolGroup} from './storage-diagnostics-tools.group';
import {StorageModule} from '../storages/storage.module';
import {UsersModule} from '../identity/users/users.module';

@Module({
    imports: [HealthModule, MetricsModule, StorageModule, UsersModule],
    providers: [
        ApplicationFileLogStatusService,
        ApplicationInfoService,
        ApplicationStatusService,
        DiagnosticsToolGroup,
        StorageDiagnosticsToolGroup,
        {
            provide: APPLICATION_LOG_READER,
            inject: [AppConfig],
            useFactory: (config: AppConfig): ApplicationLogReader => new ApplicationLogReader({
                directory: resolveApplicationLogDirectory(config.logFileDirectory, config.storagePath),
                filePrefix: APPLICATION_LOG_FILE_PREFIX,
            }),
        },
    ],
    exports: [ApplicationFileLogStatusService, ApplicationInfoService],
})
export class DiagnosticsModule {}
