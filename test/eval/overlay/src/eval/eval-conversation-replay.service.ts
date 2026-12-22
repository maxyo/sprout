import {Injectable} from '@nestjs/common';
import {EventEmitter2} from '@nestjs/event-emitter';
import {z} from 'zod';
import {AgentConfigService} from '../features/agent-configs/agent-config.service';
import {resolveLlmCandidates} from '../features/agent-configs/llm-profiles';
import type {ConversationAgentInput, ConversationMessage} from '../features/agents/contracts/agent.types';
import {buildRuntimeContinuationAccess} from '../features/agents/llm/continuations/continuation-access';
import {RunLifecycleService} from '../features/agents/llm/run-lifecycle.service';
import {LlmContinuationStore} from '../features/agents/llm/sessions/llm-continuation.store';
import type {
    AnthropicContinuationState,
    LlmContinuationAccess,
    LlmContinuationState,
    OpenAiContinuationState,
} from '../features/agents/llm/sessions/llm-continuation.types';
import {
    AGENT_RUN_COMPLETED_EVENT,
    createAgentRunCompletionObservation,
    type AgentChatContext,
    type AgentRunCompletedEvent,
} from '../features/agents/runtime/agent-run-lifecycle';
import {AgentService} from '../features/agents/runtime/agent.service';
import {PromptsBuilderService} from '../features/agents/prompts/prompts-builder.service';
import {CredentialManagerService} from '../features/identity/auth/credential-manager.service';
import {toLlmProvider} from '../features/identity/auth/auth-provider.utils';
import type {MemoryPreparationTrace} from '../features/agents/prompts/memory-context-block';
import {
    ContinuationIdSchema,
    type ContinuationOutcome,
} from '../features/agents/llm/continuations/continuation.contracts';
import {
    EvalCredentialReferenceFields,
    type EvalCredentialKind,
    type EvalRuntimeMode,
    validateEvalCredentialReferenceCompatibility,
} from './eval-request-contracts';
import {EvalPrincipalSchema} from './eval-runner.service';
import {EvalLlmCredentialService} from './eval-llm-credential.service';
import {buildEvalScopeId} from './eval-scope-id';
import {buildConversationEvidenceRegistry, appendAgentRunEvidence} from '../features/agents/runtime/agent-run-evidence';
import {
    snapshotMemoryFormationPolicy,
    type MemoryFormationPolicySnapshot,
} from '../features/memory/formation/memory-formation-policy';
import {
    EvalConversationAuthorProvisioningService,
    EvalConversationAuthorRegistry,
    type EvalConversationAuthor,
} from './eval-conversation-author.service';
import {EvalContinuationRegistry} from './eval-continuation-registry';
import {buildEvalContinuationRequest} from './eval-continuation-policy';

const ReplayMessageShape = {
    messageId: z.string().trim().min(1).max(512),
    content: z.string().min(1).max(1_000_000),
    observedAt: z.iso.datetime({offset: true}),
    sessionNumber: z.number().int().positive(),
    messageNumber: z.number().int().positive(),
} as const;

const ReplayMessageSchema = z.discriminatedUnion('role', [
    z.object({
        ...ReplayMessageShape,
        role: z.literal('user'),
        authorUserId: z.string().trim().min(1).max(256).regex(/^eval:/u).optional(),
    }).strict(),
    z.object({
        ...ReplayMessageShape,
        role: z.literal('assistant'),
    }).strict(),
]);

const ReplayChannelSchema = z.object({
    kind: z.enum(['dm', 'channel', 'thread']),
    provider: z.enum(['slack', 'telegram', 'jira', 'webhook']),
    channelId: z.string().trim().min(1).max(512),
    threadId: z.string().trim().min(1).max(512).optional(),
}).strict().refine(
    (channel) => channel.kind === 'thread'
        ? channel.threadId !== undefined
        : channel.threadId === undefined,
    {path: ['threadId'], message: 'threadId is required only for thread replay'},
);
type ReplayChannelProvider = z.infer<typeof ReplayChannelSchema>['provider'];

