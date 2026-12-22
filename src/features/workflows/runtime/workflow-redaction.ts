export const WORKFLOW_REDACTED_VALUE = '[REDACTED]';

const SENSITIVE_KEY_PATTERN = /(?:^|[_-])(?:authorization|auth|api[_-]?key|access[_-]?key|token|secret|password|private[_-]?key|client[_-]?secret|cookie|set[_-]?cookie|signature)(?:$|[_-])/i;
const KEY_ASSIGNMENT_PATTERN = /\b([A-Za-z_][A-Za-z0-9_-]*)=([^\s,;]+)/g;
const JSON_STRING_PROPERTY_PATTERN = /(["'])([A-Za-z_][A-Za-z0-9_-]*)(["']\s*:\s*["'])([^"']+)(["'])/g;
const AUTH_HEADER_PATTERN = /\b(Authorization:\s*(?:Basic|Bearer)\s+)[^\s,;]+/gi;
const AUTH_SCHEME_PATTERN = /\b(Basic|Bearer)\s+([A-Za-z0-9._~+/=-]{12,})/gi;
// Any URI scheme, not just http(s): a connection string such as
// `postgres://user:password@host/db` carries credentials exactly the same way, and
// restricting this to http(s) let those through every redaction surface that uses it,
// including the memory-formation candidate filter.
const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^@\s/]+)@/gi;
const KNOWN_SECRET_TOKEN_PATTERN =
    /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{12,})\b/g;
const QUOTED_SESSION_IDENTIFIER_PATTERN = /\b((?:(?:source|parent|child|forked|provider(?:[-_\s]+native)?|native)\s+)?(?:session(?:\s+checkpoint)?|continuation|checkpoint)(?:\s+(?:id|reference))?)\s+(["'])([^"']+)\2/gi;
const TOKEN_LIKE_EVIDENCE_PATTERN = /[0-9_~+/=-]/u;
const SESSION_IDENTIFIER_KEY_PATTERN = /(?:^|_)(?:session|continuation|checkpoint)_(?:id|ref|reference)$/u;
const PROVIDER_IDENTIFIER_KEY_PATTERN = /(?:^|_)(?:provider(?:_native)?|native)_(?:session|thread|response)_id$/u;
const ENCRYPTED_PAYLOAD_KEY_PATTERN = /(?:^|_)(?:cipher_?text|encrypted)(?:_|$)/u;

export function redactWorkflowSensitive(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((entry) => redactWorkflowSensitive(entry));
    if (!isRecord(value)) return typeof value === 'string' ? redactWorkflowSensitiveString(value) : value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
        out[key] = isSensitiveKey(key) ? WORKFLOW_REDACTED_VALUE : redactWorkflowSensitive(entry);
    }
    return out;
}

export function redactWorkflowSensitiveString(value: string): string {
    return value
        .replace(AUTH_HEADER_PATTERN, `$1${WORKFLOW_REDACTED_VALUE}`)
        .replace(AUTH_SCHEME_PATTERN, redactBareAuthScheme)
        .replace(URL_USERINFO_PATTERN, `$1${WORKFLOW_REDACTED_VALUE}:${WORKFLOW_REDACTED_VALUE}@`)
        .replace(KNOWN_SECRET_TOKEN_PATTERN, WORKFLOW_REDACTED_VALUE)
        .replace(KEY_ASSIGNMENT_PATTERN, redactSensitiveAssignment)
        .replace(JSON_STRING_PROPERTY_PATTERN, redactSensitiveJsonStringProperty)
        .replace(QUOTED_SESSION_IDENTIFIER_PATTERN, redactQuotedSessionIdentifier);
}

function redactSensitiveAssignment(match: string, key: string): string {
    return isSensitiveKey(key) ? `${key}=${WORKFLOW_REDACTED_VALUE}` : match;
}

function redactSensitiveJsonStringProperty(
    match: string,
    openingQuote: string,
    key: string,
    separator: string,
    _value: string,
    closingQuote: string,
): string {
    return isSensitiveKey(key)
        ? `${openingQuote}${key}${separator}${WORKFLOW_REDACTED_VALUE}${closingQuote}`
        : match;
}

function redactQuotedSessionIdentifier(
    _match: string,
    label: string,
    quote: string,
): string {
    return `${label} ${quote}${WORKFLOW_REDACTED_VALUE}${quote}`;
}

function redactBareAuthScheme(
    match: string,
    scheme: string,
    credential: string,
): string {
    const jwtLike = credential.split('.').length >= 3;
    return TOKEN_LIKE_EVIDENCE_PATTERN.test(credential) || jwtLike
        ? `${scheme} ${WORKFLOW_REDACTED_VALUE}`
        : match;
}

function isSensitiveKey(key: string): boolean {
    const normalized = key
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[^A-Za-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .toLowerCase();
    if (normalized === 'token_usage') return false;
    return normalized === 'credential'
        || normalized === 'credentials'
        || normalized === 'credential_payload'
        || normalized.endsWith('_credential')
        || normalized.endsWith('_credentials')
        || normalized.endsWith('_credential_payload')
        || SESSION_IDENTIFIER_KEY_PATTERN.test(normalized)
        || PROVIDER_IDENTIFIER_KEY_PATTERN.test(normalized)
        || ENCRYPTED_PAYLOAD_KEY_PATTERN.test(normalized)
        || SENSITIVE_KEY_PATTERN.test(normalized);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
