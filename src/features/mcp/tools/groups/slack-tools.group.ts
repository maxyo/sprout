import {Injectable, Optional} from '@nestjs/common';
import {z} from 'zod';
import {SlackClientService} from '../../../slack/client/slack-client.service';
import {IntegrationCredentialService} from '../../../identity/auth/integration-credential.service';
import type {McpToolContext} from '@sprout/sdk';
import {Tool, ToolGroup} from '../tool-group';
import {
    IntegrationAuthTypeSchema,
    IntegrationConnectionRefSchema,
    IntegrationProviderIdSchema,
} from '@sprout/sdk';
import type {IntegrationProviderId as IntegrationProvider} from '@sprout/sdk';
import {ACTION_IDS} from '../../../slack/ui/block-kit/ids';
import {IntegrationSetupService} from '../../../integrations/core/integration-setup.service';

const SlackUserOutputSchema = z.strictObject({
    id: z.string(),
    name: z.string(),
    realName: z.string().nullable(),
    email: z.string().nullable(),
    timezone: z.string().nullable(),
    isBot: z.boolean(),
});

const SlackReactionOutputSchema = z.strictObject({ok: z.literal(true)});

const SlackMessagesOutputSchema = z.strictObject({
    messages: z.array(z.strictObject({
        ts: z.string(),
        text: z.string(),
        userId: z.string().nullable(),
        botId: z.string().nullable(),
    })),
});

const OfferIntegrationSetupOutputSchema = z.union([
    z.strictObject({status: z.literal('error'), reason: z.string()}),
    z.strictObject({
        status: z.literal('prompt_sent'),
        delivery: z.enum(['ephemeral', 'direct_message']),
        offered: z.array(IntegrationProviderIdSchema),
    }),
]);

const ListedIntegrationSchema = z.strictObject({
    provider: IntegrationProviderIdSchema,
    connectionRef: IntegrationConnectionRefSchema,
    connectionAlias: z.string(),
    authType: IntegrationAuthTypeSchema,
    accountId: z.string().nullable(),
    expiresAt: z.iso.datetime().nullable(),
});

const ListMyIntegrationsOutputSchema = z.union([
    z.strictObject({connected: z.tuple([]), note: z.string()}),
    z.strictObject({connected: z.array(ListedIntegrationSchema)}),
]);

const RequestUserAuthorizationOutputSchema = z.discriminatedUnion('status', [
    z.strictObject({status: z.literal('error'), reason: z.string()}),
    z.strictObject({
        status: z.literal('already_connected'),
        provider: IntegrationProviderIdSchema,
        authType: IntegrationAuthTypeSchema,
        accountId: z.string().nullable(),
    }),
    z.strictObject({
        status: z.literal('prompt_sent'),
        provider: IntegrationProviderIdSchema,
        delivery: z.enum([
            'ephemeral',
            'direct_message',
            'direct_message_fallback',
        ]),
    }),
]);

@ToolGroup()
@Injectable()
export class SlackToolGroup {
    constructor(
        private readonly slack: SlackClientService,
        private readonly integrationCredentials: IntegrationCredentialService,
        @Optional() private readonly integrationSetup?: IntegrationSetupService,
    ) {}

    @Tool({
        name: 'get_slack_user',
        description: 'Get information about a Slack user by their ID.',
        input: z.object({userId: z.string().describe('Slack user ID (e.g. "U0123456789")')}),
        output: SlackUserOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        visibility: {channels: ['slack']},
    })
    async getSlackUser(input: {userId: string}): Promise<unknown> {
        return this.slack.getUserInfo(input.userId);
    }

    @Tool({
        name: 'add_slack_reaction',
        description: 'Add an emoji reaction to a Slack message.',
        input: z.object({
            channelId: z.string().describe('Channel ID'),
            timestamp: z.string().describe('Message timestamp'),
            emoji: z.string().describe('Emoji name without colons (e.g. "thumbsup")'),
        }),
        output: SlackReactionOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        visibility: {channels: ['slack']},
    })
    async addReaction(input: {channelId: string; timestamp: string; emoji: string}): Promise<unknown> {
        await this.slack.addReaction(input.channelId, input.timestamp, input.emoji);
        return {ok: true};
    }

    @Tool({
        name: 'get_slack_messages',
        description: 'Get message history from a Slack channel or thread.',
        input: z.object({
            channelId: z.string().describe('Channel ID'),
            threadTs: z.string().optional().describe('Thread timestamp (omit for channel history)'),
        }),
        output: SlackMessagesOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        visibility: {channels: ['slack']},
    })
    async getMessages(input: {channelId: string; threadTs?: string}): Promise<unknown> {
        const messages = input.threadTs
            ? await this.slack.fetchThreadMessages(input.channelId, input.threadTs)
            : await this.slack.fetchDirectMessages(input.channelId);
        return {messages};
    }