const ReplayCompletionSchema = z.discriminatedUnion('mode', [
    z.object({mode: z.literal('importedAssistant')}).strict(),
    z.object({mode: z.literal('generateAssistant')}).strict(),
]);

type ReplayMessageContext = Readonly<{
    agentName: string;
    sourceType: string;
    sourceSessionId: string;
    principalUserId: string;
    channel: z.infer<typeof ReplayChannelSchema> | undefined;
}>;

export const EvalConversationReplayRequestSchema = z.object({
    agentName: z.string().trim().min(1).max(256),
    sourceType: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/u)
        .default('eval-replay'),
    ...EvalCredentialReferenceFields,
    principal: EvalPrincipalSchema,
    sessionKey: z.string().regex(/^s[0-9]{1,3}$/u),
    sourceSessionId: z.string().trim().min(1).max(512),
    turnId: z.string().trim().min(1).max(512),
    completion: ReplayCompletionSchema,
    channel: ReplayChannelSchema.optional(),
    sourceContinuationId: ContinuationIdSchema.nullable().optional(),
    priorMessages: z.array(ReplayMessageSchema).max(64).optional(),
    messages: z.array(ReplayMessageSchema).min(1).max(32),
}).strict().superRefine((value, context) => {
    validateEvalCredentialReferenceCompatibility(value, context);
    const assistants = value.messages.filter((message) => message.role === 'assistant');
    if (value.completion.mode === 'importedAssistant' && assistants.length !== 1) {
        context.addIssue({
            code: 'custom',
            path: ['messages'],
            message: 'a replayed completed turn must contain exactly one assistant message',
        });
    }
    if (
        value.completion.mode === 'importedAssistant'
        && assistants.length === 1
        && value.messages.at(-1)?.role !== 'assistant'
    ) {
        context.addIssue({
            code: 'custom',
            path: ['messages'],
            message: 'the assistant message must terminate the replayed turn',
        });
    }
    if (value.completion.mode === 'generateAssistant' && assistants.length !== 0) {
        context.addIssue({
            code: 'custom',
            path: ['messages'],
            message: 'a generated replay turn may contain user messages only',
        });
    }
    if (
        value.completion.mode === 'generateAssistant'
        && !value.messages.some((message) => message.role === 'user')
    ) {
        context.addIssue({
            code: 'custom',
            path: ['messages'],
            message: 'a generated replay turn requires at least one user message',
        });
    }
    const lastUserMessage = [...value.messages].reverse().find((message) => message.role === 'user');
    if (
        lastUserMessage?.authorUserId !== undefined
        && lastUserMessage.authorUserId !== value.principal.userId
    ) {
        context.addIssue({
            code: 'custom',
            path: ['principal', 'userId'],
            message: 'the replay principal must be the current turn\'s last user author',
        });
    }
    if ((value.priorMessages?.length ?? 0) > 0 && value.channel === undefined) {
        context.addIssue({
            code: 'custom',
            path: ['priorMessages'],
            message: 'prior shared history is accepted only for channel replay',
        });
    }
    if ((value.priorMessages?.length ?? 0) > 0 && value.sourceContinuationId != null) {
        context.addIssue({
            code: 'custom',
            path: ['priorMessages'],
            message: 'prior shared history belongs only on a fresh principal continuation',
        });
    }
    validateMessageCoordinates(value.priorMessages ?? [], value.messages, context);
});

export type EvalConversationReplayRequest = z.infer<
    typeof EvalConversationReplayRequestSchema
>;

export type EvalConversationReplayResponse = {
    turnId: string;
    runId: number;
    continuationId: string;
    requestedRuntimeMode: EvalRuntimeMode;
    actualRuntimeMode: 'direct';
    memoryPreparation: MemoryPreparationTrace;
    result: string;
    tokenUsage: {
        inputTokens: number | null;
        cachedInputTokens: number | null;
        outputTokens: number | null;
    } | null;
    completion: z.infer<typeof ReplayCompletionSchema>;
};

