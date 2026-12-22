import {Injectable, Optional} from '@nestjs/common';
import {z} from 'zod';
import {ChannelRegistryService} from '../../../channels/core/channel-registry.service';
import {
    CHANNEL_ACCESS_DENIED_TEXT,
    ChannelUserAccessService,
} from '../../../channels/core/channel-user-access.service';
import type {
    ChannelKind,
    ChatContext,
    FormAnswer,
    InteractionCancelled,
    UserAnswer,
} from '../../../channels/core/contracts/chat.types';
import type {McpToolContext} from '@sprout/sdk';
import {chatContextFrom} from '../types';
import {Tool, ToolGroup} from '../tool-group';

const ChoiceSchema = z.object({
    label: z.string().max(75).describe('Button/option label'),
    value: z.string().describe('Value returned when selected'),
});

const FieldSchema = z.object({
    id: z.string().describe('Unique field identifier (returned in the result)'),
    type: z.enum(['text', 'select', 'multiselect', 'date', 'email']).describe('Field type'),
    label: z.string().describe('Field label shown to user'),
    prompt: z.string().optional().describe('Full field prompt shown by channels that support longer question text'),
    required: z.boolean().optional().describe('Whether the field is required (default: false)'),
    options: z.array(z.object({label: z.string(), value: z.string()})).optional()
        .describe('Options for select/multiselect'),
    allowCustom: z.boolean().optional()
        .describe('For select fields, allow a typed value outside the configured options.'),
});

const ReviewKindSchema = z.enum(['tech', 'qa', 'release']);

const RequestUserReviewInputSchema = z.object({
    targetUserId: z.string().min(1).describe('Canonical target user id. Slack IDs can be passed as U..., slack:U..., Telegram as telegram:<id>.'),
    reviewKind: ReviewKindSchema.describe('Review stage.'),
    artifactTitle: z.string().min(1).max(200).describe('Artifact title shown to the reviewer.'),
    artifactUrl: z.string().optional().describe('Optional Confluence/Jira URL.'),
    summary: z.string().min(1).max(4000).describe('Short review context.'),
    instructions: z.string().max(2000).optional().describe('Optional stage-specific instructions.'),
});

const AskUserOutputSchema = z.union([
    z.strictObject({answer: z.string(), label: z.string().optional()}),
    z.strictObject({answer: z.null(), error: z.string()}),
    z.strictObject({answer: z.null(), cancelled: z.literal(true)}),
    z.strictObject({answer: z.null(), timeout: z.literal(true)}),
]);

const AskUserFormOutputSchema = z.union([
    z.strictObject({
        values: z.record(z.string(), z.union([
            z.string(),
            z.array(z.string()),
            z.null(),
        ])),
    }),
    z.strictObject({values: z.null(), error: z.string()}),
    z.strictObject({values: z.null(), cancelled: z.literal(true)}),
    z.strictObject({values: z.null(), timeout: z.literal(true)}),
]);

const ReviewOutputBase = {
    approved: z.boolean(),
    comments: z.string(),
    targetUserId: z.string(),
    reviewKind: ReviewKindSchema,
};

const RequestUserReviewOutputSchema = z.discriminatedUnion('status', [
    z.strictObject({
        status: z.literal('approved'),
        ...ReviewOutputBase,
        approved: z.literal(true),
    }),
    z.strictObject({
        status: z.literal('changes_requested'),
        ...ReviewOutputBase,
        approved: z.literal(false),
    }),
    z.strictObject({
        status: z.literal('timeout'),
        ...ReviewOutputBase,
        approved: z.literal(false),
        cancelled: z.literal(true).optional(),
    }),
    z.strictObject({
        status: z.literal('error'),
        ...ReviewOutputBase,
        approved: z.literal(false),
        error: z.string(),
    }),
]);

@ToolGroup()
@Injectable()
export class InteractionToolGroup {
    constructor(
        private readonly channels: ChannelRegistryService,
        @Optional() private readonly userAccess?: ChannelUserAccessService,
    ) {}

