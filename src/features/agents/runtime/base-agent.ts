import {Inject, Injectable, Logger, Optional} from '@nestjs/common';
import {EventEmitter2} from '@nestjs/event-emitter';
import type {
  LlmCredentialSource,
  ManagedRuntimeNetwork,
  ResolvedExternalMcpServer,
  RunMode,
  RunScopeSource,
  RunTokenUsage,
} from '../../../shared/contracts/app.types';
import {errorType, toErrorMessage} from '../../../shared/utils/error-format';
import {
  AgentMetricsService,
  type AgentMetricsRecorder,
} from '../../../platform/metrics/agent-metrics.service';
import {
  toLlmRawTraceJsonValue,
  type LlmExecutor,
  type LlmProviderBudgetHooks,
  type LlmRawTraceRecorder,
  type LlmRunContext,
} from '../llm/contracts/executor.types';
import type {LlmExecutionEvent} from '../llm/executors/cli/stream-events';
import type {ToolTurnDirective} from '../../mcp/server/tool-turn-directive';
import {AgentActionEventService} from '../llm/actions/agent-action-event.service';
import {LlmExecutorService} from '../llm/llm-executor.service';
import {LlmSessionService} from '../llm/llm-session.service';
import {type RunLifecycleScope, RunLifecycleService} from '../llm/run-lifecycle.service';
import {LlmRawTraceEventService} from '../llm/raw-trace';
import type {BuildPromptOptions, PreparedMemoryArtifact} from '../prompts/prompts-builder.service';
import {MemoryHistoryService} from '../../memory/history/memory-history.service';
import type {AgentConfig, AgentRuntimeMount} from '../../agent-configs/schemas/agent-config.schema';
import type {McpToolGrant, McpWorkflowRunContext} from '@sprout/sdk';
import type {
  McpRuntimeToolBudgetHooks,
  McpSocketHandler,
  McpToolDefinition,
} from '../../mcp/contracts/mcp-tool.types';
import type {AgentToolMode} from '../../mcp/tools/tool-mode';
import type {WorkflowCredentialSelection} from '../../identity/auth/team-credential.types';
import type {BoundIntegrationCredentials} from '../../identity/auth/user-context';
import {resolveRunScope as resolveRunScopeUtil} from './scope.utils';
import {throwIfAborted} from '../llm/contracts/executor.errors';
import {resolveResponseSchemaType} from '../llm/executors/runtime/helpers';
import {
  resolveLlmInstructionBundle,
  type LlmInstructionBundle,
} from '../llm/internal/llm-instructions';
import type {WorkflowLlmProviderParameters} from '../llm/contracts/workflow-llm-decision';
import type {MemoryEvidenceRegistry} from '../../../shared/contracts/memory-evidence';
import type {
  ContinuationBinding,
  ContinuationOutcome,
  ContinuationRequest,
} from '../llm/continuations/continuation.contracts';
import {
  ContinuationCoordinator,
  continuationId,
} from '../llm/continuations/continuation-coordinator';
import type {
  LlmContinuationAccess,
  LlmContinuationExpiryPolicy,
  LlmContinuationResultSnapshot,
} from '../llm/sessions/llm-continuation.types';
import {
  AGENT_RUN_COMPLETED_EVENT,
  type AgentRunCompletedEvent,
  type AgentRunCompletionObservation,
} from './agent-run-completion';
import {toAgentRunCompletedEvent} from './agent-run-completed-admission';
import type {
  MemoryFormationPolicySnapshot,
} from '../../memory/formation/memory-formation-policy';

export type PreparedAgentPrompt = {
  preparedMemory?: readonly PreparedMemoryArtifact[];
  prompt: string;
  sessionId: string | null;
  continuationRequest: ContinuationRequest;
  scopeId?: string;
  scopeSource?: RunScopeSource;
};

export type AgentChatContext = {
  channel?: 'slack' | 'telegram';
  channelId?: string | null;
  threadTs?: string | null;
  userId?: string | null;
  teamId?: string | null;
  externalUserId?: string | null;
  isDirectMessage?: boolean;
};