@Injectable()
export class EvalConversationReplayService {
    constructor(
        private readonly agents: AgentConfigService,
        private readonly agentRuntime: AgentService,
        private readonly continuations: LlmContinuationStore,
        private readonly credentials: CredentialManagerService,
        private readonly evalCredentials: EvalLlmCredentialService,
        private readonly events: EventEmitter2,
        private readonly prompts: PromptsBuilderService,
        private readonly runs: RunLifecycleService,
        private readonly authors: EvalConversationAuthorRegistry,
        private readonly authorProvisioning: EvalConversationAuthorProvisioningService,
        private readonly continuationRegistry: EvalContinuationRegistry,
    ) {}

    async replay(
        request: EvalConversationReplayRequest,
        signal?: AbortSignal,
    ): Promise<EvalConversationReplayResponse> {
        if (request.runtimeMode !== 'configured') {
            throw new Error('Conversation replay requires configured API runtime.');
        }
        const spec = this.agents.byName(request.agentName);
        if (spec === undefined) {
            throw new Error(`Agent "${request.agentName}" is unavailable for eval replay.`);
        }
        const candidate = resolveLlmCandidates(spec.llm)
            ?.find((item) => item.provider === request.provider);
        if (candidate === null || candidate === undefined) {
            throw new Error(
                `Agent "${request.agentName}" does not allow the ${request.provider} eval provider.`,
            );
        }
        const binding = await this.evalCredentials.preparePrincipal(
            credentialReference(request),
            request.principal.userId,
            request.principal.teamId,
        );
        await this.authorProvisioning.applyRegisteredProfile(request.principal.userId);
        const provider = toLlmProvider(request.provider);
        const credential = await this.credentials.getCredentialForUser(
            provider,
            request.principal.userId,
        );
        if (
            credential === null
            || credential.ownerUserId !== binding.ownerUserId
            || credential.source !== binding.source
        ) {
            throw new Error('Eval replay credential binding is unavailable.');
        }
        const scopeId = buildEvalScopeId({
            agentName: request.agentName,
            evalUserId: request.principal.userId,
            sessionKey: request.sessionKey,
        });
        const access = buildRuntimeContinuationAccess({
            provider: request.provider,
            model: candidate.model,
            mode: 'direct',
            continuationBinding: {usage: 'interactive', bindingDigest: null},
            principalUserId: request.principal.userId,
            credentialOwnerUserId: credential.ownerUserId,
            teamId: request.principal.teamId ?? null,
            credentialSource: credential.source,
        });
        const sourceContinuationId = request.sourceContinuationId ?? null;
        const continuationBinding = {
            principalUserId: request.principal.userId,
            teamId: request.principal.teamId ?? null,
            agentName: request.agentName,
            sessionKey: request.sessionKey,
        } as const;
        if (sourceContinuationId !== null) {
            this.continuationRegistry.require(sourceContinuationId, continuationBinding);
        }
        const messageContext = {
            agentName: request.agentName,
            sourceType: request.sourceType,
            sourceSessionId: request.sourceSessionId,
            principalUserId: request.principal.userId,
            channel: request.channel,
        };
        const replayMessages = request.messages.map((message) => this.toConversationMessage(
            message,
            messageContext,
        ));
        const priorMessages = (request.priorMessages ?? []).map((message) => (
            this.toConversationMessage(message, messageContext)
        ));
        const userMessages = request.messages.filter((message) => message.role === 'user');
        const assistantMessage = request.messages.find((message) => message.role === 'assistant');
        const currentUserMessages = replayMessages.filter((message) => message.role === 'user');
        const conversationMessages = [
            ...priorMessages,
            ...currentUserMessages,
        ];
        const evidenceRegistry = buildConversationEvidenceRegistry(replayMessages);
        const scopeSource = replayScopeSource(request.channel?.provider);
        const input: ConversationAgentInput = {
            scopeId,
            scopeSource,
            messages: conversationMessages,
            ...(currentUserMessages.length === 0 ? {} : {
                currentMessage: currentUserMessages.at(-1),
                currentMessages: currentUserMessages,
            }),
            metadata: {
                channel: request.channel?.provider ?? 'eval-replay',
                channelKind: request.channel?.kind ?? null,
                channelId: request.channel?.channelId ?? null,
                threadId: request.channel?.threadId ?? null,
                sourceSessionId: request.sourceSessionId,
                turnId: request.turnId,
                ...replayPrincipalMetadata(
                    this.authors.find(request.principal.userId),
                    request.principal.userId,
                ),
            },
        };
        const prepared = await this.prompts.prepareMemoryContext(
            request.agentName,
            input,
            {
                principal: request.principal,
                scopeId,
                scopeSource,
                signal,
            },
        );
        const userPrompt = conversationMessages.length === 0
            ? null
            : await this.buildUserPrompt({
                input,
                agentName: request.agentName,
                continuation: sourceContinuationId !== null,
                preparedText: prepared.text,
                scopeId,
                scopeSource,
                signal,
            });
        if (request.completion.mode === 'generateAssistant') {
            if (userPrompt === null) {
                throw new Error('Generated conversation replay requires a user prompt.');
            }
            const lastUserMessage = [...replayMessages]
                .reverse()
                .find((message) => message.role === 'user');
            if (lastUserMessage === undefined) {
                throw new Error('Generated conversation replay requires a current user message.');
            }
            const generated = await this.agentRuntime.run({
                agentName: request.agentName,
                agentConfig: spec,
                assistantSystemPrompt: this.prompts.buildConversationSystemPrompt(input),
                prompt: userPrompt,
                currentUserText: lastUserMessage.content,
                currentUserMessages: userMessages.map((message) => message.content),
                memoryEvidenceRegistry: evidenceRegistry,
                scopeId,
                scopeSource,
                continuation: buildEvalContinuationRequest(
                    request.agentName,
                    sourceContinuationId,
                ),
                parentRunId: null,
                userId: request.principal.userId,
                teamId: request.principal.teamId ?? null,
                llmCandidates: [candidate],
                mode: 'direct',
                chat: generatedReplayChat(request, lastUserMessage),
                completionObservation: generatedReplayCompletionObservation(
                    request,
                    scopeId,
                    lastUserMessage,
                ),
                signal,
            });
            if (generated.status !== 'completed' || generated.runId === null) {
                throw new Error(
                    `Generated conversation replay did not complete: ${generated.status}`,
                );
            }
            if (generated.result === undefined || generated.result.trim().length === 0) {
                throw new Error('Generated conversation replay completed without an assistant response.');
            }
            const continuationId = requireGeneratedContinuationId(
                generated.continuation,
                sourceContinuationId,
            );
            this.continuationRegistry.register({
                continuationId,
                ...continuationBinding,
            });
            return {
                turnId: request.turnId,
                runId: generated.runId,
                continuationId,
                requestedRuntimeMode: request.runtimeMode,
                actualRuntimeMode: 'direct',
                memoryPreparation: prepared.trace,
                result: generated.result,
                tokenUsage: generated.tokenUsage == null
                    ? null
                    : {
                        inputTokens: generated.tokenUsage.inputTokens,
                        cachedInputTokens: generated.tokenUsage.cachedInputTokens,
                        outputTokens: generated.tokenUsage.outputTokens,
                    },
                completion: request.completion,
            };
        }
        if (assistantMessage === undefined) {
            throw new Error('Imported conversation replay requires an assistant response.');
        }
        const sourceState = await this.loadSourceState({
            sourceContinuationId,
            access,
            agentName: request.agentName,
            scopeId,
        });
        const state = appendReplayTurn(sourceState, userPrompt, assistantMessage.content);
        const snapshot = await this.continuations.create({
            parentId: sourceContinuationId,
            usage: 'interactive',
            access,
            agentName: request.agentName,
            scopeId,
            state,
        });
        this.continuationRegistry.register({
            continuationId: snapshot.id,
            ...continuationBinding,
        });
        const formationPolicy = snapshotMemoryFormationPolicy(spec.memory);
        const runId = await this.runs.startRun(
            {
                agent: request.agentName,
                mode: 'direct',
                memoryFormationPolicy: formationPolicy,
                scopeId,
                scopeSource,
                provider: request.provider,
                model: candidate.model,
                reasoningEffort: candidate.reasoningEffort,
                llmCredentialOwnerUserId: credential.ownerUserId,
                llmCredentialSource: credential.source,
            },
            sourceContinuationId,
            null,
            userPrompt,
        );
        if (runId === null) throw new Error('Eval replay could not persist its agent run.');
        const event = completionEvent({
            request,
            runId,
            scopeId,
            continuationId: snapshot.id,
            continuationStateDigest: snapshot.stateDigest,
            model: candidate.model,
            reasoningEffort: candidate.reasoningEffort ?? null,
            credentialOwnerUserId: credential.ownerUserId,
            credentialSource: credential.source,
            userMessages: userMessages.map((message) => message.content),
            outputText: assistantMessage.content,
            evidenceRegistry,
            formationPolicy,
            lastUserIdentity: [...replayMessages]
                .reverse()
                .find((message) => message.role === 'user')?.authorIdentity ?? null,
        });
        const completed = await this.runs.finishRun(
            runId,
            'completed',
            snapshot.id,
            null,
            assistantMessage.content,
            undefined,
            event,
            {mode: 'direct', memoryFormationPolicy: formationPolicy},
        );
        if (!completed) throw new Error(`Eval replay could not complete run ${runId}.`);
        await this.events.emitAsync(AGENT_RUN_COMPLETED_EVENT, event);
        return {
            turnId: request.turnId,
            runId,
            continuationId: snapshot.id,
            requestedRuntimeMode: request.runtimeMode,
            actualRuntimeMode: 'direct',
            memoryPreparation: prepared.trace,
            result: assistantMessage.content,
            tokenUsage: null,
            completion: request.completion,
        };
    }

