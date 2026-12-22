const REDACTED_VALUE = '[REDACTED]';

const SENSITIVE_KEYS = new Set([
    'authorization',
    'proxyauthorization',
    'cookie',
    'cookies',
    'setcookie',
    'token',
    'accesstoken',
    'refreshtoken',
    'webhooktoken',
    'bottoken',
    'apptoken',
    'password',
    'secret',
    'secrets',
    'clientsecret',
    'signingsecret',
    'slacksigningsecret',
    'apikey',
    'xapikey',
    'privatekey',
    'encryptionkey',
    'integrationencryptionkey',
    'credential',
    'credentials',
]);

export function redactStructuredLogValue(value: unknown): unknown {
    return redactValue(value, new WeakSet());
}

export function redactStructuredLogRecord(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
    return redactValue(record, new WeakSet()) as Record<string, unknown>;
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
    if (Array.isArray(value)) {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        return value.map((entry) => redactValue(entry, seen));
    }
    if (!isRecord(value)) return value;
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const redacted: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
        redacted[key] = isSensitiveKey(key)
            ? REDACTED_VALUE
            : redactValue(entry, seen);
    }
    return redacted;
}

function isSensitiveKey(key: string): boolean {
    return SENSITIVE_KEYS.has(key.toLowerCase().replace(/[^a-z0-9]/gu, ''));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null) return false;
    const prototype: object | null = Object.getPrototypeOf(value) as object | null;
    return prototype === Object.prototype || prototype === null;
}