    @Tool({
        name: 'ask_user',
        description: 'Ask the user a question and wait for their answer. Two modes:\n'
            + '1. With choices: show buttons (≤5) or dropdown (>5). User picks one.\n'
            + '2. Without choices: show a "Reply" button that opens a text input modal.\n\n'
            + 'Use this to clarify requirements, let the user choose between options, or collect free-form input.\n'
            + 'Returns null if the user does not respond in time.',
        input: z.object({
            question: z.string().describe('Question to ask the user (Slack mrkdwn / plain text)'),
            choices: z.array(ChoiceSchema).optional()
                .describe('If provided, user picks from these. If omitted, free-text input.'),
        }),
        output: AskUserOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        visibility: {requiresChatContext: true},
    })
    async askUser(
        input: {question: string; choices?: Array<{label: string; value: string}>},
        ctx: McpToolContext,
    ): Promise<unknown> {
        const chatCtx = chatContextFrom(ctx);
        if (!chatCtx) return {answer: null, error: 'No chat context — cannot ask user.'};
        if (!(this.userAccess?.isAllowed(chatCtx.channel, chatCtx.externalUserId) ?? true)) {
            return {answer: null, error: CHANNEL_ACCESS_DENIED_TEXT};
        }
        const adapter = this.channels.tryGet(chatCtx.channel);
        if (!adapter) return {answer: null, error: `No adapter registered for channel "${chatCtx.channel}".`};

        if (input.choices && input.choices.length > 0) {
            const result = await adapter.interaction.askChoice({
                ctx: chatCtx,
                question: input.question,
                choices: input.choices,
            });
            if (isCancelledUserAnswer(result)) return {answer: null, cancelled: true};
            return result ? {answer: result.value, label: result.label} : {answer: null, timeout: true};
        }
        const result = await adapter.interaction.askText({ctx: chatCtx, question: input.question});
        if (isCancelledUserAnswer(result)) return {answer: null, cancelled: true};
        return result ? {answer: result.value} : {answer: null, timeout: true};
    }

    @Tool({
        name: 'ask_user_form',
        description: 'Show the user a rich form (modal in Slack, multi-step prompt in Telegram) with multiple fields and wait for submission.\n\n'
            + 'Supported field types:\n'
            + '- text: single-line text input\n'
            + '- select: dropdown (requires options)\n'
            + '- multiselect: multi-select (requires options)\n'
            + '- date: date picker (YYYY-MM-DD)\n'
            + '- email: email input\n\n'
            + 'Returns {values: {fieldId: value, ...}} or {values: null, timeout: true}.\n'
            + 'For multiselect, values are arrays of strings.',
        input: z.object({
            title: z.string().max(60).describe('Form title'),
            description: z.string().optional().describe('Description shown above fields'),
            fields: z.array(FieldSchema).min(1).max(10).describe('Form fields (1-10)'),
        }),
        output: AskUserFormOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        visibility: {requiresChatContext: true},
    })
    async askUserForm(
        input: {title: string; description?: string; fields: z.infer<typeof FieldSchema>[]},
        ctx: McpToolContext,
    ): Promise<unknown> {
        const chatCtx = chatContextFrom(ctx);
        if (!chatCtx) return {values: null, error: 'No chat context.'};
        if (!(this.userAccess?.isAllowed(chatCtx.channel, chatCtx.externalUserId) ?? true)) {
            return {values: null, error: CHANNEL_ACCESS_DENIED_TEXT};
        }
        const adapter = this.channels.tryGet(chatCtx.channel);
        if (!adapter) return {values: null, error: `No adapter registered for channel "${chatCtx.channel}".`};
        const result = await adapter.interaction.askForm({
            ctx: chatCtx,
            title: input.title,
            description: input.description,
            fields: input.fields,
        });
        if (isCancelledFormAnswer(result)) return {values: null, cancelled: true};
        return result ? {values: result} : {values: null, timeout: true};
    }

