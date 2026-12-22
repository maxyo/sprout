import type {RunScopeSource} from '../../../shared/contracts/app.types';
import type {LlmCredentialSource} from '../../../shared/contracts/app.types';
import type {WorkflowLlmProviderParameters} from '../llm/contracts/workflow-llm-decision';
import type {
    AgentRunCompletedEvent,
    AgentRunCompletionObservation,
} from './agent-run-completion';
import type {MemoryEvidenceRegistry} from '../../../shared/contracts/memory-evidence';
import {appendAgentRunEvidence} from './agent-run-evidence';
import {
    snapshotMemoryFormationPolicy,
    type MemoryFormationPolicySnapshot,
} from '../../memory/formation/memory-formation-policy';

/**
 * Whether a finished agent run may be published as `agent.run.completed`, and
 * what the event says.
 *
 * It lives outside `base-agent.ts` because it is the only gate in front of
 * automatic memory formation and therefore has to be testable on its own. The
 * lifecycle knows how to run an agent; deciding what an observable, replayable
 * completion is belongs here.
 *
 * The predicate is deliberately broader than the listener's: it publishes every
 * completion that carries an intact lifecycle snapshot, and leaves the choice of
 * which of those to act on — assistant only, subagents too, workflow runs too —
 * to `memory.formation.*`. Formation consumes the explicit turn, not the
 * provider continuation; the snapshot remains part of the general completion
 * event integrity check.
 */
export type AgentRunCompletionChat = Readonly<{
    channel?: 'slack' | 'telegram';
    channelId?: string | null;
    threadTs?: string | null;
    userId?: string | null;
    teamId?: string | null;
    externalUserId?: string | null;
    isDirectMessage?: boolean;
}>;

export type AgentRunCompletionCandidate = Readonly<{
    agentName: string;
    mode: string;
    parentRunId?: number | null;
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    llmParameters?: WorkflowLlmProviderParameters;
    userId?: string | null;
    llmCredentialOwnerUserId?: string;
    llmCredentialSource?: LlmCredentialSource;
    teamId?: string | null;
    chat?: AgentRunCompletionChat;
    completionObservation?: AgentRunCompletionObservation;
    currentUserText?: string;
    currentUserMessages?: readonly string[];
    prompt: string;
    output: string;
    memoryEvidenceRegistry?: MemoryEvidenceRegistry;
    memoryFormationPolicy?: MemoryFormationPolicySnapshot;
}>;

export type AgentRunCompletionInput = Readonly<{
    params: AgentRunCompletionCandidate;
    runScope: Readonly<{scopeId: string; scopeSource: RunScopeSource}> | null;
    rootWorkflowRunId: string | null;
    workflowNodeId?: string | null;
    workflowStepAttemptId?: number | null;
    runId: number | null;
    completedContinuationId: string | null;
    continuationSnapshot: Readonly<{
        id: string;
        usage: string;
        stateDigest: string;
        access: Readonly<{teamId: string | null}>;
    }> | undefined;
}>;

