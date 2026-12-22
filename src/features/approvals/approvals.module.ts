import {Global, Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {ResumeEventEntity} from '../workflows/entities/resume-event.entity';
import {WaitRequestEntity} from '../workflows/entities/wait-request.entity';
import {WorkflowRunEntity} from '../workflows/entities/workflow-run.entity';
import {ApprovalService} from './approval.service';
import {ApprovalMaintenanceService} from './approval-maintenance.service';
import {ApprovalDeliveryOutboxEntity, WorkflowActionJournalEntity, WorkflowProviderAttemptEntity} from '../workflows/entities/workflow-recovery-state.entities';
import {WorkflowStepStateEntity} from '../workflows/entities/workflow-step-state.entity';

@Global()
@Module({
    imports: [TypeOrmModule.forFeature([WaitRequestEntity, ResumeEventEntity, WorkflowRunEntity, WorkflowStepStateEntity, ApprovalDeliveryOutboxEntity, WorkflowActionJournalEntity, WorkflowProviderAttemptEntity])],
    providers: [ApprovalService, ApprovalMaintenanceService],
    exports: [ApprovalService, ApprovalMaintenanceService],
})
export class ApprovalsModule {}
