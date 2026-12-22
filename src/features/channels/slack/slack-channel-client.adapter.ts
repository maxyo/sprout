import {Injectable, Logger} from '@nestjs/common';
import {SlackClientService} from '../../slack/client/slack-client.service';
import type {
    ChannelUserProfile,
    ChatChannelClient,
    ChatContext,
    OutgoingMessage,
    PrivateFile,
} from '../core/contracts/chat.types';
import {toErrorMessage} from '../../../shared/utils/error-format';

@Injectable()
export class SlackChannelClientAdapter implements ChatChannelClient {
    private readonly logger = new Logger(SlackChannelClientAdapter.name);

    constructor(private readonly slack: SlackClientService) {}

    async postReply(ctx: ChatContext, msg: OutgoingMessage): Promise<{messageId: string | null}> {
        const ts = await this.slack.postReplyAndGetTs(
            ctx.channelId,
            msg.text,
            ctx.threadId ?? undefined,
            msg.blocks,
        );
        return {messageId: ts};
    }

    async postPrivate(ctx: ChatContext, msg: OutgoingMessage): Promise<{messageId: string | null}> {
        if (ctx.isDirectMessage) {
            return this.postDirectMessage(ctx.externalUserId, msg);
        }
        await this.slack.postEphemeral(
            ctx.channelId,
            ctx.externalUserId,
            msg.text,
            ctx.threadId ?? undefined,
            msg.blocks,
        );
        return {messageId: null};
    }

    async postPrivateFile(ctx: ChatContext, file: PrivateFile): Promise<void> {
        await this.slack.postPrivateFile(ctx.externalUserId, file);
    }

    async updateMessage(channelId: string, messageId: string, msg: OutgoingMessage): Promise<void> {
        await this.slack.updateMessage(channelId, messageId, msg.text, msg.blocks);
    }

    async resolveUserProfile(externalUserId: string): Promise<ChannelUserProfile> {
        try {
            const info = await this.slack.getUserInfo(externalUserId);
            return {
                name: info.realName ?? info.name,
                email: info.email,
                ...(info.timezone === null ? {} : {timezone: info.timezone}),
            };
        } catch (error) {
            this.logger.warn(`Slack getUserInfo failed for ${externalUserId}: ${toErrorMessage(error)}`);
            return {};
        }
    }

    private async postDirectMessage(externalUserId: string, msg: OutgoingMessage): Promise<{messageId: string | null}> {
        const ts = await this.slack.postReplyAndGetTs(
            externalUserId,
            msg.text,
            undefined,
            msg.blocks,
        );
        return {messageId: ts};
    }
}