export type AgentLifecycleExecuteParams = {
  preparedMemory?: readonly PreparedMemoryArtifact[];
  agentName: string;
  /** Immutable automatic-formation authority resolved from the source agent config. */
  memoryFormationPolicy?: MemoryFormationPolicySnapshot;
  prompt: string;
  /** Raw current user turn, before prompt/history/context wrapping. */
  currentUserText?: string;
  /** Individual user messages batched into this completed turn, oldest first. */
  currentUserMessages?: readonly string[];
  systemPrompt?: string;
  sessionId: string | null;
  continuation?: ContinuationRequest;
  continuationBinding?: ContinuationBinding;
  continuationExpiryPolicy?: LlmContinuationExpiryPolicy;
  completionObservation?: AgentRunCompletionObservation;
  memoryEvidenceRegistry?: MemoryEvidenceRegistry;
  issueKey?: string;
  scopeId?: string;
  scopeSource?: RunScopeSource;
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  llmParameters?: WorkflowLlmProviderParameters;
  maxOutputTokens?: number;
  apiMaxToolIterations?: number;
  responseSchema?: Record<string, unknown>;
  responseContract?: string;
  mode: RunMode;
  runtimeMemoryBytes?: number;
  restrictNativeTools?: boolean;
  accessToken?: string;
  userId?: string | null;
  llmCredentialOwnerUserId?: string;
  llmCredentialSource?: LlmCredentialSource;
  teamId?: string | null;
  chat?: AgentChatContext;
  parentRunId?: number | null;
  runtimeCwd?: string;
  runtimeMcplsEnabled?: boolean;
  runtimeMounts?: readonly AgentRuntimeMount[];
  runtimeNetwork?: ManagedRuntimeNetwork;
  mcpSocketHandler?: McpSocketHandler;
  mcpSocketHandlerFactory?: (runId: number | null) => McpSocketHandler | undefined;
  externalMcpServers?: ResolvedExternalMcpServer[];
  mcpAgentConfig?: AgentConfig;
  mcpToolGrants?: readonly McpToolGrant[];
  mcpToolDefinitions?: readonly McpToolDefinition[];
  mcpWorkflowRun?: McpWorkflowRunContext;
  mcpWorkflowName?: string;
  mcpToolMode?: AgentToolMode;
  mcpDelegates?: readonly string[];
  mcpIntegrationCredentials?: WorkflowCredentialSelection;
  mcpBoundIntegrationCredentials?: BoundIntegrationCredentials;
  mcpRuntimeToolBudget?: McpRuntimeToolBudgetHooks;
  progress?: AgentProgressObserver;
  signal?: AbortSignal;
  providerBudget?: LlmProviderBudgetHooks;
  validateOutput?: (output: string) => Error | null;
};

export type AgentLifecycleDynamicExecuteParams = Partial<Omit<
  AgentLifecycleExecuteParams,
  | 'agentName'
  | 'prompt'
  | 'sessionId'
  | 'continuation'
  | 'continuationBinding'
  | 'completionObservation'
  | 'memoryFormationPolicy'
  | 'issueKey'
  | 'scopeId'
  | 'scopeSource'
  | 'mode'
>>;

export type StartAgentRunParams<TBlocked> = Omit<AgentLifecycleExecuteParams, 'prompt' | 'sessionId' | 'continuation' | 'scopeId' | 'scopeSource'> & {
  scopeId?: string;
  scopeSource?: RunScopeSource;
  sessionId?: string | null;
  continuation?: ContinuationRequest;
  implicitContinuationAccess?: LlmContinuationAccess;
  buildPrompt: (options: BuildPromptOptions) => Promise<string>;
  beforeExecute?: (prepared: PreparedAgentPrompt) => Promise<TBlocked | undefined> | TBlocked | undefined;
  buildExecuteParams?: (
    prepared: PreparedAgentPrompt,
  ) => Promise<AgentLifecycleDynamicExecuteParams> | AgentLifecycleDynamicExecuteParams;
  signal?: AbortSignal;
};

export type StartAgentRunResult<TBlocked> =
  | (PreparedAgentPrompt & {status: 'blocked'; result: TBlocked})
  | (PreparedAgentPrompt & {
      status: 'started';
      output: string;
      runId: number | null;
      tokenUsage: RunTokenUsage | null;
      outputValidationError: Error | null;
      continuation: ContinuationOutcome;
      continuationSnapshot?: LlmContinuationResultSnapshot;
      turnDirective?: ToolTurnDirective;
    });

export type AgentPromptExecutionResult = {
  output: string;
  sessionId: string | null;
  runId: number | null;
  tokenUsage: RunTokenUsage | null;
  outputValidationError: Error | null;
  continuation: ContinuationOutcome;
  continuationSnapshot?: LlmContinuationResultSnapshot;
  turnDirective?: ToolTurnDirective;
};

type RunHandle = {
  id: number | null;
  sessionId: string | null;
};

export type AgentProgressRunStarted = {
  agentName: string;
  agentRunId: number | null;
  provider?: string;
  workflowRunId?: string | null;
};

export type AgentProgressEvent = AgentProgressRunStarted & {
  event: LlmExecutionEvent;
};

export type AgentProgressCompleted = AgentProgressRunStarted & {
  tokenUsage: RunTokenUsage | null;
};

export type AgentProgressFailed = AgentProgressRunStarted & {
  error: unknown;
};

export type AgentProgressObserver = {
  onRunStarted?: (input: AgentProgressRunStarted) => Promise<void> | void;
  onEvent?: (input: AgentProgressEvent) => Promise<void> | void;
  onCompleted?: (input: AgentProgressCompleted) => Promise<void> | void;
  onFailed?: (input: AgentProgressFailed) => Promise<void> | void;
};

@Injectable()
export class AgentRunLifecycle {
  private readonly logger = new Logger(AgentRunLifecycle.name);
  private readonly continuations = new ContinuationCoordinator();

  constructor(
    @Inject(LlmExecutorService)
    private readonly llm: LlmExecutor,
    private readonly sessionService: LlmSessionService,
    private readonly runs: RunLifecycleService,
    private readonly events: EventEmitter2,
    @Inject(AgentMetricsService)
    private readonly metrics: AgentMetricsRecorder,
    private readonly actionEvents: AgentActionEventService,
    @Optional()
    private readonly rawTraceEvents?: LlmRawTraceEventService,
    @Optional() private readonly memoryHistory?: MemoryHistoryService,
  ) {}

