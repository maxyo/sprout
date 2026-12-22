import {Injectable, OnApplicationBootstrap} from '@nestjs/common';
import {ChannelRegistryService} from '../core/channel-registry.service';
import {SlackChannelClientAdapter} from './slack-channel-client.adapter';
import {SlackInteractionGatewayAdapter} from './slack-interaction.adapter';
import {SlackApprovalGateway} from './slack-approval.gateway';
import {SlackRunReportGateway} from './slack-run-report.gateway';
import {AppConfig} from '../../../platform/config/app.config';
import {ConversationTurnRunnerRegistry} from '../core/queue/conversation-turn-runner';
import {SlackConversationService} from '../../slack/conversation/slack-conversation.service';

@Injectable()
export class SlackChannelBootstrap implements OnApplicationBootstrap {
    constructor(
        private readonly registry: ChannelRegistryService,
        private readonly client: SlackChannelClientAdapter,
        private readonly interaction: SlackInteractionGatewayAdapter,
        private readonly approval: SlackApprovalGateway,
        private readonly report: SlackRunReportGateway,
        private readonly configService: AppConfig,
        private readonly turnRunners: ConversationTurnRunnerRegistry,
        private readonly conversation: SlackConversationService,
    ) {}

    onApplicationBootstrap(): void {
        if (!this.configService.slackEnabled) return;
        this.registry.register({
            kind: 'slack',
            client: this.client,
            interaction: this.interaction,
            approval: this.approval,
            report: this.report,
        });
        this.turnRunners.register(this.conversation);
    }
}