export function toAgentRunCompletedEvent(
    input: AgentRunCompletionInput,
): AgentRunCompletedEvent | null {
    const {params, runScope, rootWorkflowRunId, runId, continuationSnapshot} = input;
    const provider = toAgentRunCompletedProvider(params.provider);
    const observation = params.completionObservation ?? null;
    const principalUserId = resolvePrincipalUserId(params, observation);
    if (
        runId === null
        || params.mode !== 'direct'
        || !runScope
        || !continuationSnapshot
        || !provider
        || !params.model
        || !params.llmCredentialOwnerUserId
        || !params.llmCredentialSource
        || principalUserId === null
    ) {
        return null;
    }
    // An observation is optional, but a present one must describe this exact
    // run: a mismatched observation would key the formation job to a different
    // conversation, and deduplication would then hide a real turn.
    if (
        observation !== null
        && (
            !completionObservationMatchesChat(observation, params.chat)
            || runScope.scopeSource !== observation.channel
            || runScope.scopeId !== observation.scopeId
        )
    ) {
        return null;
    }
    if (
        input.completedContinuationId === null
        || input.completedContinuationId !== continuationSnapshot.id
        || continuationSnapshot.stateDigest.length === 0
    ) {
        return null;
    }
    const evidenceRegistry = appendAgentRunEvidence(params.memoryEvidenceRegistry, {
        runId,
        agentName: params.agentName,
        model: params.model,
        continuationId: continuationSnapshot.id,
    });
    const currentUserMessages = params.currentUserMessages === undefined
        || params.currentUserMessages.length === 0
        ? undefined
        : [...params.currentUserMessages];
    const userText = currentUserMessages === undefined
        ? observation === null ? (params.currentUserText ?? params.prompt) : (params.currentUserText ?? '')
        : currentUserMessages.join('\n');
    return {
        runId,
        rootRunId: params.parentRunId ?? runId,
        agentName: params.agentName,
        mode: 'direct',
        parentRunId: params.parentRunId ?? null,
        workflowRunId: rootWorkflowRunId,
        workflowNodeId: input.workflowNodeId ?? null,
        workflowStepAttemptId: input.workflowStepAttemptId ?? null,
        scopeId: runScope.scopeId,
        scopeSource: runScope.scopeSource,
        principalUserId,
        continuationId: continuationSnapshot.id,
        continuationState: {stateDigest: continuationSnapshot.stateDigest},
        continuationForkable: continuationSnapshot.usage === 'interactive',
        provider,
        model: params.model,
        reasoningEffort: params.reasoningEffort ?? null,
        llmParameters: params.llmParameters ? {...params.llmParameters} : null,
        llmCredentialOwnerUserId: params.llmCredentialOwnerUserId,
        llmCredentialSource: params.llmCredentialSource,
        teamId: continuationSnapshot.access.teamId
            ?? params.chat?.teamId ?? params.teamId ?? null,
        formationPolicy: params.memoryFormationPolicy
            ?? snapshotMemoryFormationPolicy(undefined),
        completionObservation: observation,
        evidenceRegistry,
        turn: {
            // Channel prompt builders prepend standing memory, system context and
            // conversation history. Admission must inspect only the current message;
            // falling back to that provider prompt would make short acknowledgements
            // look substantial. Non-channel runs have no observation and retain the
            // original prompt as their only turn text.
            userText,
            outputText: params.output,
            ...(currentUserMessages === undefined ? {} : {userMessages: currentUserMessages}),
        },
    };
}

/**
 * The key a formation job deduplicates on.
 *
 * A workflow completion is keyed by exact run/node/step-attempt/agent-run
 * coordinates. Otherwise a channel observation is the strongest available
 * identity and wins for a top-level run. Delegated runs retain their own run id:
 * enabling subagent formation must not merge sibling observations or the parent.
 */
export function agentRunCompletionKey(event: AgentRunCompletedEvent): string {
    if (event.workflowRunId !== null) {
        return [
            'workflow',
            'run',
            encodeURIComponent(event.workflowRunId),
            'node',
            encodeURIComponent(event.workflowNodeId ?? 'unknown'),
            'step-attempt',
            encodeURIComponent(String(event.workflowStepAttemptId ?? 'unknown')),
            'agent-run',
            String(event.runId),
        ].join(':');
    }
    if (event.parentRunId !== null) {
        return `run:root:${event.rootRunId}:agent-run:${event.runId}`;
    }
    if (event.completionObservation !== null) {
        return event.completionObservation.observationKey;
    }
    return `run:root:${event.rootRunId}`;
}

function resolvePrincipalUserId(
    params: AgentRunCompletionCandidate,
    observation: AgentRunCompletionObservation | null,
): string | null {
    const candidate = observation?.userId ?? params.userId ?? params.chat?.userId ?? null;
    const normalized = candidate?.trim();
    return normalized ? normalized : null;
}

export function toAgentRunCompletedProvider(
    provider: string | undefined,
): AgentRunCompletedEvent['provider'] | null {
    if (provider === 'codex') return 'openai';
    if (provider === 'claude') return 'anthropic';
    return null;
}

export function completionObservationMatchesChat(
    observation: AgentRunCompletionObservation,
    chat: AgentRunCompletionChat | undefined,
): boolean {
    return chat?.channel === observation.channel
        && chat.channelId === observation.channelId
        && (chat.threadTs ?? null) === observation.threadId
        && chat.userId === observation.userId
        && chat.externalUserId === observation.externalUserId
        && (chat.teamId ?? null) === observation.tenantId
        && chat.isDirectMessage === observation.isDirectMessage;
}
