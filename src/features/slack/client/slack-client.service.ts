import {createHmac, timingSafeEqual} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {Injectable, Logger} from '@nestjs/common';
import type {
    ChatAppendStreamArguments,
    ChatPostEphemeralArguments,
    ChatPostMessageArguments,
    ChatStartStreamArguments,
    ChatStopStreamArguments,
} from '@slack/web-api';
import {WebClient} from '@slack/web-api';
import type {SlackMessage} from '../contracts/slack.types';
import {AppConfig} from '../../../platform/config/app.config';
import {isRecord} from '../../../shared/utils/unknown.utils';
import {createSlackLogger} from './slack-logger';
import {SlackUserProfileCache} from './slack-user-profile-cache';

const HISTORY_LIMIT = 20;
const REPORT_REQUEST_TIMEOUT_MS = 10_000;

export type SlackUserInfo = Readonly<{
    id: string;
    name: string;
    realName: string | null;
    email: string | null;
    timezone: string | null;
    isBot: boolean;
}>;

@Injectable()
export class SlackClientService {
    private readonly logger = new Logger(SlackClientService.name);
    private botUserIdPromise: Promise<string> | null = null;
    private readonly botClient: WebClient;
    private readonly reportClient: WebClient;
    private readonly userProfiles: SlackUserProfileCache<SlackUserInfo>;

    constructor(
        private readonly configService: AppConfig,
    ) {
        const slackLogger = createSlackLogger(this.logger);
        this.botClient = new WebClient(this.configService.slackBotToken.reveal(), {
            logger: slackLogger,
        });
        // Live status reports re-post every few seconds, so they must never inherit the SDK default
        // of `tenRetriesInAboutThirtyMinutes` with no timeout: a single 429 would otherwise pin one
        // call for half an hour. Their own retry/backoff lives in the report publisher instead.
        this.reportClient = new WebClient(this.configService.slackBotToken.reveal(), {
            logger: slackLogger,
            retryConfig: {retries: 2},
            timeout: REPORT_REQUEST_TIMEOUT_MS,
        });
        this.userProfiles = new SlackUserProfileCache((userId) => this.fetchUserInfo(userId));
    }

    /** Posts a live status report. Bounded retry/timeout — see `reportClient`. */
    async postReportMessage(
        channelId: string,
        text: string,
        threadTs?: string,
        blocks?: unknown[],
    ): Promise<string> {
        const body: Record<string, unknown> = {channel: channelId, text};
        if (threadTs) body.thread_ts = threadTs;
        if (blocks && blocks.length > 0) body.blocks = blocks;
        const result = await this.reportClient.chat.postMessage(
            body as unknown as ChatPostMessageArguments,
        );
        if (typeof result.ts !== 'string' || result.ts.length === 0) {
            throw new Error('Slack postMessage response is missing ts');
        }
        return result.ts;
    }

    /** Edits a live status report in place. Bounded retry/timeout — see `reportClient`. */
    async updateReportMessage(
        channelId: string,
        ts: string,
        text: string,
        blocks?: unknown[],
    ): Promise<void> {
        const body: Record<string, unknown> = {channel: channelId, ts, text};
        if (blocks && blocks.length > 0) body.blocks = blocks;
        await this.reportClient.chat.update(body as never);
    }

    async startReportStream(input: {
        channelId: string;
        threadTs: string;
        chunks: unknown[];
        recipientUserId?: string;
        recipientTeamId?: string;
    }): Promise<string> {
        const result = await this.reportClient.chat.startStream({
            channel: input.channelId,
            thread_ts: input.threadTs,
            task_display_mode: 'plan',
            chunks: input.chunks,
            ...(input.recipientUserId === undefined
                ? {}
                : {recipient_user_id: input.recipientUserId}),
            ...(input.recipientTeamId === undefined
                ? {}
                : {recipient_team_id: input.recipientTeamId}),
        } as ChatStartStreamArguments);
        if (typeof result.ts !== 'string' || result.ts.length === 0) {
            throw new Error('Slack startStream response is missing ts');
        }
        return result.ts;
    }

    async appendReportStream(
        channelId: string,
        ts: string,
        chunks: unknown[],
    ): Promise<void> {
        await this.reportClient.chat.appendStream({
            channel: channelId,
            ts,
            chunks,
        } as ChatAppendStreamArguments);
    }

