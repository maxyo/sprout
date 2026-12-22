import {Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown, Optional} from '@nestjs/common';
import {AppConfig} from '../../../platform/config/app.config';
import {createSlackLogger} from '../client/slack-logger';
import {
    App,
    type AllMiddlewareArgs,
    type AnyMiddlewareArgs,
    type AppOptions,
    type BlockAction,
    type ButtonAction,
    type FeedbackButtonsAction,
    type SlackActionMiddlewareArgs,
    type SlackEventMiddlewareArgs,
    type SlackViewMiddlewareArgs,
} from '@slack/bolt';
import {WebAPIPlatformError, type WebClient} from '@slack/web-api';
import {describeError} from '../../../shared/utils/error-format';
import {
    IntegrationSetupService,
    type IntegrationSetupForm,
} from '../../integrations/core/integration-setup.service';
import {
    IntegrationCredentialService,
} from '../../identity/auth/integration-credential.service';
import {
    ACTION_IDS,
    BLOCK_IDS,
    VIEW_CALLBACK_IDS,
    buildIntegrationPickerModal,
    buildIntegrationSetupModal,
    readIntegrationPickerSubmission,
    readIntegrationSetupSubmission,
    buildApprovalCommentModal,
    buildApprovalDetailsModal,
    buildCustomPromptModal,
    buildAskUserTextModal,
    buildWorkflowRunReportDetailsModal,
    buildWorkflowRunStepDetailsModal,
    buildWorkflowRunStepInputModal,
    buildWorkflowRunAgentPromptModal,
    buildWorkflowRunApprovalsModal,
    buildWorkflowRunQuestionsModal,
    parseWorkflowRunStepDetailsTuple,
    parseWorkflowRunTraceExportTuple,
    parseWorkflowRunSubworkflowTuple,
    parseWorkflowRunFeedbackTuple,
    wfQuestionActionId,
    wfQuestionBlockId,
} from '../ui/block-kit';
import {SlackConversationService} from '../conversation/slack-conversation.service';
import type {ApprovalDecision, ChatContext} from '../../channels/core/contracts/chat.types';
import {SlackApprovalGateway} from '../../channels/slack/slack-approval.gateway';
import {SlackInteractionService} from '../conversation/slack-interaction.service';
import {
    CHANNEL_ACCESS_DENIED_TEXT,
    ChannelUserAccessService,
} from '../../channels/core/channel-user-access.service';
import {LlmAccessProviderSchema} from '../../identity/auth/llm-access-provider';
import {IntegrationProviderIdSchema} from '@sprout/sdk';

