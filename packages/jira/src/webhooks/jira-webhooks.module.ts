import {Module} from '@nestjs/common';
import {
    JiraWebhookAdapter,
    JiraWebhookService,
} from './jira-webhook.service';

@Module({
    providers: [
        JiraWebhookAdapter,
        JiraWebhookService,
    ],
})
export class JiraWebhooksModule {}
