import {Module} from '@nestjs/common';
import {DiscoveryModule} from '@nestjs/core';
import {AgentConfigsModule} from '../agent-configs/agent-configs.module';
import {UsersModule} from '../identity/users/users.module';
import {ModulesModule} from '../modules';
import {MetricsModule} from '../../platform/metrics/metrics.module';
import {ToolCallLogsModule} from '../../platform/persistence/tool-call-logs.module';
import {McpApprovalService} from './approvals/mcp-approval.service';
import {ExternalMcpClientService} from './external/external-mcp-client.service';
import {ExternalMcpRegistryService} from './external/external-mcp-registry.service';
import {McpServerService} from './server/mcp-server.service';
import {McpSocketHandlerFactoryService} from './server/mcp-socket-handler-factory.service';
import {McpToolCatalogService} from './server/mcp-tool-catalog.service';
import {
    PackageMcpMutationDispatcherRegistry,
} from './server/package-mcp-mutation-dispatcher.service';
import {ToolRegistryService} from './tools/tool-registry.service';
import {WorkflowTraceStateService} from './tools/workflow-trace-state.service';
import {McpToolVisibilityService} from './visibility/mcp-tool-visibility.service';
import {LlmRawTraceModule} from '../agents/llm/raw-trace';

@Module({
    imports: [
        DiscoveryModule,
        AgentConfigsModule,
        UsersModule,
        ModulesModule,
        MetricsModule,
        ToolCallLogsModule,
        LlmRawTraceModule,
    ],
    providers: [
        McpServerService,
        McpSocketHandlerFactoryService,
        McpToolCatalogService,
        McpToolVisibilityService,
        McpApprovalService,
        ExternalMcpClientService,
        ExternalMcpRegistryService,
        ToolRegistryService,
        WorkflowTraceStateService,
        PackageMcpMutationDispatcherRegistry,
    ],
    exports: [
        McpServerService,
        McpSocketHandlerFactoryService,
        McpToolCatalogService,
        McpToolVisibilityService,
        McpApprovalService,
        ToolRegistryService,
        WorkflowTraceStateService,
        PackageMcpMutationDispatcherRegistry,
    ],
})
export class McpCoreModule {}
