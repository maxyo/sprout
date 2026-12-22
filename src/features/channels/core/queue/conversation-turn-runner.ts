import {Injectable, Logger} from '@nestjs/common';
import type {ChannelKind, ChatContext} from '../contracts/chat.types';
import type {
    ConversationTurnResult,
    ConversationTurnSuccessfulExecution,
    ConversationTurnUserMessage,
    ConversationTurnWorkflowCompletion,
} from './conversation-turn-queue.contracts';

export type ConversationTurnBatchMessage = ConversationTurnUserMessage & {
    /** Queue entry the message was restored from; used for redacted logs only. */
    readonly queueId: string;
};

export type ConversationTurnRequest =
    | Readonly<{
        kind: 'user_messages';
        batchId: string;
        conversationKey: string;
        chat: ChatContext;
        messages: readonly ConversationTurnBatchMessage[];
    }>
    | Readonly<{
        kind: 'workflow_completion';
        batchId: string;
        conversationKey: string;
        chat: ChatContext;
        completion: ConversationTurnWorkflowCompletion;
    }>;

export type ConversationTurnFailureNotice = Readonly<{
    errorCode: string;
    errorMessage: string;
    /**
     * What the user should see. Built where the original error object still exists, because the
     * recorded execution keeps only serializable data and a plain message loses provider details
     * such as a quota reset time.
     */
    userMessage: string | null;
}>;

/**
 * Runs one assistant turn for a channel, in two stages the queue can settle between.
 *
 * `executeTurn` does the irreversible part — the agent run — and returns what should be said.
 * `deliverTurn` publishes it. The split exists so a crash between the two replays only the
 * delivery: re-running the agent would spend tokens again and could repeat tool side effects.
 */
export interface ConversationTurnRunner {
    readonly channel: ChannelKind;

    executeTurn(
        request: ConversationTurnRequest,
        signal: AbortSignal,
    ): Promise<ConversationTurnSuccessfulExecution>;

    deliverTurn(
        request: ConversationTurnRequest,
        execution: ConversationTurnSuccessfulExecution,
    ): Promise<ConversationTurnResult>;

    /**
     * Whether the recorded reply is already visible in the channel.
     *
     * Consulted after a delivery was interrupted, so the queue can finish it exactly once instead
     * of choosing between a duplicate reply and a silently dropped one. Matching on text alone is
     * not enough — an older identical answer would pass — so an implementation must also pin the
     * message to this bot and to the window that opened at `since` (or at the batch itself).
     * `null` means the channel cannot answer that question, and the queue does not post again.
     */
    hasDelivered(
        request: ConversationTurnRequest,
        execution: ConversationTurnSuccessfulExecution,
        since: Date | null,
    ): Promise<boolean | null>;

    /** Turns a thrown error into the serializable notice the queue records and later publishes. */
    describeFailure(request: ConversationTurnRequest, error: unknown): ConversationTurnFailureNotice;

    /**
     * Publishes exactly one user-visible message for a turn that failed. Never retried.
     *
     * Returns a result when the published message is itself an acceptable delivery (the workflow
     * completion fallback summary); `null` settles the turn as failed.
     */
    publishFailure(
        request: ConversationTurnRequest,
        failure: ConversationTurnFailureNotice,
    ): Promise<ConversationTurnResult | null>;
}

@Injectable()
export class ConversationTurnRunnerRegistry {
    private readonly logger = new Logger(ConversationTurnRunnerRegistry.name);
    private readonly runners = new Map<ChannelKind, ConversationTurnRunner>();

    register(runner: ConversationTurnRunner): void {
        if (this.runners.has(runner.channel)) {
            this.logger.warn(`Conversation turn runner for "${runner.channel}" is being replaced.`);
        }
        this.runners.set(runner.channel, runner);
    }

    tryGet(channel: ChannelKind): ConversationTurnRunner | null {
        return this.runners.get(channel) ?? null;
    }

    /** Channels the processor may claim work for. An unregistered channel stays queued. */
    channels(): readonly ChannelKind[] {
        return [...this.runners.keys()];
    }
}
