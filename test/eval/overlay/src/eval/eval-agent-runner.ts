import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import type {RunScopeSource} from '../shared/contracts/app.types';
import type {AgentChatContext} from '../features/agents/runtime/agent-run-lifecycle';
import {AgentService} from '../features/agents/runtime/agent.service';
import {AgentConfigService} from '../features/agent-configs/agent-config.service';
import {PromptsBuilderService} from '../features/agents/prompts/prompts-builder.service';
import type {MemoryPreparationTrace} from '../features/agents/prompts/memory-context-block';
import {resolveLlmCandidates} from '../features/agent-configs/llm-profiles';
import {ContinuationIdSchema} from '../features/agents/llm/continuations/continuation.contracts';
import type {EvalCredentialKind, EvalRuntimeMode} from './eval-request-contracts';
import {buildEvalContinuationRequest, type EvalContinuationRequest} from './eval-continuation-policy';
import {buildEvalScopeId} from './eval-scope-id';
import {EvalLlmCredentialService} from './eval-llm-credential.service';
import {EvalContinuationRegistry} from './eval-continuation-registry';
import {EvalConversationAuthorProvisioningService} from './eval-conversation-author.service';

const EVAL_JUDGE_RESPONSE_SCHEMA: Record<string, unknown> = {
    type: 'object',
    properties: {
        pass: {type: 'boolean'},
        reason: {type: 'string', minLength: 1},
    },
    required: ['pass', 'reason'],
    additionalProperties: false,
};

const EVAL_JUDGE_RESPONSE_CONTRACT = [
    'Return exactly one JSON object and nothing else.',
    'The object must contain exactly pass (boolean) and reason (a non-empty string).',
].join(' ');

/**
 * Eval-mode adapter that binds an isolated execution principal to the stable
 * eval credential owner before delegating the run to production AgentService.
 */
@Injectable()
export class EvalAgentRunner {
    constructor(
        private readonly agents: AgentService,
        private readonly agentConfigs: AgentConfigService,
        private readonly credentials: EvalLlmCredentialService,
        private readonly prompts: PromptsBuilderService,
        private readonly continuationRegistry: EvalContinuationRegistry,
        private readonly conversationAuthors: EvalConversationAuthorProvisioningService,
    ) {}

