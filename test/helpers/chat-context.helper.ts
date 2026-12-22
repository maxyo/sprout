import type {ChatContext} from '../../src/features/channels/core/contracts/chat.types';

export function createChatContext(overrides: Partial<ChatContext> = {}): ChatContext {
    const channel = overrides.channel ?? 'telegram';
    const externalUserId = overrides.externalUserId ?? '42';
    const userId = overrides.userId ?? `${channel}:${externalUserId}`;

    return {
        channel,
        channelId: '100',
        threadId: null,
        externalUserId,
        userId,
        tenantId: null,
        isDirectMessage: true,
        ...overrides,
    };
}