    @Tool({
        name: 'request_user_review',
        description: 'Ask a specific user to review an artifact and wait for approve/request changes verdict.',
        input: RequestUserReviewInputSchema,
        output: RequestUserReviewOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
    })
    async requestUserReview(
        input: z.infer<typeof RequestUserReviewInputSchema>,
        ctx: McpToolContext,
    ): Promise<unknown> {
        const chatCtx = targetChatContext(input.targetUserId, ctx);
        if (!(this.userAccess?.isAllowed(chatCtx.channel, chatCtx.externalUserId) ?? true)) {
            return {
                status: 'error',
                approved: false,
                comments: '',
                targetUserId: input.targetUserId,
                reviewKind: input.reviewKind,
                error: CHANNEL_ACCESS_DENIED_TEXT,
            };
        }
        const adapter = this.channels.tryGet(chatCtx.channel);
        if (!adapter) {
            return {
                status: 'error',
                approved: false,
                comments: '',
                targetUserId: input.targetUserId,
                reviewKind: input.reviewKind,
                error: `No adapter registered for channel "${chatCtx.channel}".`,
            };
        }
        const result = await adapter.interaction.askForm({
            ctx: chatCtx,
            title: truncateTitle(`${reviewKindLabel(input.reviewKind)} review`),
            description: reviewDescription(input),
            fields: [
                {
                    id: 'verdict',
                    type: 'select',
                    label: 'Verdict',
                    required: true,
                    options: [
                        {label: 'Approve', value: 'approved'},
                        {label: 'Request changes', value: 'changes_requested'},
                    ],
                },
                {
                    id: 'comments',
                    type: 'text',
                    label: 'Comments',
                    required: false,
                },
            ],
        });
        if (isCancelledFormAnswer(result)) {
            return {
                status: 'timeout',
                approved: false,
                comments: '',
                targetUserId: input.targetUserId,
                reviewKind: input.reviewKind,
                cancelled: true,
            };
        }
        if (!result) {
            return {
                status: 'timeout',
                approved: false,
                comments: '',
                targetUserId: input.targetUserId,
                reviewKind: input.reviewKind,
            };
        }
        const verdict = readFormString(result.verdict) === 'approved' ? 'approved' : 'changes_requested';
        return {
            status: verdict,
            approved: verdict === 'approved',
            comments: readFormString(result.comments),
            targetUserId: input.targetUserId,
            reviewKind: input.reviewKind,
        };
    }
}

function targetChatContext(targetUserId: string, ctx: McpToolContext): ChatContext {
    const parsed = parseTargetUserId(targetUserId, ctx.chat?.channel);
    return {
        channel: parsed.channel,
        channelId: parsed.externalUserId,
        threadId: null,
        externalUserId: parsed.externalUserId,
        userId: parsed.userId,
        tenantId: ctx.chat?.tenantId ?? null,
        isDirectMessage: true,
    };
}

function parseTargetUserId(targetUserId: string, fallbackChannel: ChannelKind | undefined): {
    channel: ChannelKind;
    externalUserId: string;
    userId: string;
} {
    const trimmed = targetUserId.trim();
    if (trimmed.startsWith('telegram:')) {
        const externalUserId = trimmed.slice('telegram:'.length);
        return {channel: 'telegram', externalUserId, userId: trimmed};
    }
    if (trimmed.startsWith('slack:')) {
        const externalUserId = trimmed.slice('slack:'.length);
        return {channel: 'slack', externalUserId, userId: externalUserId};
    }
    const channel = fallbackChannel ?? 'slack';
    return {channel, externalUserId: trimmed, userId: channel === 'telegram' ? `telegram:${trimmed}` : trimmed};
}

function reviewDescription(input: z.infer<typeof RequestUserReviewInputSchema>): string {
    return [
        input.artifactTitle,
        input.artifactUrl ? `Artifact: ${input.artifactUrl}` : '',
        input.summary,
        input.instructions ?? '',
    ].map((line) => line.trim()).filter(Boolean).join('\n\n');
}

function reviewKindLabel(kind: z.infer<typeof ReviewKindSchema>): string {
    if (kind === 'tech') return 'Tech';
    if (kind === 'qa') return 'QA';
    return 'Release';
}

function readFormString(value: string | string[] | null | undefined): string {
    if (Array.isArray(value)) return value.join(', ').trim();
    return typeof value === 'string' ? value.trim() : '';
}

function truncateTitle(value: string): string {
    return value.length <= 60 ? value : value.slice(0, 60);
}

function isCancelledUserAnswer(result: UserAnswer | null): result is {cancelled: true} {
    return result !== null && 'cancelled' in result;
}

function isCancelledFormAnswer(result: FormAnswer | null): result is InteractionCancelled {
    return result !== null && 'cancelled' in result;
}
