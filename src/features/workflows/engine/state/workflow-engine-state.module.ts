import {forwardRef, Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {ChannelsCoreModule} from '../../../channels/core/channels-core.module';
import {AuthModule} from '../../../identity/auth/auth.module';
import {
    WorkflowExternalEvaluationEntity,
    WorkflowQuestionAnswerEntity,
    WorkflowQuestionSetEntity,
    WorkflowResultOutboxEntity,
    WorkflowRunRelationEntity,
    WorkflowSessionCheckpointEntity,
} from '../../entities/workflow-engine-state.entities';
import {ApprovalDeliveryOutboxEntity} from '../../entities/workflow-recovery-state.entities';
import {ResumeEventEntity} from '../../entities/resume-event.entity';
import {WorkflowRunEntity} from '../../entities/workflow-run.entity';
import {WorkflowRunReportEntity} from '../../entities/workflow-run-report.entity';
import {WaitRequestEntity} from '../../entities/wait-request.entity';
import {WorkflowExternalEvaluationService} from './workflow-external-evaluation.service';
import {
    WorkflowEngineStateMaintenanceService,
} from './workflow-engine-state-maintenance.service';
import {WorkflowQuestionSetService} from './workflow-question-set.service';
import {
    DefaultWorkflowResultDeliveryAdapter,
} from './workflow-result-delivery';
import {
    DEFAULT_WORKFLOW_RESULT_PUBLISHER_OPTIONS,
    WORKFLOW_RESULT_PUBLISHER_OPTIONS,
    WorkflowResultOutboxPublisher,
} from './workflow-result-outbox.publisher';
import {WorkflowResultOutboxService} from './workflow-result-outbox.service';
import {WorkflowRunRelationService} from './workflow-run-relation.service';
import {WorkflowRunReportService} from './workflow-run-report.service';
import {WorkflowSessionCheckpointService} from './workflow-session-checkpoint.service';

const WORKFLOW_ENGINE_STATE_SERVICES = [
    WorkflowExternalEvaluationService,
    WorkflowQuestionSetService,
    WorkflowResultOutboxService,
    WorkflowRunRelationService,
    WorkflowRunReportService,
    WorkflowSessionCheckpointService,
] as const;

@Module({
    imports: [
        AuthModule,
        forwardRef(() => ChannelsCoreModule),
        TypeOrmModule.forFeature([
            ApprovalDeliveryOutboxEntity,
            WorkflowExternalEvaluationEntity,
            WorkflowQuestionAnswerEntity,
            WorkflowQuestionSetEntity,
            ResumeEventEntity,
            WorkflowResultOutboxEntity,
            WorkflowRunEntity,
            WorkflowRunRelationEntity,
            WorkflowRunReportEntity,
            WorkflowSessionCheckpointEntity,
            WaitRequestEntity,
        ]),
    ],
    providers: [
        ...WORKFLOW_ENGINE_STATE_SERVICES,
        DefaultWorkflowResultDeliveryAdapter,
        {
            provide: WORKFLOW_RESULT_PUBLISHER_OPTIONS,
            useValue: DEFAULT_WORKFLOW_RESULT_PUBLISHER_OPTIONS,
        },
        WorkflowResultOutboxPublisher,
        WorkflowEngineStateMaintenanceService,
    ],
    exports: [
        ...WORKFLOW_ENGINE_STATE_SERVICES,
        WorkflowResultOutboxPublisher,
        WorkflowEngineStateMaintenanceService,
    ],
})
export class WorkflowEngineStateModule {}
