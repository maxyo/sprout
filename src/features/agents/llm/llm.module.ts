import {Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {DatabaseModule} from '../../../platform/persistence/database.module';
import {ProcessRunnerModule} from '../../../platform/process-runner/process-runner.module';
import {
    LlmContinuationEntity,
    LlmContinuationRevocationEntity,
} from '../../../platform/persistence/entities/llm-continuation.entity';
import {AgentActionEventEntity} from '../../../platform/persistence/entities/agent-action-event.entity';
import {RunEntity} from '../../../platform/persistence/entities/run.entity';
import {LlmContinuationRepository} from '../../../platform/persistence/repositories/llm-continuation.repository';
import {RunRepository} from '../../../platform/persistence/repositories/run.repository';
import {McpCoreModule} from '../../mcp/mcp-core.module';
import {LlmExecutorService} from './llm-executor.service';
import {LlmSessionService} from './llm-session.service';
import {RunLifecycleService} from './run-lifecycle.service';
import {AgentActionEventService} from './actions/agent-action-event.service';
import {CliSessionArtifactsService} from './sessions/cli-session-artifacts.service';
import {LlmContinuationStore} from './sessions/llm-continuation.store';
import {LlmContinuationCleanupService} from './sessions/llm-continuation-cleanup.service';
import {LlmAccessRouterService} from './llm-access-router.service';
import {llmExecutorProviders} from './llm.providers';
import {EgressToolGroup} from './executors/runtime/egress/egress-tools.group';
import {StorageModule} from '../../storages';
import {AuthModule} from '../../identity/auth/auth.module';
import {AgentConversationBindingEntity} from './sessions/agent-conversation-binding.entity';
import {AgentConversationBindingRepository} from './sessions/agent-conversation-binding.repository';
import {AgentConversationSessionService} from './sessions/agent-conversation-session.service';
import {ApiTokenPricingService} from './api-token-pricing.service';
import {LlmRawTraceModule} from './raw-trace';
import {
    AgentRunCompletionOutboxEntity,
} from '../runtime/agent-run-completion-outbox.entity';
import {
    AgentRunCompletionOutboxService,
} from '../runtime/agent-run-completion-outbox.service';
@Module({
    imports: [
        DatabaseModule,
        TypeOrmModule.forFeature([
            RunEntity,
            LlmContinuationEntity,
            LlmContinuationRevocationEntity,
            AgentActionEventEntity,
            AgentConversationBindingEntity,
            AgentRunCompletionOutboxEntity,
        ]),
        AuthModule,
        ProcessRunnerModule,
        StorageModule,
        McpCoreModule,
        LlmRawTraceModule,
    ],
    providers: [
        RunRepository,
        LlmContinuationRepository,
        LlmSessionService,
        ApiTokenPricingService,
        AgentRunCompletionOutboxService,
        RunLifecycleService,
        AgentActionEventService,
        LlmContinuationStore,
        LlmContinuationCleanupService,
        AgentConversationBindingRepository,
        AgentConversationSessionService,
        LlmAccessRouterService,
        CliSessionArtifactsService,
        ...llmExecutorProviders,
        EgressToolGroup,
        LlmExecutorService,
    ],
    exports: [
        LlmSessionService,
        ApiTokenPricingService,
        RunLifecycleService,
        AgentActionEventService,
        LlmContinuationStore,
        LlmAccessRouterService,
        CliSessionArtifactsService,
        LlmExecutorService,
        AgentConversationSessionService,
        AgentRunCompletionOutboxService,
        LlmRawTraceModule,
    ],
})
export class LlmModule {}
