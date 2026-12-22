import type {ChannelKind} from '../contracts/chat.types';
import type {
    ConversationTurnKind,
    ConversationTurnStatus,
} from './conversation-turn-queue.contracts';

/**
 * Emitted after the queue row is committed, never before: a listener that reacts to an uncommitted
 * enqueue would claim nothing and the message would then wait for the reconcile pass.
 */
export const CONVERSATION_TURN_ENQUEUED_EVENT = 'conversation.turn.enqueued' as const;

/** Emitted after a batch reaches a terminal state and its lease is released. */
export const CONVERSATION_TURN_SETTLED_EVENT = 'conversation.turn.settled' as const;

export type ConversationTurnEnqueuedEvent = {
    readonly queueId: string;
    readonly conversationKey: string;
    readonly channel: ChannelKind;
    readonly kind: ConversationTurnKind;
};

export type ConversationTurnSettledEvent = {
    readonly batchId: string;
    readonly conversationKey: string;
    readonly channel: ChannelKind;
    readonly kind: ConversationTurnKind;
    readonly entryIds: readonly string[];
    readonly status: Extract<ConversationTurnStatus, 'completed' | 'failed'>;
};
