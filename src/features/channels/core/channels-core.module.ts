import {Global, Module, forwardRef} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {AgentsModule} from '../../agents/agents.module';
import {WorkflowRunEntity} from '../../workflows/entities/workflow-run.entity';
import {WorkflowRunReportViewService} from './workflow-run-report-view.service';
import {
    DEFAULT_WORKFLOW_RUN_REPORT_LISTENER_OPTIONS,
    WORKFLOW_RUN_REPORT_LISTENER_OPTIONS,
    WorkflowRunReportListener,
} from './workflow-run-report.listener';
import {AuthModule} from '../../identity/auth/auth.module';
import {UsersModule} from '../../identity/users/users.module';
import {ChannelRegistryService} from './channel-registry.service';
import {ChannelUserAccessService} from './channel-user-access.service';
import {ConversationOrchestratorService} from './conversation/conversation-orchestrator.service';
import {IntegrationAuthCompletionNotifierService} from './integration-auth-completion-notifier.service';
import {WorkflowInteractionService} from './workflow-interaction.service';
import {WorkflowThreadReplyRouterService} from './workflow-thread-reply-router.service';
import {WorkflowModule} from '../../workflows/workflow.module';
import {ModulesModule} from '../../modules/modules.module';
import {InteractionToolGroup} from '../../mcp/tools/groups/interaction-tools.group';
import {ChannelSettingsMenuService} from './settings/channel-settings-menu.service';
import {ConversationTraceExportService} from './trace/conversation-trace-export.service';
import {ConversationTurnQueueEntity} from './queue/conversation-turn-queue.entity';
import {ConversationTurnExecutionProbe} from './queue/conversation-turn-execution-probe';
import {ConversationTurnQueueMetricsService} from './queue/conversation-turn-queue.metrics';
import {ConversationTurnQueueRepository} from './queue/conversation-turn-queue.repository';
import {ConversationTurnQueueService} from './queue/conversation-turn-queue.service';
import {ConversationTurnRunnerRegistry} from './queue/conversation-turn-runner';
import {ConversationTurnProcessorService} from './queue/conversation-turn-processor.service';
import {WorkflowCompletionTurnRunner} from './queue/workflow-completion-turn.runner';
import {RunEntity} from '../../../platform/persistence/entities/run.entity';
import {ToolCallLogEntity} from '../../../platform/persistence/entities/tool-call-log.entity';
import {
    AgentActionEventEntity,
} from '../../../platform/persistence/entities/agent-action-event.entity';
import {WaitRequestEntity} from '../../workflows/entities/wait-request.entity';
import {LlmRawTraceModule} from '../../agents/llm/raw-trace';

@Global()
@Module({
    imports: [
        forwardRef(() => AgentsModule),
        AuthModule,
        UsersModule,
        LlmRawTraceModule,
        ModulesModule,
        forwardRef(() => WorkflowModule),
        TypeOrmModule.forFeature([
            RunEntity,
            WaitRequestEntity,
            WorkflowRunEntity,
            ConversationTurnQueueEntity,
            ToolCallLogEntity,
            AgentActionEventEntity,
        ]),
    ],
    providers: [
        ChannelRegistryService,
        ChannelUserAccessService,
        ConversationOrchestratorService,
        IntegrationAuthCompletionNotifierService,
        WorkflowInteractionService,
        WorkflowThreadReplyRouterService,
        WorkflowRunReportViewService,
        {
            provide: WORKFLOW_RUN_REPORT_LISTENER_OPTIONS,
            useValue: DEFAULT_WORKFLOW_RUN_REPORT_LISTENER_OPTIONS,
        },
        WorkflowRunReportListener,
        InteractionToolGroup,
        ChannelSettingsMenuService,
        ConversationTraceExportService,
        ConversationTurnExecutionProbe,
        ConversationTurnQueueMetricsService,
        ConversationTurnQueueRepository,
        ConversationTurnQueueService,
        ConversationTurnRunnerRegistry,
        WorkflowCompletionTurnRunner,
        ConversationTurnProcessorService,
    ],
    exports: [
        ChannelRegistryService,
        ChannelUserAccessService,
        ConversationOrchestratorService,
        WorkflowInteractionService,
        WorkflowThreadReplyRouterService,
        WorkflowRunReportViewService,
        WorkflowRunReportListener,
        ChannelSettingsMenuService,
        ConversationTraceExportService,
        ConversationTurnQueueService,
        ConversationTurnRunnerRegistry,
        ConversationTurnProcessorService,
    ],
})
export class ChannelsCoreModule {}