    async stopReportStream(
        channelId: string,
        ts: string,
        chunks: unknown[],
    ): Promise<void> {
        await this.reportClient.chat.stopStream({
            channel: channelId,
            ts,
            chunks,
        } as ChatStopStreamArguments);
    }

    isEnabled(): boolean {
        return this.configService.slackEnabled;
    }

    verifySignature(
        rawBody: Buffer,
        timestampHeader: string | undefined,
        signatureHeader: string | undefined,
    ): boolean {
        const signingSecret = this.configService.slackSigningSecret.reveal();
        if (!signingSecret || !timestampHeader || !signatureHeader) return false;
        if (!/^v0=/.test(signatureHeader)) return false;

        const timestamp = Number(timestampHeader);
        if (!Number.isFinite(timestamp)) return false;
        const currentTimestamp = Math.floor(Date.now() / 1000);
        if (Math.abs(currentTimestamp - timestamp) > 60 * 5) return false;

        const base = `v0:${timestampHeader}:${rawBody.toString('utf8')}`;
        const digest = `v0=${createHmac('sha256', signingSecret).update(base).digest('hex')}`;
        const received = Buffer.from(signatureHeader, 'utf8');
        const expected = Buffer.from(digest, 'utf8');
        if (received.length !== expected.length) return false;
        return timingSafeEqual(received, expected);
    }

    async getBotUserId(): Promise<string> {
        if (!this.botUserIdPromise) {
            this.botUserIdPromise = this.fetchBotUserId();
        }
        return this.botUserIdPromise;
    }

    async fetchThreadMessages(channelId: string, threadTs: string): Promise<SlackMessage[]> {
        const payload = await this.botClient.conversations.replies({
            channel: channelId,
            ts: threadTs,
            limit: HISTORY_LIMIT,
            inclusive: true,
        });
        return normalizeSlackMessages(payload.messages ?? []);
    }

    async fetchDirectMessages(channelId: string): Promise<SlackMessage[]> {
        const payload = await this.botClient.conversations.history({
            channel: channelId,
            limit: HISTORY_LIMIT,
        });
        return normalizeSlackMessages(payload.messages ?? []).reverse();
    }

    async getUserInfo(userId: string): Promise<SlackUserInfo> {
        return this.userProfiles.resolve(userId);
    }

    private async fetchUserInfo(userId: string): Promise<SlackUserInfo> {
        const result = await this.botClient.users.info({user: userId});
        const user = result.user;
        return {
            id: userId,
            name: normalizeString(user?.name) ?? userId,
            realName: normalizeString(user?.real_name),
            email: normalizeString(user?.profile?.email),
            timezone: normalizeString(user?.tz),
            isBot: user?.is_bot ?? false,
        };
    }

    async addReaction(channelId: string, timestamp: string, emoji: string): Promise<void> {
        await this.botClient.reactions.add({
            channel: channelId,
            timestamp,
            name: emoji.replace(/^:|:$/g, ''),
        });
    }

    /**
     * Assistant thread affordances driven from the background turn processor rather than from a
     * Bolt middleware argument: by the time a queued turn starts, the originating event handler
     * has long returned, so its `client` is gone.
     */
    async setAssistantStatus(
        channelId: string,
        threadTs: string,
        status: string | {status: string; loading_messages?: string[]},
    ): Promise<void> {
        await this.botClient.assistant.threads.setStatus({
            channel_id: channelId,
            thread_ts: threadTs,
            ...(typeof status === 'string' ? {status} : status),
        });
    }

    async setAssistantTitle(channelId: string, threadTs: string, title: string): Promise<void> {
        await this.botClient.assistant.threads.setTitle({
            channel_id: channelId,
            thread_ts: threadTs,
            title,
        });
    }

    async setAssistantSuggestedPrompts(
        channelId: string,
        threadTs: string,
        prompts: Array<{title: string; message: string}>,
        title?: string,
    ): Promise<void> {
        await this.botClient.assistant.threads.setSuggestedPrompts({
            channel_id: channelId,
            thread_ts: threadTs,
            prompts,
            ...(title === undefined ? {} : {title}),
        });
    }

