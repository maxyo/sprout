import {Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {DatabaseModule} from '../../platform/persistence/database.module';
import {ProcessRunnerModule} from '../../platform/process-runner/process-runner.module';
import {DockerStorageBackendService} from './docker-storage-backend.service';
import {StorageLifecyclePinEntity} from './entities/storage-lifecycle-pin.entity';
import {StorageEntity} from './entities/storage.entity';
import {StorageMaintenanceService} from './storage-maintenance.service';
import {StorageService} from './storage.service';
import {StorageWorkflowCleanupListener} from './storage-workflow-cleanup.listener';

@Module({
    imports: [
        DatabaseModule,
        ProcessRunnerModule,
        TypeOrmModule.forFeature([
            StorageEntity,
            StorageLifecyclePinEntity,
        ]),
    ],
    providers: [
        DockerStorageBackendService,
        StorageService,
        StorageMaintenanceService,
        StorageWorkflowCleanupListener,
    ],
    exports: [
        StorageService,
    ],
})
export class StorageModule {}
