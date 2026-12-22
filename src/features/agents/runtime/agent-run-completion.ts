import {z} from 'zod';
import {
    AnthropicWorkflowLlmParametersSchema,
    OpenAiWorkflowLlmParametersSchema,
    WorkflowLlmProviderAliasSchema,
} from '../llm/contracts/workflow-llm-decision';
import {MemoryEvidenceRegistrySchema} from '../../../shared/contracts/memory-evidence';
import type {ChannelKind} from '../../channels/core/contracts/chat.types';
import {
    MemoryFormationPolicySnapshotSchema,
} from '../../memory/formation/memory-formation-policy';

export const AGENT_RUN_COMPLETED_EVENT = 'agent.run.completed' as const;

export const AgentRunCompletionObservationSchema = z.strictObject({
    observationKey: z.string().trim().min(1).max(2_000),
    channel: z.enum(['slack', 'telegram']),
    scopeId: z.string().trim().min(1).max(2_000),
    messageId: z.string().trim().min(1).max(512),
    eventId: z.string().trim().min(1).max(512).nullable(),
    channelId: z.string().trim().min(1).max(512),
    threadId: z.string().trim().min(1).max(512).nullable(),
    externalUserId: z.string().trim().min(1).max(512),
    userId: z.string().trim().min(1).max(256),
    tenantId: z.string().trim().min(1).max(512).nullable(),
    isDirectMessage: z.boolean(),
});

export type AgentRunCompletionObservation = z.infer<
    typeof AgentRunCompletionObservationSchema
>;

/**
 * It is stored as validated JSON in the completion outbox and then copied into the
 * bounded source material of the formation job.
 */
export const AgentRunCompletionTurnSchema = z.strictObject({
    userText: z.string().max(2_000_000),
    userMessages: z.array(z.string().max(2_000_000)).min(1).max(64).optional(),
    outputText: z.string().max(2_000_000),
}).superRefine((turn, context) => {
    if (
        turn.userMessages !== undefined
        && turn.userMessages.join('\n') !== turn.userText
    ) {
        context.addIssue({
            code: 'custom',
            path: ['userMessages'],
            message: 'Individual user messages do not reconstruct userText.',
        });
    }
});

export type AgentRunCompletionTurn = z.infer<typeof AgentRunCompletionTurnSchema>;

export const AgentRunCompletedEventSchema = z.strictObject({
    runId: z.number().int().positive(),
    /**
     * The parent/root coordinate for grouping related work. For a top-level run
     * it is `runId`; a delegated run keeps its own run id for formation deduplication.
     *
     * It is the nearest ancestor rather than the transitive root: the run row
     * only knows its parent, and Sprout delegates one level.
     */
    rootRunId: z.number().int().positive(),
    agentName: z.string().trim().min(1).max(256),
    mode: z.literal('direct'),
    parentRunId: z.number().int().positive().nullable(),
    workflowRunId: z.string().trim().min(1).max(512).nullable(),
    workflowNodeId: z.string().trim().min(1).max(512).nullable().optional(),
    workflowStepAttemptId: z.number().int().positive().nullable().optional(),
    scopeId: z.string().trim().min(1).max(2_000),
    scopeSource: z.enum([
        'jira',
        'slack',
        'telegram',
        'mcp',
        'manual',
        'workflow',
        'schedule',
    ]),
    /** Whose memory the turn would be formed into. */
    principalUserId: z.string().trim().min(1).max(256),
    continuationId: z.string().trim().min(1).max(512),
    continuationState: z.strictObject({
        stateDigest: z.string().trim().min(1).max(256),
    }),
    /**
     * Whether the completed provider state is forkable by consumers that still
     * use continuation branching. Formation does not: it persists and later
     * reads the explicit role-preserving `turn` above.
     */
    continuationForkable: z.boolean(),
    provider: WorkflowLlmProviderAliasSchema,
    model: z.string().trim().min(1).max(256),
    reasoningEffort: z.string().trim().min(1).max(64).nullable(),
    llmParameters: z.union([
        OpenAiWorkflowLlmParametersSchema,
        AnthropicWorkflowLlmParametersSchema,
    ]).nullable(),
    llmCredentialOwnerUserId: z.string().trim().min(1).max(256),
    llmCredentialSource: z.enum(['personal', 'team']),
    teamId: z.string().trim().min(1).max(256).nullable(),
    /** Immutable source-agent formation authority resolved before provider dispatch. */
    formationPolicy: MemoryFormationPolicySnapshotSchema,
    /**
     * Absent for runs that were not started by a channel message — a workflow
     * step, or a delegated subagent. Those runs retain the exact workflow step
     * or delegated agent-run coordinate for deduplication.
     */
    completionObservation: AgentRunCompletionObservationSchema.nullable(),
    evidenceRegistry: MemoryEvidenceRegistrySchema.optional(),
    turn: AgentRunCompletionTurnSchema,
}).superRefine((event, context) => {
    const parameters = event.provider === 'openai'
        ? OpenAiWorkflowLlmParametersSchema
        : AnthropicWorkflowLlmParametersSchema;
    if (event.llmParameters !== null && !parameters.safeParse(event.llmParameters).success) {
        context.addIssue({
            code: 'custom',
            path: ['llmParameters'],
            message: `Parameters do not match provider "${event.provider}".`,
        });
    }
    const observation = event.completionObservation;
    if (
        observation !== null
        && (
            observation.channel !== event.scopeSource
            || observation.scopeId !== event.scopeId
            || observation.userId !== event.principalUserId
        )
    ) {
        context.addIssue({
            code: 'custom',
            path: ['completionObservation'],
            message: 'Completion observation does not match the run scope and principal.',
        });
    }
});

export type AgentRunCompletedEvent = z.infer<typeof AgentRunCompletedEventSchema>;

export function createAgentRunCompletionObservation(input: {
    channel: ChannelKind;
    scopeId: string;
    messageId: string;
    eventId?: string | null;
    channelId: string;
    threadId: string | null;
    externalUserId: string;
    userId: string;
    tenantId: string | null;
    isDirectMessage: boolean;
}): AgentRunCompletionObservation {
    const eventId = normalizeOptional(input.eventId);
    return {
        observationKey: eventId
            ? `${input.channel}:event:${encodeKeyPart(eventId)}`
            : [
                input.channel,
                'message',
                encodeKeyPart(input.tenantId ?? ''),
                encodeKeyPart(input.channelId),
                encodeKeyPart(input.threadId ?? ''),
                encodeKeyPart(input.messageId),
            ].join(':'),
        channel: input.channel,
        scopeId: input.scopeId,
        messageId: input.messageId,
        eventId,
        channelId: input.channelId,
        threadId: input.threadId,
        externalUserId: input.externalUserId,
        userId: input.userId,
        tenantId: input.tenantId,
        isDirectMessage: input.isDirectMessage,
    };
}

function normalizeOptional(value: string | null | undefined): string | null {
    const normalized = value?.trim();
    return normalized ? normalized : null;
}

function encodeKeyPart(value: string): string {
    return encodeURIComponent(value);
}
