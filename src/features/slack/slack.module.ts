import {Module, forwardRef} from '@nestjs/common';
import {AgentsModule} from '../agents/agents.module';
import {AuthModule} from '../identity/auth/auth.module';
import {MetricsModule} from '../../platform/metrics/metrics.module';
import {UsersModule} from '../identity/users/users.module';
import {WorkflowModule} from '../workflows/workflow.module';
import {SlackBoltService} from './entrypoint/slack-bolt.service';
import {SlackClientService} from './client/slack-client.service';
import {SlackConversationService} from './conversation/slack-conversation.service';
import {SlackInteractionService} from './conversation/slack-interaction.service';
import {SlackChannelClientAdapter} from '../channels/slack/slack-channel-client.adapter';
import {SlackInteractionGatewayAdapter} from '../channels/slack/slack-interaction.adapter';
import {SlackApprovalGateway} from '../channels/slack/slack-approval.gateway';
import {SlackChannelBootstrap} from '../channels/slack/slack-channel.bootstrap';
import {SlackRunReportGateway} from '../channels/slack/slack-run-report.gateway';
import {ModulesModule} from '../modules';
import {SlackToolGroup} from '../mcp/tools/groups/slack-tools.group';

@Module({
    imports: [
        forwardRef(() => AgentsModule),
        AuthModule,
        UsersModule,
        MetricsModule,
        ModulesModule,
        forwardRef(() => WorkflowModule),
    ],
    providers: [
        SlackBoltService,
        SlackClientService,
        SlackConversationService,
        SlackInteractionService,
        SlackChannelClientAdapter,
        SlackInteractionGatewayAdapter,
        SlackApprovalGateway,
        SlackRunReportGateway,
        SlackChannelBootstrap,
        SlackToolGroup,
    ],
    exports: [
        SlackBoltService,
        SlackClientService,
        SlackConversationService,
        SlackInteractionService,
        SlackApprovalGateway,
    ],
})
export class SlackModule {}
