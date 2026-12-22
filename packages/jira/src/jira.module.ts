import {Module} from '@nestjs/common';
import {JiraIntegrationModule} from './integrations/jira-integration.module';
import {JiraToolsModule} from './tools/jira-tools.module';
import {JiraWebhooksModule} from './webhooks/jira-webhooks.module';

@Module({
    imports: [
        JiraIntegrationModule,
        JiraToolsModule,
        JiraWebhooksModule,
    ],
})
export class JiraModule {}
