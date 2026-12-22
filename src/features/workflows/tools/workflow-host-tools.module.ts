import {Module} from '@nestjs/common';
import {DiscoveryModule} from '@nestjs/core';
import {ProcessRunnerModule} from '../../../platform/process-runner/process-runner.module';
import {StorageModule} from '../../storages/storage.module';
import {StorageWorkflowMutationService} from './storage-workflow-mutation.service';
import {StorageWorkflowProcessorService} from './storage-workflow-processor.service';
import {StorageWorkflowToolGroup} from './storage-workflow-tools.group';
import {
    WorkflowInputValidatorRegistryService,
} from '../validators/workflow-input-validator-registry.service';

@Module({
    imports: [
        DiscoveryModule,
        StorageModule,
        ProcessRunnerModule,
    ],
    providers: [
        StorageWorkflowProcessorService,
        StorageWorkflowMutationService,
        StorageWorkflowToolGroup,
        WorkflowInputValidatorRegistryService,
    ],
    exports: [
        WorkflowInputValidatorRegistryService,
        StorageWorkflowMutationService,
        StorageWorkflowProcessorService,
    ],
})
export class WorkflowHostToolsModule {}