    async postReply(
        channelId: string,
        text: string,
        threadTs?: string,
        blocks?: unknown[],
    ): Promise<void> {
        const body: Record<string, unknown> = {
            channel: channelId,
            text,
        };
        if (threadTs) {
            body.thread_ts = threadTs;
        }
        if (blocks && blocks.length > 0) {
            body.blocks = blocks;
        }
        await this.botClient.chat.postMessage(body as unknown as ChatPostMessageArguments);
    }

    async postEphemeral(
        channelId: string,
        userId: string,
        text: string,
        threadTs?: string,
        blocks?: unknown[],
    ): Promise<void> {
        const body: Record<string, unknown> = {
            channel: channelId,
            user: userId,
            text,
        };
        if (threadTs) {
            body.thread_ts = threadTs;
        }
        if (blocks && blocks.length > 0) {
            body.blocks = blocks;
        }
        await this.botClient.chat.postEphemeral(body as unknown as ChatPostEphemeralArguments);
    }

    async postReplyAndGetTs(
        channelId: string,
        text: string,
        threadTs?: string,
        blocks?: unknown[],
    ): Promise<string> {
        const body: Record<string, unknown> = {channel: channelId, text};
        if (threadTs) body.thread_ts = threadTs;
        if (blocks && blocks.length > 0) body.blocks = blocks;
        const result = await this.botClient.chat.postMessage(body as unknown as ChatPostMessageArguments);
        if (typeof result.ts !== 'string' || result.ts.length === 0) {
            throw new Error('Slack postMessage response is missing ts');
        }
        return result.ts;
    }

    async postPrivateFile(
        userId: string,
        file: {path: string; filename: string; title: string},
    ): Promise<void> {
        const opened = await this.botClient.conversations.open({users: userId});
        const channelId = normalizeString(opened.channel?.id);
        if (channelId === null) throw new Error('Slack conversations.open response is missing channel id');
        await this.botClient.files.uploadV2({
            channel_id: channelId,
            file: createReadStream(file.path),
            filename: file.filename,
            title: file.title,
            initial_comment: 'Полный trace archive готов.',
        });
    }

    async updateMessage(
        channelId: string,
        ts: string,
        text: string,
        blocks?: unknown[],
    ): Promise<void> {
        const body: Record<string, unknown> = {channel: channelId, ts, text};
        if (blocks && blocks.length > 0) body.blocks = blocks;
        await this.botClient.chat.update(body as never);
    }

    async replaceInteractionMessage(
        responseUrl: string,
        text: string,
        blocks?: unknown[],
        options?: {threadTs?: string | null},
    ): Promise<void> {
        const body: Record<string, unknown> = {
            replace_original: true,
            response_type: 'ephemeral',
            text,
        };
        if (options?.threadTs) body.thread_ts = options.threadTs;
        if (blocks && blocks.length > 0) body.blocks = blocks;
        const init: RequestInit = {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify(body),
        };
        const response = await fetch(responseUrl, init);
        if (!response.ok) {
            const responseText = await response.text().catch(() => '');
            const suffix = responseText ? `: ${responseText.slice(0, 300)}` : '';
            throw new Error(`Slack response_url returned HTTP ${response.status}${suffix}`);
        }
    }

    async deleteMessage(channelId: string, ts: string): Promise<boolean> {
        try {
            const response = await this.botClient.chat.delete({channel: channelId, ts});
            return response.ok;
        } catch {
            return false;
        }
    }

    private async fetchBotUserId(): Promise<string> {
        const payload = await this.botClient.auth.test();
        const userId = normalizeString(payload.user_id);
        if (!userId) {
            throw new Error('Slack auth.test did not return bot user_id.');
        }
        return userId;
    }
}

function normalizeSlackMessages(messages: ReadonlyArray<unknown>): SlackMessage[] {
    return messages
        .filter(isRecord)
        .filter((message) => shouldIncludeMessage(message))
        .map((message) => ({
            ts: normalizeString(message.ts) ?? 'unknown',
            text: normalizeString(message.text) ?? '',
            userId: normalizeString(message.user),
            botId: normalizeString(message.bot_id),
        }));
}

function shouldIncludeMessage(message: Record<string, unknown>): boolean {
    const subtype = normalizeString(message.subtype);
    if (subtype && subtype !== 'bot_message') return false;
    const text = normalizeString(message.text);
    return Boolean(text);
}

function normalizeString(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}
