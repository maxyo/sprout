import type {LlmCredentialSource, ManagedRuntimeNetwork, RunMode, RunScopeSource, RunTokenUsage} from '../../../../shared/contracts/app.types';
import type {LlmExecutionEvent} from '../executors/cli/stream-events';
import type {AgentConfig, AgentRuntimeMount} from '../../../agent-configs/schemas/agent-config.schema';
import type {McpToolGrant, McpWorkflowRunContext} from '@sprout/sdk';
import type {WorkflowCredentialSelection} from '../../../identity/auth/team-credential.types';
import type {BoundIntegrationCredentials} from '../../../identity/auth/user-context';
import type {ResolvedExternalMcpServer} from '../../../../shared/contracts/app.types';
import type {WorkflowLlmProviderParameters} from './workflow-llm-decision';
import type {
  McpRuntimeToolBudgetHooks,
  McpSocketHandler,
  McpToolDefinition,
} from '../../../mcp/contracts/mcp-tool.types';
import type {AgentToolMode} from '../../../mcp/tools/tool-mode';
import type {
  ContinuationBinding,
  ContinuationOutcome,
  ContinuationRequest,
} from '../continuations/continuation.contracts';
import type {
  LlmContinuationExpiryPolicy,
  LlmContinuationResultSnapshot,
} from '../sessions/llm-continuation.types';
import {
  LlmRawTraceJsonValueSchema,
  type LlmRawTraceEventKind,
  type LlmRawTraceJsonValue,
  type LlmRawTraceRuntime,
} from '../raw-trace/llm-raw-trace.contracts';
import type {ToolTurnDirective} from '../../../mcp/server/tool-turn-directive';
import type {MemoryEvidenceRegistry} from '../../../../shared/contracts/memory-evidence';
export type {
  ContinuationBinding,
  ContinuationOutcome,
  ContinuationPolicy,
  ContinuationRequest,
} from '../continuations/continuation.contracts';
export type LlmRunResult = {
  output: string;
  sessionId: string | null;
  continuation?: ContinuationOutcome;
  continuationSnapshot?: LlmContinuationResultSnapshot;
  tokenUsage?: RunTokenUsage;
  events?: LlmExecutionEvent[];
  turnDirective?: ToolTurnDirective;
};
export interface LlmExecutor {
  run(
    prompt: string,
    context: LlmRunContext,
  ): Promise<LlmRunResult>;
  shutdown?(): Promise<void>;
}
export type LlmProviderBudgetHooks = {
  reserve(input: {provider: string | null; model: string | null; reasoningEffort: string | null; mode: RunMode; maxInputTokens: number | null; maxOutputTokens: number | null; retry: number; agentRunId?: number | null}): Promise<{attemptId: string}>;
  settle(attemptId: string, usage: RunTokenUsage): Promise<void>;
  release(attemptId: string): Promise<void>;
  chargeUnknown(attemptId: string): Promise<void>;
};
export type LlmRawTraceRecordInput = Readonly<{
  exchangeId: string | null;
  kind: LlmRawTraceEventKind;
  sessionId: string | null;
  provider: string | null;
  model: string | null;
  runtime: LlmRawTraceRuntime | null;
  payload: LlmRawTraceJsonValue;
}>;
export type LlmRawTraceRecorder = (
  input: LlmRawTraceRecordInput,
) => Promise<void>;
export class LlmRawTraceCaptureError extends Error {
  constructor(
    readonly phase: 'request' | 'response',
    readonly captureError: unknown,
  ) {
    super(`Failed to persist the raw LLM provider ${phase} trace.`);
    this.name = 'LlmRawTraceCaptureError';
  }
}
export type LlmRunContext = {
  onMemoryContextDelivery?: () => Promise<void>;
  onMemoryToolReplay?: (toolName: string, result: unknown, deliveryId: string, originInvocationId?: string) => Promise<void>;
  agent: string;
  onEvent?: (event: LlmExecutionEvent) => void;
  signal?: AbortSignal;
  systemPrompt?: string;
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
  scopeId?: string;
  scopeSource?: RunScopeSource;
  issueKey?: string;
  userId?: string | null;
  sessionId?: string | null;
  continuation?: ContinuationRequest;
  continuationBinding?: ContinuationBinding;
  continuationExpiryPolicy?: LlmContinuationExpiryPolicy;
  accessToken?: string;
  llmCredentialOwnerUserId?: string;
  llmCredentialSource?: LlmCredentialSource;
  teamId?: string | null;
  mcpToolNames?: string[];
  externalMcpServers?: ResolvedExternalMcpServer[];
  chatChannel?: 'slack' | 'telegram';
  chatExternalUserId?: string | null;
  chatIsDirectMessage?: boolean;
  slackChannelId?: string;
  slackThreadTs?: string;
  slackUserId?: string;
  slackTeamId?: string;
  parentRunId?: number | null;
  memoryEvidenceRegistry?: MemoryEvidenceRegistry;
  runtimeCwd?: string;
  runtimeMcplsEnabled?: boolean;
  runtimeMounts?: readonly AgentRuntimeMount[];
  runtimeNetwork?: ManagedRuntimeNetwork;
  mcpSocketHandler?: McpSocketHandler;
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
  providerBudget?: LlmProviderBudgetHooks;
  rawTraceRecorder?: LlmRawTraceRecorder;
};

export function toLlmRawTraceJsonValue(value: unknown): LlmRawTraceJsonValue {
  const serialized = JSON.stringify(value) as string | undefined;
  if (typeof serialized !== 'string') {
    throw new TypeError('Raw LLM trace payload is not JSON-compatible.');
  }
  return LlmRawTraceJsonValueSchema.parse(JSON.parse(serialized) as unknown);
}

export function serializeLlmRawTraceError(error: unknown): LlmRawTraceJsonValue {
  return LlmRawTraceJsonValueSchema.parse(
    normalizeRawTraceErrorValue(error, new Set<object>()),
  );
}

function normalizeRawTraceErrorValue(
  value: unknown,
  ancestors: Set<object>,
): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'undefined') return null;
  if (typeof value === 'symbol' || typeof value === 'function') return String(value);
  if (ancestors.has(value)) return '[Circular]';
  const nestedAncestors = new Set(ancestors).add(value);
  if (Array.isArray(value)) {
    return value.map((item) => normalizeRawTraceErrorValue(item, nestedAncestors));
  }
  if (value instanceof Date) return value.toISOString();

  const normalized: Record<string, unknown> = {};
  if (value instanceof Error) {
    normalized.name = value.name;
    normalized.message = value.message;
    normalized.stack = value.stack ?? null;
  }
  for (const propertyName of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, propertyName);
    if (!descriptor || !('value' in descriptor)) continue;
    normalized[propertyName] = normalizeRawTraceErrorValue(
      descriptor.value,
      nestedAncestors,
    );
  }
  return normalized;
}
