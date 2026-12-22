import {Module} from '@nestjs/common';
import {WorkflowModule} from '../workflows/workflow.module';
import {UsersModule} from '../identity/users/users.module';
import {AgentConfigsModule} from '../agent-configs/agent-configs.module';
import {InstalledSproutPackagesModule} from '../integrations/packages';
import {PanelEditingController} from './editing/panel-editing.controller';
import {PanelMemoryEditingService} from './editing/panel-memory-editing.service';
import {PanelWorkflowEditingService} from './editing/panel-workflow-editing.service';

@Module({
    imports: [WorkflowModule, UsersModule, InstalledSproutPackagesModule, AgentConfigsModule],
    controllers: [PanelEditingController], providers: [PanelWorkflowEditingService, PanelMemoryEditingService],
    exports: [PanelWorkflowEditingService],
})
export class PanelEditingModule {}