    private toConversationMessage(
        message: z.infer<typeof ReplayMessageSchema>,
        context: ReplayMessageContext,
    ): ConversationMessage {
        const authorUserId = message.role === 'user'
            ? message.authorUserId ?? context.principalUserId
            : null;
        const author = authorUserId === null ? null : this.authors.find(authorUserId);
        return buildReplayConversationMessage(message, context, author, this.authors);
    }

    private async loadSourceState(input: {
        sourceContinuationId: string | null;
        access: LlmContinuationAccess;
        agentName: string;
        scopeId: string;
    }): Promise<LlmContinuationState | null> {
        if (input.sourceContinuationId === null) return null;
        const stateKind = input.access.provider === 'codex'
            ? 'openai_responses_input' as const
            : 'anthropic_messages' as const;
        const source = await this.continuations.load({
            id: input.sourceContinuationId,
            usage: 'interactive',
            access: input.access,
            stateKind,
            agentName: input.agentName,
            scopeId: input.scopeId,
        });
        if (source === null) {
            throw new Error(`Eval replay continuation ${input.sourceContinuationId} is unavailable.`);
        }
        return source.state;
    }

    private async buildUserPrompt(input: {
        input: ConversationAgentInput;
        agentName: string;
        continuation: boolean;
        preparedText: string | null;
        scopeId: string;
        scopeSource: AgentRunCompletedEvent['scopeSource'];
        signal?: AbortSignal;
    }): Promise<string> {
        const body = await this.prompts.buildConversationPrompt(
            input.input,
            input.agentName,
            {
                continuation: input.continuation,
                scopeId: input.scopeId,
                scopeSource: input.scopeSource,
                signal: input.signal,
                includeConversationInstructions: false,
            },
        );
        return input.preparedText === null ? body : `${input.preparedText}\n\n${body}`;
    }
}