  async preparePrompt(params: {
    agentName: string;
    issueKey?: string;
    scopeId?: string;
    scopeSource?: RunScopeSource;
    sessionId?: string | null;
    continuation?: ContinuationRequest;
    implicitContinuationAccess?: LlmContinuationAccess;
    signal?: AbortSignal;
    buildPrompt: (options: BuildPromptOptions) => Promise<string>;
  }): Promise<PreparedAgentPrompt> {
    const runScope = this.resolveRunScope(params.issueKey, params.scopeId, params.scopeSource);
    const legacySessionId = params.continuation !== undefined || typeof params.sessionId !== 'undefined'
      ? params.sessionId
      : await this.findSessionId({
        agent: params.agentName,
        issueKey: params.issueKey,
        scopeId: runScope?.scopeId,
        scopeSource: runScope?.scopeSource,
        continuationAccess: params.implicitContinuationAccess,
      });
    const continuationRequest = this.continuations.resolveRequest({
      ...(params.continuation ? {continuation: params.continuation} : {}),
      ...(legacySessionId !== undefined ? {sessionId: legacySessionId} : {}),
    });
    const sessionId = this.continuations.sourceContinuationId(continuationRequest);
    const preparedMemory: PreparedMemoryArtifact[] = [];
    const prompt = await params.buildPrompt({
      onMemoryPrepared: (artifact) => preparedMemory.push(artifact),
      continuation: this.continuations.usesExistingContext(continuationRequest),
      scopeId: runScope?.scopeId,
      scopeSource: runScope?.scopeSource,
      ...(params.signal === undefined ? {} : {signal: params.signal}),
    });
    return {
      preparedMemory,
      prompt,
      sessionId,
      continuationRequest,
      scopeId: runScope?.scopeId,
      scopeSource: runScope?.scopeSource,
    };
  }

  async startAgentRun<TBlocked = never>(
    params: StartAgentRunParams<TBlocked>,
  ): Promise<StartAgentRunResult<TBlocked>> {
    const {
      buildPrompt,
      beforeExecute,
      buildExecuteParams,
      implicitContinuationAccess,
      ...executeParams
    } = params;
    throwIfAborted(params.signal);
    const prepared = await this.preparePrompt({
      agentName: executeParams.agentName,
      issueKey: executeParams.issueKey,
      scopeId: executeParams.scopeId,
      scopeSource: executeParams.scopeSource,
      sessionId: params.sessionId,
      continuation: params.continuation,
      implicitContinuationAccess,
      signal: params.signal,
      buildPrompt,
    });
    throwIfAborted(params.signal);
    const executable: PreparedAgentPrompt = {
      preparedMemory: prepared.preparedMemory,
      prompt: prepared.prompt,
      sessionId: prepared.sessionId,
      continuationRequest: prepared.continuationRequest,
      scopeId: prepared.scopeId,
      scopeSource: prepared.scopeSource,
    };
    const blockedResult = await beforeExecute?.(executable);
    throwIfAborted(params.signal);
    if (typeof blockedResult !== 'undefined') {
      return {...executable, status: 'blocked', result: blockedResult};
    }
    const dynamicExecuteParams = await buildExecuteParams?.(executable);
    throwIfAborted(params.signal);

    let result: AgentPromptExecutionResult;
    let executedPrompt = executable.prompt;
    try {
      result = await this.executePrompt({
        ...executeParams,
        ...dynamicExecuteParams,
        prompt: executable.prompt,
        preparedMemory: executable.preparedMemory,
        sessionId: executable.sessionId,
        continuation: executable.continuationRequest,
        scopeId: executable.scopeId,
        scopeSource: executable.scopeSource,
      });
    } catch (error) {
      if (!this.continuations.canFallbackFresh(executable.continuationRequest, error)) {
        throw error;
      }
      throwIfAborted(params.signal);
      this.logger.warn(
        `↻ agent="${executeParams.agentName}" continuation unavailable before dispatch — rebuilding the initial prompt and retrying fresh`,
      );
      const freshMemory: PreparedMemoryArtifact[] = [];
      const freshPrompt = await buildPrompt({
        onMemoryPrepared: (artifact) => freshMemory.push(artifact),
        continuation: false,
        scopeId: executable.scopeId,
        scopeSource: executable.scopeSource,
        ...(params.signal === undefined ? {} : {signal: params.signal}),
      });
      throwIfAborted(params.signal);
      executedPrompt = freshPrompt;
      result = await this.executePrompt({
        ...executeParams,
        ...dynamicExecuteParams,
        prompt: freshPrompt,
        preparedMemory: freshMemory,
        sessionId: null,
        continuation: this.continuations.freshFallbackRequest(),
        scopeId: executable.scopeId,
        scopeSource: executable.scopeSource,
      });
    }
    return {
      ...executable,
      prompt: executedPrompt,
      status: 'started',
      output: result.output,
      sessionId: result.sessionId,
      runId: result.runId,
      tokenUsage: result.tokenUsage,
      outputValidationError: result.outputValidationError,
      continuation: result.continuation,
      ...(result.continuationSnapshot ? {continuationSnapshot: result.continuationSnapshot} : {}),
      ...(result.turnDirective ? {turnDirective: result.turnDirective} : {}),
    };
  }