@Injectable()
export class SlackBoltService implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(SlackBoltService.name);
    private app: App | null = null;

    constructor(
        private readonly configService: AppConfig,
        private readonly conversationService: SlackConversationService,
        private readonly approvalService: SlackApprovalGateway,
        private readonly interactionService: SlackInteractionService,
        @Optional() private readonly userAccess?: ChannelUserAccessService,
        @Optional() private readonly integrationSetup?: IntegrationSetupService,
        @Optional() private readonly integrationCredentials?: IntegrationCredentialService,
    ) {}

    async onApplicationBootstrap(): Promise<void> {
        if (!this.isEnabled()) return;

        const oauthEnabled = this.isOAuthEnabled();
        const slackLogger = createSlackLogger(this.logger);
        const appOptions: AppOptions = {
            socketMode: true,
            appToken: this.configService.slackAppToken.reveal(),
            signingSecret: this.configService.slackSigningSecret.reveal(),
            logger: slackLogger,
            clientOptions: {logger: slackLogger},
        };

        if (oauthEnabled) {
            appOptions.clientId = this.configService.slackClientId;
            appOptions.clientSecret = this.configService.slackClientSecret.reveal();
            appOptions.stateSecret = this.configService.slackStateSecret.reveal();
            appOptions.scopes = [
                'app_mentions:read',
                'assistant:write',
                'channels:history',
                'channels:read',
                'chat:write',
                'commands',
                'groups:history',
                'groups:read',
                'im:history',
                'im:read',
                'im:write',
                'mpim:history',
                'mpim:read',
                'users:read',
            ];
            appOptions.installerOptions = {
                directInstall: false,
            };
            this.logger.log('Slack OAuth mode enabled. Visit /slack/install to add the app to a workspace.');
        } else {
            appOptions.token = this.configService.slackBotToken.reveal();
            this.logger.log('Slack single-workspace mode (static bot token).');
        }

        this.app = new App(appOptions);
        this.app.error((error) => {
            this.logger.error(
                `Slack Bolt unhandled error: ${errorMessage(error)}`,
                error.stack,
            );
            return Promise.resolve();
        });

        this.registerAccessMiddleware();
        this.registerAgentHandlers();
        this.registerSlashCommands();
        this.registerIntegrationActions();
        this.registerWorkflowActions();
        this.registerScheduleActions();

        await this.app.start();
        this.logger.log('Slack Bolt app started in Socket Mode.');

    }

    async onApplicationShutdown(): Promise<void> {
        if (this.app) {
            await this.app.stop();
            this.logger.log('Slack Bolt app stopped.');
        }
    }

    isEnabled(): boolean {
        return this.configService.slackEnabled;
    }

    private isOAuthEnabled(): boolean {
        const clientId = this.configService.slackClientId;
        return clientId.length > 0;
    }

    private registerAccessMiddleware(): void {
        if (!this.app) return;
        this.app.use(async (args) => this.handleAccessMiddleware(args));
    }

    private async handleAccessMiddleware(args: AnyMiddlewareArgs & AllMiddlewareArgs): Promise<void> {
        const slackUserId = extractSlackUserId(args);
        const botId = extractSlackBotId(args);
        if (
            !slackUserId
            || botId !== null
            || (this.userAccess?.isAllowed('slack', slackUserId) ?? true)
        ) {
            await args.next();
            return;
        }
        await this.ackIfAvailable(args);
        await this.postSlackAccessDenied(args, slackUserId);
    }

    private async ackIfAvailable(args: AnyMiddlewareArgs & AllMiddlewareArgs): Promise<void> {
        const ack = readRecordValue(args, 'ack');
        if (typeof ack !== 'function') return;
        await (ack as (response?: unknown) => Promise<unknown>)();
    }

    private async postSlackAccessDenied(
        args: AnyMiddlewareArgs & AllMiddlewareArgs,
        slackUserId: string,
    ): Promise<void> {
        try {
            if (isSlackViewPayload(args)) {
                await args.client.chat.postMessage({
                    channel: slackUserId,
                    text: CHANNEL_ACCESS_DENIED_TEXT,
                });
                return;
            }

            const respond = readRecordValue(args, 'respond');
            if (typeof respond === 'function') {
                await (respond as (message: unknown) => Promise<unknown>)({
                    response_type: 'ephemeral',
                    text: CHANNEL_ACCESS_DENIED_TEXT,
                });
                return;
            }

            const eventContext = extractSlackEventContext(args);
            if (eventContext?.channelId) {
                if (eventContext.isDirectMessage) {
                    await args.client.chat.postMessage({
                        channel: eventContext.channelId,
                        text: CHANNEL_ACCESS_DENIED_TEXT,
                    });
                    return;
                }
                const payload: Record<string, unknown> = {
                    channel: eventContext.channelId,
                    user: slackUserId,
                    text: CHANNEL_ACCESS_DENIED_TEXT,
                };
                if (eventContext.threadTs) payload.thread_ts = eventContext.threadTs;
                await args.client.chat.postEphemeral(
                    payload as unknown as Parameters<typeof args.client.chat.postEphemeral>[0],
                );
                return;
            }

            const say = readRecordValue(args, 'say');
            if (typeof say === 'function') {
                await (say as (message: string) => Promise<unknown>)(CHANNEL_ACCESS_DENIED_TEXT);
            }
        } catch (error) {
            this.logger.warn(`Failed to post Slack access denial: ${errorMessage(error)}`);
        }
    }

    private registerAgentHandlers(): void {
        if (!this.app) return;

        this.app.event('app_home_opened', async (args) => {
            if (args.event.tab !== 'messages') return;
            const channelId = normalizeString(readRecordValue(args.event, 'channel'));
            const userId = normalizeString(args.event.user);
            if (!channelId || !userId) return;
            await this.conversationService.handleAgentMessagesOpened({
                eventId: normalizeString(args.body.event_id),
                channelId,
                userId,
                setSuggestedPrompts: async (input) => args.client.assistant.threads.setSuggestedPrompts({
                    channel_id: channelId,
                    ...input,
                }),
            });
        });
        this.app.event('app_mention', async (args) => {
            await this.conversationService.handleAppMention(
                args as SlackEventMiddlewareArgs<'app_mention'> & Pick<AllMiddlewareArgs, 'context'>,
            );
        });
        this.app.event('message', async (args) => {
            const event = args.event;
            if (!isDirectMessageEvent(event)) {
                await this.conversationService.handleChannelThreadMessage(args);
                return;
            }
            await this.conversationService.handleDirectMessage(args);
        });
    }

    private registerSlashCommands(): void {
    }

    private registerIntegrationActions(): void {
        if (!this.app) return;

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.openSettings, async (args) => {
            await args.ack();
            try {
                const view = await this.conversationService.handleOpenSettingsAction(args.body.user.id);
                await args.client.views.open({trigger_id: args.body.trigger_id, view: view as never});
            } catch (error) {
                this.logger.warn(`open_settings action failed: ${errorMessage(error)}`);
            }
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.onboardingStart, async (args) => {
            await args.ack();
            try {
                const view = await this.conversationService.handleOpenOnboardingAction(args.body.user.id);
                await args.client.views.open({trigger_id: args.body.trigger_id, view: view as never});
            } catch (error) {
                this.logger.warn(`onboarding_start action failed: ${errorMessage(error)}`);
            }
        });

        this.app.action(ACTION_IDS.settingsDirection, async (args) => {
            await args.ack();
            const body = args.body as BlockAction;
            const viewId = body.view?.id;
            if (!viewId) return;
            const view = await this.conversationService.handleSettingsDirection(
                body.user.id,
                readSelectedOption(args.action),
            );
            await args.client.views.update({view_id: viewId, view: view as never});
        });

        this.app.action(ACTION_IDS.onboardingDirection, async (args) => {
            await args.ack();
            const body = args.body as BlockAction;
            const viewId = body.view?.id;
            if (!viewId) return;
            const view = await this.conversationService.handleOnboardingDirection(
                body.user.id,
                readSelectedOption(args.action),
            );
            await args.client.views.update({view_id: viewId, view: view as never});
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.onboardingUseTeamQuota, async (args) => {
            await args.ack();
            const viewId = args.body.view?.id;
            if (!viewId) return;
            const view = await this.conversationService.handleOnboardingUseTeamQuota(args.body.user.id);
            await args.client.views.update({view_id: viewId, view: view as never});
        });

        this.app.action<BlockAction<ButtonAction>>(
            new RegExp(`^${ACTION_IDS.onboardingShareLlmApiKey}:`),
            async (args) => {
            await args.ack();
            const viewId = args.body.view?.id;
            if (!viewId) return;
            const view = await this.conversationService.handleOnboardingShare(
                args.body.user.id,
                args.action.value === 'enabled',
            );
            await args.client.views.update({view_id: viewId, view: view as never});
            },
        );

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.onboardingNext, async (args) => {
            await args.ack();
            const viewId = args.body.view?.id;
            const step = parseOnboardingStep(args.action.value);
            if (!viewId || step === null) return;
            const view = await this.conversationService.handleOnboardingNavigate(args.body.user.id, step);
            await args.client.views.update({view_id: viewId, view: view as never});
        });

        const registerLlmConnect = (actionPrefix: string, onboarding: boolean): void => {
            this.app?.action<BlockAction<ButtonAction>>(new RegExp(`^${actionPrefix}:`), async (args) => {
                await args.ack();
                const provider = LlmAccessProviderSchema.safeParse(args.action.value);
                if (!provider.success) return;
                const view = this.conversationService.handleSettingsConnectLlm(provider.data, onboarding);
                await args.client.views.push({trigger_id: args.body.trigger_id, view: view as never});
            });
        };
        registerLlmConnect(ACTION_IDS.settingsConnectLlm, false);
        registerLlmConnect(ACTION_IDS.onboardingConnectLlm, true);

        this.app.action<BlockAction<ButtonAction>>(new RegExp(`^${ACTION_IDS.settingsDisconnectLlm}:`), async (args) => {
            await args.ack();
            const provider = LlmAccessProviderSchema.safeParse(args.action.value);
            const viewId = args.body.view?.id;
            if (!provider.success || !viewId) return;
            const view = await this.conversationService.handleSettingsDisconnectLlm(args.body.user.id, provider.data);
            await args.client.views.update({view_id: viewId, view: view as never});
        });

        const registerSettingsCheckbox = (actionId: string, setting: 'share' | 'team'): void => {
            this.app?.action(actionId, async (args) => {
                await args.ack();
                const body = args.body as BlockAction;
                const viewId = body.view?.id;
                if (!viewId) return;
                const view = await this.conversationService.handleSettingsToggle(
                    body.user.id,
                    setting,
                    readCheckboxEnabled(args.action),
                );
                await args.client.views.update({view_id: viewId, view: view as never});
            });
        };
        registerSettingsCheckbox(ACTION_IDS.settingsShareLlmApiKey, 'share');
        registerSettingsCheckbox(ACTION_IDS.settingsUseTeamLlmQuota, 'team');

        this.app.action<BlockAction<ButtonAction>>(
            new RegExp(`^${ACTION_IDS.settingsDisconnectIntegration}:`),
            async (args) => {
                await args.ack();
                const provider = IntegrationProviderIdSchema.safeParse(args.action.value);
                const viewId = args.body.view?.id;
                if (!provider.success || !viewId) return;
                const view = await this.conversationService.handleSettingsDisconnectIntegration(
                    args.body.user.id,
                    provider.data,
                );
                await args.client.views.update({view_id: viewId, view: view as never});
            },
        );

        this.app.view(VIEW_CALLBACK_IDS.llmApiKeySubmit, async (args: SlackViewMiddlewareArgs & AllMiddlewareArgs) => {
            const metadata = safeParseJson(args.view.private_metadata) as {provider?: unknown; onboarding?: boolean} | null;
            const apiKey = readInputValue(
                args.view.state.values,
                BLOCK_IDS.llmApiKey,
                ACTION_IDS.llmApiKeyInput,
            ) ?? '';
            const result = await this.conversationService.handleLlmApiKeySubmit(
                args.body.user.id,
                metadata?.provider,
                apiKey,
            );
            if (!result.ok) {
                await args.ack({response_action: 'errors', errors: {[BLOCK_IDS.llmApiKey]: result.error}});
                return;
            }
            await args.ack();
            const rootViewId = (args.view as {root_view_id?: string}).root_view_id;
            if (rootViewId) {
                const view = metadata?.onboarding
                    ? await this.conversationService.handleOnboardingNavigate(args.body.user.id, 2)
                    : await this.conversationService.handleOpenSettingsAction(args.body.user.id);
                await args.client.views.update({view_id: rootViewId, view: view as never}).catch(() => undefined);
            }
            await args.client.chat.postMessage({channel: args.body.user.id, text: '✅ API-ключ LLM подключён.'});
        });

        this.app.view(VIEW_CALLBACK_IDS.onboarding, async (args: SlackViewMiddlewareArgs & AllMiddlewareArgs) => {
            await this.conversationService.handleOnboardingSubmit(args.body.user.id);
            await args.ack();
        });


        this.app.action(/^ask_user_choice(?::\d+)?$/, async (args) => {
            await args.ack();
            try {
                const action = args.action as {value?: string; selected_option?: {value?: string}};
                const raw = action.value ?? action.selected_option?.value;
                if (!raw) return;
                const payload = safeParseJson(raw) as {id?: string; value?: string} | null;
                if (!payload || !payload.id || !payload.value) return;
                const label = (action as {text?: {text?: string}}).text?.text
                    ?? (action.selected_option as {text?: {text?: string}} | undefined)?.text?.text;
                this.interactionService.rememberInteractionResponseUrl(
                    payload.id,
                    normalizeString(readRecordValue(args.body, 'response_url')),
                );
                const result = this.interactionService.resolveInteraction(
                    payload.id,
                    {value: payload.value, label: label ?? undefined},
                    args.body.user.id,
                );
                if (result === 'wrong_user') {
                    await args.respond({
                        response_type: 'ephemeral',
                        text: 'Только автор запроса может ответить на этот вопрос.',
                    });
                }
            } catch {  }
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.askUserTextOpen, async (args) => {
            await args.ack();
            const interactionId = args.action.value;
            if (!interactionId) return;
            const requesterId = this.interactionService.getRequester(interactionId);
            if (!requesterId) return;
            this.interactionService.rememberInteractionResponseUrl(
                interactionId,
                normalizeString(readRecordValue(args.body, 'response_url')),
            );
            if (requesterId !== args.body.user.id) {
                await args.respond({
                    response_type: 'ephemeral',
                    text: 'Только автор запроса может ответить на этот вопрос.',
                });
                return;
            }
            const formModal = this.interactionService.getFormModal(interactionId);
            if (formModal) {
                const triggerId = args.body.trigger_id;
                if (!triggerId) return;
                await args.client.views.open({
                    trigger_id: triggerId,
                    view: formModal as Parameters<typeof args.client.views.open>[0]['view'],
                });
                return;
            }
            const question = this.interactionService.getQuestion(interactionId);
            if (!question) return;
            const triggerId = args.body.trigger_id;
            if (!triggerId) return;
            await args.client.views.open({
                trigger_id: triggerId,
                view: buildAskUserTextModal(interactionId, question) as Parameters<typeof args.client.views.open>[0]['view'],
            });
        });

        this.app.view(VIEW_CALLBACK_IDS.askUserTextSubmit, async (args: SlackViewMiddlewareArgs & AllMiddlewareArgs) => {
            const metadata = safeParseJson(args.view.private_metadata) as {interactionId?: string; formFieldIds?: string[]} | null;
            const interactionId = metadata?.interactionId;
            if (!interactionId) { await args.ack(); return; }
            await args.ack();

            if (metadata.formFieldIds && metadata.formFieldIds.length > 0) {
                const values: Record<string, string | string[] | null> = {};
                for (const fieldId of metadata.formFieldIds) {
                    values[fieldId] = extractFormFieldValue(args.view.state.values, `form_${fieldId}`, `form_input_${fieldId}`);
                }
                this.interactionService.resolveForm(interactionId, values, args.body.user.id);
                return;
            }

            const text = readInputValue(args.view.state.values, 'ask_user_text_block', 'ask_user_text_input') ?? '';
            this.interactionService.resolveInteraction(
                interactionId,
                {value: text, label: text.slice(0, 50)},
                args.body.user.id,
            );
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.editCustomPrompt, async (args) => {
            await args.ack();
            const userId = args.body.user.id;
            const currentPrompt = await this.conversationService.getUserCustomPrompt(userId);
            const triggerId = args.body.trigger_id;
            if (!triggerId) return;
            await args.client.views.push({
                trigger_id: triggerId,
                view: buildCustomPromptModal(currentPrompt) as Parameters<typeof args.client.views.push>[0]['view'],
            });
        });

        this.app.action<BlockAction<ButtonAction>>(
            ACTION_IDS.integrationSetupOpen,
            async (args) => {
                await args.ack();
                const provider = args.action.value;
                if (!provider || this.integrationSetup === undefined) return;
                try {
                    const form = this.integrationSetup.describeForm(provider as never);
                    await args.client.views.open({
                        trigger_id: (args.body as {trigger_id: string}).trigger_id,
                        view: buildIntegrationSetupModal(form) as Parameters<
                            typeof args.client.views.open
                        >[0]['view'],
                    });
                } catch (error) {
                    await args.respond({
                        response_type: 'ephemeral',
                        text: `Не удалось открыть настройку: ${describeError(error)}`,
                    });
                }
            },
        );

        this.app.action<BlockAction<ButtonAction>>(
            ACTION_IDS.integrationSetupChoose,
            async (args) => {
                await args.ack();
                if (this.integrationSetup === undefined) return;
                const targets = this.integrationSetup.listSetupTargets();
                if (targets.length === 0) {
                    await args.respond({
                        response_type: 'ephemeral',
                        text: 'Нет интеграций, доступных для подключения.',
                    });
                    return;
                }
                const body = args.body as BlockAction;
                const view = buildIntegrationPickerModal(targets);
                if (body.view?.id) {
                    await args.client.views.push({trigger_id: body.trigger_id, view: view as never});
                } else {
                    await args.client.views.open({trigger_id: body.trigger_id, view: view as never});
                }
            },
        );

        // Picking an integration replaces the picker with that integration's own
        // form, so the user stays in one modal from choice to connection.
        this.app.view(
            VIEW_CALLBACK_IDS.integrationPickerSubmit,
            async (args: SlackViewMiddlewareArgs & AllMiddlewareArgs) => {
                const setup = this.integrationSetup;
                const provider = readIntegrationPickerSubmission(args.view);
                if (setup === undefined || provider === null) {
                    await args.ack();
                    return;
                }
                try {
                    const form = setup.describeForm(provider as never);
                    await args.ack({
                        response_action: 'update',
                        view: buildIntegrationSetupModal(form) as never,
                    } as never);
                } catch (error) {
                    await args.ack({
                        response_action: 'errors',
                        errors: {integration_picker: describeError(error).slice(0, 300)},
                    } as never);
                }
            },
        );

        this.app.view(
            VIEW_CALLBACK_IDS.integrationSetupSubmit,
            async (args: SlackViewMiddlewareArgs & AllMiddlewareArgs) => {
                const setup = this.integrationSetup;
                const credentials = this.integrationCredentials;
                if (setup === undefined || credentials === undefined) {
                    await args.ack();
                    return;
                }
                const metadata = safeParseJson(args.view.private_metadata) as
                    {
                        provider?: string;
                        stage?: string;
                        fields?: IntegrationSetupForm['fields'];
                        preparationId?: string;
                    } | null;
                const provider = metadata?.provider;
                if (!provider) { await args.ack(); return; }
                let outcome: string;
                try {
                    const form = metadata.stage === 'prepared' && Array.isArray(metadata.fields)
                        ? {fields: metadata.fields}
                        : setup.describeForm(provider as never);
                    const answers = readIntegrationSetupSubmission(form.fields, args.view);
                    if (metadata.stage === 'bootstrap') {
                        const prepared = await setup.prepareForm(provider as never, answers);
                        await args.ack({
                            response_action: 'update',
                            view: buildIntegrationSetupModal(prepared) as never,
                        } as never);
                        return;
                    }
                    const submission = metadata.stage === 'prepared'
                        && typeof metadata.preparationId === 'string'
                        ? setup.readPreparedSubmission(
                            provider as never,
                            metadata.preparationId,
                            answers,
                        )
                        : setup.readSubmission(provider as never, answers);
                    const result = await credentials.connect(
                        args.body.user.id,
                        provider as never,
                        submission.config,
                        submission.credential,
                        submission.connectionAlias,
                    );
                    outcome = result.kind === 'connected'
                        ? `✅ Интеграция ${provider} подключена.`
                        : `🔑 Осталось авторизоваться: ${result.authUrl}`;
                } catch (error) {
                    // The modal is already closing, so the reason has to reach the
                    // user as a message rather than as a field error.
                    outcome = `❌ Не удалось подключить ${provider}: ${describeError(error)}`;
                }
                await args.ack();
                await args.client.chat.postMessage({
                    channel: args.body.user.id,
                    text: outcome,
                });
            },
        );

        this.app.view(VIEW_CALLBACK_IDS.customPromptSubmit, async (args: SlackViewMiddlewareArgs & AllMiddlewareArgs) => {
            const prompt = readInputValue(args.view.state.values, 'custom_prompt_block', 'custom_prompt_input') ?? '';
            await args.ack();
            const userId = args.body.user.id;
            await this.conversationService.setUserCustomPrompt(userId, prompt);
        });

        const handleApprovalAction = async (
            args: SlackActionMiddlewareArgs<BlockAction<ButtonAction>> & AllMiddlewareArgs,
            decision: ApprovalDecision,
        ): Promise<void> => {
            const approvalId = args.action.value;
            if (!approvalId) { await args.ack(); return; }
            const actorId = args.body.user.id;
            const responseUrl = normalizeString(readRecordValue(args.body, 'response_url'));
            const result = await this.approvalService.resolveApproval(approvalId, decision, actorId, responseUrl);
            await args.ack();
            if (result === 'wrong_user') {
                await args.respond({
                    response_type: 'ephemeral',
                    text: 'Только автор запроса может подтвердить или отклонить это действие.',
                });
                return;
            }
            if (result === 'not_found') {
                await args.respond({
                    replace_original: true,
                    response_type: 'ephemeral',
                    text: 'Запрос уже обработан или истёк.',
                    blocks: [
                        {
                            type: 'section',
                            text: {type: 'mrkdwn', text: 'Запрос уже обработан или истёк.'},
                        },
                    ],
                });
                return;
            }
        };

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.approvalApprove, async (args) => {
            await handleApprovalAction(args, {action: 'approved'});
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.approvalDeny, async (args) => {
            await handleApprovalAction(args, {action: 'denied'});
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.approvalComment, async (args) => {
            await args.ack();
            const approvalId = args.action.value;
            if (!approvalId) return;
            const pending = await this.approvalService.getPending(approvalId);
            if (!pending) return;
            if (pending.requesterId && args.body.user.id !== pending.requesterId) {
                await args.respond({
                    response_type: 'ephemeral',
                    text: 'Только автор запроса может оставить комментарий.',
                });
                return;
            }
            const triggerId = args.body.trigger_id;
            if (!triggerId) return;
            this.approvalService.rememberInteractionResponseUrl(
                approvalId,
                normalizeString(readRecordValue(args.body, 'response_url')),
            );
            await args.client.views.open({
                trigger_id: triggerId,
                view: buildApprovalCommentModal(approvalId, pending.toolName) as Parameters<typeof args.client.views.open>[0]['view'],
            });
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.approvalDetails, async (args) => {
            await args.ack();
            const approvalId = args.action.value;
            if (!approvalId) return;
            const details = await this.approvalService.getDetails(approvalId, args.body.user.id);
            if (details.status === 'wrong_user') {
                await args.respond({
                    response_type: 'ephemeral',
                    text: 'Только автор approval может посмотреть детали.',
                });
                return;
            }
            if (details.status !== 'ok') {
                await args.respond({
                    response_type: 'ephemeral',
                    text: 'Детали approval уже недоступны.',
                });
                return;
            }
            const triggerId = args.body.trigger_id;
            if (!triggerId) return;
            await args.client.views.open({
                trigger_id: triggerId,
                view: buildApprovalDetailsModal(details.details) as Parameters<typeof args.client.views.open>[0]['view'],
            });
        });

        this.app.view(VIEW_CALLBACK_IDS.approvalCommentSubmit, async (args: SlackViewMiddlewareArgs & AllMiddlewareArgs) => {
            const metadata = safeParseJson(args.view.private_metadata) as {approvalId?: string} | null;
            const approvalId = metadata?.approvalId;
            if (!approvalId) {
                await args.ack();
                return;
            }
            const comment = readInputValue(args.view.state.values, 'approval_comment_block', 'approval_comment_input') ?? '';
            await args.ack();
            await this.approvalService.resolveApproval(approvalId, {action: 'commented', comment}, args.body.user.id);
        });
    }

    private registerWorkflowActions(): void {
        if (!this.app) return;

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.wfStatus, async (args) => {
            await args.ack();
            const workflowRunId = args.action.value;
            if (!workflowRunId) return;
            const chat = buildSlackActionChatContext(args.body);
            try {
                await this.conversationService.handleWorkflowStatus(
                    args.body.user.id,
                    workflowRunId,
                    async (text) => {
                        await postWorkflowActionMessage(args, chat, text);
                    },
                );
            } catch (error) {
                this.logger.warn(`wf_status action failed: ${errorMessage(error)}`);
            }
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.wfCancel, async (args) => {
            await args.ack();
            const workflowRunId = args.action.value;
            if (!workflowRunId) return;
            const chat = buildSlackActionChatContext(args.body);
            try {
                await this.conversationService.handleWorkflowCancel(
                    args.body.user.id,
                    workflowRunId,
                    async (text) => {
                        await postWorkflowActionMessage(args, chat, text);
                    },
                );
            } catch (error) {
                this.logger.warn(`wf_cancel action failed: ${errorMessage(error)}`);
            }
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.wfReportDetails, async (args) => {
            await args.ack();
            const workflowRunId = args.action.value;
            const triggerId = args.body.trigger_id;
            if (!workflowRunId || !triggerId) return;
            let viewId: string | null = null;
            try {
                viewId = await this.openWorkflowPlaceholder(
                    args.client,
                    args.body,
                    triggerId,
                    'open',
                );
                const report = await this.conversationService.handleWorkflowReport(
                    args.body.user.id,
                    workflowRunId,
                );
                if (report === null) {
                    await this.updateWorkflowView(
                        args.client,
                        viewId,
                        workflowReportErrorModal('Workflow run недоступен.'),
                    );
                    return;
                }
                await this.updateWorkflowView(
                    args.client,
                    viewId,
                    buildWorkflowRunReportDetailsModal(report.view, {
                        canExportTrace: report.canExportTrace,
                    }),
                );
            } catch (error) {
                this.logger.warn(`wf_report_details action failed: ${errorMessage(error)}`);
                if (viewId !== null) {
                    await this.updateWorkflowView(
                        args.client,
                        viewId,
                        workflowReportErrorModal('Не удалось открыть отчёт workflow.'),
                    ).catch(() => {});
                }
            }
        });

        this.app.action<BlockAction<FeedbackButtonsAction>>(
            ACTION_IDS.wfReportFeedback,
            async (args) => {
                await args.ack();
                const tuple = parseWorkflowRunFeedbackTuple(args.action.value);
                if (tuple === null) {
                    await args.respond({
                        response_type: 'ephemeral',
                        replace_original: false,
                        text: 'Некорректная оценка workflow.',
                    });
                    return;
                }
                try {
                    const result = await this.conversationService.handleWorkflowFeedback(
                        args.body.user.id,
                        tuple,
                    );
                    if (result === 'saved') return;
                    const text = result === 'not_terminal'
                        ? 'Оценить можно только завершённый workflow.'
                        : 'Workflow run недоступен.';
                    await args.respond({
                        response_type: 'ephemeral',
                        replace_original: false,
                        text,
                    });
                } catch (error) {
                    this.logger.warn(`wf_report_feedback action failed: ${errorMessage(error)}`);
                    await args.respond({
                        response_type: 'ephemeral',
                        replace_original: false,
                        text: 'Не удалось сохранить оценку workflow.',
                    });
                }
            },
        );

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.wfReportStepDetails, async (args) => {
            await args.ack();
            const tuple = parseWorkflowRunStepDetailsTuple(args.action.value);
            const triggerId = args.body.trigger_id;
            if (tuple === null || !triggerId) return;
            let viewId: string | null = null;
            try {
                viewId = await this.openWorkflowPlaceholder(
                    args.client,
                    args.body,
                    triggerId,
                    'push',
                );
                const details = await this.conversationService.handleWorkflowStepReport(
                    args.body.user.id,
                    tuple,
                );
                if (details === null) {
                    await this.updateWorkflowView(
                        args.client,
                        viewId,
                        workflowReportErrorModal('Шаг workflow недоступен.'),
                    );
                    return;
                }
                await this.updateWorkflowView(
                    args.client,
                    viewId,
                    buildWorkflowRunStepDetailsModal(
                        details,
                        tuple.breadcrumbs ?? [details.workflowName],
                    ),
                );
            } catch (error) {
                this.logger.warn(`wf_report_step_details action failed: ${errorMessage(error)}`);
                if (viewId !== null) {
                    await this.updateWorkflowView(
                        args.client,
                        viewId,
                        workflowReportErrorModal('Не удалось открыть детали шага.'),
                    ).catch(() => {});
                }
            }
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.wfReportAgentPrompt, async (args) => {
            await args.ack();
            const tuple = parseWorkflowRunStepDetailsTuple(args.action.value);
            const triggerId = args.body.trigger_id;
            if (tuple === null || !triggerId) return;
            try {
                const details = await this.conversationService.handleWorkflowStepReport(
                    args.body.user.id,
                    tuple,
                );
                if (details === null || details.presentation.kind !== 'agent') return;
                await this.pushWorkflowView(
                    args.client,
                    args.body,
                    triggerId,
                    buildWorkflowRunAgentPromptModal(details),
                );
            } catch (error) {
                this.logger.warn(`wf_report_agent_prompt action failed: ${errorMessage(error)}`);
            }
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.wfReportStepInput, async (args) => {
            await args.ack();
            const tuple = parseWorkflowRunStepDetailsTuple(args.action.value);
            const triggerId = args.body.trigger_id;
            if (tuple === null || !triggerId) return;
            try {
                const details = await this.conversationService.handleWorkflowStepReport(
                    args.body.user.id,
                    tuple,
                );
                if (details === null || details.inputJson === null) return;
                await this.pushWorkflowView(
                    args.client,
                    args.body,
                    triggerId,
                    buildWorkflowRunStepInputModal(details),
                );
            } catch (error) {
                this.logger.warn(`wf_report_step_input action failed: ${errorMessage(error)}`);
            }
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.wfReportApprovals, async (args) => {
            await args.ack();
            const workflowRunId = args.action.value;
            const triggerId = args.body.trigger_id;
            if (!workflowRunId || !triggerId) return;
            try {
                const report = await this.conversationService.handleWorkflowReport(
                    args.body.user.id,
                    workflowRunId,
                );
                if (report === null) return;
                if (report.view.approvals.length === 0) {
                    await args.respond({
                        response_type: 'ephemeral',
                        replace_original: false,
                        text: 'Активных approvals больше нет.',
                    });
                    return;
                }
                await args.client.views.open({
                    trigger_id: triggerId,
                    view: buildWorkflowRunApprovalsModal(report.view) as never,
                });
            } catch (error) {
                this.logger.warn(`wf_report_approvals action failed: ${errorMessage(error)}`);
            }
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.wfReportSubworkflow, async (args) => {
            await args.ack();
            const tuple = parseWorkflowRunSubworkflowTuple(args.action.value);
            const triggerId = args.body.trigger_id;
            if (tuple === null || !triggerId) return;
            let viewId: string | null = null;
            try {
                viewId = await this.openWorkflowPlaceholder(
                    args.client,
                    args.body,
                    triggerId,
                    'push',
                );
                const report = await this.conversationService.handleWorkflowReport(
                    args.body.user.id,
                    tuple.workflowRunId,
                );
                if (report === null) {
                    await this.updateWorkflowView(
                        args.client,
                        viewId,
                        workflowReportErrorModal('Workflow run недоступен.'),
                    );
                    return;
                }
                await this.updateWorkflowView(
                    args.client,
                    viewId,
                    buildWorkflowRunReportDetailsModal(report.view, {
                        stateScope: tuple.stateScope,
                        breadcrumbs: tuple.breadcrumbs,
                        canExportTrace: report.canExportTrace,
                    }),
                );
            } catch (error) {
                this.logger.warn(`wf_report_subworkflow action failed: ${errorMessage(error)}`);
                if (viewId !== null) {
                    await this.updateWorkflowView(
                        args.client,
                        viewId,
                        workflowReportErrorModal('Не удалось открыть дочерний workflow.'),
                    ).catch(() => {});
                }
            }
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.wfReportExportTrace, async (args) => {
            await args.ack();
            const tuple = parseWorkflowRunTraceExportTuple(args.action.value);
            if (tuple === null) return;
            const chat = buildSlackActionChatContext(args.body);
            const teamId = normalizeString(readPath(args.body, ['team', 'id']))
                ?? normalizeString(readPath(args.body, ['team_id']));
            try {
                const result = await this.conversationService.handleWorkflowTraceExport(
                    args.body.user.id,
                    tuple.workflowRunId,
                    teamId,
                );
                await postWorkflowActionMessage(
                    args,
                    chat,
                    `Trace archive отправлен вам приватно: ${result.sessionRunCount} agent runs, ${result.workflowCount} workflow runs.`,
                );
            } catch (error) {
                await postWorkflowActionMessage(
                    args,
                    chat,
                    'Не удалось экспортировать trace workflow.',
                );
                this.logger.warn(`wf_report_export_trace action failed: ${errorMessage(error)}`);
            }
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.wfAnswerQuestions, async (args) => {
            await args.ack();
            const workflowRunId = args.action.value;
            const triggerId = args.body.trigger_id;
            if (!workflowRunId || !triggerId) return;
            try {
                const pending = await this.conversationService.handleWorkflowPendingQuestions(
                    args.body.user.id,
                    workflowRunId,
                );
                if (pending.status !== 'ok') {
                    await args.respond({
                        response_type: 'ephemeral',
                        replace_original: false,
                        text: pending.status === 'not_waiting'
                            ? 'Этот запуск больше не ждёт ответов.'
                            : 'Ответить на эти вопросы может только назначенный отвечающий.',
                    });
                    return;
                }
                await args.client.views.open({
                    trigger_id: triggerId,
                    view: buildWorkflowRunQuestionsModal(
                        pending.tuple,
                        pending.questions,
                    ) as never,
                });
            } catch (error) {
                this.logger.warn(`wf_answer_questions action failed: ${errorMessage(error)}`);
            }
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.wfDialogFinish, async (args) => {
            await args.ack();
            const workflowRunId = args.action.value;
            if (!workflowRunId) return;
            try {
                const result = await this.conversationService.handleWorkflowDialogFinish(
                    args.body.user.id,
                    workflowRunId,
                );
                await args.respond({
                    response_type: 'ephemeral',
                    replace_original: false,
                    text: result.ok ? result.message : result.error,
                });
            } catch (error) {
                this.logger.warn(`wf_dialog_finish action failed: ${errorMessage(error)}`);
            }
        });

        this.app.view(
            VIEW_CALLBACK_IDS.wfQuestionsSubmit,
            async (args: SlackViewMiddlewareArgs & AllMiddlewareArgs) => {
                const metadata = parseWorkflowQuestionsMetadata(args.view.private_metadata);
                if (metadata === null) {
                    await args.ack({
                        response_action: 'errors',
                        errors: {[wfQuestionBlockId(0)]: 'Форма устарела, откройте её заново.'},
                    });
                    return;
                }
                const answers: Record<string, string> = {};
                metadata.questionIds.forEach((questionId, index) => {
                    // The blocks are all `plain_text_input`, so a value is a string; join defends
                    // against a future field type rather than silently stringifying an array.
                    const value = extractFormFieldValue(
                        args.view.state.values,
                        wfQuestionBlockId(index),
                        wfQuestionActionId(index),
                    );
                    answers[questionId] = Array.isArray(value) ? value.join(', ') : value ?? '';
                });
                const result = await this.conversationService.handleWorkflowQuestionsSubmit(
                    args.body.user.id,
                    {
                        workflowRunId: metadata.workflowRunId,
                        questionSetId: metadata.questionSetId,
                        questionSetRevision: metadata.questionSetRevision,
                        answers,
                    },
                );
                if (!result.ok) {
                    await args.ack({
                        response_action: 'errors',
                        errors: {[wfQuestionBlockId(0)]: result.error},
                    });
                    return;
                }
                await args.ack();
                void args.client.chat.postMessage({
                    channel: args.body.user.id,
                    text: result.message,
                }).catch((error: unknown) => {
                    this.logger.warn(`wf_questions_submit confirmation failed: ${errorMessage(error)}`);
                });
            },
        );
    }

    private registerScheduleActions(): void {
        if (!this.app) return;

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.schedCreate, async (args) => {
            await args.ack();
            const triggerId = args.body.trigger_id;
            if (!triggerId) return;
            const chat = buildSlackActionChatContext(args.body);
            if (!chat) {
                await args.respond({response_type: 'ephemeral', text: 'Не удалось определить текущий канал.'});
                return;
            }
            try {
                await this.conversationService.handleScheduleOpenCreateModal({
                    slackUserId: args.body.user.id,
                    chat,
                    openModal: async (view) => {
                        await args.client.views.open({
                            trigger_id: triggerId,
                            view: view as Parameters<typeof args.client.views.open>[0]['view'],
                        });
                    },
                });
            } catch (error) {
                this.logger.warn(`sched_create action failed: ${errorMessage(error)}`);
            }
        });

        const setStatus = async (
            args: SlackActionMiddlewareArgs<BlockAction<ButtonAction>> & AllMiddlewareArgs,
            status: 'active' | 'paused',
        ): Promise<void> => {
            const scheduleId = args.action.value;
            if (!scheduleId) return;
            try {
                await this.conversationService.handleScheduleSetStatus(
                    args.body.user.id,
                    scheduleId,
                    status,
                    async (text) => {
                        await args.respond({response_type: 'ephemeral', text});
                    },
                );
            } catch (error) {
                this.logger.warn(`schedule status action failed: ${errorMessage(error)}`);
            }
        };

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.schedPause, async (args) => {
            await args.ack();
            await setStatus(args, 'paused');
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.schedResume, async (args) => {
            await args.ack();
            await setStatus(args, 'active');
        });

        this.app.action<BlockAction<ButtonAction>>(ACTION_IDS.schedDelete, async (args) => {
            await args.ack();
            const scheduleId = args.action.value;
            if (!scheduleId) return;
            try {
                await this.conversationService.handleScheduleDelete(
                    args.body.user.id,
                    scheduleId,
                    async (text) => {
                        await args.respond({response_type: 'ephemeral', text});
                    },
                );
            } catch (error) {
                this.logger.warn(`sched_delete action failed: ${errorMessage(error)}`);
            }
        });

        this.app.view(VIEW_CALLBACK_IDS.schedSubmit, async (args: SlackViewMiddlewareArgs & AllMiddlewareArgs) => {
            const metadata = safeParseScheduleMetadata(args.view.private_metadata);
            const values = args.view.state.values;
            const result = await this.conversationService.handleScheduleCreateSubmit(args.body.user.id, {
                name: readInputValue(values, BLOCK_IDS.schedName, ACTION_IDS.schedNameInput) ?? '',
                workflowName: readInputValue(values, BLOCK_IDS.schedWorkflow, ACTION_IDS.schedWorkflowInput) ?? '',
                scope: readSelectValue(values, BLOCK_IDS.schedScope, ACTION_IDS.schedScopeSelect) === 'personal' ? 'personal' : 'team',
                cronExpression: readInputValue(values, BLOCK_IDS.schedCron, ACTION_IDS.schedCronInput) ?? '',
                timezone: readInputValue(values, BLOCK_IDS.schedTimezone, ACTION_IDS.schedTimezoneInput) ?? '',
                inputsJson: readInputValue(
                    values,
                    BLOCK_IDS.schedInputs,
                    ACTION_IDS.schedInputsInput,
                ) ?? '',
                outputMode: readSelectValue(values, BLOCK_IDS.schedOutput, ACTION_IDS.schedOutputSelect) === 'none' ? 'none' : 'channel',
                realtimeReport: readCheckboxSelected(
                    values,
                    BLOCK_IDS.schedRealtimeReport,
                    ACTION_IDS.schedRealtimeReportInput,
                ),
                chat: metadata?.chat ?? null,
            });
            if (!result.ok) {
                await args.ack({response_action: 'errors', errors: result.errors});
                return;
            }
            await args.ack();
            void args.client.chat.postMessage({
                channel: args.body.user.id,
                text: result.message,
            }).catch((error: unknown) => {
                this.logger.warn(`sched_submit confirmation failed: ${errorMessage(error)}`);
            });
        });
    }

    private async pushWorkflowView(
        client: WebClient,
        body: BlockAction,
        triggerId: string,
        view: unknown,
    ): Promise<void> {
        try {
            await client.views.push({trigger_id: triggerId, view: view as never});
        } catch (error) {
            if (
                !(error instanceof WebAPIPlatformError)
                || error.data.error !== 'push_limit_reached'
                || body.view === undefined
            ) {
                throw error;
            }
            await client.views.update({
                view_id: body.view.id,
                hash: body.view.hash,
                view: view as never,
            });
        }
    }

    private async openWorkflowPlaceholder(
        client: WebClient,
        body: BlockAction,
        triggerId: string,
        mode: 'open' | 'push',
    ): Promise<string> {
        try {
            const response = mode === 'open'
                ? await client.views.open({
                    trigger_id: triggerId,
                    view: workflowReportLoadingModal() as never,
                })
                : await client.views.push({
                    trigger_id: triggerId,
                    view: workflowReportLoadingModal() as never,
                });
            const viewId = normalizeString(readPath(response, ['view', 'id']));
            if (viewId === null) throw new Error('Slack returned no workflow modal view id.');
            return viewId;
        } catch (error) {
            if (
                mode !== 'push'
                || !(error instanceof WebAPIPlatformError)
                || error.data.error !== 'push_limit_reached'
                || body.view === undefined
            ) {
                throw error;
            }
            await this.updateWorkflowView(client, body.view.id, workflowReportLoadingModal());
            return body.view.id;
        }
    }

    private async updateWorkflowView(
        client: WebClient,
        viewId: string,
        view: unknown,
    ): Promise<void> {
        await client.views.update({view_id: viewId, view: view as never});
    }
}

function workflowReportLoadingModal(): unknown {
    return {
        type: 'modal',
        title: {type: 'plain_text', text: 'Workflow'},
        close: {type: 'plain_text', text: 'Закрыть'},
        blocks: [{
            type: 'section',
            text: {type: 'mrkdwn', text: 'Загружаю отчёт…'},
        }],
    };
}

function workflowReportErrorModal(message: string): unknown {
    return {
        type: 'modal',
        title: {type: 'plain_text', text: 'Workflow'},
        close: {type: 'plain_text', text: 'Закрыть'},
        blocks: [{type: 'section', text: {type: 'mrkdwn', text: message}}],
    };
}

function extractSlackUserId(args: AnyMiddlewareArgs & AllMiddlewareArgs): string | null {
    return normalizeString(readPath(args, ['command', 'user_id']))
        ?? normalizeString(readPath(args, ['body', 'user', 'id']))
        ?? normalizeString(readPath(args, ['body', 'user_id']))
        ?? normalizeString(readPath(args, ['event', 'user']))
        ?? normalizeString(readPath(args, ['body', 'event', 'user']));
}

function extractSlackBotId(args: AnyMiddlewareArgs & AllMiddlewareArgs): string | null {
    return normalizeString(readPath(args, ['event', 'bot_id']))
        ?? normalizeString(readPath(args, ['body', 'event', 'bot_id']))
        ?? normalizeString(readPath(args, ['message', 'bot_id']))
        ?? normalizeString(readPath(args, ['body', 'message', 'bot_id']));
}

function isSlackViewPayload(args: AnyMiddlewareArgs & AllMiddlewareArgs): boolean {
    const type = normalizeString(readPath(args, ['body', 'type']));
    if (type === 'view_submission' || type === 'view_closed') return true;
    return readPath(args, ['body', 'view']) !== undefined;
}

function extractSlackEventContext(args: AnyMiddlewareArgs & AllMiddlewareArgs): {
    channelId: string | null;
    threadTs: string | null;
    isDirectMessage: boolean;
} | null {
    const channelId = normalizeString(readPath(args, ['event', 'channel']))
        ?? normalizeString(readPath(args, ['body', 'event', 'channel']));
    const threadTs = normalizeString(readPath(args, ['event', 'thread_ts']))
        ?? normalizeString(readPath(args, ['body', 'event', 'thread_ts']))
        ?? normalizeString(readPath(args, ['event', 'ts']))
        ?? normalizeString(readPath(args, ['body', 'event', 'ts']));
    if (!channelId) return null;
    const channelType = normalizeString(readPath(args, ['event', 'channel_type']))
        ?? normalizeString(readPath(args, ['body', 'event', 'channel_type']));
    return {
        channelId,
        threadTs,
        isDirectMessage: channelType === 'im' || channelId.startsWith('D'),
    };
}

function readPath(root: unknown, pathParts: readonly string[]): unknown {
    let current = root;
    for (const part of pathParts) {
        if (!current || typeof current !== 'object') return undefined;
        current = (current as Record<string, unknown>)[part];
    }
    return current;
}


function readInputValue(
    values: Record<string, Record<string, {value?: string | null} | undefined> | undefined>,
    blockId: string,
    actionId: string,
): string | undefined {
    const val = values[blockId]?.[actionId]?.value;
    return typeof val === 'string' ? val : undefined;
}




function safeParseScheduleMetadata(raw: string): {chat: ChatContext | null} | null {
    const parsed = safeParseJson(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const chat = (parsed as Record<string, unknown>).chat;
    return {chat: parseChatContext(chat)};
}

function parseWorkflowQuestionsMetadata(raw: string): {
    workflowRunId: string;
    questionSetId: string;
    questionSetRevision: number;
    questionIds: string[];
} | null {
    const parsed = safeParseJson(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    const workflowRunId = normalizeString(record.workflowRunId);
    const questionSetId = normalizeString(record.questionSetId);
    const revision = record.questionSetRevision;
    const questionIds = Array.isArray(record.questionIds)
        ? record.questionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
    if (
        workflowRunId === null
        || questionSetId === null
        || typeof revision !== 'number'
        || !Number.isInteger(revision)
        || revision < 1
        || questionIds.length === 0
    ) {
        return null;
    }
    return {workflowRunId, questionSetId, questionSetRevision: revision, questionIds};
}

function parseChatContext(value: unknown): ChatContext | null {
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    const channel = record.channel;
    const channelId = normalizeString(record.channelId);
    const externalUserId = normalizeString(record.externalUserId);
    const userId = normalizeString(record.userId);
    if (channel !== 'slack' && channel !== 'telegram') return null;
    if (!channelId || !externalUserId || !userId) return null;
    const threadIdRaw = record.threadId;
    const tenantIdRaw = record.tenantId;
    return {
        channel,
        channelId,
        threadId: typeof threadIdRaw === 'string' && threadIdRaw.trim().length > 0 ? threadIdRaw.trim() : null,
        externalUserId,
        userId,
        tenantId: typeof tenantIdRaw === 'string' && tenantIdRaw.trim().length > 0 ? tenantIdRaw.trim() : null,
        isDirectMessage: record.isDirectMessage === true,
    };
}

function buildSlackActionChatContext(body: unknown): ChatContext | null {
    const channelId = normalizeString(readPath(body, ['channel', 'id']))
        ?? normalizeString(readPath(body, ['container', 'channel_id']));
    const userId = normalizeString(readPath(body, ['user', 'id']));
    if (!channelId || !userId) return null;
    const threadId = normalizeString(readPath(body, ['message', 'thread_ts']))
        ?? normalizeString(readPath(body, ['container', 'thread_ts']))
        ?? normalizeString(readPath(body, ['message', 'ts']));
    const tenantId = normalizeString(readPath(body, ['team', 'id']))
        ?? normalizeString(readPath(body, ['team_id']));
    return {
        channel: 'slack',
        channelId,
        threadId,
        externalUserId: userId,
        userId,
        tenantId,
        isDirectMessage: channelId.startsWith('D'),
    };
}

async function postWorkflowActionMessage(
    args: SlackActionMiddlewareArgs<BlockAction<ButtonAction>> & AllMiddlewareArgs,
    chat: ChatContext | null,
    text: string,
): Promise<void> {
    const channel = chat?.channelId ?? args.body.user.id;
    await args.client.chat.postMessage({
        channel,
        text,
        ...(chat?.threadId ? {thread_ts: chat.threadId} : {}),
    } as Parameters<typeof args.client.chat.postMessage>[0]);
}

function readSelectValue(
    values: Record<string, Record<string, unknown> | undefined>,
    blockId: string,
    actionId: string,
): string | undefined {
    const action = values[blockId]?.[actionId] as {selected_option?: {value?: unknown}} | undefined;
    const value = action?.selected_option?.value;
    return typeof value === 'string' ? value : undefined;
}

function readCheckboxSelected(
    values: Record<string, Record<string, unknown> | undefined>,
    blockId: string,
    actionId: string,
): boolean {
    const action = values[blockId]?.[actionId] as {selected_options?: unknown} | undefined;
    return Array.isArray(action?.selected_options) && action.selected_options.length > 0;
}

function safeParseJson(raw: string): unknown {
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

export function extractFormFieldValue(
    values: Record<string, Record<string, unknown> | undefined>,
    blockId: string,
    actionId: string,
): string | string[] | null {
    const block = values[blockId];
    if (!block) return null;
    const action = block[actionId] as Record<string, unknown> | undefined;
    if (!action) return null;
    if (typeof action.value === 'string') return action.value || null;
    if (typeof action.selected_date === 'string') return action.selected_date;
    if (action.selected_option && typeof (action.selected_option as Record<string, unknown>).value === 'string') {
        return (action.selected_option as Record<string, unknown>).value as string;
    }
    if (Array.isArray(action.selected_options)) {
        return (action.selected_options as Array<Record<string, unknown>>).map((option) => typeof option.value === 'string' ? option.value : '');
    }
    return null;
}

function readSelectedOption(action: unknown): string | null {
    if (!action || typeof action !== 'object') return null;
    const selected = (action as {selected_option?: {value?: unknown}}).selected_option?.value;
    return typeof selected === 'string' && selected.trim().length > 0 ? selected : null;
}

function readCheckboxEnabled(action: unknown): boolean {
    return Boolean(
        action
        && typeof action === 'object'
        && Array.isArray((action as {selected_options?: unknown}).selected_options)
        && (action as {selected_options: unknown[]}).selected_options.length > 0
    );
}

function parseOnboardingStep(value: unknown): 1 | 2 | 3 | 4 | 5 | null {
    const step = typeof value === 'string' ? Number(value) : NaN;
    return step === 1 || step === 2 || step === 3 || step === 4 || step === 5 ? step : null;
}

function errorMessage(error: unknown): string {
    if (!(error instanceof Error)) return String(error);
    const parts = [error.message];
    const data = (error as {data?: unknown}).data;
    if (data && typeof data === 'object') {
        const meta = (data as {response_metadata?: unknown}).response_metadata;
        if (meta && typeof meta === 'object') {
            const messages = (meta as {messages?: unknown}).messages;
            if (Array.isArray(messages) && messages.length > 0) {
                parts.push(`messages=${messages.map(String).join(' | ')}`);
            }
            const warnings = (meta as {warnings?: unknown}).warnings;
            if (Array.isArray(warnings) && warnings.length > 0) {
                parts.push(`warnings=${warnings.map(String).join(' | ')}`);
            }
        }
        const innerError = (data as {error?: unknown}).error;
        if (typeof innerError === 'string' && innerError !== error.message) {
            parts.push(`code=${innerError}`);
        }
    }
    return parts.join(' ');
}

function isDirectMessageEvent(event: SlackEventMiddlewareArgs<'message'>['event']): boolean {
    return normalizeString(readRecordValue(event, 'channel_type')) === 'im'
        && normalizeString(readRecordValue(event, 'channel')) !== null
        && normalizeString(readRecordValue(event, 'user')) !== null
        && normalizeString(readRecordValue(event, 'text')) !== null
        && normalizeString(readRecordValue(event, 'ts')) !== null
        && normalizeString(readRecordValue(event, 'subtype')) === null
        && normalizeString(readRecordValue(event, 'bot_id')) === null;
}

function readRecordValue(record: object, key: string): unknown {
    return (record as Record<string, unknown>)[key];
}

function normalizeString(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}
