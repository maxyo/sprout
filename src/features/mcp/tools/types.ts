import type {McpToolContext} from '@sprout/sdk';
import type {ChannelKind, ChatContext} from '../../channels/core/contracts/chat.types';

export function subagentContext(ctx: McpToolContext) {
    const chat = ctx.chat;
    const channel: ChannelKind = chat?.channel ?? 'slack';
    return {
        teamId: ctx.teamId ?? null,
        chat: {
            channel,
            channelId: chat?.channelId ?? ctx.channelId ?? null,
            threadTs: chat?.threadId ?? ctx.threadTs ?? null,
            userId: ctx.userId ?? null,
            teamId: chat?.tenantId ?? null,
            externalUserId: chat?.externalUserId ?? ctx.userId ?? null,
            isDirectMessage: chat?.isDirectMessage ?? false,
        },
    };
}

export function chatContextFrom(ctx: McpToolContext): ChatContext | null {
    if (ctx.chat) {
        return {
            channel: ctx.chat.channel,
            channelId: ctx.chat.channelId,
            threadId: ctx.chat.threadId ?? null,
            externalUserId: ctx.chat.externalUserId ?? ctx.userId ?? '',
            userId: ctx.userId ?? ctx.chat.externalUserId ?? '',
            tenantId: ctx.chat.tenantId ?? null,
            isDirectMessage: ctx.chat.isDirectMessage ?? false,
        };
    }
    if (ctx.channelId && ctx.userId) {
        return {
            channel: 'slack',
            channelId: ctx.channelId,
            threadId: ctx.threadTs ?? null,
            externalUserId: ctx.userId,
            userId: ctx.userId,
            tenantId: null,
            isDirectMessage: false,
        };
    }
    return null;
}
