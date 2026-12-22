import {isRecord} from './json-values';

export function redactWorkflowSensitive(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map((entry) => redactWorkflowSensitive(entry));
    }
    if (!isRecord(value)) {
        return typeof value === 'string'
            ? redactWorkflowSensitiveString(value)
            : value;
    }
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
        key,
        isSensitiveKey(key) ? '[REDACTED]' : redactWorkflowSensitive(entry),
    ]));
}

function redactWorkflowSensitiveString(value: string): string {
    return value
        .replace(
            /\b(Authorization:\s*(?:Basic|Bearer)\s+)[^\s,;]+/giu,
            '$1[REDACTED]',
        )
        .replace(
            /\b(api[_-]?key|access[_-]?key|token|password|secret|authorization|credential|private[_-]?key|client[_-]?secret)=([^\s,;]+)/giu,
            '$1=[REDACTED]',
        );
}

function isSensitiveKey(key: string): boolean {
    const normalized = key
        .replace(/([a-z])([A-Z])/gu, '$1_$2')
        .toLowerCase();
    if (normalized === 'token_usage') return false;
    return /(?:^|_)(?:authorization|auth|api_?key|access_?key|token|secret|password|private_?key|client_?secret|cookie|signature)(?:$|_)/u
        .test(normalized)
        || normalized === 'credential'
        || normalized === 'credentials'
        || normalized.endsWith('_credential')
        || normalized.endsWith('_credentials');
}
