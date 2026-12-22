import {Global, Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {MetricsModule} from '../../platform/metrics/metrics.module';
import {LlmModule} from '../agents/llm/llm.module';
import {WorkflowModule} from '../workflows/workflow.module';
import {UsersModule} from '../identity/users/users.module';
import {MemoryFormationCoordinatorService} from './formation/memory-formation-coordinator.service';
import {
    MemoryFormationConsolidationService,
} from './formation/memory-formation-consolidation.service';
import {MemoryFormationCuratorService} from './formation/memory-formation-curator.service';
import {MemoryFormationJobEntity} from './formation/memory-formation-job.entity';
import {MemoryFormationJobRepository} from './formation/memory-formation-job.repository';
import {MemoryFormationLifecycleService} from './formation/memory-formation-lifecycle.service';
import {MemoryFormationMetricsService} from './formation/memory-formation-metrics.service';
import {MemoryFormationPublisherService} from './formation/memory-formation-publisher.service';
import {MemoryFormationReconcilerService} from './formation/memory-formation-reconciler.service';
import {MemoryFormationWorkerService} from './formation/memory-formation-worker.service';
import {MemoryEmbeddingMetricsService} from './embedding/memory-embedding.metrics';
import {MemoryEmbeddingService} from './embedding/memory-embedding.service';
import {MEMORY_REPLACEABLE_BINDINGS} from './memory-bindings';
import {MemoryAccessStampService} from './memory-access-stamp.service';
import {MemoryHistoryService} from './history/memory-history.service';
import {MemoryEntityRegistryService} from './memory-entity-registry.service';
import {MemoryGraphService} from './memory-graph.service';
import {MemoryApprovalProjectionListener} from './projection/memory-approval-projection.listener';
import {MemoryProjectionMetricsService} from './projection/memory-projection.metrics';
import {MemoryProjectionSourceService} from './projection/memory-projection-sources';
import {MemoryProjectionWriterService} from './projection/memory-projection.writer';
import {MemoryRunProjectionListener} from './projection/memory-run-projection.listener';
import {MemoryScheduleProjectionListener} from './projection/memory-schedule-projection.listener';
import {MemoryTriggerProjectionListener} from './projection/memory-trigger-projection.listener';
import {MemoryExpansionService} from './retrieval/memory-expansion.service';
import {MemoryRetrievalService} from './retrieval/memory-retrieval.service';
import {MemoryStandingContextService} from './retrieval/memory-standing-context.service';
import {MemoryUserContextService} from './retrieval/memory-user-context.service';
import {MemoryToolGroup} from './memory-tools.group';
import {MemoryService} from './memory.service';
import {MemoryRetentionMetricsService} from './retention/memory-retention.metrics';
import {MemoryRetentionService} from './retention/memory-retention.service';

@Global()
@Module({
    imports: [
        TypeOrmModule.forFeature([MemoryFormationJobEntity]),
        LlmModule,
        MetricsModule,
        UsersModule,
        WorkflowModule,
    ],
    providers: [
        MemoryFormationJobRepository,
        MemoryFormationLifecycleService,
        MemoryFormationMetricsService,
        MemoryFormationCuratorService,
        MemoryFormationReconcilerService,
        MemoryFormationPublisherService,
        MemoryFormationCoordinatorService,
        MemoryFormationConsolidationService,
        MemoryFormationWorkerService,
        MemoryEntityRegistryService,
        MemoryEmbeddingMetricsService,
        ...MEMORY_REPLACEABLE_BINDINGS,
        MemoryEmbeddingService,
        MemoryGraphService,
        MemoryHistoryService,
        MemoryAccessStampService,
        MemoryRetrievalService,
        MemoryUserContextService,
        MemoryStandingContextService,
        MemoryExpansionService,
        MemoryService,
        MemoryRetentionMetricsService,
        MemoryRetentionService,
        MemoryProjectionMetricsService,
        MemoryProjectionSourceService,
        MemoryProjectionWriterService,
        MemoryRunProjectionListener,
        MemoryApprovalProjectionListener,
        MemoryTriggerProjectionListener,
        MemoryScheduleProjectionListener,
        MemoryToolGroup,
    ],
    exports: [
        MemoryGraphService,
        MemoryHistoryService,
        MemoryService,
        MemoryEmbeddingService,
        MemoryFormationLifecycleService,
    ],
})
export class MemoryModule {}
