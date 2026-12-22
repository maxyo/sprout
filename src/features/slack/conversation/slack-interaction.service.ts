import {Injectable, Logger} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {SlackClientService} from '../client/slack-client.service';
import {AppConfig} from '../../../platform/config/app.config';
import {
    buildAskUserChoiceBlocks,
    buildAskUserTextBlocks,
    buildAskUserResolvedBlocks,
    buildDynamicFormModal,
    type FormField,
} from '../ui/block-kit';
import {ACTION_IDS} from '../ui/block-kit';
import {PendingStore} from '../../channels/core/interaction/pending-store';
import {summarizeFormValues, summarizeUserAnswer} from '../../channels/core/interaction/interaction-summary.util';

export type UserAnswer = {value: string; label?: string};
export type FormAnswer = Record<string, string | string[] | null>;

type PendingInteraction = {
    question: string;
    requesterId: string;
    prompt: PostedPrompt;
};

type PendingForm = {
    title: string;
    requesterId: string;
    prompt: PostedPrompt;
};

type PostedPrompt = {
    channelId: string;
    threadTs: string | null;
    messageTs: string | null;
    responseUrl: string | null;
    canUpdate: boolean;
};

@Injectable()
export class SlackInteractionService {
    private readonly logger = new Logger(SlackInteractionService.name);
    private readonly pending = new PendingStore<UserAnswer, PendingInteraction>('slack-interaction');
    private readonly pendingForms = new PendingStore<FormAnswer, PendingForm>('slack-form');
    private readonly formModals = new Map<string, unknown>();
    private readonly timeoutMs: number;

    constructor(
        private readonly slack: SlackClientService,
        configService: AppConfig,
    ) {
        this.timeoutMs = configService.mcpApprovalTimeoutMs;
    }

    async askChoice(params: {
        channelId: string;
        threadTs?: string;
        requesterId: string;
        question: string;
        choices: Array<{label: string; value: string}>;
    }): Promise<UserAnswer | null> {
        const interactionId = randomUUID();
        const blocks = buildAskUserChoiceBlocks(interactionId, params.question, params.choices);
        return this.postAndWait(
            interactionId,
            params.channelId,
            params.threadTs,
            params.requesterId,
            params.question,
            blocks,
        );
    }

    async askText(params: {
        channelId: string;
        threadTs?: string;
        requesterId: string;
        question: string;
    }): Promise<UserAnswer | null> {
        const interactionId = randomUUID();
        const blocks = buildAskUserTextBlocks(interactionId, params.question);
        return this.postAndWait(
            interactionId,
            params.channelId,
            params.threadTs,
            params.requesterId,
            params.question,
            blocks,
        );
    }

    resolveInteraction(interactionId: string, answer: UserAnswer, actorId?: string): 'ok' | 'not_found' | 'wrong_user' {
        const pending = this.pending.getMeta(interactionId);
        if (!pending) return 'not_found';
        if (!actorId || actorId !== pending.requesterId) return 'wrong_user';

        const summary = summarizeUserAnswer(answer);
        if (!this.pending.resolve(interactionId, answer)) return 'not_found';
        this.updatePrompt(
            pending.prompt,
            `${pending.question}: ${summary}`,
            buildAskUserResolvedBlocks(pending.question, summary),
        );

        this.logger.log(`Interaction ${interactionId.slice(0, 8)} answered: ${(answer.label ?? answer.value).slice(0, 50)}`);
        return 'ok';
    }

    getQuestion(interactionId: string): string | undefined {
        return this.pending.getMeta(interactionId)?.question;
    }

    getRequester(interactionId: string): string | undefined {
        return this.pending.getMeta(interactionId)?.requesterId ?? this.pendingForms.getMeta(interactionId)?.requesterId;
    }

