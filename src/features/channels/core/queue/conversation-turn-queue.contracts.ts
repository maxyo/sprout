import {z} from 'zod';
import type {ChannelKind, ChatContext} from '../contracts/chat.types';

export const CONVERSATION_TURN_KINDS = ['user_messages', 'workflow_completion'] as const;
export type ConversationTurnKind = typeof CONVERSATION_TURN_KINDS[number];

export const CONVERSATION_TURN_STATUSES = [
    'pending',
    'processing',
    'completed',
    'failed',
] as const;
export type ConversationTurnStatus = typeof CONVERSATION_TURN_STATUSES[number];

/**
 * Progress of a claimed turn through its irreversible steps.
 *
 * Neither an agent run nor a chat message can be undone or made transactional, so the stage is
 * committed before each of them. A claim that finds a stage already past its step knows the step
 * may have happened and must not repeat it.
 */
export const CONVERSATION_TURN_STAGES = [
    'queued',
    'executing',
    'executed',
    'delivering',
] as const;
export type ConversationTurnStage = typeof CONVERSATION_TURN_STAGES[number];

/**
 * A claimed turn owns its conversation key for this long. The processor renews well before it
 * elapses, so an expired lease means the owning process died mid-turn and another worker may
 * recover it. Recovery is not a retry of a recorded agent failure — that is settled terminally.
 */
export const CONVERSATION_TURN_LEASE_MS = 120_000;
export const CONVERSATION_TURN_RENEW_MS = 30_000;
/**
 * Safety net only. Turns start from the enqueue event; this pass exists for the windows an event
 * cannot cover: a process that died between commit and emit, a lease left behind by a crash, and
 * rows written by another instance.
 */
export const CONVERSATION_TURN_RECONCILE_INTERVAL_MS = 15_000;
export const CONVERSATION_TURN_CLEANUP_INTERVAL_MS = 60_000;
export const CONVERSATION_TURN_CLEANUP_BATCH_SIZE = 500;
/** Concurrent conversation keys a single poll may claim. One turn per key regardless. */
export const CONVERSATION_TURN_CLAIM_BATCH_SIZE = 8;
/** Adjacent same-author user messages folded into one turn. */
export const CONVERSATION_TURN_MAX_BATCH_SIZE = 20;
/** Lease recoveries before the entry is settled as failed instead of being claimed again. */
export const CONVERSATION_TURN_MAX_ATTEMPTS = 5;
/** Hard TTL of an unanswered turn: past it the message is dropped rather than answered late. */
export const CONVERSATION_TURN_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
/** How long a settled turn is kept for idempotent re-delivery lookups before it is deleted. */
export const CONVERSATION_TURN_TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const CONVERSATION_TURN_MAX_PAYLOAD_BYTES = 512 * 1024;
export const CONVERSATION_TURN_MAX_ERROR_LENGTH = 2_000;

export const CONVERSATION_TURN_FAILURE_TEXT = 'Не удалось обработать запрос. Попробуйте ещё раз.';

const NonEmptyString = z.string().min(1);

export const ConversationTurnDestinationSchema = z.object({
    channel: z.enum(['slack', 'telegram']),
    channelId: NonEmptyString,
    threadId: NonEmptyString.nullable(),
    externalUserId: NonEmptyString,
    userId: NonEmptyString,
    tenantId: NonEmptyString.nullable(),
    isDirectMessage: z.boolean(),
});

export type ConversationTurnDestination = z.infer<typeof ConversationTurnDestinationSchema>;

export const ConversationTurnAttachmentSchema = z.object({
    id: z.string().optional(),
    name: z.string().optional(),
    contentType: z.string().optional(),
    url: z.string().optional(),
    text: z.string().optional(),
});

export const ConversationTurnUserMessageSchema = z.object({
    messageId: NonEmptyString,
    eventId: NonEmptyString.nullable(),
    text: z.string(),
    createdAt: NonEmptyString.nullable(),
    attachments: z.array(ConversationTurnAttachmentSchema).default([]),
    /**
     * Opaque per-channel context the turn cannot rebuild from the destination alone (Slack's
     * enterprise id, for example). Restored verbatim; never interpreted by the queue.
     */
    channelContext: z.record(z.string(), z.string()).optional(),
});

export type ConversationTurnUserMessage = z.infer<typeof ConversationTurnUserMessageSchema>;

export const ConversationTurnWorkflowCompletionSchema = z.object({
    workflowRunId: NonEmptyString,
    workflowName: NonEmptyString,
    status: NonEmptyString,
    eventType: NonEmptyString,
    occurredAt: NonEmptyString,
    brief: NonEmptyString,
    fallbackText: NonEmptyString,
    /**
     * Automatic `run_workflow.notifyOnCompletion` handoffs have no acceptable fallback: the
     * caller deletes its run row and retries instead of posting a machine-rendered summary.
     */
    fallbackAllowed: z.boolean(),
});

export type ConversationTurnWorkflowCompletion =
    z.infer<typeof ConversationTurnWorkflowCompletionSchema>;

export const ConversationTurnPayloadSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('user_messages'),
        message: ConversationTurnUserMessageSchema,
    }),
    z.object({
        kind: z.literal('workflow_completion'),
        completion: ConversationTurnWorkflowCompletionSchema,
    }),
]);

export type ConversationTurnPayload = z.infer<typeof ConversationTurnPayloadSchema>;

