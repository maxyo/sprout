export type SlackThreadContext = {
    channelId?: string;
    teamId?: string;
    enterpriseId?: string | null;
};

export type SlackConversationEvent = {
    channelId: string;
    userId: string;
    text: string;
    eventTs: string;
    threadTs?: string;
    teamId: string | null;
    isDirectMessage?: boolean;
    context?: SlackThreadContext;
};

export type SlackMessage = {
    ts: string;
    text: string;
    userId: string | null;
    botId: string | null;
};