    async runEval(params: {
        userId?: string;
        teamId?: string;
        sessionKey?: string;
        agentName: string;
        prompt: string;
        observedAt?: string;
        provider: 'codex' | 'claude';
        credentialKind: EvalCredentialKind;
        runtimeMode: EvalRuntimeMode;
        sourceContinuationId?: string | null;
        approvalScriptId?: string | null;
        workspace?: {
            userId: string;
            workflowRunId: string;
            workflowName: string;
            storage: {
                name: string;
                owner: {kind: 'workflow'; id: string};
            };
            path: string;
        };
        signal?: AbortSignal;
    }): Promise<{
        success: boolean;
        result: string;
        continuationId: string | null;
        runId: number | null;
        tokenUsage: EvalRunTokenUsage | null;
        memoryPreparation: MemoryPreparationTrace;
    }> {
        const agentName = params.agentName;
        const spec = this.agentConfigs.byName(agentName);
        const candidate = spec
            ? resolveLlmCandidates(spec.llm)?.find((item) => item.provider === params.provider)
            : null;
        if (!candidate) {
            throw new Error(`Agent "${agentName}" does not allow the ${params.provider} eval provider.`);
        }
        const sourceContinuationId = params.sourceContinuationId === undefined
            || params.sourceContinuationId === null
            ? null
            : ContinuationIdSchema.parse(params.sourceContinuationId);
        if (params.workspace !== undefined && sourceContinuationId !== null) {
            throw new Error('Eval judge workspace review must start from a fresh continuation.');
        }
        const continuation = buildEvalContinuationRequest(agentName, sourceContinuationId);
        const sourceBinding = sourceContinuationId === null
            ? null
            : this.continuationRegistry.require(sourceContinuationId, {
                agentName,
                sessionKey: params.sessionKey ?? null,
                ...(params.userId === undefined ? {} : {principalUserId: params.userId}),
                ...(params.teamId === undefined ? {} : {teamId: params.teamId}),
            });
        const evalUserId = params.workspace?.userId
            ?? sourceBinding?.principalUserId
            ?? params.userId
            ?? `eval:agent:${randomUUID()}`;
        const evalTeamId = sourceBinding?.teamId ?? params.teamId ?? null;
        await this.credentials.preparePrincipal({
            provider: params.provider,
            runtimeMode: params.runtimeMode,
            credentialKind: params.credentialKind,
        }, evalUserId, evalTeamId ?? undefined);
        await this.conversationAuthors.applyRegisteredProfile(evalUserId);
        await this.conversationAuthors.ensureAgentTelegramIdentity(evalUserId);

        const scopeId = buildEvalScopeId({
            agentName,
            evalUserId,
            workspaceWorkflowRunId: params.workspace?.workflowRunId,
            ...(params.sessionKey === undefined ? {} : {sessionKey: params.sessionKey}),
        });
        const scopeSource: RunScopeSource = 'manual';
        const chat: AgentChatContext = {
            userId: evalUserId,
            channel: 'telegram',
            channelId: 'eval',
            threadTs: params.approvalScriptId ?? `eval-${randomUUID()}`,
            externalUserId: evalUserId,
            isDirectMessage: true,
            // AgentService reads teamId off the chat context. It selects the physical
            // memory graph used by tools and automatic prompt preparation.
            ...(evalTeamId === null ? {} : {teamId: evalTeamId}),
        };
        const currentMessage = {
            role: 'user' as const,
            content: params.prompt,
            ...(params.observedAt === undefined ? {} : {createdAt: params.observedAt}),
        };
        const conversationInput = {
            messages: [currentMessage],
            scopeId,
            scopeSource,
            currentMessage,
            currentMessages: [currentMessage],
        };
        const preparedMemory = await this.prompts.prepareMemoryContext(
            agentName,
            conversationInput,
            {
                principal: {
                    userId: evalUserId,
                    ...(evalTeamId === null ? {} : {teamId: evalTeamId}),
                },
                scopeId,
                scopeSource,
                signal: params.signal,
            },
        );
        // Agents without the new query-driven preparation keep the legacy standing block.
        const memoryBlock = preparedMemory.trace.status === 'disabled'
            ? await this.prompts.buildMemoryContext(
                agentName,
                {messages: [], scopeId, scopeSource},
                {
                    principal: {
                        userId: evalUserId,
                        ...(evalTeamId === null ? {} : {teamId: evalTeamId}),
                    },
                    scopeId,
                    scopeSource,
                },
            )
            : preparedMemory.text;
        const turnPrompt = params.observedAt === undefined
            ? params.prompt
            : await this.prompts.buildConversationPrompt(
                conversationInput,
                agentName,
                {
                    continuation: sourceContinuationId !== null,
                    scopeId,
                    scopeSource,
                    signal: params.signal,
                    includeConversationInstructions: false,
                },
            );
        const result = await this.agents.run({
            agentName,
            agentConfig: spec,
            prompt: memoryBlock === null ? turnPrompt : `${memoryBlock}\n\n${turnPrompt}`,
            currentUserText: params.prompt,
            scopeId,
            scopeSource,
            continuation,
            parentRunId: null,
            userId: evalUserId,
            // The benchmark principal has an isolated authoritative team even when the
            // same API key is reused by every trial.
            teamId: evalTeamId,
            llmCandidates: [candidate],
            ...(params.runtimeMode === 'agent' ? {mode: 'agent' as const} : {}),
            chat,
            signal: params.signal,
            ...(params.workspace === undefined ? {} : {
                cwd: params.workspace.path === '.'
                    ? '/workspace'
                    : `/workspace/${params.workspace.path}`,
                mounts: [{
                    ...params.workspace.storage,
                    target: '/workspace',
                    access: 'readOnly' as const,
                }],
                workflowRun: {
                    id: params.workspace.workflowRunId,
                    rootWorkflowRunId: params.workspace.workflowRunId,
                    workflowName: params.workspace.workflowName,
                    nodeId: 'eval-judge',
                },
                workflowName: params.workspace.workflowName,
            }),
            ...(agentName === 'eval-judge' ? {
                responseSchema: EVAL_JUDGE_RESPONSE_SCHEMA,
                responseContract: EVAL_JUDGE_RESPONSE_CONTRACT,
            } : {}),
        });
        const continuationId = resolveContinuationId(result.continuation, continuation);
        if (continuationId !== null) {
            this.continuationRegistry.register({
                continuationId,
                principalUserId: evalUserId,
                teamId: evalTeamId,
                agentName,
                sessionKey: params.sessionKey ?? null,
            });
        }
        return {
            success: result.status === 'completed',
            result: result.result ?? '',
            continuationId,
            runId: result.runId,
            tokenUsage: result.tokenUsage
                ? {
                    inputTokens: result.tokenUsage.inputTokens,
                    cachedInputTokens: result.tokenUsage.cachedInputTokens,
                    outputTokens: result.tokenUsage.outputTokens,
                }
                : null,
            memoryPreparation: preparedMemory.trace,
        };
    }
}

function resolveContinuationId(
    outcome: Awaited<ReturnType<AgentService['run']>>['continuation'],
    request: EvalContinuationRequest,
): string | null {
    if (request.kind === 'disabled') {
        if (outcome.kind !== 'none') {
            throw new Error('Disabled eval run unexpectedly persisted a continuation.');
        }
        return null;
    }
    if (request.kind === 'fresh') {
        if (outcome.kind !== 'fresh') {
            throw new Error('Fresh eval run did not produce a fresh continuation.');
        }
        return ContinuationIdSchema.parse(outcome.continuationId);
    }
    if (
        outcome.kind !== 'branched'
        || outcome.sourceContinuationId !== request.sourceContinuationId
        || outcome.continuationId === request.sourceContinuationId
    ) {
        throw new Error('Eval branch did not produce a distinct child continuation.');
    }
    return ContinuationIdSchema.parse(outcome.continuationId);
}

export type EvalRunTokenUsage = {
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
};
