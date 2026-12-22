import {createHash, randomUUID} from 'node:crypto';
import {Injectable, Logger} from '@nestjs/common';
import {EventEmitter2} from '@nestjs/event-emitter';
import {toErrorMessage} from '../../../../shared/utils/error-format';
import type {ChatContext} from '../contracts/chat.types';
import {resolveConversationTraceId} from '../conversation/channel-scope.util';
import {
    ConversationTurnExecutionSchema,
    ConversationTurnPayloadSchema,
    ConversationTurnResultSchema,
    ConversationTurnUserMessageSchema,
    ConversationTurnWorkflowCompletionSchema,
    CONVERSATION_TURN_MAX_PAYLOAD_BYTES,
    CONVERSATION_TURN_RETENTION_MS,
    toConversationTurnDestination,
    type ConversationTurnEntry,
    type ConversationTurnExecution,
    type ConversationTurnPayload,
    type ConversationTurnPublicHistory,
    type ConversationTurnResult,
    type ConversationTurnUserMessage,
    type ConversationTurnWorkflowCompletion,
} from './conversation-turn-queue.contracts';
import {ConversationTurnQueueMetricsService} from './conversation-turn-queue.metrics';
import {ConversationTurnQueueRepository} from './conversation-turn-queue.repository';
import {
    CONVERSATION_TURN_ENQUEUED_EVENT,
    CONVERSATION_TURN_SETTLED_EVENT,
    type ConversationTurnSettledEvent,
} from './conversation-turn.events';

export class ConversationTurnQueueUnavailableError extends Error {
    readonly code = 'conversation_turn_queue_unavailable' as const;

    constructor(reason: string) {
        super(`Conversation turn queue is unavailable: ${reason}`);
        this.name = 'ConversationTurnQueueUnavailableError';
    }
}

export type ConversationTurnEnqueueResult = Readonly<{
    entry: ConversationTurnEntry;
    created: boolean;
}>;

@Injectable()
export class ConversationTurnQueueService {
    private readonly logger = new Logger(ConversationTurnQueueService.name);

    constructor(
        private readonly entries: ConversationTurnQueueRepository,
        private readonly metrics: ConversationTurnQueueMetricsService,
        private readonly events: EventEmitter2,
    ) {}

    /**
     * Persists an incoming channel message. Ingress does nothing else with it: a message can never
     * join an LLM turn that is already running, so the processor picks it up on the next turn.
     */
    async enqueueUserMessage(input: Readonly<{
        chat: ChatContext;
        message: ConversationTurnUserMessage;
    }>): Promise<ConversationTurnEnqueueResult> {
        const message = ConversationTurnUserMessageSchema.parse(input.message);
        const idempotencyKey = userMessageIdempotencyKey(input.chat, message);
        return this.enqueue({
            chat: input.chat,
            idempotencyKey,
            payload: {kind: 'user_messages', message},
        });
    }

    async enqueueWorkflowCompletion(input: Readonly<{
        chat: ChatContext;
        idempotencyKey: string;
        completion: ConversationTurnWorkflowCompletion;
    }>): Promise<ConversationTurnEnqueueResult> {
        const completion = ConversationTurnWorkflowCompletionSchema.parse(input.completion);
        return this.enqueue({
            chat: input.chat,
            idempotencyKey: input.idempotencyKey,
            payload: {kind: 'workflow_completion', completion},
        });
    }

    async findById(id: string): Promise<ConversationTurnEntry | null> {
        return this.entries.findById(id);
    }

    async recentPublicHistory(beforeId: string, conversationKey: string): Promise<readonly ConversationTurnPublicHistory[]> {
        return this.entries.recentPublicHistory(beforeId, conversationKey);
    }

    async findByIdempotencyKey(idempotencyKey: string): Promise<ConversationTurnEntry | null> {
        return this.entries.findByIdempotencyKey(idempotencyKey);
    }

    /**
     * Waits for an already queued turn to reach a terminal state. Callers that need the turn's
     * outcome (the workflow completion handoff) use this instead of running the agent inline, so a
     * repeated delivery after a restart reads the recorded outcome rather than queueing a duplicate.
     *
     * Driven by the settled event; the state is re-read once after subscribing so a turn that
     * settled between the enqueue and the subscription is not waited on forever.
     */
    async awaitTerminalOutcome(
        id: string,
        options: Readonly<{timeoutMs: number; signal?: AbortSignal}>,
    ): Promise<ConversationTurnEntry | null> {
        const settled = this.waitForSettledEvent(id, options);
        try {
            const current = await this.entries.findById(id);
            if (current === null) return null;
            if (isTerminal(current)) return current;
            if (!(await settled.reached)) return null;
            return await this.entries.findById(id);
        } finally {
            settled.cancel();
        }
    }

