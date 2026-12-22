import {channel} from 'node:diagnostics_channel';
import {z} from 'zod';

export const AGENT_RUNTIME_DIAGNOSTICS_CHANNEL = 'sprout.agent.runtime.diagnostics';
const diagnosticChannel = channel(AGENT_RUNTIME_DIAGNOSTICS_CHANNEL);
const MAX_STDERR_SCAN_CHARS = 64 * 1024;
export const MAX_DIAGNOSTIC_TOOL_NAMES = 128;
const TransportCodeSchema = z.enum(['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH',
    'EHOSTUNREACH', 'ENOENT', 'EACCES', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']);
const WarningCodeSchema = z.enum(['startup_failed', 'handshake_failed', 'tool_listing_failed',
    'connection_failed', 'timeout', 'warning']);
export const McpStderrSummarySchema = z.object({
    totalBytes: z.number().int().nonnegative(),
    scannedChars: z.number().int().nonnegative().max(MAX_STDERR_SCAN_CHARS),
    truncated: z.boolean(),
    relevantLines: z.number().int().nonnegative(),
    warnings: z.array(z.object({
        code: WarningCodeSchema,
        server: z.enum(['sprout', 'mcpls', 'unknown']),
        transportCodes: z.array(TransportCodeSchema).max(TransportCodeSchema.options.length),
    }).strict()).max(16),
}).strict();
export type McpStderrSummary = z.infer<typeof McpStderrSummarySchema>;

const EventBaseSchema = z.object({runId: z.number().int().positive().nullable()});
export const AgentRuntimeDiagnosticEventSchema = z.discriminatedUnion('kind', [
    EventBaseSchema.extend({
        kind: z.literal('cli_process_completed'), provider: z.enum(['codex', 'claude']),
        exitCode: z.number().int().nullable(), stderr: McpStderrSummarySchema,
    }).strict(),
    EventBaseSchema.extend({kind: z.enum(['mcp_socket_attached', 'mcp_initialized'])}).strict(),
    EventBaseSchema.extend({
        kind: z.literal('mcp_tools_list_served'),
        toolCount: z.number().int().nonnegative(),
        toolNames: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/u)).max(MAX_DIAGNOSTIC_TOOL_NAMES),
        truncated: z.boolean(),
    }).strict(),
]);
export type AgentRuntimeDiagnosticEvent = z.infer<typeof AgentRuntimeDiagnosticEventSchema>;

export function summarizeMcpStderr(stderr: string): McpStderrSummary {
    const truncated = stderr.length > MAX_STDERR_SCAN_CHARS;
    const scanned = truncated
        ? `${stderr.slice(0, MAX_STDERR_SCAN_CHARS / 2)}${stderr.slice(-MAX_STDERR_SCAN_CHARS / 2)}`
        : stderr;
    const warnings: McpStderrSummary['warnings'] = [];
    let relevantLines = 0;
    for (const line of scanned.split(/\r?\n/u)) {
        if (!/\bmcp\b|mcp[_:.-]/iu.test(line)
            || !/warn|error|fail|timed?\s*out|timeout|unavailable|denied/iu.test(line)) continue;
        relevantLines += 1;
        if (warnings.length >= 16) continue;
        const code: z.infer<typeof WarningCodeSchema> = /handshake/iu.test(line) ? 'handshake_failed'
            : /tools?[/ _-]list|list.*tools/iu.test(line) ? 'tool_listing_failed'
            : /start|initializ/iu.test(line) ? 'startup_failed'
            : /connect|transport/iu.test(line) ? 'connection_failed'
            : /timed?\s*out|timeout/iu.test(line) ? 'timeout' : 'warning';
        warnings.push({code,
            server: /\bsprout\b/u.test(line) ? 'sprout' : /\bmcpls\b/u.test(line) ? 'mcpls' : 'unknown',
            transportCodes: TransportCodeSchema.options.filter((value) => line.includes(value)),
        });
    }
    return {totalBytes: Buffer.byteLength(stderr, 'utf8'), scannedChars: scanned.length,
        truncated: truncated || relevantLines > warnings.length, relevantLines, warnings};
}

export function publishCliProcessDiagnostic(input: {
    runId: number | null;
    provider: 'codex' | 'claude';
    exitCode: number | null;
    stderr: string;
}): void {
    if (!diagnosticChannel.hasSubscribers) return;
    publish({kind: 'cli_process_completed', ...input, stderr: summarizeMcpStderr(input.stderr)});
}

export function publishMcpRuntimeDiagnostic(
    runId: number | null,
    kind: 'mcp_socket_attached' | 'mcp_initialized' | 'mcp_tools_list_served',
    toolNames: readonly string[] = [],
): void {
    if (!diagnosticChannel.hasSubscribers) return;
    if (kind !== 'mcp_tools_list_served') { publish({runId, kind}); return; }
    const names = toolNames.filter((name) => /^[A-Za-z0-9_.-]{1,128}$/u.test(name))
        .slice(0, MAX_DIAGNOSTIC_TOOL_NAMES);
    publish({runId, kind, toolCount: toolNames.length, toolNames: names,
        truncated: names.length < toolNames.length});
}

function publish(event: AgentRuntimeDiagnosticEvent): void {
    const parsed = AgentRuntimeDiagnosticEventSchema.safeParse(event);
    if (parsed.success) diagnosticChannel.publish(parsed.data);
}