function credentialReference(request: {
    provider: 'codex' | 'claude';
    runtimeMode: EvalRuntimeMode;
    credentialKind: EvalCredentialKind;
}) {
    return {
        provider: request.provider,
        runtimeMode: request.runtimeMode,
        credentialKind: request.credentialKind,
    };
}

export function buildReplayConversationMessage(
    message: z.infer<typeof ReplayMessageSchema>,
    context: ReplayMessageContext,
    author: EvalConversationAuthor | null,
    registry: Pick<EvalConversationAuthorRegistry, 'requireExternalId'>,
): ConversationMessage {
    const canonicalUserId = message.role === 'user'
        ? message.authorUserId ?? context.principalUserId
        : null;
    const externalUserId = canonicalUserId === null
        ? null
        : context.channel === undefined
            ? canonicalUserId
            : registry.requireExternalId(canonicalUserId, context.channel.provider);
    const channelSource = context.channel === undefined
        ? {}
        : {
            channelId: context.channel.channelId,
            ...(context.channel.threadId === undefined
                ? {}
                : {threadId: context.channel.threadId}),
        };
    return {
        role: message.role,
        author: canonicalUserId === null
            ? `${context.agentName}:dataset-assistant`
            : externalUserId ?? canonicalUserId,
        content: message.content,
        createdAt: message.observedAt,
        authorIdentity: canonicalUserId === null
            ? {
                platform: 'sprout',
                externalId: `${context.agentName}:dataset-assistant`,
                displayName: 'Dataset assistant',
            }
            : {
                platform: context.channel?.provider ?? 'sprout',
                externalId: externalUserId ?? canonicalUserId,
                canonicalUserId,
                ...(author?.displayName === null || author?.displayName === undefined
                    ? {}
                    : {displayName: author.displayName}),
                ...(author?.timezone === null || author?.timezone === undefined
                    ? {}
                    : {timezone: author.timezone}),
            },
        source: {
            sourceType: context.channel?.provider ?? context.sourceType,
            sessionId: context.sourceSessionId,
            messageId: message.messageId,
            sessionNumber: message.sessionNumber,
            messageNumber: message.messageNumber,
            observedAt: message.observedAt,
            ...channelSource,
        },
    };
}