  async executePrompt(params: AgentLifecycleExecuteParams): Promise<AgentPromptExecutionResult> {
    const continuationRequest = this.continuations.resolveRequest({
      ...(params.continuation ? {continuation: params.continuation} : {}),
      sessionId: params.sessionId,
    });
    const sourceContinuationId = this.continuations.sourceContinuationId(continuationRequest);
    const continuationBinding = this.continuations.resolveBinding(
      params.continuationBinding,
      params.mcpWorkflowRun !== undefined,
    );
    this.continuations.assertBindingSupportsRequest(
      continuationRequest,
      continuationBinding,
    );
    const runScope = this.resolveRunScope(params.issueKey, params.scopeId, params.scopeSource);
    const mode = params.mode;
    const rootWorkflowRunId = params.mcpWorkflowRun?.rootWorkflowRunId ?? params.mcpWorkflowRun?.id ?? null;
    const scope = {
      agent: params.agentName,
      issueKey: params.issueKey,
      scopeId: runScope?.scopeId,
      scopeSource: runScope?.scopeSource,
      userId: params.userId ?? params.chat?.userId ?? null,
      teamId: params.teamId ?? null,
      conversationTraceId: runScope?.scopeSource === 'slack' || runScope?.scopeSource === 'telegram'
        ? runScope.scopeId
        : null,
      provider: params.provider,
      model: params.model,
      reasoningEffort: params.reasoningEffort,
      llmCredentialOwnerUserId: params.llmCredentialOwnerUserId,
      llmCredentialSource: params.llmCredentialSource,
      workflowRunId: rootWorkflowRunId,
      workflowName: params.mcpWorkflowRun?.workflowName ?? null,
      workflowNodeId: params.mcpWorkflowRun?.nodeId ?? null,
      workflowStepAttemptId: params.mcpWorkflowRun?.stepAttemptId ?? null,
      executionPhase: params.mcpWorkflowRun?.executionPhase ?? 'source',
      rootWorkflowName: params.mcpWorkflowRun?.rootWorkflowName ?? params.mcpWorkflowRun?.workflowName ?? null,
      executingWorkflowName: params.mcpWorkflowRun?.executingWorkflowName ?? params.mcpWorkflowRun?.workflowName ?? null,
      memoryFormationPolicy: params.memoryFormationPolicy,
    };
    throwIfAborted(params.signal);
    const instructionBundle = resolveLlmInstructionBundle({
      systemPrompt: params.systemPrompt,
      runtime: {provider: params.provider, mode},
      responseContract: params.responseContract,
      responseSchema: params.responseSchema,
      responseSchemaType: resolveResponseSchemaType({
        scopeSource: runScope?.scopeSource,
      }),
    });
    const runHandle = await this.startRun(
      {
        ...scope,
        mode,
      },
      sourceContinuationId,
      params.parentRunId,
      params.prompt,
      instructionBundle,
    );
    const rawTraceRecorder = this.bindRawTraceRecorder(
      runHandle.id,
      rootWorkflowRunId,
    );
    const progressScope: AgentProgressRunStarted = {
      agentName: params.agentName,
      agentRunId: runHandle.id,
      provider: params.provider,
      workflowRunId: rootWorkflowRunId,
    };
    await this.notifyProgress(params.progress?.onRunStarted, progressScope, runHandle.id);
    let progressEvents = Promise.resolve();
    const enqueueProgressEvent = params.progress?.onEvent
      ? (event: LlmExecutionEvent): void => {
          progressEvents = progressEvents
            .catch(() => undefined)
            .then(() => params.progress?.onEvent?.({...progressScope, event}))
            .catch((error: unknown) => {
              this.logger.warn(
                `Failed to publish progress event for run ${runHandle.id ?? 'unknown'}: ${toErrorMessage(error)}`,
              );
            });
        }
      : undefined;
    const flushProgressEvents = async (): Promise<void> => {
      await progressEvents.catch(() => undefined);
    };
    const collectLiveActionEvents = Boolean(rootWorkflowRunId && runHandle.id !== null);
    const liveActionEvents: LlmExecutionEvent[] = [];
    const onLlmEvent = enqueueProgressEvent || collectLiveActionEvents
      ? (event: LlmExecutionEvent): void => {
          if (collectLiveActionEvents) liveActionEvents.push(event);
          enqueueProgressEvent?.(event);
        }
      : undefined;
    if (runHandle.id !== null) {
        this.events.emit('agent.run.start', {
            runId: runHandle.id,
            agentName: params.agentName,
            scopeId: runScope?.scopeId,
            scopeSource: runScope?.scopeSource,
            parentRunId: params.parentRunId ?? null,
        });
    }
    const startedAt = Date.now();
    this.logger.log(`▶ ${formatRunSummary(params, runHandle, runScope, continuationRequest)}`);
    const mcpSocketHandler = params.mcpSocketHandler ?? params.mcpSocketHandlerFactory?.(runHandle.id);
    const context: LlmRunContext = {
      onMemoryContextDelivery: async () => {
        if (runHandle.id === null || this.memoryHistory === undefined) return;
        for (const [index, artifact] of (params.preparedMemory ?? []).entries()) {
          if (!params.prompt.includes(artifact.text)) continue;
          await this.memoryHistory.recordDelivery({teamId: params.teamId ?? undefined,
            userId: params.userId ?? undefined, parentRunId: runHandle.id, agentName: params.agentName,
            scopeId: runScope?.scopeId, workflowRun: params.mcpWorkflowRun}, artifact.text, artifact.references,
          `prompt:${runHandle.id}:${index}`, 'context_preparation');
        }
      },
      onMemoryToolReplay: async (toolName, result, deliveryId, originInvocationId) => {
        await this.memoryHistory?.recordToolDelivery({teamId: params.teamId ?? undefined,
          userId: params.userId ?? undefined, parentRunId: runHandle.id, agentName: params.agentName,
          scopeId: runScope?.scopeId, workflowRun: params.mcpWorkflowRun}, toolName, result,
        `replay:${String(runHandle.id)}:${deliveryId}`, originInvocationId);
      },
      agent: params.agentName,
      signal: params.signal,
      systemPrompt: params.systemPrompt,
      provider: params.provider,
      model: params.model,
      reasoningEffort: params.reasoningEffort,
      llmParameters: params.llmParameters,
      maxOutputTokens: params.maxOutputTokens,
      apiMaxToolIterations: params.mode === 'direct'
        ? params.apiMaxToolIterations
        : undefined,
      responseSchema: params.responseSchema,
      responseContract: params.responseContract,
      mode: params.mode,
      runtimeMemoryBytes: params.runtimeMemoryBytes,
      restrictNativeTools: params.restrictNativeTools,
      issueKey: params.issueKey,
      scopeId: runScope?.scopeId,
      scopeSource: runScope?.scopeSource,
      userId: params.userId ?? params.chat?.userId ?? null,
      accessToken: params.accessToken,
      llmCredentialOwnerUserId: params.llmCredentialOwnerUserId,
      llmCredentialSource: params.llmCredentialSource,
      teamId: params.teamId,
      chatChannel: params.chat?.channel ?? undefined,
      chatExternalUserId: params.chat?.externalUserId ?? undefined,
      chatIsDirectMessage: params.chat?.isDirectMessage ?? undefined,
      slackChannelId: params.chat?.channelId ?? undefined,
      slackThreadTs: params.chat?.threadTs ?? undefined,
      slackUserId: params.chat?.userId ?? undefined,
      slackTeamId: params.chat?.teamId ?? undefined,
      parentRunId: runHandle.id,
      memoryEvidenceRegistry: params.memoryEvidenceRegistry,
      runtimeCwd: params.runtimeCwd,
      runtimeMcplsEnabled: params.runtimeMcplsEnabled,
      runtimeMounts: params.runtimeMounts,
      runtimeNetwork: params.runtimeNetwork,
      mcpSocketHandler,
      externalMcpServers: params.externalMcpServers,
      mcpAgentConfig: params.mcpAgentConfig,
      mcpToolGrants: params.mcpToolGrants,
      mcpToolDefinitions: params.mcpToolDefinitions,
      mcpWorkflowRun: params.mcpWorkflowRun,
      mcpWorkflowName: params.mcpWorkflowName,
      mcpToolMode: params.mcpToolMode,
      mcpDelegates: params.mcpDelegates,
      mcpIntegrationCredentials: params.mcpIntegrationCredentials,
      mcpBoundIntegrationCredentials: params.mcpBoundIntegrationCredentials,
      mcpRuntimeToolBudget: params.mcpRuntimeToolBudget,
      providerBudget: bindProviderBudgetToAgentRun(params.providerBudget, runHandle.id),
      ...(rawTraceRecorder ? {rawTraceRecorder} : {}),
      continuation: continuationRequest,
      continuationBinding,
      continuationExpiryPolicy: params.continuationExpiryPolicy,
      ...(onLlmEvent ? {onEvent: onLlmEvent} : {}),
      ...(sourceContinuationId !== null ? {sessionId: sourceContinuationId} : {}),
    };
    let result;
    let continuation: ContinuationOutcome;
    let continuationSnapshot: LlmContinuationResultSnapshot | undefined;
    try {
      throwIfAborted(params.signal);
      await rawTraceRecorder?.({
        exchangeId: null,
        kind: 'run_context',
        sessionId: sourceContinuationId,
        provider: params.provider ?? null,
        model: params.model ?? null,
        runtime: mode === 'direct' ? 'api' : 'cli',
        payload: toLlmRawTraceJsonValue({
          agent: params.agentName,
          prompt: params.prompt,
          systemPrompt: params.systemPrompt ?? null,
          instructionBundle,
          responseContract: params.responseContract ?? null,
          responseSchema: params.responseSchema ?? null,
          continuation: {
            request: continuationRequest,
            sourceSessionId: sourceContinuationId,
            binding: continuationBinding,
            expiryPolicy: params.continuationExpiryPolicy ?? null,
            parentRunId: params.parentRunId ?? null,
          },
          routing: {
            provider: params.provider ?? null,
            model: params.model ?? null,
            reasoningEffort: params.reasoningEffort ?? null,
            parameters: params.llmParameters ?? null,
            mode,
            maxOutputTokens: params.maxOutputTokens ?? null,
            credentialOwnerUserId: params.llmCredentialOwnerUserId ?? null,
            credentialSource: params.llmCredentialSource ?? null,
          },
          scope: {
            id: runScope?.scopeId ?? null,
            source: runScope?.scopeSource ?? null,
            issueKey: params.issueKey ?? null,
            userId: params.userId ?? params.chat?.userId ?? null,
            teamId: params.teamId ?? null,
          },
          workflow: {
            runId: rootWorkflowRunId,
            name: params.mcpWorkflowRun?.workflowName ?? null,
            rootName: params.mcpWorkflowRun?.rootWorkflowName ?? null,
            executingName: params.mcpWorkflowRun?.executingWorkflowName ?? null,
            nodeId: params.mcpWorkflowRun?.nodeId ?? null,
            stepAttemptId: params.mcpWorkflowRun?.stepAttemptId ?? null,
            executionPhase: params.mcpWorkflowRun?.executionPhase ?? null,
          },
        }),
      });
      result = await this.llm.run(params.prompt, context);
      continuation = this.continuations.normalizeOutcome(continuationRequest, result);
      continuationSnapshot = result.continuationSnapshot;
      this.continuations.assertSnapshotMatchesOutcome(
        continuationBinding,
        continuation,
        continuationSnapshot,
      );
    } catch (error) {
      await flushProgressEvents();
      await this.persistActionEvents({
        workflowRunId: rootWorkflowRunId,
        runId: runHandle.id,
        agentName: params.agentName,
        events: liveActionEvents,
        ...(params.mcpToolDefinitions
          ? {toolDefinitions: params.mcpToolDefinitions}
          : {}),
        ...(params.mcpWorkflowRun?.executionPhase
          ? {executionPhase: params.mcpWorkflowRun.executionPhase}
          : {}),
        ...(params.mcpWorkflowRun?.rootWorkflowName
          ? {rootWorkflowName: params.mcpWorkflowRun.rootWorkflowName}
          : {}),
        ...(params.mcpWorkflowRun?.executingWorkflowName
          ? {executingWorkflowName: params.mcpWorkflowRun.executingWorkflowName}
          : {}),
      });
      const elapsed = formatDuration(Date.now() - startedAt);
      this.recordLlmRequestMetric(params, runScope, 'failure', errorType(error));
      await this.notifyProgress(params.progress?.onFailed, {
        ...progressScope,
        error,
      }, runHandle.id);
      this.logger.warn(
        `✖ agent="${params.agentName}" run=${runHandle.id ?? '?'} failed after ${elapsed}: ${errorType(error)} — ${toErrorMessage(error)}`,
      );
      try {
        await this.runs.finishRun(
          runHandle.id,
          'failed',
          runHandle.sessionId,
          null,
          null,
          error,
        );
      } catch (cleanupError) {
        this.logger.warn(
          `Failed to mark run ${runHandle.id ?? 'unknown'} as failed for ${params.agentName}: ${toErrorMessage(cleanupError)}`,
        );
      }
      throw error;
    }
    await flushProgressEvents();
    const outputValidationError = params.validateOutput?.(result.output) ?? null;
    if (outputValidationError !== null) {
      await this.notifyProgress(params.progress?.onFailed, {
        ...progressScope,
        error: outputValidationError,
      }, runHandle.id);
      const elapsed = formatDuration(Date.now() - startedAt);
      this.recordLlmRequestMetric(params, runScope, 'failure', errorType(outputValidationError));
      this.logger.warn(
        `✖ agent="${params.agentName}" run=${runHandle.id ?? '?'} invalid output after ${elapsed}: ${toErrorMessage(outputValidationError)}`,
      );
      this.recordLlmTokenUsageMetric(params, runScope, result.tokenUsage ?? null);
      await this.persistActionEvents({
        workflowRunId: rootWorkflowRunId,
        runId: runHandle.id,
        agentName: params.agentName,
        events: result.events?.length ? result.events : liveActionEvents,
        ...(params.mcpToolDefinitions
          ? {toolDefinitions: params.mcpToolDefinitions}
          : {}),
        ...(params.mcpWorkflowRun?.executionPhase
          ? {executionPhase: params.mcpWorkflowRun.executionPhase}
          : {}),
        ...(params.mcpWorkflowRun?.rootWorkflowName
          ? {rootWorkflowName: params.mcpWorkflowRun.rootWorkflowName}
          : {}),
        ...(params.mcpWorkflowRun?.executingWorkflowName
          ? {executingWorkflowName: params.mcpWorkflowRun.executingWorkflowName}
          : {}),
      });
      await this.runs.finishRun(
        runHandle.id,
        'failed',
        continuationId(continuation),
        result.tokenUsage ?? null,
        result.output,
        outputValidationError,
      );
      return {
        output: result.output,
        sessionId: continuationId(continuation),
        runId: runHandle.id,
        tokenUsage: result.tokenUsage ?? null,
        outputValidationError,
        continuation,
        ...(continuationSnapshot ? {continuationSnapshot} : {}),
        ...(result.turnDirective ? {turnDirective: result.turnDirective} : {}),
      };
    }
    this.recordLlmTokenUsageMetric(params, runScope, result.tokenUsage ?? null);
    await this.persistActionEvents({
      workflowRunId: rootWorkflowRunId,
      runId: runHandle.id,
      agentName: params.agentName,
      events: result.events?.length ? result.events : liveActionEvents,
      ...(params.mcpToolDefinitions
        ? {toolDefinitions: params.mcpToolDefinitions}
        : {}),
      ...(params.mcpWorkflowRun?.executionPhase
        ? {executionPhase: params.mcpWorkflowRun.executionPhase}
        : {}),
      ...(params.mcpWorkflowRun?.rootWorkflowName
        ? {rootWorkflowName: params.mcpWorkflowRun.rootWorkflowName}
        : {}),
      ...(params.mcpWorkflowRun?.executingWorkflowName
        ? {executingWorkflowName: params.mcpWorkflowRun.executingWorkflowName}
        : {}),
    });

    const completionEvent = toAgentRunCompletedEvent({
      params: {...params, output: result.output},
      runScope,
      rootWorkflowRunId,
      workflowNodeId: params.mcpWorkflowRun?.nodeId ?? null,
      workflowStepAttemptId: params.mcpWorkflowRun?.stepAttemptId ?? null,
      runId: runHandle.id,
      completedContinuationId: continuationId(continuation),
      continuationSnapshot,
    });
    try {
      const completedPersisted = await this.runs.finishRun(
        runHandle.id,
        'completed',
        continuationId(continuation),
        result.tokenUsage ?? null,
        result.output,
        undefined,
        completionEvent ?? undefined,
        {
          mode: params.mode,
          memoryFormationPolicy: params.memoryFormationPolicy,
        },
      );
      if (completedPersisted && completionEvent !== null) {
        await this.publishRunCompleted(completionEvent);
      }
    } catch (error) {
      await this.notifyProgress(params.progress?.onFailed, {
        ...progressScope,
        error,
      }, runHandle.id);
      this.recordLlmRequestMetric(params, runScope, 'failure', errorType(error));
      const elapsed = formatDuration(Date.now() - startedAt);
      this.logger.warn(
        `✖ agent="${params.agentName}" run=${runHandle.id ?? '?'} completion persistence failed after ${elapsed}: ${errorType(error)} — ${toErrorMessage(error)}`,
      );
      throw error;
    }
    await this.notifyProgress(params.progress?.onCompleted, {
      ...progressScope,
      tokenUsage: result.tokenUsage ?? null,
    }, runHandle.id);
    const elapsed = formatDuration(Date.now() - startedAt);
    this.recordLlmRequestMetric(params, runScope, 'success');
    this.logger.log(
      `✓ agent="${params.agentName}" run=${runHandle.id ?? '?'} done in ${elapsed}${formatTokenSummary(result.tokenUsage)}${formatContinuationSummary(sourceContinuationId, continuation)}`,
    );
    return {
      output: result.output,
      sessionId: continuationId(continuation),
      runId: runHandle.id,
      tokenUsage: result.tokenUsage ?? null,
      outputValidationError: null,
      continuation,
      ...(continuationSnapshot ? {continuationSnapshot} : {}),
      ...(result.turnDirective ? {turnDirective: result.turnDirective} : {}),
    };
  }

