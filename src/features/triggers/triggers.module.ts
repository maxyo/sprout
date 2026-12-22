import {forwardRef, Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {MetricsModule} from '../../platform/metrics/metrics.module';
import {AgentMetricsService} from '../../platform/metrics/agent-metrics.service';
import {WorkflowModule} from '../workflows/workflow.module';
import {TriggerAuditEntity} from './entities/trigger-audit.entity';
import {TriggerIdempotencyEntity} from './entities/trigger-idempotency.entity';
import {TriggerAuditService} from './runtime/trigger-audit.service';
import {TriggerDispatcherService} from './runtime/trigger-dispatcher.service';
import {TriggerIdempotencyService} from './runtime/trigger-idempotency.service';
import {DefaultTriggerWorkflowRunner} from './runtime/trigger-workflow-runner';

@Module({
    imports: [
        forwardRef(() => WorkflowModule),
        MetricsModule,
        TypeOrmModule.forFeature([TriggerIdempotencyEntity, TriggerAuditEntity]),
    ],
    providers: [
        TriggerAuditService,
        TriggerIdempotencyService,
        DefaultTriggerWorkflowRunner,
        {provide: 'TriggerWorkflowRunner', useExisting: DefaultTriggerWorkflowRunner},
        {
            provide: TriggerDispatcherService,
            inject: [TriggerAuditService, DefaultTriggerWorkflowRunner, TriggerIdempotencyService, AgentMetricsService],
            useFactory: (
                audit: TriggerAuditService,
                runner: DefaultTriggerWorkflowRunner,
                idempotency: TriggerIdempotencyService,
                metrics: AgentMetricsService,
            ) => new TriggerDispatcherService(audit, metrics, runner, idempotency),
        },
    ],
    exports: [TriggerAuditService, TriggerDispatcherService, TriggerIdempotencyService],
})
export class TriggersModule {}
