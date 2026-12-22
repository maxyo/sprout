const DEFAULT_DIAGNOSTIC_LIMIT = 2_000;

const SECRET_ASSIGNMENT = /((?:access[_-]?token|refresh[_-]?token|id[_-]?token|authorization|api[_-]?key|password|secret)\s*[=:]\s*)([^\s,;]+)/giu;
const JSON_SECRET = /("(?:accessToken|refreshToken|idToken|authorization|apiKey|password|secret)"\s*:\s*)"[^"]*"/giu;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu;

export function safeDiagnosticText(
    value: unknown,
    maxLength = DEFAULT_DIAGNOSTIC_LIMIT,
): string {
    if (!Number.isInteger(maxLength) || maxLength < 32) {
        throw new Error('Diagnostic text limit must be an integer of at least 32 characters');
    }
    const text = value instanceof Error ? value.message : String(value);
    const redacted = text
        .replace(JSON_SECRET, '$1"[redacted]"')
        .replace(SECRET_ASSIGNMENT, '$1[redacted]')
        .replace(BEARER_TOKEN, 'Bearer [redacted]');
    if (redacted.length <= maxLength) return redacted;
    const suffix = '… [truncated]';
    return `${redacted.slice(0, maxLength - suffix.length)}${suffix}`;
}

export function boundedText(value: string, maxLength: number): string {
    if (value.length <= maxLength) return value;
    const suffix = '… [truncated]';
    return `${value.slice(0, maxLength - suffix.length)}${suffix}`;
}
