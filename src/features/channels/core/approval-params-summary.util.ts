export const MAX_APPROVAL_PARAMS_SUMMARY_CHARS = 10_400;
export const DEFAULT_APPROVAL_DETAILS_MAX_CHARS = 3_500;
const REDACTED_VALUE = '[redacted]';
const SENSITIVE_KEY_PATTERN = /(?:^|[_-])(?:authorization|auth|api[_-]?key|access[_-]?key|token|secret|password|private[_-]?key|client[_-]?secret|cookie|set[_-]?cookie|signature|credential|credentials)(?:$|[_-])/i;
const SENSITIVE_ASSIGNMENT_PATTERN = /\b(api[_-]?key|access[_-]?key|token|password|secret|authorization|credential|private[_-]?key|client[_-]?secret)=([^\s,;]+)/gi;
const SENSITIVE_JSON_STRING_PATTERN = /(["'](?:api[_-]?key|access[_-]?key|token|password|secret|authorization|credential|private[_-]?key|client[_-]?secret)["']\s*:\s*["'])([^"']+)(["'])/gi;

export function formatApprovalParamsSummary(args: unknown): string {
    if (!args || typeof args !== 'object') return '';
    const json: unknown = JSON.stringify(args, null, 2);
    return typeof json === 'string' && json !== '{}' ? json : '';
}

export function formatRedactedApprovalDetails(params: {
    toolName: string;
    level: string;
    args: unknown;
    context?: unknown;
    details?: unknown;
    maxChars?: number;
}): string {
    const payload: Record<string, unknown> = {
        toolName: params.toolName,
        approvalLevel: params.level,
        parameters: redactApprovalSensitive(params.args),
    };
    if (params.context !== undefined) payload.context = redactApprovalSensitive(params.context);
    if (params.details !== undefined) payload.details = redactApprovalSensitive(params.details);
    const formatted = JSON.stringify(payload, null, 2);
    return truncateSummary(redactApprovalSensitiveString(formatted), params.maxChars ?? DEFAULT_APPROVAL_DETAILS_MAX_CHARS);
}

export function redactApprovalSensitive(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((entry) => redactApprovalSensitive(entry));
    if (!isRecord(value)) return typeof value === 'string' ? redactApprovalSensitiveString(value) : value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
        out[key] = isSensitiveKey(key) ? REDACTED_VALUE : redactApprovalSensitive(entry);
    }
    return out;
}

export function redactApprovalSensitiveString(value: string): string {
    return value
        .replace(SENSITIVE_ASSIGNMENT_PATTERN, `$1=${REDACTED_VALUE}`)
        .replace(SENSITIVE_JSON_STRING_PATTERN, `$1${REDACTED_VALUE}$3`);
}

export function truncateSummary(value: string, maxChars: number): string {
    const normalized = value.trim();
    if (normalized.length <= maxChars) return normalized;
    return `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

function isSensitiveKey(key: string): boolean {
    const normalized = key.trim().toLowerCase();
    return SENSITIVE_KEY_PATTERN.test(normalized)
        || normalized === 'credential'
        || normalized === 'credentials'
        || normalized.endsWith('_credential')
        || normalized.endsWith('_credentials');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