  resolveRunScope(
    issueKey?: string,
    scopeId?: string,
    scopeSource?: RunScopeSource,
  ): {scopeId: string; scopeSource: RunScopeSource} | null {
    return resolveRunScopeUtil(issueKey, scopeId, scopeSource);
  }

  private async findSessionId(
    context: {
      agent: string;
      issueKey?: string;
      scopeId?: string;
      scopeSource?: RunScopeSource;
      continuationAccess?: LlmContinuationAccess;
    },
  ): Promise<string | null> {
    if ((!context.issueKey && !context.scopeId) || context.continuationAccess === undefined) {
      return null;
    }
    return await this.sessionService.findSessionId({
      ...context,
      continuationAccess: context.continuationAccess,
    });
  }

  private async startRun(
    scope: RunLifecycleScope,
    sessionId: string | null,
    parentRunId?: number | null,
    prompt?: string | null,
    instructionBundle?: LlmInstructionBundle | null,
  ): Promise<RunHandle> {
    const id = await this.runs.startRun(scope, sessionId, parentRunId, prompt, instructionBundle);
    return {id, sessionId};
  }

  private bindRawTraceRecorder(
    runId: number | null,
    workflowRunId: string | null,
  ): LlmRawTraceRecorder | undefined {
    const rawTraceEvents = this.rawTraceEvents;
    if (!rawTraceEvents || (runId === null && workflowRunId === null)) {
      return undefined;
    }
    return async (input): Promise<void> => {
      await rawTraceEvents.append({
        runId,
        workflowRunId,
        ...input,
      });
    };
  }

