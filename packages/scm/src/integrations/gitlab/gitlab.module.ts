import {Module} from '@nestjs/common';
import {GitLabClientFactory} from './client';
import {GitLabDevelopmentService} from './development';
import {GitLabIntegrationProvider} from './integration.provider';
import {GitLabApiService} from './gitlab-api.service';
import {GitLabToolGroup} from './gitlab-tool.group';
import {GitLabReviewToolProvider} from './review-tool.provider';
import {GitLabWebhookService} from './webhook';
import {GitLabWebhookProvider} from './webhook.provider';

@Module({
    providers: [
        GitLabClientFactory,
        GitLabDevelopmentService,
        GitLabWebhookService,
        GitLabApiService,
        GitLabReviewToolProvider,
        GitLabToolGroup,
        GitLabIntegrationProvider,
        GitLabWebhookProvider,
    ],
    exports: [
        GitLabReviewToolProvider,
        GitLabToolGroup,
        GitLabIntegrationProvider,
        GitLabWebhookProvider,
    ],
})
export class GitLabModule {}
