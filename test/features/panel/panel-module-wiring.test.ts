import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Global, Module, type Type} from '@nestjs/common';
import {Test} from '@nestjs/testing';
import {DataSource} from 'typeorm';
import {AppConfig} from '../../../src/platform/config/app.config';
import {createAppConfig} from '../../helpers/config.helper';
import {PanelModule} from '../../../src/features/panel/panel.module';
import {PanelAuthService} from '../../../src/features/panel/auth/panel-auth.service';
import {PanelOperationsService} from '../../../src/features/panel/operations/panel-operations.service';
import {PanelWorkflowEditingService} from '../../../src/features/panel/editing/panel-workflow-editing.service';
import {PanelMemoryEditingService} from '../../../src/features/panel/editing/panel-memory-editing.service';
import {PanelAnalyticsService} from '../../../src/features/panel/analytics/panel-analytics.service';
import {UsersModule} from '../../../src/features/identity/users/users.module';
import {UserService} from '../../../src/features/identity/users/user.service';
import {TeamService} from '../../../src/features/identity/users/team.service';
import {TeamsModule} from '../../../src/features/identity/users/teams.module';
import {TeamAccessService} from '../../../src/features/identity/users/team-access.service';
import {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import {AgentConfigsModule} from '../../../src/features/agent-configs/agent-configs.module';
import {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';
import {WorkflowModule} from '../../../src/features/workflows/workflow.module';
import {WorkflowCatalogRegistryService} from '../../../src/features/workflows/catalog/workflow-catalog-registry.service';
import {WorkflowEngineLaunchService} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import {WorkflowRunService} from '../../../src/features/workflows/runtime/workflow-run.service';
import {DynamicWorkflowCompilerService} from '../../../src/features/workflows/dynamic/dynamic-workflow-compiler.service';
import {ChannelsCoreModule} from '../../../src/features/channels/core/channels-core.module';
import {WorkflowRunReportViewService} from '../../../src/features/channels/core/workflow-run-report-view.service';
import {WorkflowInteractionService} from '../../../src/features/channels/core/workflow-interaction.service';
import {SchedulesModule} from '../../../src/features/schedules/schedules.module';
import {ScheduledWorkflowService} from '../../../src/features/schedules/scheduled-workflow.service';
import {IntegrationsCoreModule} from '../../../src/features/integrations/core';
import {IntegrationRegistryService} from '../../../src/features/integrations/core/integration-registry.service';
import {IntegrationSetupService} from '../../../src/features/integrations/core/integration-setup.service';
import {InstalledSproutPackagesModule} from '../../../src/features/integrations/packages';
import {InstalledSproutPackageRegistry} from '../../../src/features/integrations/packages/installed-sprout-package-registry.service';
import {AuthModule} from '../../../src/features/identity/auth/auth.module';
import {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import {DiagnosticsModule} from '../../../src/features/diagnostics/diagnostics.module';
import {ApplicationInfoService} from '../../../src/features/diagnostics/application-info.service';
import {HealthModule} from '../../../src/platform/health/health.module';
import {HealthService} from '../../../src/platform/health/health.service';
import {MemoryModule} from '../../../src/features/memory/memory.module';
import {MemoryHistoryService} from '../../../src/features/memory/history/memory-history.service';
import {MemoryService} from '../../../src/features/memory/memory.service';
import {ApprovalService} from '../../../src/features/approvals/approval.service';

@Global()
@Module({providers: [
    {provide: AppConfig, useValue: createAppConfig()},
    {provide: DataSource, useValue: {}},
    {provide: MemoryService, useValue: {}},
    {provide: ApprovalService, useValue: {}},
], exports: [AppConfig, DataSource, MemoryService, ApprovalService]})
class RuntimeGlobalsFixture {}

function domainModule(tokens: Type<unknown>[]) {
    @Module({providers: tokens.map(provide => ({provide, useValue: {}})), exports: tokens})
    class DomainFixture {}
    return DomainFixture;
}

void test('real panel modules resolve their providers through declared domain imports and runtime globals', async (t) => {
    const builder = Test.createTestingModule({imports: [RuntimeGlobalsFixture, PanelModule]});
    const domains: Array<[Type<unknown>, Type<unknown>[]]> = [
        [UsersModule, [UserService, TeamService, TeamAccessService, IntegrationConnectionService]],
        [TeamsModule, [TeamService, TeamAccessService]],
        [MemoryModule, [MemoryService, MemoryHistoryService]],
        [AgentConfigsModule, [AgentConfigService]],
        [WorkflowModule, [WorkflowCatalogRegistryService, WorkflowEngineLaunchService, WorkflowRunService, DynamicWorkflowCompilerService]],
        [ChannelsCoreModule, [WorkflowRunReportViewService, WorkflowInteractionService]],
        [SchedulesModule, [ScheduledWorkflowService]],
        [IntegrationsCoreModule, [IntegrationRegistryService, IntegrationSetupService]],
        [InstalledSproutPackagesModule, [InstalledSproutPackageRegistry]],
        [AuthModule, [IntegrationCredentialService]],
        [DiagnosticsModule, [ApplicationInfoService]],
        [HealthModule, [HealthService]],
    ];
    for (const [module, tokens] of domains) builder.overrideModule(module).useModule(domainModule(tokens));
    const module = await builder.compile();
    t.after(() => module.close());
    for (const provider of [PanelAuthService, PanelOperationsService, PanelWorkflowEditingService, PanelMemoryEditingService, PanelAnalyticsService]) {
        assert.ok(module.get(provider) instanceof provider);
    }
});