  private recordLlmRequestMetric(
    params: AgentLifecycleExecuteParams,
    runScope: {scopeId: string; scopeSource: RunScopeSource} | null,
    status: 'success' | 'failure',
    errorTypeValue?: string,
  ): void {
    this.metrics.recordLlmRequest({
      agentName: params.agentName,
      provider: params.provider,
      model: params.model,
      mode: params.mode,
      teamId: params.teamId,
      slackTeamId: params.chat?.teamId ?? undefined,
      scopeSource: runScope?.scopeSource,
      credentialSource: params.llmCredentialSource,
      status,
      errorType: errorTypeValue,
    });
  }

  private recordLlmTokenUsageMetric(
    params: AgentLifecycleExecuteParams,
    runScope: {scopeId: string; scopeSource: RunScopeSource} | null,
    tokenUsage: RunTokenUsage | null,
  ): void {
    this.metrics.recordLlmTokenUsage({
      agentName: params.agentName,
      provider: params.provider,
      model: params.model,
      mode: params.mode,
      teamId: params.teamId,
      slackTeamId: params.chat?.teamId ?? undefined,
      scopeSource: runScope?.scopeSource,
      credentialSource: params.llmCredentialSource,
      tokenUsage,
    });
  }

  private async persistActionEvents(input: {
    workflowRunId: string | null | undefined;
    runId: number | null;
    agentName: string;
    events: readonly LlmExecutionEvent[] | undefined;
    toolDefinitions?: readonly McpToolDefinition[];
    executionPhase?: string;
    rootWorkflowName?: string | null;
    executingWorkflowName?: string | null;
  }): Promise<void> {
    if (!input.workflowRunId || input.runId === null || !input.events?.length) return;
    try {
      await this.actionEvents.recordLlmEvents(input);
    } catch (error) {
      this.logger.warn(
        `Failed to persist action events for run ${input.runId}: ${toErrorMessage(error)}`,
      );
    }
  }

