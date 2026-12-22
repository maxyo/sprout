import {Module} from '@nestjs/common';
import {provideSproutHostCapabilities} from '@sprout/sdk/package';
import {HTTP_CAPABILITY} from '../contracts/integration.schemas';
import {JiraClientService} from './jira-client.service';
import {JiraIntegrationService} from './jira-integration.service';

@Module({
    providers: [
        JiraClientService,
        JiraIntegrationService,
        provideSproutHostCapabilities([HTTP_CAPABILITY]),
    ],
    exports: [JiraClientService],
})
export class JiraIntegrationModule {}
