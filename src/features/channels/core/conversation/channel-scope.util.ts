import type {RunScopeSource} from '../../../../shared/contracts/app.types';
import type {ChatContext} from '../contracts/chat.types';

export type SlackConversationScopeInput = Pick<
    ChatContext,
    'channelId' | 'threadId' | 'externalUserId' | 'isDirectMessage'
> & {tenantId?: string | null};

export type TelegramChatScopeInput = Pick<
    ChatContext,
    'channel' | 'channelId' | 'threadId' | 'externalUserId' | 'isDirectMessage'
>;

export type ResolvedTelegramChatScope = {
    scopeId: string;
    scopeSource: RunScopeSource;
};

export function resolveSlackConversationScopeId(input: SlackConversationScopeInput): string {
    const conversation = input.threadId
        ? `${input.channelId}:${input.threadId}`
        : input.channelId;
    return input.tenantId
        ? `slack:${input.tenantId}:${conversation}`
        : `slack:${conversation}`;
}

export function resolveTelegramChatScope(input: TelegramChatScopeInput): ResolvedTelegramChatScope {
    if (input.channel !== 'telegram') {
        throw new Error(`Conversation orchestrator supports only telegram chat scope, got: ${input.channel}`);
    }
    return {
        scopeId: resolveTelegramChatScopeId(input),
        scopeSource: 'telegram',
    };
}

export function resolveConversationTraceId(input: ChatContext): string {
    return input.channel === 'slack'
        ? resolveSlackConversationScopeId(input)
        : resolveTelegramChatScopeId(input);
}

function resolveTelegramChatScopeId(input: TelegramChatScopeInput): string {
    if (input.isDirectMessage) return `telegram:dm:${input.externalUserId}`;
    if (input.threadId) return `telegram:chat:${input.channelId}:${input.threadId}`;
    return `telegram:chat:${input.channelId}`;
}
