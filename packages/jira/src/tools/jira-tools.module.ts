import {Module} from '@nestjs/common';
import {JiraIntegrationModule} from '../integrations/jira-integration.module';
import {JiraToolGroup} from './jira-read-tools.service';
import {JiraMutationTools} from './jira-mutation-tools.service';
import {JiraPlanningTools} from './jira-planning-tools.service';
import {
    JiraWorkflowTools,
    JiraWorkflowQueryService,
} from './jira-workflow-tools.service';

@Module({
    imports: [JiraIntegrationModule],
    providers: [
        JiraToolGroup,
        JiraMutationTools,
        JiraPlanningTools,
        JiraWorkflowQueryService,
        JiraWorkflowTools,
    ],
})
export class JiraToolsModule {}