  private async notifyProgress<T>(
    handler: ((input: T) => Promise<void> | void) | undefined,
    input: T,
    runId: number | null,
  ): Promise<void> {
    if (!handler) return;
    try {
      await handler(input);
    } catch (error) {
      this.logger.warn(
        `Failed to publish progress update for run ${runId ?? 'unknown'}: ${toErrorMessage(error)}`,
      );
    }
  }

  private async publishRunCompleted(event: AgentRunCompletedEvent): Promise<void> {
    try {
      await this.events.emitAsync(AGENT_RUN_COMPLETED_EVENT, event);
    } catch (error) {
      this.logger.warn(
        `Failed to publish completion event for run ${event.runId}: ${toErrorMessage(error)}`,
      );
    }
  }

  emitSubagentStart(parentRunId: number | null | undefined, agentName: string): void {
    if (parentRunId) this.events.emit('subagent.start', {parentRunId, agentName});
  }

  emitSubagentEnd(parentRunId: number | null | undefined, agentName: string, success: boolean): void {
    if (parentRunId) this.events.emit('subagent.end', {parentRunId, agentName, success});
  }
}

function bindProviderBudgetToAgentRun(
  providerBudget: LlmProviderBudgetHooks | undefined,
  agentRunId: number | null,
): LlmProviderBudgetHooks | undefined {
  if (!providerBudget) return undefined;
  return {
    reserve: (input) => providerBudget.reserve({...input, agentRunId}),
    settle: (attemptId, usage) => providerBudget.settle(attemptId, usage),
    release: (attemptId) => providerBudget.release(attemptId),
    chargeUnknown: (attemptId) => providerBudget.chargeUnknown(attemptId),
  };
}

