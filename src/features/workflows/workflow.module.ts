import {forwardRef, Module} from '@nestjs/common';
import {TypeOrmModule} from '@nestjs/typeorm';
import {AgentConfigsModule} from '../agent-configs/agent-configs.module';
import {WorkflowRunEntity} from './entities/workflow-run.entity';
import {WorkflowRunFeedbackEntity} from './entities/workflow-run-feedback.entity';
import {WorkflowStepStateEntity} from './entities/workflow-step-state.entity';
import {
    WorkflowCommunicationMessageEntity,
} from './entities/workflow-communication-message.entity';
import {
    WorkflowCatalogBootstrapService,
    WorkflowCatalogRegistryService,
    PackageRuntimeRegistryService,
} from './catalog';
import {WorkflowProjectEngineModule} from './engine/project/workflow-project-engine.module';
import {WorkflowEngineLaunchService} from './engine/workflow-engine-launch.service';
import {WorkflowEngineExecutorService} from './engine/runtime/workflow-engine-executor.service';
import {
    WorkflowZodRuntimeRegistryService,
} from './engine/runtime/workflow-zod-runtime-registry.service';
import {
    WORKFLOW_ENGINE_STANDALONE_ACTION_EXECUTOR,
    WORKFLOW_ENGINE_STANDALONE_ACTION_LAUNCH,
} from './engine/standalone-package-action.tokens';
import {WorkflowHostToolsModule} from './tools/workflow-host-tools.module';
import {UsersModule} from '../identity/users/users.module';
import {AuthModule} from '../identity/auth/auth.module';
import {ModulesModule} from '../modules';
import {WorkflowEngineRuntimeModule} from './engine/runtime/workflow-engine-runtime.module';
import {WorkflowRunService} from './runtime/workflow-run.service';
import {WorkflowRunFeedbackService} from './runtime/workflow-run-feedback.service';
import {McpCoreModule} from '../mcp/mcp-core.module';
import {WorkflowStepStateService} from './runtime/workflow-step-state.service';
import {PackageRuntimeBridgeService} from './runtime/package-runtime-bridge.service';
import {PackageHostCapabilityRegistry} from './runtime/package-host-capability-registry.service';
import {InstalledSproutPackagesModule} from '../integrations/packages';
import {MetricsModule} from '../../platform/metrics/metrics.module';
import {LlmModule} from '../agents/llm/llm.module';
import {ToolCallLogsModule} from '../../platform/persistence/tool-call-logs.module';
import {WorkflowToolGroup} from '../mcp/tools/groups/workflow-tools.group';
import {WorkflowRunToolGroup} from '../mcp/tools/groups/workflow-run-tools.group';
import {DynamicWorkflowCapabilityCatalogService} from './dynamic/dynamic-workflow-capability-catalog.service';
import {DynamicWorkflowCompilerService} from './dynamic/dynamic-workflow-compiler.service';
import {DynamicWorkflowDefinitionEntity} from './dynamic/dynamic-workflow-definition.entity';
import {DynamicWorkflowDefinitionRepository} from './dynamic/dynamic-workflow-definition.repository';
import {DynamicWorkflowDefinitionService} from './dynamic/dynamic-workflow-definition.service';
import {DynamicWorkflowToolGroup} from './dynamic/dynamic-workflow-tools.group';
import {SchedulesModule} from '../schedules/schedules.module';
import {
    WorkflowCommunicationToolsGroup,
} from './communication/workflow-communication-tools.group';
import {
    WORKFLOW_PACKAGE_TOOL_RUNTIME,
} from './engine/runtime/adapters';

@Module({
    imports: [
        TypeOrmModule.forFeature([
            WorkflowRunEntity,
            WorkflowRunFeedbackEntity,
            WorkflowStepStateEntity,
            DynamicWorkflowDefinitionEntity,
            WorkflowCommunicationMessageEntity,
        ]),
        MetricsModule,
        ToolCallLogsModule,
        InstalledSproutPackagesModule,
        AgentConfigsModule,
        LlmModule,
        AuthModule,
        UsersModule,
        ModulesModule,
        forwardRef(() => WorkflowHostToolsModule),
        forwardRef(() => WorkflowEngineRuntimeModule),
        forwardRef(() => WorkflowProjectEngineModule),
        McpCoreModule,
        forwardRef(() => SchedulesModule),
    ],
    providers: [
        WorkflowCatalogRegistryService,
        PackageRuntimeRegistryService,
        PackageHostCapabilityRegistry,
        PackageRuntimeBridgeService,
        {
            provide: WORKFLOW_PACKAGE_TOOL_RUNTIME,
            useExisting: PackageRuntimeBridgeService,
        },
        WorkflowZodRuntimeRegistryService,
        WorkflowCatalogBootstrapService,
        WorkflowEngineLaunchService,
        {
            provide: WORKFLOW_ENGINE_STANDALONE_ACTION_LAUNCH,
            useExisting: WorkflowEngineLaunchService,
        },
        {
            provide: WORKFLOW_ENGINE_STANDALONE_ACTION_EXECUTOR,
            useExisting: WorkflowEngineExecutorService,
        },
        WorkflowRunService,
        WorkflowRunFeedbackService,
        WorkflowStepStateService,
        WorkflowToolGroup,
        WorkflowRunToolGroup,
        DynamicWorkflowCapabilityCatalogService,
        DynamicWorkflowCompilerService,
        DynamicWorkflowDefinitionRepository,
        DynamicWorkflowDefinitionService,
        DynamicWorkflowToolGroup,
        WorkflowCommunicationToolsGroup,
    ],
    exports: [
        WorkflowHostToolsModule,
        WorkflowEngineRuntimeModule,
        WorkflowCatalogRegistryService,
        PackageRuntimeRegistryService,
        PackageHostCapabilityRegistry,
        PackageRuntimeBridgeService,
        WORKFLOW_PACKAGE_TOOL_RUNTIME,
        WorkflowZodRuntimeRegistryService,
        WorkflowEngineLaunchService,
        WORKFLOW_ENGINE_STANDALONE_ACTION_LAUNCH,
        WORKFLOW_ENGINE_STANDALONE_ACTION_EXECUTOR,
        WorkflowRunService,
        WorkflowRunFeedbackService,
        WorkflowStepStateService,
        WorkflowToolGroup,
        WorkflowRunToolGroup,
        DynamicWorkflowCompilerService,
        DynamicWorkflowDefinitionService,
        DynamicWorkflowToolGroup,
        WorkflowCommunicationToolsGroup,
    ],
})
export class WorkflowModule {}