    @Tool({
        name: 'offer_integration_setup',
        description:
            'Ask the current Slack user to pick an integration and connect it themselves. '
            + 'Use this when it is not clear which integration is needed, or when the user '
            + 'asked to connect something without naming it. The user chooses the provider '
            + 'and fills in its configuration and credential in one form.',
        input: z.object({
            reason: z.string().optional().describe('Why the connection is needed'),
        }),
        output: OfferIntegrationSetupOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        visibility: {channels: ['slack'], requiresUserContext: true},
    })
    async offerIntegrationSetup(
        input: {reason?: string},
        ctx: McpToolContext,
    ): Promise<unknown> {
        const userId = ctx.userId;
        if (!userId) {
            return {status: 'error', reason: 'No Slack user context.'};
        }
        const targets = this.integrationSetup?.listSetupTargets() ?? [];
        if (targets.length === 0) {
            return {status: 'error', reason: 'No integration can be set up right now.'};
        }
        const text = input.reason
            ? `Нужно подключить интеграцию: ${input.reason}`
            : 'Выбери интеграцию для подключения.';
        const blocks: unknown[] = [
            {type: 'section', text: {type: 'mrkdwn', text: text}},
            {
                type: 'actions',
                elements: [{
                    type: 'button',
                    action_id: ACTION_IDS.integrationSetupChoose,
                    text: {type: 'plain_text', text: 'Выбрать интеграцию'},
                    value: 'choose',
                }],
            },
        ];
        const channelId = ctx.channelId;
        if (channelId) {
            await this.slack.postEphemeral(channelId, userId, text, ctx.threadTs, blocks);
            return {
                status: 'prompt_sent',
                delivery: 'ephemeral',
                offered: targets.map((target) => target.provider),
            };
        }
        await this.slack.postReply(userId, text, undefined, blocks);
        return {
            status: 'prompt_sent',
            delivery: 'direct_message',
            offered: targets.map((target) => target.provider),
        };
    }

    @Tool({
        name: 'list_my_integrations',
        description:
            'Check which external services (GitLab, Jira) the current Slack user has authorized the bot to use on their behalf. '
            + 'Call this BEFORE doing anything that needs user-specific auth to decide whether to ask them to authorize. '
            + 'Returns authorized personal and team connections with opaque connectionRef and display-only connectionAlias. '
            + 'Pass the selected provider-to-ref mapping to run_workflow.integrationConnections or '
            + 'delegate_run.integrationConnections, whichever operation will use it.',
        input: z.object({}),
        output: ListMyIntegrationsOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        visibility: {requiresUserContext: true},
    })
    async listMyIntegrations(_input: unknown, ctx: McpToolContext): Promise<unknown> {
        void _input;
        if (!ctx.userId) return {connected: [], note: 'No Slack userId in context.'};
        const rows = await this.integrationCredentials.listConnections(ctx.userId);
        return {
            connected: rows.map((row) => ({
                provider: row.provider,
                connectionRef: row.connectionRef,
                connectionAlias: row.connectionAlias,
                authType: row.authType,
                accountId: row.accountId,
                expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
            })),
        };
    }

    @Tool({
        name: 'request_user_authorization',
        description:
            'Ask the current Slack user to authorize an external service (GitLab, Jira, Confluence, or Google). '
            + 'Call this when you detect that a user request needs auth the user does not yet have '
            + '(either preemptively after checking list_my_integrations, or reactively after a 401 from a subagent). '
            + 'Posts a private Block Kit prompt visible only to the current Slack user, with the provider OAuth link. '
            + 'The user completes authorization asynchronously — do NOT wait for it in this session; just acknowledge and suggest they retry.',
        input: z.object({
            provider: IntegrationProviderIdSchema.describe('Which service the user needs to authorize'),
            reason: z.string().optional().describe(
                'Short human-readable explanation prepended to the prompt, e.g. "чтобы посмотреть твои MR-ы" or "для доступа к Jira задачам"',
            ),
        }),
        output: RequestUserAuthorizationOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        visibility: {channels: ['slack'], requiresUserContext: true},
    })
    async requestUserAuthorization(
        input: {provider: IntegrationProvider; reason?: string},
        ctx: McpToolContext,
    ): Promise<unknown> {
        const userId = ctx.userId;
        if (!userId) {
            return {status: 'error', reason: 'No Slack user context — cannot post private authorization prompt.'};
        }

        const existing = await this.integrationCredentials.listConnections(userId);
        const already = existing.find((row) => row.provider === input.provider);
        if (already) {
            return {
                status: 'already_connected',
                provider: input.provider,
                authType: already.authType,
                accountId: already.accountId,
            };
        }

        // The integration is configured per connection, so the prompt opens the
        // setup form instead of jumping straight to OAuth: the configuration that
        // an OAuth flow needs is only known once the user has filled it in.
        const providerLabel = this.integrationCredentials.getProviderLabel(input.provider);
        const headerText = input.reason
            ? `🔑 Нужна авторизация ${input.reason}.`
            : `🔑 Нужна авторизация *${providerLabel}*.`;
        const blocks: unknown[] = [
            {type: 'section', text: {type: 'mrkdwn', text: headerText}},
            {
                type: 'actions',
                elements: [{
                    type: 'button',
                    action_id: ACTION_IDS.integrationSetupOpen,
                    text: {type: 'plain_text', text: `Подключить ${providerLabel}`},
                    value: input.provider,
                }],
            },
        ];
        const text = input.reason ? `Нужна авторизация: ${input.reason}` : `Нужна авторизация ${providerLabel}.`;
        const channelId = ctx.channelId;
        const threadTs = ctx.threadTs;

        try {
            if (channelId) {
                await this.slack.postEphemeral(channelId, userId, text, threadTs, blocks);
                return {status: 'prompt_sent', provider: input.provider, delivery: 'ephemeral'};
            }
            await this.slack.postReply(userId, text, undefined, blocks);
            return {status: 'prompt_sent', provider: input.provider, delivery: 'direct_message'};
        } catch (error) {
            if (channelId) {
                try {
                    await this.slack.postReply(userId, text, undefined, blocks);
                    return {status: 'prompt_sent', provider: input.provider, delivery: 'direct_message_fallback'};
                } catch (fallbackError) {
                    return {
                        status: 'error',
                        reason: `Failed to post private Slack prompt: ${error instanceof Error ? error.message : String(error)}; `
                            + `DM fallback failed: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
                    };
                }
            }
            return {
                status: 'error',
                reason: `Failed to post private Slack prompt: ${error instanceof Error ? error.message : String(error)}`,
            };
        }
    }
}
