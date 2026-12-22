import {z} from 'zod';

export const MAX_TRANSPORT_EVENTS = 768;
export const MAX_TRANSPORT_ERROR_CHARS = 512 * 1024;
const MAX_ERROR_NODES = 64;
const MAX_ERROR_DEPTH = 8;

const TransportCodeSchema = z.enum([
    'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENETUNREACH',
    'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'ABORT_ERR',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_SOCKET', 'UND_ERR_ABORTED', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const TransportSyscallSchema = z.enum(['connect', 'read', 'write', 'getaddrinfo', 'getnameinfo']);
export const TransportErrorSummarySchema = z.object({
    phase: z.enum(['connect', 'dns', 'tls', 'pre_response', 'transport_read', 'stream', 'http', 'aborted', 'unknown']),
    codes: z.array(TransportCodeSchema).max(TransportCodeSchema.options.length),
    syscalls: z.array(TransportSyscallSchema).max(TransportSyscallSchema.options.length),
    httpStatus: z.number().int().min(100).max(599).nullable(),
    truncated: z.boolean(),
}).strict();
export type TransportErrorSummary = z.infer<typeof TransportErrorSummarySchema>;

export const TransportCursorSchema = z.object({eventId: z.number().int().nonnegative().safe()}).strict();
export const TransportSnapshotSchema = z.object({
    afterEventId: z.number().int().nonnegative().safe(),
    throughEventId: z.number().int().nonnegative().safe(),
    totalEvents: z.number().int().nonnegative().safe(),
    requestCount: z.number().int().nonnegative().safe(),
    responseCount: z.number().int().nonnegative().safe(),
    errorCount: z.number().int().nonnegative().safe(),
    truncated: z.boolean(),
    events: z.array(z.object({
        eventId: z.number().int().positive().safe(),
        runId: z.number().int().positive().safe().nullable(),
        physicalAttempt: z.number().int().positive().safe().nullable(),
        kind: z.enum(['provider_request', 'provider_response', 'provider_error']),
        error: TransportErrorSummarySchema.nullable(),
    }).strict()).max(MAX_TRANSPORT_EVENTS),
}).strict();
export type TransportSnapshot = z.infer<typeof TransportSnapshotSchema>;

export function summarizeTransportError(error: unknown): TransportErrorSummary {
    const codes = new Set<z.infer<typeof TransportCodeSchema>>();
    const syscalls = new Set<z.infer<typeof TransportSyscallSchema>>();
    const visited = new Set<object>();
    let httpStatus: number | null = null;
    let aborted = false;
    let stream = false;
    let truncated = false;
    const visit = (value: unknown, depth: number): void => {
        if (typeof value !== 'object' || value === null) return;
        if (visited.has(value)) return;
        if (depth > MAX_ERROR_DEPTH || visited.size >= MAX_ERROR_NODES) {
            truncated = true;
            return;
        }
        visited.add(value);
        const code = TransportCodeSchema.safeParse(own(value, 'code'));
        if (code.success) codes.add(code.data);
        const syscall = TransportSyscallSchema.safeParse(own(value, 'syscall'));
        if (syscall.success) syscalls.add(syscall.data);
        const name = own(value, 'name');
        aborted ||= name === 'AbortError' || name === 'AxAIServiceAbortedError';
        stream ||= name === 'AxAIServiceStreamTerminatedError';
        const context = own(value, 'context');
        if (typeof context === 'object' && context !== null) {
            const metrics = own(context, 'streamMetrics');
            stream ||= typeof metrics === 'object' && metrics !== null;
        }
        const status = own(value, 'status');
        if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
            httpStatus ??= status;
        }
        for (const key of ['originalError', 'cause', 'invocationError']) visit(own(value, key), depth + 1);
        const errors = own(value, 'errors');
        if (Array.isArray(errors)) {
            if (errors.length > MAX_ERROR_NODES) truncated = true;
            for (let i = 0; i < Math.min(errors.length, MAX_ERROR_NODES); i += 1) visit(own(errors, String(i)), depth + 1);
        }
    };
    visit(error, 0);
    const phase: TransportErrorSummary['phase'] = aborted || codes.has('ABORT_ERR') || codes.has('UND_ERR_ABORTED')
        ? 'aborted'
        : stream || codes.has('UND_ERR_BODY_TIMEOUT') ? 'stream'
        : syscalls.has('connect') || codes.has('UND_ERR_CONNECT_TIMEOUT') ? 'connect'
        : syscalls.has('getaddrinfo') || codes.has('EAI_AGAIN') || codes.has('ENOTFOUND') ? 'dns'
        : [...codes].some((code) => /CERT|TLS|SELF_SIGNED|SIGNATURE/u.test(code)) ? 'tls'
        : httpStatus !== null ? 'http'
        : codes.has('UND_ERR_HEADERS_TIMEOUT') ? 'pre_response'
        : syscalls.has('read') ? 'transport_read'
        : 'unknown';
    return TransportErrorSummarySchema.parse({phase, codes: [...codes].sort(), syscalls: [...syscalls].sort(), httpStatus, truncated});
}

export function summarizeTransportPayload(payload: string): TransportErrorSummary {
    if (payload.length > MAX_TRANSPORT_ERROR_CHARS) return unavailableSummary();
    try {
        const parsed: unknown = JSON.parse(payload);
        return summarizeTransportError(own(parsed, 'error'));
    } catch {
        return unavailableSummary();
    }
}

function unavailableSummary(): TransportErrorSummary {
    return {phase: 'unknown', codes: [], syscalls: [], httpStatus: null, truncated: true};
}

function own(value: unknown, key: string): unknown {
    if (typeof value !== 'object' || value === null) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}
