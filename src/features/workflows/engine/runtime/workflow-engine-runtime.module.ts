import {forwardRef, Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {AgentsModule} from '../../../agents/agents.module';
import {ApprovalsModule} from '../../../approvals/approvals.module';
import {AuthModule} from '../../../identity/auth/auth.module';
import {McpCoreModule} from '../../../mcp/mcp-core.module';
import {
    PackageMcpMutationDispatcherBindingService,
} from '../../../mcp/server/package-mcp-mutation-dispatcher-binding.service';
import {
    PackageMcpMutationDispatcherService,
} from '../../../mcp/server/package-mcp-mutation-dispatcher.service';
import {StorageModule} from '../../../storages/storage.module';
import {
    WorkflowActionSetEntity,
    WorkflowApprovalUseEntity,
    WorkflowRunRelationEntity,
} from '../../entities/workflow-engine-state.entities';
import {ResumeEventEntity} from '../../entities/resume-event.entity';
import {WaitRequestEntity} from '../../entities/wait-request.entity';
import {
    WorkflowActionJournalEntity,
    WorkflowBudgetAccountEntity,
    WorkflowProviderAttemptEntity,
} from '../../entities/workflow-recovery-state.entities';
import {WorkflowRunEntity} from '../../entities/workflow-run.entity';
import {WorkflowStepStateEntity} from '../../entities/workflow-step-state.entity';
import {
    WorkflowCommunicationMessageEntity,
} from '../../entities/workflow-communication-message.entity';
import {WorkflowHostToolsModule} from '../../tools/workflow-host-tools.module';
import {
    WorkflowActionAdapterRegistry,
    WorkflowActionSetService,
} from '../actions';
import {WorkflowEngineStateModule} from '../state/workflow-engine-state.module';
import {
    WorkflowExternalEvaluationActionAdapter,
} from '../project/workflow-external-evaluation-action-adapter';
import {
    WorkflowProjectEngineModule,
} from '../project/workflow-project-engine.module';
import {
    DefaultWorkflowEngineAgentAdapter,
    DefaultWorkflowEngineToolAdapter,
} from './adapters';
import {
    WORKFLOW_ENGINE_AGENT_ADAPTER,
    WORKFLOW_ENGINE_TOOL_ADAPTER,
} from './runtime-contracts';
import {
    WorkflowLiveExecutableRegistryService,
} from './workflow-live-executable-registry.service';
import {WorkflowEngineExecutorService} from './workflow-engine-executor.service';
import {WorkflowEngineWorkerService} from './workflow-engine-worker.service';
import {WorkflowEngineBudgetHooksService} from './workflow-engine-budget-hooks.service';
import {
    WorkflowActionReconciliationWorkerService,
} from './workflow-action-reconciliation-worker.service';
import {
    STORAGE_WORKFLOW_ACTION_ADAPTERS,
} from '../../tools/storage-workflow-action-adapters';
import {HostMutationToolAdapterService} from '../actions/host-mutation-tool-adapter.service';

@Module({
    imports: [
        TypeOrmModule.forFeature([
            ResumeEventEntity,
            WaitRequestEntity,
            WorkflowActionJournalEntity,
            WorkflowBudgetAccountEntity,
            WorkflowProviderAttemptEntity,
            WorkflowActionSetEntity,
            WorkflowApprovalUseEntity,
            WorkflowRunRelationEntity,
            WorkflowRunEntity,
            WorkflowStepStateEntity,
            WorkflowCommunicationMessageEntity,
        ]),
        AuthModule,
        ApprovalsModule,
        StorageModule,
        forwardRef(() => AgentsModule),
        McpCoreModule,
        forwardRef(() => WorkflowHostToolsModule),
        forwardRef(() => WorkflowEngineStateModule),
        forwardRef(() => WorkflowProjectEngineModule),
    ],
    providers: [
        DefaultWorkflowEngineToolAdapter,
        DefaultWorkflowEngineAgentAdapter,
        {
            provide: WORKFLOW_ENGINE_TOOL_ADAPTER,
            useExisting: DefaultWorkflowEngineToolAdapter,
        },
        {
            provide: WORKFLOW_ENGINE_AGENT_ADAPTER,
            useExisting: DefaultWorkflowEngineAgentAdapter,
        },
        WorkflowActionAdapterRegistry,
        HostMutationToolAdapterService,
        WorkflowExternalEvaluationActionAdapter,
        ...STORAGE_WORKFLOW_ACTION_ADAPTERS,
        WorkflowLiveExecutableRegistryService,
        WorkflowActionSetService,
        WorkflowEngineBudgetHooksService,
        PackageMcpMutationDispatcherService,
        PackageMcpMutationDispatcherBindingService,
        WorkflowEngineExecutorService,
        WorkflowEngineWorkerService,
        WorkflowActionReconciliationWorkerService,
    ],
    exports: [
        WORKFLOW_ENGINE_TOOL_ADAPTER,
        WORKFLOW_ENGINE_AGENT_ADAPTER,
        WorkflowActionAdapterRegistry,
        WorkflowLiveExecutableRegistryService,
        WorkflowActionSetService,
        WorkflowEngineBudgetHooksService,
        WorkflowEngineExecutorService,
        WorkflowEngineStateModule,
    ],
})
export class WorkflowEngineRuntimeModule {}
