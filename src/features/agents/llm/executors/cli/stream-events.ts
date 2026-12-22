import type {RunTokenUsage} from '../../../../../shared/contracts/app.types';
import type {WorkspaceInspection} from '../runtime/workspace-inspection';
export type CliProvider = 'codex' | 'claude';
export type CliToolKind = 'command_execution' | 'mcp_tool_call' | 'tool_use' | 'unknown';
export type CliMcpIdentity = {server: string; operation: string};
export type CliEventBase = {provider: CliProvider; timestamp: string | null; raw: Record<string, unknown>};
export type CliSessionStartedEvent = CliEventBase & {kind: 'session_started'; sessionId: string};
export type CliSystemInitEvent = CliEventBase & {
  kind: 'system_init'; sessionId: string | null; model: string | null; cwd: string | null; tools: string[];
};
export type CliTurnStartedEvent = CliEventBase & {kind: 'turn_started'};
export type CliTurnCompletedEvent = CliEventBase & {kind: 'turn_completed'; tokenUsage: RunTokenUsage | null};
export type CliReasoningEvent = CliEventBase & {kind: 'reasoning'; text: string};
export type CliAgentMessageEvent = CliEventBase & {kind: 'agent_message'; text: string};
export type CliToolCallStartedEvent = CliEventBase & {
  kind: 'tool_call_started'; toolKind: CliToolKind; toolName: string; toolId: string | null;
  input: unknown; mcpIdentity?: CliMcpIdentity | null;
};
export type CliToolCallCompletedEvent = CliEventBase & {
  kind: 'tool_call_completed'; toolKind: CliToolKind; toolName: string; toolId: string | null;
  output: unknown; exitCode: number | null; status: string | null; isError?: boolean; mcpIdentity?: CliMcpIdentity | null;
};
export type CliToolResultEvent = CliEventBase & {
  kind: 'tool_result'; toolId: string | null; output: unknown; isError: boolean; mcpIdentity?: CliMcpIdentity | null;
};
export type CliRateLimitEvent = CliEventBase & {kind: 'rate_limit'};
export type CliResultEnvelopeEvent = CliEventBase & {
  kind: 'result_envelope'; isError: boolean; finalText: string | null; sessionId: string | null; tokenUsage: RunTokenUsage | null;
};
export type CliWorkspaceInspectionEvent = CliEventBase & {kind: 'workspace_inspection'; inspection: WorkspaceInspection};
export type CliUnknownEvent = CliEventBase & {kind: 'unknown'};
export type CliRuntimeFailureEvent = CliEventBase & {
  kind: 'runtime_failure';
  failureType: 'policy_denied' | 'oom' | 'timeout' | 'quota' | 'network_denied' | 'unsupported_capability' | 'unknown';
};
export type LlmExecutionEvent =
  | CliSessionStartedEvent | CliSystemInitEvent | CliTurnStartedEvent | CliTurnCompletedEvent
  | CliReasoningEvent | CliAgentMessageEvent | CliToolCallStartedEvent | CliToolCallCompletedEvent
  | CliToolResultEvent | CliRateLimitEvent | CliResultEnvelopeEvent | CliWorkspaceInspectionEvent
  | CliRuntimeFailureEvent | CliUnknownEvent;
export type CliStreamParseResult = {
  events: LlmExecutionEvent[]; finalText: string | null; sessionId: string | null; tokenUsage: RunTokenUsage | null;
};