function replayPrincipalMetadata(
    author: EvalConversationAuthor | null,
    userId: string,
): Readonly<Record<string, unknown>> {
    if (author === null) return {};
    return {
        activePrincipal: {
            userId,
            displayName: author.displayName,
            timezone: author.timezone,
            admin: author.admin,
        },
    };
}

function generatedReplayChat(
    request: EvalConversationReplayRequest,
    lastUserMessage: ConversationMessage,
): AgentChatContext {
    const externalUserId = lastUserMessage.authorIdentity?.externalId
        ?? request.principal.userId;
    const channel = request.channel;
    return {
        userId: request.principal.userId,
        teamId: request.principal.teamId ?? null,
        externalUserId,
        isDirectMessage: channel?.kind === 'dm',
        ...(channel?.provider === 'slack' || channel?.provider === 'telegram'
            ? {
                channel: channel.provider,
                channelId: channel.channelId,
                threadTs: channel.threadId ?? null,
            }
            : {}),
    };
}

function generatedReplayCompletionObservation(
    request: EvalConversationReplayRequest,
    scopeId: string,
    lastUserMessage: ConversationMessage,
): ReturnType<typeof createAgentRunCompletionObservation> | undefined {
    const channel = request.channel;
    if (channel?.provider !== 'slack' && channel?.provider !== 'telegram') return undefined;
    const source = lastUserMessage.source;
    if (source === undefined) {
        throw new Error('Generated replay user message has no source address.');
    }
    return createAgentRunCompletionObservation({
        channel: channel.provider,
        scopeId,
        messageId: source.messageId,
        channelId: channel.channelId,
        threadId: channel.threadId ?? null,
        externalUserId: lastUserMessage.authorIdentity?.externalId
            ?? request.principal.userId,
        userId: request.principal.userId,
        tenantId: request.principal.teamId ?? null,
        isDirectMessage: channel.kind === 'dm',
    });
}

