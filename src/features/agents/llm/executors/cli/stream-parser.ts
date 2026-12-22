import type {RunTokenUsage} from '../../../../../shared/contracts/app.types';
import {isRecord} from '../../../../../shared/utils/unknown.utils';
import {parseTokenUsage} from '../../internal/token-usage';
import {normalizeOptionalString} from '../runtime/helpers';
import type {
    CliAgentMessageEvent,
    LlmExecutionEvent,
    CliMcpIdentity,
    CliProvider,
    CliRateLimitEvent,
    CliReasoningEvent,
    CliResultEnvelopeEvent,
    CliSessionStartedEvent,
    CliStreamParseResult,
    CliSystemInitEvent,
    CliToolCallCompletedEvent,
    CliToolCallStartedEvent,
    CliToolKind,
    CliToolResultEvent,
    CliTurnCompletedEvent,
    CliTurnStartedEvent,
    CliUnknownEvent,
} from './stream-events';
export function parseCodexStream(stdout: string): CliStreamParseResult {
    const events: LlmExecutionEvent[] = [];
    let finalText: string | null = null;
    let sessionId: string | null = null;
    let tokenUsage: RunTokenUsage | null = null;
    for (const parsed of iterJsonLines(stdout)) {
        const evt = normalizeCodexEvent(parsed);
        if (!evt) continue;
        events.push(evt);
        switch (evt.kind) {
            case 'session_started':
                sessionId = evt.sessionId;
                break;
            case 'turn_completed':
                if (evt.tokenUsage) tokenUsage = evt.tokenUsage;
                break;
            case 'agent_message':
                finalText = evt.text;
                break;
            default:
                break;
        }
    }
    return {events, finalText, sessionId, tokenUsage};
}
export function parseCliStreamLine(outputMode: string, line: string): LlmExecutionEvent | null {
    return parseCliStreamEventsLine(outputMode, line)[0] ?? null;
}
export function parseCliStreamEventsLine(outputMode: string, line: string): LlmExecutionEvent[] {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) return [];
    const parsed = safeJsonParse(trimmed);
    if (!isRecord(parsed)) return [];
    if (outputMode === 'codex_jsonl') {
        const event = normalizeCodexEvent(parsed);
        return event ? [event] : [];
    }
    if (outputMode === 'claude_json') return normalizeClaudeEvents(parsed);
    return [];
}
function makeUnknownEvent(
    provider: CliProvider,
    timestamp: string | null,
    raw: Record<string, unknown>,
): CliUnknownEvent {
    return {
        kind: 'unknown',
        provider,
        timestamp,
        raw,
    };
}
function normalizeCodexEvent(parsed: Record<string, unknown>): LlmExecutionEvent | null {
    const type = typeof parsed.type === 'string' ? parsed.type : null;
    const timestamp = normalizeOptionalString(parsed.timestamp);
    const raw = parsed;
    if (type === 'thread.started') {
        const threadId = normalizeOptionalString(parsed.thread_id);
        if (!threadId) return null;
        const event: CliSessionStartedEvent = {
            kind: 'session_started',
            provider: 'codex',
            timestamp,
            sessionId: threadId,
            raw,
        };
        return event;
    }
    if (type === 'turn.started') {
        const event: CliTurnStartedEvent = {
            kind: 'turn_started',
            provider: 'codex',
            timestamp,
            raw,
        };
        return event;
    }
    if (type === 'turn.completed') {
        const event: CliTurnCompletedEvent = {
            kind: 'turn_completed',
            provider: 'codex',
            timestamp,
            tokenUsage: parseTokenUsage(parsed.usage),
            raw,
        };
        return event;
    }
    if (type === 'item.started' || type === 'item.completed') {
        return normalizeCodexItem(type, parsed, timestamp);
    }
    return makeUnknownEvent('codex', timestamp, raw);
}
function normalizeCodexItem(
    eventType: 'item.started' | 'item.completed',
    parsed: Record<string, unknown>,
    timestamp: string | null,
): LlmExecutionEvent | null {
    const item = isRecord(parsed.item) ? parsed.item : null;
    if (!item) return null;
    const itemType = typeof item.type === 'string' ? item.type : null;
    const raw = parsed;
    if (itemType === 'agent_message' && eventType === 'item.completed') {
        const text = extractAgentMessageText(item);
        if (!text) return null;
        const event: CliAgentMessageEvent = {
            kind: 'agent_message',
            provider: 'codex',
            timestamp,
            text,
            raw,
        };
        return event;
    }
    if (itemType === 'reasoning' && eventType === 'item.completed') {
        const text = extractAgentMessageText(item);
        if (!text) return null;
        const event: CliReasoningEvent = {
            kind: 'reasoning',
            provider: 'codex',
            timestamp,
            text,
            raw,
        };
        return event;
    }
    const isToolItem = itemType === 'command_execution' || itemType === 'mcp_tool_call';
    if (!isToolItem) {
        return makeUnknownEvent('codex', timestamp, raw);
    }
    const toolKind: CliToolKind = itemType === 'command_execution'
        ? 'command_execution'
        : 'mcp_tool_call';
    const toolId = normalizeOptionalString(item.id);
    const mcpIdentity = itemType === 'mcp_tool_call'
        ? extractCodexMcpIdentity(item)
        : null;
    const toolName = itemType === 'command_execution'
        ? 'shell'
        : (normalizeOptionalString(item.tool ?? item.name) ?? 'mcp_tool_call');
    if (eventType === 'item.started') {
        const event: CliToolCallStartedEvent = {
            kind: 'tool_call_started',
            provider: 'codex',
            timestamp,
            toolKind,
            toolName,
            toolId,
            input: itemType === 'command_execution'
                ? (item.command ?? null)
                : (item.input ?? item.arguments ?? null),
            mcpIdentity,
            raw,
        };
        return event;
    }
    const aggregatedOutput = typeof item.aggregated_output === 'string'
        ? item.aggregated_output
        : null;
    const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
    const status = normalizeOptionalString(item.status);
    const mcpError = itemType === 'mcp_tool_call' && item.error !== null && item.error !== undefined;
    const isError = mcpError
        || (exitCode !== null && exitCode !== 0)
        || status === 'failed'
        || status === 'error';
    const event: CliToolCallCompletedEvent = {
        kind: 'tool_call_completed',
        provider: 'codex',
        timestamp,
        toolKind,
        toolName,
        toolId,
        output: itemType === 'command_execution'
            ? aggregatedOutput
            : (item.result ?? item.error ?? null),
        exitCode,
        status,
        isError,
        mcpIdentity,
        raw,
    };
    return event;
}
export function parseClaudeStream(stdout: string): CliStreamParseResult {
    const events: LlmExecutionEvent[] = [];
    const mcpIdentityByToolId = new Map<string, CliMcpIdentity>();
    let terminalEnvelope: CliResultEnvelopeEvent | null = null;
    let finalText: string | null = null;
    let sessionId: string | null = null;
    let tokenUsage: RunTokenUsage | null = null;
    if (!stdout.trim()) return {events, finalText, sessionId, tokenUsage};
    for (const parsed of iterJsonLines(stdout)) {
        const lineEvents = normalizeClaudeEvents(parsed);
        const lineText: string[] = [];
        for (const lineEvent of lineEvents) {
            const evt = pairClaudeMcpIdentity(lineEvent, mcpIdentityByToolId);
            events.push(evt);
            switch (evt.kind) {
                case 'system_init':
                    if (evt.sessionId) sessionId = evt.sessionId;
                    break;
                case 'agent_message':
                    lineText.push(evt.text);
                    break;
                case 'result_envelope':
                    terminalEnvelope = evt;
                    if (evt.finalText !== null) finalText = evt.finalText;
                    if (evt.sessionId) sessionId = evt.sessionId;
                    if (evt.tokenUsage) tokenUsage = evt.tokenUsage;
                    break;
                default:
                    break;
            }
        }
        if (lineText.length > 0) finalText = lineText.join('');
    }
    if (terminalEnvelope) {
        finalText = terminalEnvelope.finalText;
        tokenUsage = terminalEnvelope.tokenUsage;
    }
    return {events, finalText, sessionId, tokenUsage};
}
export function isClaudeStructuredOutputRetryExhausted(stdout: string): boolean {
    for (const parsed of iterJsonLines(stdout)) {
        if (
            parsed.type === 'result'
            && (
                parsed.terminal_reason === 'structured_output_retry_exhausted'
                || parsed.subtype === 'error_max_structured_output_retries'
            )
        ) {
            return true;
        }
    }
    return false;
}
export function requireClaudeTerminalEnvelope(events: readonly LlmExecutionEvent[]): CliResultEnvelopeEvent {
    const terminalEnvelopes = events.filter(
        (event): event is CliResultEnvelopeEvent => event.kind === 'result_envelope',
    );
    const terminalEnvelope = terminalEnvelopes.at(-1);
    if (!terminalEnvelope) {
        throw new Error('Claude CLI exited with code 0 without a terminal result envelope.');
    }
    if (terminalEnvelopes.some((candidate) => claudeTerminalEnvelopesConflict(candidate, terminalEnvelope))) {
        throw new Error(
            `Claude CLI emitted ${terminalEnvelopes.length} conflicting terminal result envelopes.`,
        );
    }
    if (terminalEnvelope.isError) {
        throw new Error('Claude CLI terminal result envelope reported is_error=true.');
    }
    assertClaudeToolUsesCompleted(events);
    return terminalEnvelope;
}
function claudeTerminalEnvelopesConflict(
    left: CliResultEnvelopeEvent,
    right: CliResultEnvelopeEvent,
): boolean {
    if (left.isError !== right.isError || left.finalText !== right.finalText) return true;
    return left.sessionId !== null
        && right.sessionId !== null
        && left.sessionId !== right.sessionId;
}
function assertClaudeToolUsesCompleted(events: readonly LlmExecutionEvent[]): void {
    const seenToolIds = new Set<string>();
    const openToolIds = new Set<string>();
    for (const event of events) {
        if (event.kind === 'tool_call_started') {
            if (!event.toolId) {
                throw new Error('Claude CLI emitted a tool_use block without an ID.');
            }
            if (seenToolIds.has(event.toolId)) {
                throw new Error(`Claude CLI emitted duplicate tool_use ID: ${event.toolId}.`);
            }
            seenToolIds.add(event.toolId);
            openToolIds.add(event.toolId);
            continue;
        }
        if (event.kind === 'tool_result' && event.toolId) {
            openToolIds.delete(event.toolId);
        }
    }
    if (openToolIds.size === 0) return;
    const ids = [...openToolIds].slice(0, 20);
    const omitted = openToolIds.size - ids.length;
    const suffix = omitted > 0 ? ` (+${omitted} more)` : '';
    throw new Error(`Claude CLI exited with unresolved tool_use IDs: ${ids.join(', ')}${suffix}.`);
}
function pairClaudeMcpIdentity(
    event: LlmExecutionEvent,
    identities: Map<string, CliMcpIdentity>,
): LlmExecutionEvent {
    if (event.kind === 'tool_call_started' && event.toolId) {
        if (event.mcpIdentity) {
            identities.set(event.toolId, event.mcpIdentity);
        } else {
            identities.delete(event.toolId);
        }
        return event;
    }
    if (event.kind !== 'tool_result' || !event.toolId) return event;
    const mcpIdentity = identities.get(event.toolId);
    identities.delete(event.toolId);
    return mcpIdentity ? {...event, mcpIdentity} : event;
}
function normalizeClaudeEvents(parsed: Record<string, unknown>): LlmExecutionEvent[] {
    const type = typeof parsed.type === 'string' ? parsed.type : null;
    const timestamp = normalizeOptionalString(parsed.timestamp);
    const raw = parsed;
    if (type === 'stream_event' || parsed.is_partial === true || parsed.partial === true) {
        return [];
    }
    const systemSubtype = normalizeOptionalString(parsed.subtype);
    if (type === 'system' && (systemSubtype === null || systemSubtype === 'init')) {
        const event: CliSystemInitEvent = {
            kind: 'system_init',
            provider: 'claude',
            timestamp,
            sessionId: normalizeOptionalString(parsed.session_id),
            model: normalizeOptionalString(parsed.model),
            cwd: normalizeOptionalString(parsed.cwd),
            tools: extractClaudeToolList(parsed.tools),
            raw,
        };
        return [event];
    }
    if (type === 'system') {
        return [makeUnknownEvent('claude', timestamp, raw)];
    }
    if (type === 'rate_limit_event') {
        const event: CliRateLimitEvent = {
            kind: 'rate_limit',
            provider: 'claude',
            timestamp,
            raw,
        };
        return [event];
    }
    if (type === 'assistant') {
        return normalizeClaudeAssistant(parsed, timestamp);
    }
    if (type === 'user') {
        return normalizeClaudeUserMessage(parsed, timestamp);
    }
    if (type === 'result') {
        return [normalizeClaudeResultEnvelope(parsed)];
    }
    return [makeUnknownEvent('claude', timestamp, raw)];
}
function normalizeClaudeAssistant(
    parsed: Record<string, unknown>,
    timestamp: string | null,
): LlmExecutionEvent[] {
    const message = isRecord(parsed.message) ? parsed.message : null;
    const blocks = message && Array.isArray(message.content) ? message.content : [];
    if (blocks.length === 0) return [];
    const events: LlmExecutionEvent[] = [];
    for (const block of blocks) {
        if (!isRecord(block)) continue;
        if (block.type === 'thinking') {
            const text = normalizeContentText(block.thinking ?? block.text);
            if (!text) continue;
            const event: CliReasoningEvent = {
                kind: 'reasoning',
                provider: 'claude',
                timestamp,
                text,
                raw: parsed,
            };
            events.push(event);
            continue;
        }
        if (block.type === 'text') {
            const text = normalizeContentText(block.text);
            if (!text) continue;
            const event: CliAgentMessageEvent = {
                kind: 'agent_message',
                provider: 'claude',
                timestamp,
                text,
                raw: parsed,
            };
            events.push(event);
            continue;
        }
        if (block.type === 'tool_use') {
            const toolName = normalizeOptionalString(block.name) ?? 'tool_use';
            const mcpIdentity = extractClaudeMcpIdentity(toolName);
            const event: CliToolCallStartedEvent = {
                kind: 'tool_call_started',
                provider: 'claude',
                timestamp,
                toolKind: mcpIdentity ? 'mcp_tool_call' : 'tool_use',
                toolName,
                toolId: normalizeOptionalString(block.id),
                input: block.input ?? null,
                mcpIdentity,
                raw: parsed,
            };
            events.push(event);
        }
    }
    return events;
}
function normalizeClaudeUserMessage(
    parsed: Record<string, unknown>,
    timestamp: string | null,
): LlmExecutionEvent[] {
    const message = isRecord(parsed.message) ? parsed.message : null;
    const blocks = message && Array.isArray(message.content) ? message.content : [];
    const events: LlmExecutionEvent[] = [];
    for (const block of blocks) {
        if (!isRecord(block) || block.type !== 'tool_result') continue;
        const event: CliToolResultEvent = {
            kind: 'tool_result',
            provider: 'claude',
            timestamp,
            toolId: normalizeOptionalString(block.tool_use_id),
            output: block.content ?? null,
            isError: block.is_error === true,
            raw: parsed,
        };
        events.push(event);
    }
    return events;
}
function normalizeClaudeResultEnvelope(parsed: Record<string, unknown>): CliResultEnvelopeEvent {
    const isError = parsed.is_error === true;
    let finalText: string | null = null;
    if (isRecord(parsed.structured_output)) {
        finalText = JSON.stringify(parsed.structured_output);
    } else if (typeof parsed.result === 'string') {
        finalText = parsed.result;
    } else if (typeof parsed.output === 'string') {
        finalText = parsed.output;
    } else if (parsed.type === 'result' || 'result' in parsed || 'output' in parsed) {
        finalText = '';
    }
    return {
        kind: 'result_envelope',
        provider: 'claude',
        timestamp: null,
        isError,
        finalText,
        sessionId: normalizeOptionalString(parsed.session_id ?? parsed.sessionId),
        tokenUsage: parseTokenUsage(parsed.usage),
        raw: parsed,
    };
}
function extractCodexMcpIdentity(item: Record<string, unknown>): CliMcpIdentity | null {
    const server = normalizeOptionalString(item.server);
    const operation = normalizeOptionalString(item.tool ?? item.name);
    if (!server || !operation) return null;
    return {server, operation};
}
function extractClaudeMcpIdentity(toolName: string): CliMcpIdentity | null {
    const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
    if (!match) return null;
    const server = normalizeOptionalString(match[1]);
    const operation = normalizeOptionalString(match[2]);
    if (!server || !operation) return null;
    return {server, operation};
}
function extractClaudeToolList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    for (const entry of value) {
        if (typeof entry === 'string' && entry.length > 0) out.push(entry);
    }
    return out;
}
function normalizeContentText(value: unknown): string | null {
    if (typeof value !== 'string' || value.trim().length === 0) return null;
    return value;
}
function* iterJsonLines(stdout: string): IterableIterator<Record<string, unknown>> {
    for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (!trimmed.startsWith('{')) continue;
        const parsed = safeJsonParse(trimmed);
        if (!isRecord(parsed)) continue;
        yield parsed;
    }
}
function safeJsonParse(value: string): unknown {
    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
}
function extractAgentMessageText(item: Record<string, unknown>): string | null {
    const direct = normalizeOptionalString(item.text);
    if (direct) return direct;
    const message = extractTextPayload(item.message);
    if (message) return message;
    const summary = extractTextPayload(item.summary);
    if (summary) return summary;
    return extractTextPayload(item.content);
}
function extractTextPayload(value: unknown): string | null {
    if (typeof value === 'string') {
        return normalizeOptionalString(value);
    }
    if (Array.isArray(value)) {
        const parts = value
            .map((entry) => extractTextPayload(entry))
            .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
        if (parts.length === 0) return null;
        return parts.join('\n');
    }
    if (!isRecord(value)) return null;
    const text = normalizeOptionalString(value.text);
    if (text) return text;
    const content = extractTextPayload(value.content);
    if (content) return content;
    const message = extractTextPayload(value.message);
    if (message) return message;
    return extractTextPayload(value.parts);
}
