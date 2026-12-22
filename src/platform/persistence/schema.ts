import {TeamAuditEntity} from '../../features/identity/users/team-audit.entity';
import {PanelGitMappingEntity, PanelGitPublicationEntity} from '../../features/panel/git/panel-git.entities';
import {LlmCredentialEntity} from '../../features/identity/auth/entities/llm-credential.entity';
import {PanelLoginTokenEntity, PanelSessionEntity, PanelPasswordCredentialEntity, PanelPasswordThrottleEntity, PanelVerifiedBotContextEntity} from '../../features/panel/auth/panel-auth.entities';
import {PanelUsageFactEntity, PanelConversationTurnEntity, PanelSessionRecordEntity} from '../../features/panel/analytics/panel-usage.entity';
import {PanelWorkflowDraftEntity, PanelWorkflowVersionEntity, PanelEditAuditEntity} from '../../features/panel/editing/panel-editing.entities';
import {IntegrationOAuthStateEntity} from '../../features/identity/auth/entities/integration-oauth-state.entity';
import {UserEntity} from '../../features/identity/users/user.entity';
import {TeamEntity} from '../../features/identity/users/team.entity';
import {UserIdentityEntity} from '../../features/identity/users/entities/user-identity.entity';
import {IntegrationConnectionEntity} from '../../features/identity/users/entities/integration-connection.entity';
import {ScheduledWorkflowEntity} from '../../features/schedules/entities/scheduled-workflow.entity';
import {ScheduledWorkflowRunEntity} from '../../features/schedules/entities/scheduled-workflow-run.entity';
import {StorageEntity} from '../../features/storages/entities/storage.entity';
import {StorageLifecyclePinEntity} from '../../features/storages/entities/storage-lifecycle-pin.entity';
import {TriggerAuditEntity} from '../../features/triggers/entities/trigger-audit.entity';
import {TriggerIdempotencyEntity} from '../../features/triggers/entities/trigger-idempotency.entity';
import {ResumeEventEntity} from '../../features/workflows/entities/resume-event.entity';
import {WaitRequestEntity} from '../../features/workflows/entities/wait-request.entity';
import {WorkflowRunEntity} from '../../features/workflows/entities/workflow-run.entity';
import {WorkflowStepStateEntity} from '../../features/workflows/entities/workflow-step-state.entity';
import {WorkflowRunReportEntity} from '../../features/workflows/entities/workflow-run-report.entity';
import {
    WorkflowActionSetEntity,
    WorkflowApprovalUseEntity,
    WorkflowExternalEvaluationEntity,
    WorkflowQuestionAnswerEntity,
    WorkflowQuestionSetEntity,
    WorkflowThreadBindingEntity,
    WorkflowThreadInboxEntity,
    WorkflowResultOutboxEntity,
    WorkflowRunRelationEntity,
    WorkflowSessionCheckpointEntity,
} from '../../features/workflows/entities/workflow-engine-state.entities';
import {
    ApprovalDeliveryOutboxEntity,
    WorkflowActionJournalEntity,
    WorkflowBudgetAccountEntity,
    WorkflowProviderAttemptEntity,
} from '../../features/workflows/entities/workflow-recovery-state.entities';
import {MemoryFormationJobEntity} from '../../features/memory/formation/memory-formation-job.entity';
import {AgentConversationBindingEntity} from '../../features/agents/llm/sessions/agent-conversation-binding.entity';
import {DynamicWorkflowDefinitionEntity} from '../../features/workflows/dynamic/dynamic-workflow-definition.entity';
import {
    WorkflowCommunicationMessageEntity,
} from '../../features/workflows/entities/workflow-communication-message.entity';
import {AgentActionEventEntity} from './entities/agent-action-event.entity';
import {
    LlmContinuationEntity,
    LlmContinuationRevocationEntity,
} from './entities/llm-continuation.entity';
import {RunEntity} from './entities/run.entity';
import {ToolCallLogEntity} from './entities/tool-call-log.entity';
import {LlmRawTraceEventEntity} from './entities/llm-raw-trace-event.entity';
import {WorkflowRunFeedbackEntity} from '../../features/workflows/entities/workflow-run-feedback.entity';
import {
    ConversationTurnQueueEntity,
} from '../../features/channels/core/queue/conversation-turn-queue.entity';
import {
    AgentRunCompletionOutboxEntity,
} from '../../features/agents/runtime/agent-run-completion-outbox.entity';

export const DB_ENTITIES = [
    TeamAuditEntity,
    PanelGitMappingEntity, PanelGitPublicationEntity,
    PanelLoginTokenEntity, PanelSessionEntity, PanelUsageFactEntity, PanelConversationTurnEntity, PanelSessionRecordEntity,
    PanelPasswordCredentialEntity, PanelPasswordThrottleEntity, PanelVerifiedBotContextEntity,
    PanelWorkflowDraftEntity, PanelWorkflowVersionEntity, PanelEditAuditEntity,
    RunEntity,
    LlmCredentialEntity,
    IntegrationOAuthStateEntity,
    UserEntity,
    TeamEntity,
    IntegrationConnectionEntity,
    UserIdentityEntity,
    WorkflowRunEntity,
    WorkflowStepStateEntity,
    WaitRequestEntity,
    ResumeEventEntity,
    WorkflowBudgetAccountEntity,
    WorkflowProviderAttemptEntity,
    WorkflowActionJournalEntity,
    ApprovalDeliveryOutboxEntity,
    WorkflowResultOutboxEntity,
    WorkflowActionSetEntity,
    WorkflowApprovalUseEntity,
    WorkflowSessionCheckpointEntity,
    WorkflowRunRelationEntity,
    WorkflowRunReportEntity,
    WorkflowQuestionSetEntity,
    WorkflowQuestionAnswerEntity,
    WorkflowThreadBindingEntity,
    WorkflowThreadInboxEntity,
    WorkflowExternalEvaluationEntity,
    ToolCallLogEntity,
    LlmRawTraceEventEntity,
    LlmContinuationEntity,
    LlmContinuationRevocationEntity,
    AgentConversationBindingEntity,
    MemoryFormationJobEntity,
    AgentActionEventEntity,
    TriggerIdempotencyEntity,
    TriggerAuditEntity,
    ScheduledWorkflowEntity,
    ScheduledWorkflowRunEntity,
    StorageEntity,
    StorageLifecyclePinEntity,
    DynamicWorkflowDefinitionEntity,
    WorkflowCommunicationMessageEntity,
    WorkflowRunFeedbackEntity,
    ConversationTurnQueueEntity,
    AgentRunCompletionOutboxEntity,
];
