import {Module} from '@nestjs/common';
import {AgentsModule} from '../features/agents/agents.module';
import {AgentConfigsModule} from '../features/agent-configs/agent-configs.module';
import {AuthModule} from '../features/identity/auth/auth.module';
import {McpTransportModule} from '../features/mcp/mcp-transport.module';
import {SlackModule} from '../features/slack/slack.module';
import {TelegramModule} from '../features/channels/telegram/telegram.module';
import {UsersModule} from '../features/identity/users/users.module';
import {DatabaseModule} from '../platform/persistence/database.module';
import {HealthModule} from '../platform/health/health.module';
import {ChannelsCoreModule} from '../features/channels/core/channels-core.module';
import {WorkflowModule} from '../features/workflows/workflow.module';
import {IntegrationAuditModule, IntegrationsModule} from '../features/integrations';
import {SchedulesModule} from '../features/schedules/schedules.module';
import {PanelModule} from '../features/panel/panel.module';
import {TriggersModule} from '../features/triggers';
import {ModulesModule} from '../features/modules';
import {DiagnosticsModule} from '../features/diagnostics';
import {ApprovalsModule} from '../features/approvals/approvals.module';
import {StorageModule} from '../features/storages/storage.module';
import {MemoryModule} from '../features/memory/memory.module';
import {
    PackageRuntimeHostModule,
} from '../features/workflows/runtime/package-runtime-host.module';

@Module({
    imports: [
        DatabaseModule,
        IntegrationAuditModule,
        StorageModule,
        PackageRuntimeHostModule,
        ApprovalsModule,
        HealthModule,
        DiagnosticsModule,
        ModulesModule,
        AuthModule,
        UsersModule,
        IntegrationsModule,
        AgentConfigsModule,
        AgentsModule,
        McpTransportModule,
        ChannelsCoreModule,
        SlackModule,
        TelegramModule,
        WorkflowModule,
        MemoryModule,
        TriggersModule,
        SchedulesModule,
        PanelModule,
    ],
})
export class RuntimeModule {}