function requireGeneratedContinuationId(
    outcome: ContinuationOutcome,
    sourceContinuationId: string | null,
): string {
    if (sourceContinuationId === null) {
        if (outcome.kind !== 'fresh') {
            throw new Error('Generated fresh replay did not produce a fresh continuation.');
        }
        return ContinuationIdSchema.parse(outcome.continuationId);
    }
    if (
        outcome.kind !== 'branched'
        || outcome.sourceContinuationId !== sourceContinuationId
        || outcome.continuationId === sourceContinuationId
    ) {
        throw new Error('Generated replay did not produce the required continuation branch.');
    }
    return ContinuationIdSchema.parse(outcome.continuationId);
}

function validateMessageCoordinates(
    priorMessages: readonly z.infer<typeof ReplayMessageSchema>[],
    currentMessages: readonly z.infer<typeof ReplayMessageSchema>[],
    context: z.RefinementCtx,
): void {
    const combined = [...priorMessages, ...currentMessages];
    const messageIds = new Set<string>();
    const messageNumbers = new Set<number>();
    const sessionNumber = currentMessages[0]?.sessionNumber;
    for (const [index, message] of combined.entries()) {
        const path = index < priorMessages.length
            ? ['priorMessages', index]
            : ['messages', index - priorMessages.length];
        if (messageIds.has(message.messageId)) {
            context.addIssue({code: 'custom', path: [...path, 'messageId'], message: 'duplicate message id'});
        }
        if (messageNumbers.has(message.messageNumber)) {
            context.addIssue({
                code: 'custom',
                path: [...path, 'messageNumber'],
                message: 'duplicate message number',
            });
        }
        if (sessionNumber !== undefined && message.sessionNumber !== sessionNumber) {
            context.addIssue({
                code: 'custom',
                path: [...path, 'sessionNumber'],
                message: 'all replay messages must belong to one source session',
            });
        }
        const previous = combined[index - 1];
        if (previous !== undefined && message.messageNumber <= previous.messageNumber) {
            context.addIssue({
                code: 'custom',
                path: [...path, 'messageNumber'],
                message: 'message numbers must increase in source order',
            });
        }
        messageIds.add(message.messageId);
        messageNumbers.add(message.messageNumber);
    }
}

export function appendReplayTurn(
    source: LlmContinuationState | null,
    userPrompt: string | null,
    assistantContent: string | null,
): OpenAiContinuationState | AnthropicContinuationState {
    if (source?.kind === 'executor_state') {
        throw new Error('Eval conversation replay cannot extend a CLI continuation.');
    }
    if (source?.kind === 'anthropic_messages') {
        return {
            kind: 'anthropic_messages',
            messages: [
                ...source.messages,
                ...(userPrompt === null ? [] : [{
                    role: 'user',
                    content: [{type: 'text', text: userPrompt}],
                }]),
                ...(assistantContent === null ? [] : [{
                    role: 'assistant',
                    content: [{type: 'text', text: assistantContent}],
                }]),
            ],
            lastInputTokens: source.lastInputTokens ?? null,
            lastOutputTokens: source.lastOutputTokens ?? null,
        };
    }
    if (source === null || source.kind === 'openai_responses_input') {
        if (source?.remoteId) {
            throw new Error('Eval conversation replay requires a locally persisted Codex continuation.');
        }
        return {
            kind: 'openai_responses_input',
            input: [
                ...(source?.input ?? []),
                ...(userPrompt === null ? [] : [{role: 'user', content: userPrompt}]),
                ...(assistantContent === null
                    ? []
                    : [{role: 'assistant', content: assistantContent}]),
            ],
            remoteId: null,
            lastInputTokens: source?.lastInputTokens ?? null,
            lastOutputTokens: source?.lastOutputTokens ?? null,
        };
    }
    throw new Error('Unsupported eval replay continuation state.');
}