    private waitForSettledEvent(
        id: string,
        options: Readonly<{timeoutMs: number; signal?: AbortSignal}>,
    ): Readonly<{reached: Promise<boolean>; cancel: () => void}> {
        let settle: (reached: boolean) => void = () => undefined;
        const reached = new Promise<boolean>((resolve) => {
            settle = resolve;
        });
        const onSettled = (event: ConversationTurnSettledEvent): void => {
            if (event.entryIds.includes(id)) settle(true);
        };
        const onAbort = (): void => {
            settle(false);
        };
        const timer = setTimeout(() => {
            settle(false);
        }, Math.max(0, options.timeoutMs));
        if (typeof timer.unref === 'function') timer.unref();
        this.events.on(CONVERSATION_TURN_SETTLED_EVENT, onSettled);
        options.signal?.addEventListener('abort', onAbort, {once: true});
        return {
            reached,
            cancel: () => {
                clearTimeout(timer);
                this.events.off(CONVERSATION_TURN_SETTLED_EVENT, onSettled);
                options.signal?.removeEventListener('abort', onAbort);
                settle(false);
            },
        };
    }

    readPayload(entry: ConversationTurnEntry): ConversationTurnPayload {
        return ConversationTurnPayloadSchema.parse(JSON.parse(entry.payloadJson));
    }

    readResult(entry: ConversationTurnEntry): ConversationTurnResult | null {
        if (entry.resultJson === null) return null;
        try {
            return ConversationTurnResultSchema.parse(JSON.parse(entry.resultJson));
        } catch (error) {
            this.logger.warn(
                `Conversation turn result is unreadable id=${entry.id}: ${toErrorMessage(error)}`,
            );
            return null;
        }
    }

    /** Reads a recorded execution. `null` means it cannot be replayed and must not be re-run. */
    readExecution(executionJson: string): ConversationTurnExecution | null {
        try {
            return ConversationTurnExecutionSchema.parse(JSON.parse(executionJson));
        } catch (error) {
            this.logger.warn(
                `Conversation turn execution is unreadable: ${toErrorMessage(error)}`,
            );
            return null;
        }
    }

    serializeExecution(execution: ConversationTurnExecution): string {
        return JSON.stringify(ConversationTurnExecutionSchema.parse(execution));
    }

    serializeResult(result: ConversationTurnResult): string {
        return JSON.stringify(ConversationTurnResultSchema.parse(result));
    }

    private async enqueue(input: Readonly<{
        chat: ChatContext;
        idempotencyKey: string;
        payload: ConversationTurnPayload;
    }>): Promise<ConversationTurnEnqueueResult> {
        const destination = toConversationTurnDestination(input.chat);
        const conversationKey = resolveConversationTraceId(input.chat);
        try {
            const plaintext = JSON.stringify(input.payload);
            if (Buffer.byteLength(plaintext, 'utf8') > CONVERSATION_TURN_MAX_PAYLOAD_BYTES) {
                throw new ConversationTurnQueueUnavailableError(
                    `payload exceeds ${CONVERSATION_TURN_MAX_PAYLOAD_BYTES} bytes`,
                );
            }
            const now = Date.now();
            const result = await this.entries.enqueue({
                id: randomUUID(),
                idempotencyKey: input.idempotencyKey,
                conversationKey,
                kind: input.payload.kind,
                destination,
                payloadJson: plaintext,
                expiresAt: new Date(now + CONVERSATION_TURN_RETENTION_MS),
            });
            this.metrics.recordEnqueue({
                status: result.created ? 'queued' : 'duplicate',
                channel: destination.channel,
                kind: input.payload.kind,
            });
            this.logger.log(
                `Conversation turn ${result.created ? 'queued' : 'deduplicated'} `
                + `id=${result.entry.id} conversation=${hashConversationKey(conversationKey)} `
                + `channel=${destination.channel} kind=${input.payload.kind}.`,
            );
            // Emitted only after the row is committed, and only for a row this call created:
            // a duplicate must not wake the processor a second time.
            if (result.created) {
                this.events.emit(CONVERSATION_TURN_ENQUEUED_EVENT, {
                    queueId: result.entry.id,
                    conversationKey,
                    channel: destination.channel,
                    kind: input.payload.kind,
                });
            }
            return result;
        } catch (error) {
            this.metrics.recordEnqueue({
                status: 'failure',
                channel: destination.channel,
                kind: input.payload.kind,
                errorCode: errorCodeOf(error),
            });
            throw error;
        }
    }
}

export function hashConversationKey(conversationKey: string): string {
    return createHash('sha256').update(conversationKey).digest('hex').slice(0, 16);
}

function userMessageIdempotencyKey(
    chat: ChatContext,
    message: ConversationTurnUserMessage,
): string {
    if (message.eventId !== null) {
        return `user_messages:${chat.channel}:event:${encodeURIComponent(message.eventId)}`;
    }
    return [
        'user_messages',
        chat.channel,
        'message',
        encodeURIComponent(chat.tenantId ?? ''),
        encodeURIComponent(chat.channelId),
        encodeURIComponent(chat.threadId ?? ''),
        encodeURIComponent(message.messageId),
    ].join(':');
}

function isTerminal(entry: ConversationTurnEntry): boolean {
    return entry.status === 'completed' || entry.status === 'failed';
}

function errorCodeOf(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'code' in error) {
        const code = String(error.code).trim();
        if (code.length > 0) return code.slice(0, 128);
    }
    if (error instanceof Error && error.name.trim().length > 0) return error.name.slice(0, 128);
    return 'conversation_turn_enqueue_error';
}
