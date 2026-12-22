import type {WorkflowRunReportView} from '../workflow-run-report';

export type ChannelKind = 'slack' | 'telegram';

export type ChatContext = {
    channel: ChannelKind;
    channelId: string;
    threadId: string | null;
    externalUserId: string;
    userId: string;
    tenantId: string | null;
    isDirectMessage: boolean;
};

export type ChatIncomingMessage = {
    text: string;
    messageId: string;
};

export type OutgoingMessage = {
    text: string;
    parseMode?: 'HTML' | 'MarkdownV2';
    blocks?: unknown[];
    inlineKeyboard?: InlineKeyboardSpec;
};

export type PrivateFile = {
    path: string;
    filename: string;
    contentType: 'application/zip';
    title: string;
};

export type ChannelUserProfile = {
    name?: string | null;
    email?: string | null;
    timezone?: string | null;
};

export type InlineKeyboardSpec = Array<Array<InlineButton>>;
export type InlineButton =
    | {kind: 'callback'; label: string; data: string}
    | {kind: 'url'; label: string; url: string};

export type ChatHistoryMessage = {
    messageId: string;
    text: string;
    externalUserId: string | null;
    isBot: boolean;
    threadId?: string | null;
};

export interface ChatChannelClient {
    postReply(ctx: ChatContext, msg: OutgoingMessage): Promise<{messageId: string | null}>;

    postPrivate(ctx: ChatContext, msg: OutgoingMessage): Promise<{messageId: string | null}>;

    postPrivateFile?(ctx: ChatContext, file: PrivateFile): Promise<void>;

    updateMessage(channelId: string, messageId: string, msg: OutgoingMessage): Promise<void>;

    fetchHistory?(ctx: ChatContext, limit?: number): Promise<ChatHistoryMessage[]>;

    /** Shows the channel's "working on it" affordance while a queued turn runs. */
    sendTyping?(channelId: string): Promise<void>;

    resolveUserProfile(externalUserId: string): Promise<ChannelUserProfile>;
}

export type InteractionCancelled = {cancelled: true};
export type UserAnswer = {value: string; label?: string} | InteractionCancelled;
export type FormValues = Record<string, string | string[] | null>;
export type FormAnswer = FormValues | InteractionCancelled;

export type InteractionFormField = {
    id: string;
    label: string;
    prompt?: string;
    type: 'text' | 'select' | 'multiselect' | 'date' | 'email';
    required?: boolean;
    options?: Array<{label: string; value: string}>;
    allowCustom?: boolean;
};

export interface InteractionGateway {
    askChoice(params: {
        ctx: ChatContext;
        question: string;
        choices: Array<{label: string; value: string}>;
    }): Promise<UserAnswer | null>;

    askText(params: {
        ctx: ChatContext;
        question: string;
    }): Promise<UserAnswer | null>;

    askForm(params: {
        ctx: ChatContext;
        title: string;
        description?: string;
        fields: InteractionFormField[];
    }): Promise<FormAnswer | null>;
}

export type ApprovalLevel = 'normal' | 'critical';

export type ApprovalDecision =
    | {action: 'approved'}
    | {action: 'denied'}
    | {action: 'commented'; comment: string};

export interface ApprovalGateway {
    requestApproval(params: {
        approvalId?: string;
        toolName: string;
        args: unknown;
        level: ApprovalLevel;
        context: ChatContext;
    }): Promise<ApprovalDecision>;
}

/**
 * Renders and delivers the live workflow run report.
 *
 * Owns delivery as well as rendering because a report re-publishes every few seconds and needs
 * bounded retry/timeout semantics that the general-purpose client deliberately does not use.
 *
 * Optional per channel: a channel without one falls back to `renderWorkflowRunReportText` over the
 * ordinary `client`.
 */
export interface WorkflowRunReportGateway {
    renderReport(view: WorkflowRunReportView): OutgoingMessage;

    postReport(ctx: ChatContext, msg: OutgoingMessage): Promise<{messageId: string | null}>;

    updateReport(channelId: string, messageId: string, msg: OutgoingMessage): Promise<void>;

    startReportStream(ctx: ChatContext, view: WorkflowRunReportView): Promise<{messageId: string}>;

    appendReportStream(
        channelId: string,
        messageId: string,
        view: WorkflowRunReportView,
    ): Promise<void>;

    stopReportStream(
        channelId: string,
        messageId: string,
        view: WorkflowRunReportView,
    ): Promise<void>;
}

export type ChannelAdapter = {
    kind: ChannelKind;
    client: ChatChannelClient;
    interaction: InteractionGateway;
    approval: ApprovalGateway;
    report?: WorkflowRunReportGateway;
};