export const CONVERSATION_TURN_DELIVERIES = ['assistant', 'assistant_fallback', 'none'] as const;
export type ConversationTurnDelivery = typeof CONVERSATION_TURN_DELIVERIES[number];

export const ConversationTurnResultSchema = z.object({
    delivery: z.enum(CONVERSATION_TURN_DELIVERIES),
    outputText: z.string().nullable(),
    postedMessageId: z.string().nullable(),
    agentRunId: z.number().int().positive().nullable(),
    agentSessionId: z.string().nullable(),
    handoffError: z.string().nullable(),
});

export type ConversationTurnResult = z.infer<typeof ConversationTurnResultSchema>;

export const ConversationTurnPublicHistorySchema = z.object({
    externalUserId: NonEmptyString,
    messageId: NonEmptyString,
    text: z.string(),
    postedMessageId: z.string().nullable(),
    outputText: z.string().nullable(),
});

export type ConversationTurnPublicHistory = z.infer<typeof ConversationTurnPublicHistorySchema>;

export const ConversationTurnSuggestedPromptSchema = z.object({
    title: z.string().min(1),
    message: z.string().min(1),
});

/**
 * What the agent produced, persisted before anything is published.
 *
 * Delivery is retryable, an agent run is not: it spends tokens and may have already performed side
 * effects through tools. Recording the execution first means a process that dies mid-delivery
 * resumes at delivery, never at `agent.run`.
 */
export const ConversationTurnExecutionSchema = z.discriminatedUnion('ok', [
    z.object({
        ok: z.literal(true),
        delivery: z.enum(CONVERSATION_TURN_DELIVERIES),
        replyText: z.string().nullable(),
        agentRunId: z.number().int().positive().nullable(),
        agentSessionId: z.string().nullable(),
        threadTitle: z.string().nullable(),
        suggestedPrompts: z.array(ConversationTurnSuggestedPromptSchema).default([]),
    }),
    z.object({
        ok: z.literal(false),
        errorCode: NonEmptyString,
        errorMessage: z.string(),
        userMessage: z.string().nullable(),
    }),
]);

export type ConversationTurnExecution = z.infer<typeof ConversationTurnExecutionSchema>;
export type ConversationTurnSuccessfulExecution =
    Extract<ConversationTurnExecution, {ok: true}>;

export type ConversationTurnEnqueueInput = {
    readonly id: string;
    readonly idempotencyKey: string;
    readonly conversationKey: string;
    readonly kind: ConversationTurnKind;
    readonly destination: ConversationTurnDestination;
    readonly payloadJson: string;
    readonly expiresAt: Date;
};

export type ConversationTurnEntry = {
    readonly sequence: number;
    readonly id: string;
    readonly idempotencyKey: string;
    readonly conversationKey: string;
    readonly kind: ConversationTurnKind;
    readonly destination: ConversationTurnDestination;
    readonly payloadJson: string;
    readonly status: ConversationTurnStatus;
    readonly stage: ConversationTurnStage;
    readonly attempts: number;
    readonly batchId: string | null;
    readonly agentRunId: number | null;
    readonly executionJson: string | null;
    readonly executedAt: Date | null;
    readonly resultJson: string | null;
    readonly errorCode: string | null;
    readonly errorMessage: string | null;
    readonly startedAt: Date | null;
    readonly finishedAt: Date | null;
    readonly expiresAt: Date;
    readonly createdAt: Date;
};

export type ConversationTurnBatchLease = {
    readonly batchId: string;
    readonly conversationKey: string;
    readonly entryIds: readonly string[];
    readonly leaseOwnerId: string;
    readonly leaseToken: string;
    readonly leaseExpiresAt: Date;
    /** Claim count of the head entry, including this claim. Only lease recovery raises it. */
    readonly attempt: number;
};

export type ClaimedConversationTurnBatch = {
    readonly lease: ConversationTurnBatchLease;
    readonly kind: ConversationTurnKind;
    readonly channel: ChannelKind;
    readonly destination: ConversationTurnDestination;
    readonly entries: readonly ConversationTurnEntry[];
    /** True when the head entry was recovered from an expired lease rather than claimed fresh. */
    readonly recovered: boolean;
    /** Set when a previous attempt already ran the agent; this claim may only deliver. */
    readonly executionJson: string | null;
    /** How far the interrupted attempt got, when this claim recovered one. */
    readonly stage: ConversationTurnStage;
};

export function toChatContext(destination: ConversationTurnDestination): ChatContext {
    return {
        channel: destination.channel,
        channelId: destination.channelId,
        threadId: destination.threadId,
        externalUserId: destination.externalUserId,
        userId: destination.userId,
        tenantId: destination.tenantId,
        isDirectMessage: destination.isDirectMessage,
    };
}

export function toConversationTurnDestination(chat: ChatContext): ConversationTurnDestination {
    return ConversationTurnDestinationSchema.parse({
        channel: chat.channel,
        channelId: chat.channelId,
        threadId: chat.threadId,
        externalUserId: chat.externalUserId,
        userId: chat.userId,
        tenantId: chat.tenantId,
        isDirectMessage: chat.isDirectMessage,
    });
}

export function boundConversationTurnError(message: string): string {
    return message.length > CONVERSATION_TURN_MAX_ERROR_LENGTH
        ? message.slice(0, CONVERSATION_TURN_MAX_ERROR_LENGTH)
        : message;
}