function completionEvent(input: {
    request: EvalConversationReplayRequest;
    runId: number;
    scopeId: string;
    continuationId: string;
    continuationStateDigest: string;
    model: string;
    reasoningEffort: string | null;
    credentialOwnerUserId: string;
    credentialSource: 'personal' | 'team';
    userMessages: string[];
    outputText: string;
    evidenceRegistry: ReturnType<typeof buildConversationEvidenceRegistry>;
    formationPolicy: MemoryFormationPolicySnapshot;
    lastUserIdentity: ConversationMessage['authorIdentity'] | null;
}): AgentRunCompletedEvent {
    const evidenceRegistry = appendAgentRunEvidence(input.evidenceRegistry, {
        runId: input.runId,
        agentName: input.request.agentName,
        model: input.model,
        continuationId: input.continuationId,
    });
    const channel = input.request.channel;
    const lastUserMessage = [...input.request.messages]
        .reverse()
        .find((message) => message.role === 'user');
    const observationKey = channel === undefined
        ? null
        : [
            'eval:conversation-replay',
            input.request.principal.teamId ?? input.request.principal.userId,
            channel.provider,
            channel.channelId,
            input.request.sourceSessionId,
            input.request.turnId,
        ].map(encodeURIComponent).join(':');
    return {
        runId: input.runId,
        rootRunId: input.runId,
        agentName: input.request.agentName,
        mode: 'direct',
        parentRunId: null,
        workflowRunId: null,
        scopeId: input.scopeId,
        scopeSource: replayScopeSource(channel?.provider),
        principalUserId: input.request.principal.userId,
        continuationId: input.continuationId,
        continuationState: {stateDigest: input.continuationStateDigest},
        continuationForkable: true,
        provider: input.request.provider === 'codex' ? 'openai' : 'anthropic',
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        llmParameters: null,
        llmCredentialOwnerUserId: input.credentialOwnerUserId,
        llmCredentialSource: input.credentialSource,
        teamId: input.request.principal.teamId ?? null,
        formationPolicy: input.formationPolicy,
        completionObservation: channel === undefined
            || (channel.provider !== 'slack' && channel.provider !== 'telegram')
            ? null
            : {
                observationKey: requireObservationKey(observationKey),
                channel: channel.provider,
                scopeId: input.scopeId,
                messageId: lastUserMessage?.messageId ?? input.request.turnId,
                eventId: requireObservationKey(observationKey),
                channelId: channel.channelId,
                threadId: channel.threadId ?? null,
                externalUserId: input.lastUserIdentity?.externalId
                    ?? input.request.principal.userId,
                userId: input.lastUserIdentity?.canonicalUserId
                    ?? input.request.principal.userId,
                tenantId: input.request.principal.teamId ?? null,
                isDirectMessage: channel.kind === 'dm',
            },
        evidenceRegistry,
        turn: {
            userText: input.userMessages.join('\n'),
            userMessages: input.userMessages,
            outputText: input.outputText,
        },
    };
}

function replayScopeSource(
    provider: ReplayChannelProvider | undefined,
): AgentRunCompletedEvent['scopeSource'] {
    if (provider === 'slack' || provider === 'telegram' || provider === 'jira') return provider;
    return 'manual';
}

function requireObservationKey(value: string | null): string {
    if (value === null) throw new Error('Channel replay requires an observation key.');
    return value;
}