    async askForm(params: {
        channelId: string;
        threadTs?: string;
        requesterId: string;
        title: string;
        description?: string;
        fields: FormField[];
    }): Promise<FormAnswer | null> {
        const interactionId = randomUUID();
        const blocks: unknown[] = [
            {
                type: 'section',
                text: {type: 'mrkdwn', text: `📋 *${params.title}*${params.description ? `\n${params.description}` : ''}`},
                accessory: {
                    type: 'button',
                    text: {type: 'plain_text', text: 'Заполнить'},
                    action_id: ACTION_IDS.askUserTextOpen,
                    value: interactionId,
                },
            },
        ];

        let prompt: PostedPrompt;
        try {
            prompt = await this.postPrivatePrompt({
                channelId: params.channelId,
                threadTs: params.threadTs,
                requesterId: params.requesterId,
                text: params.title,
                blocks,
            });
        } catch (error) {
            this.logger.warn(`Failed to post form: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        }

        this.formModals.set(interactionId, buildDynamicFormModal(interactionId, params.title, params.description, params.fields));

        return this.pendingForms.waitFor(
            interactionId,
            {
                title: params.title,
                requesterId: params.requesterId,
                prompt,
            },
            this.timeoutMs,
            (meta) => {
                this.formModals.delete(interactionId);
                this.updatePrompt(
                    meta.prompt,
                    `⏰ ${meta.title} — время ожидания истекло.`,
                    [{type: 'section', text: {type: 'mrkdwn', text: `⏰ ${meta.title} — время ожидания истекло.`}}],
                );
            },
        );
    }

    getFormModal(interactionId: string): unknown {
        return this.formModals.get(interactionId);
    }

    resolveForm(interactionId: string, answer: FormAnswer, actorId?: string): 'ok' | 'not_found' | 'wrong_user' {
        const pending = this.pendingForms.getMeta(interactionId);
        if (!pending) return 'not_found';
        if (!actorId || actorId !== pending.requesterId) return 'wrong_user';

        const summary = summarizeFormValues(answer);

        this.formModals.delete(interactionId);
        if (!this.pendingForms.resolve(interactionId, answer)) return 'not_found';
        this.updatePrompt(
            pending.prompt,
            `📋 ${pending.title} — заполнено`,
            [
                {type: 'section', text: {type: 'mrkdwn', text: `📋 *${pending.title}* — заполнено`}},
                ...(summary ? [{type: 'context', elements: [{type: 'mrkdwn', text: summary}]}] : []),
            ],
        );

        this.logger.log(`Form ${interactionId.slice(0, 8)} submitted: ${summary.slice(0, 100)}`);
        return 'ok';
    }

    rememberInteractionResponseUrl(interactionId: string, responseUrl?: string | null): void {
        const normalized = normalizeResponseUrl(responseUrl);
        if (!normalized) return;
        const pending = this.pending.getMeta(interactionId);
        if (pending) {
            pending.prompt.responseUrl = normalized;
            return;
        }
        const form = this.pendingForms.getMeta(interactionId);
        if (form) form.prompt.responseUrl = normalized;
    }

    private async postAndWait(
        interactionId: string,
        channelId: string,
        threadTs: string | undefined,
        requesterId: string,
        question: string,
        blocks: unknown[],
    ): Promise<UserAnswer | null> {
        let prompt: PostedPrompt;
        try {
            prompt = await this.postPrivatePrompt({
                channelId,
                threadTs,
                requesterId,
                text: question,
                blocks,
            });
        } catch (error) {
            this.logger.warn(`Failed to post interaction: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        }

        return this.pending.waitFor(
            interactionId,
            {
                question,
                requesterId,
                prompt,
            },
            this.timeoutMs,
            (meta) => {
                this.updatePrompt(
                    meta.prompt,
                    `⏰ ${meta.question} — время ожидания истекло.`,
                    [{type: 'section', text: {type: 'mrkdwn', text: `⏰ ${meta.question} — время ожидания истекло.`}}],
                );
            },
        );
    }

    private async postPrivatePrompt(params: {
        channelId: string;
        threadTs?: string;
        requesterId: string;
        text: string;
        blocks: unknown[];
    }): Promise<PostedPrompt> {
        if (!params.threadTs) {
            const messageTs = await this.slack.postReplyAndGetTs(
                params.channelId,
                params.text,
                undefined,
                params.blocks,
            );
            return {channelId: params.channelId, threadTs: null, messageTs, responseUrl: null, canUpdate: true};
        }
        try {
            await this.slack.postEphemeral(
                params.channelId,
                params.requesterId,
                params.text,
                params.threadTs,
                params.blocks,
            );
            return {channelId: params.channelId, threadTs: params.threadTs, messageTs: null, responseUrl: null, canUpdate: false};
        } catch (error) {
            this.logger.warn(
                `Failed to post private interaction prompt in thread, trying DM: `
                + (error instanceof Error ? error.message : String(error)),
            );
            const messageTs = await this.slack.postReplyAndGetTs(params.requesterId, params.text, undefined, params.blocks);
            return {channelId: params.requesterId, threadTs: null, messageTs, responseUrl: null, canUpdate: true};
        }
    }

    private updatePrompt(prompt: PostedPrompt, text: string, blocks: unknown[]): void {
        if (prompt.responseUrl) {
            void this.slack.replaceInteractionMessage(prompt.responseUrl, text, blocks, {threadTs: prompt.threadTs}).catch(() => {});
            return;
        }
        if (!prompt.canUpdate || !prompt.messageTs) return;
        void this.slack.updateMessage(prompt.channelId, prompt.messageTs, text, blocks).catch(() => {});
    }
}

function normalizeResponseUrl(value: string | null | undefined): string | null {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
}
