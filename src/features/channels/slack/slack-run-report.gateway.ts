import {Injectable} from '@nestjs/common';
import {WebAPIPlatformError} from '@slack/web-api';
import {SlackClientService} from '../../slack/client/slack-client.service';
import {
    buildWorkflowRunReportMessage,
    buildWorkflowRunReportStreamChunks,
    buildWorkflowRunReportStreamTaskChunks,
} from '../../slack/ui/block-kit/workflow-run-report';
import type {
    ChatContext,
    OutgoingMessage,
    WorkflowRunReportGateway,
} from '../core/contracts/chat.types';
import type {WorkflowRunReportView} from '../core/workflow-run-report';
import {ChannelDeliveryError} from '../core/channel-delivery.error';
import {classifySlackError} from '../../slack/client/slack-error';

/**
 * Slack implementation of the live run report surface.
 *
 * Delivery goes through the client's dedicated report path so a rate-limited edit fails fast
 * instead of blocking on the SDK's default half-hour retry ladder.
 */
@Injectable()
export class SlackRunReportGateway implements WorkflowRunReportGateway {
    public constructor(private readonly client: SlackClientService) {}

    renderReport(view: WorkflowRunReportView): OutgoingMessage {
        const {text, blocks} = buildWorkflowRunReportMessage(view);
        return {text, blocks};
    }

    async postReport(
        ctx: ChatContext,
        msg: OutgoingMessage,
    ): Promise<{messageId: string | null}> {
        try {
            const ts = await this.client.postReportMessage(
                ctx.channelId,
                msg.text,
                ctx.threadId ?? undefined,
                msg.blocks,
            );
            return {messageId: ts};
        } catch (error) {
            throw deliveryError(error);
        }
    }

    async updateReport(
        channelId: string,
        messageId: string,
        msg: OutgoingMessage,
    ): Promise<void> {
        try {
            await this.client.updateReportMessage(channelId, messageId, msg.text, msg.blocks);
        } catch (error) {
            throw deliveryError(error);
        }
    }

    async startReportStream(
        ctx: ChatContext,
        view: WorkflowRunReportView,
    ): Promise<{messageId: string}> {
        if (ctx.threadId === null) {
            throw new ChannelDeliveryError(
                'Slack workflow report stream requires a thread timestamp.',
                true,
            );
        }
        if (!ctx.isDirectMessage && ctx.tenantId === null) {
            throw new ChannelDeliveryError(
                'Slack workflow report stream requires a recipient team outside direct messages.',
                true,
            );
        }
        try {
            const messageId = await this.client.startReportStream({
                channelId: ctx.channelId,
                threadTs: ctx.threadId,
                chunks: buildWorkflowRunReportStreamChunks(view),
                ...(ctx.isDirectMessage ? {} : {
                    recipientUserId: ctx.externalUserId,
                    ...(ctx.tenantId === null ? {} : {recipientTeamId: ctx.tenantId}),
                }),
            });
            return {messageId};
        } catch (error) {
            throw deliveryError(error);
        }
    }

    async appendReportStream(
        channelId: string,
        messageId: string,
        view: WorkflowRunReportView,
    ): Promise<void> {
        try {
            await this.client.appendReportStream(
                channelId,
                messageId,
                buildWorkflowRunReportStreamTaskChunks(view),
            );
        } catch (error) {
            throw deliveryError(error);
        }
    }

    async stopReportStream(
        channelId: string,
        messageId: string,
        view: WorkflowRunReportView,
    ): Promise<void> {
        try {
            await this.client.stopReportStream(
                channelId,
                messageId,
                buildWorkflowRunReportStreamTaskChunks(view),
            );
        } catch (error) {
            if (
                error instanceof WebAPIPlatformError
                && error.data.error === 'message_not_in_streaming_state'
            ) {
                return;
            }
            throw deliveryError(error);
        }
    }
}

function deliveryError(error: unknown): ChannelDeliveryError {
    const classified = classifySlackError(error);
    return new ChannelDeliveryError(classified.message, classified.permanent, error);
}