function formatRunSummary(
  params: AgentLifecycleExecuteParams,
  runHandle: RunHandle,
  runScope: {scopeId: string; scopeSource: RunScopeSource} | null,
  continuationRequest: ContinuationRequest,
): string {
  const parts: string[] = [
    `agent="${params.agentName}"`,
    `run=${runHandle.id ?? '?'}`,
    `mode=${params.mode}`,
    `provider=${params.provider ?? 'default'}`,
    `continuation=${continuationRequest.kind}`,
  ];
  if (params.llmCredentialSource) {
    const creds = params.llmCredentialSource === 'team' && params.llmCredentialOwnerUserId
      ? `team(via ${params.llmCredentialOwnerUserId})`
      : params.llmCredentialSource;
    parts.push(`creds=${creds}`);
  }
  if (params.chat?.userId) {
    parts.push(`user=${params.chat.userId}`);
  }
  if (runScope?.scopeId) {
    parts.push(`scope=${runScope.scopeId}`);
  }
  if (params.parentRunId) {
    parts.push(`parent=${params.parentRunId}`);
  }
  return parts.join(' ');
}

function formatTokenSummary(usage: {inputTokens: number | null; cachedInputTokens: number | null; outputTokens: number | null} | null | undefined): string {
  if (!usage) return '';
  const segments: string[] = [];
  if (usage.inputTokens != null) {
    segments.push(usage.cachedInputTokens != null
      ? `in:${usage.inputTokens}(${usage.cachedInputTokens} cached)`
      : `in:${usage.inputTokens}`);
  }
  if (usage.outputTokens != null) segments.push(`out:${usage.outputTokens}`);
  return segments.length > 0 ? ` tokens=${segments.join(',')}` : '';
}

function formatContinuationSummary(
  sourceContinuationId: string | null,
  outcome: ContinuationOutcome,
): string {
  const resultContinuationId = continuationId(outcome);
  return ` continuation=${outcome.kind} changed=${String(sourceContinuationId !== resultContinuationId)}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.round(seconds % 60);
  return `${minutes}m${remainder.toString().padStart(2, '0')}s`;
}
