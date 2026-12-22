import {Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {AgentsModule} from '../features/agents/agents.module';
import {AgentConfigsModule} from '../features/agent-configs/agent-configs.module';
import {McpModule} from '../features/mcp/mcp.module';
import {ChannelsCoreModule} from '../features/channels/core/channels-core.module';
import {AuthModule} from '../features/identity/auth/auth.module';
import {UsersModule} from '../features/identity/users/users.module';
import {StorageModule} from '../features/storages/storage.module';
import {WorkflowModule} from '../features/workflows/workflow.module';
import {RunEntity} from '../platform/persistence/entities/run.entity';
import {ToolCallLogEntity} from '../platform/persistence/entities/tool-call-log.entity';
import {LlmContinuationEntity} from '../platform/persistence/entities/llm-continuation.entity';
import {EvalAgentRunner} from './eval-agent-runner';
import {EvalController} from './eval.controller';
import {EvalFixtureStorageService} from './eval-fixture-storage.service';
import {EvalGitLabStubService} from './eval-gitlab-stub.service';
import {EvalRunnerService} from './eval-runner.service';
import {EvalToolGroup} from './eval-tool.group';
import {EvalDataBootstrapService} from './eval-data-bootstrap.service';
import {EvalApprovalGateway, EvalApprovalScriptService, EvalChannelBootstrap} from './eval-approval.gateway';
import {EvalHttpServerBootstrap} from './eval-http-server-timeout';
import {EvalTraceRepository} from './eval-trace.repository';
import {EvalWorkflowCheckpointService} from './eval-workflow-checkpoint.service';
import {EvalWorkflowRunner} from './eval-workflow-runner';
import {
    EvalScriptedAgentAdapter,
    EvalScriptedAgentRegistry,
} from './eval-scripted-agent.service';
import {UserIdentityEntity} from '../features/identity/users/entities/user-identity.entity';
import {WaitRequestEntity} from '../features/workflows/entities/wait-request.entity';
import {WorkflowRunEntity} from '../features/workflows/entities/workflow-run.entity';
import {EvalDynamicWorkflowRunner} from './eval-dynamic-workflow-runner';
import {EvalBusinessStubService} from './eval-business-stub.service';
import {EvalAtlassianStubService} from './eval-atlassian-stub.service';
import {EvalLlmCredentialService} from './eval-llm-credential.service';
import {EvalMemoryService} from './eval-memory.service';
import {EvalConversationReplayService} from './eval-conversation-replay.service';
import {EvalFormationService} from './eval-formation.service';
import {EvalFormationDrainService} from './eval-formation-drain.service';
import {LlmRawTraceModule} from '../features/agents/llm/raw-trace';
import {MemoryFormationJobEntity} from '../features/memory/formation/memory-formation-job.entity';
import {UserEntity} from '../features/identity/users/user.entity';
import {EvalContinuationRegistry} from './eval-continuation-registry';
import {
    EvalConversationAuthorProvisioningService,
    EvalConversationAuthorRegistry,
} from './eval-conversation-author.service';
import {EvalWorkflowStorageRetentionService} from './eval-workflow-storage-retention.service';
import {EvalWorkflowEvidenceService} from './eval-workflow-evidence.service';
import {EvalWorkflowMemoryFixtureService} from './eval-workflow-memory-fixture.service';
import {EvalTransportDiagnosticsService} from './eval-transport-diagnostics.service';
import {EvalRuntimeDiagnosticsService} from './eval-runtime-diagnostics.service';

@Module({
    imports: [
        AgentsModule,
        LlmRawTraceModule,
        AgentConfigsModule,
        McpModule,
        ChannelsCoreModule,
        AuthModule,
        UsersModule,
        WorkflowModule,
        StorageModule,
        TypeOrmModule.forFeature([
            RunEntity,
            ToolCallLogEntity,
            LlmContinuationEntity,
            UserIdentityEntity,
            UserEntity,
            WaitRequestEntity,
            WorkflowRunEntity,
            MemoryFormationJobEntity,
        ]),
    ],
    controllers: [EvalController],
    providers: [
        EvalAgentRunner,
        EvalRunnerService,
        EvalToolGroup,
        EvalDataBootstrapService,
        EvalApprovalScriptService,
        EvalApprovalGateway,
        EvalChannelBootstrap,
        EvalHttpServerBootstrap,
        EvalTraceRepository,
        EvalFixtureStorageService,
        EvalGitLabStubService,
        EvalWorkflowRunner,
        EvalWorkflowCheckpointService,
        EvalScriptedAgentRegistry,
        EvalScriptedAgentAdapter,
        EvalDynamicWorkflowRunner,
        EvalBusinessStubService,
        EvalAtlassianStubService,
        EvalLlmCredentialService,
        EvalMemoryService,
        EvalConversationReplayService,
        EvalFormationService,
        EvalFormationDrainService,
        EvalContinuationRegistry,
        EvalConversationAuthorRegistry,
        EvalConversationAuthorProvisioningService,
        EvalWorkflowStorageRetentionService,
        EvalWorkflowEvidenceService,
        EvalWorkflowMemoryFixtureService,
        EvalTransportDiagnosticsService,
        EvalRuntimeDiagnosticsService,
    ],
})
export class EvalModule {}
