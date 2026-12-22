import {REDACTED_VALUE, redactToolPayload} from '../tools/tool-redaction';

export function redactExternalMcpPayload(
    value: unknown,
    paths: readonly string[],
    secrets: readonly string[],
): unknown {
    const redactedByKey = redactToolPayload(value, paths);
    return redactSecretStrings(redactedByKey, secrets.filter((secret) => secret.length > 0));
}

function redactSecretStrings(value: unknown, secrets: readonly string[]): unknown {
    if (typeof value === 'string') return redactString(value, secrets);
    if (Array.isArray(value)) return value.map((item) => redactSecretStrings(item, secrets));
    if (value === null || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        out[key] = redactSecretStrings(nested, secrets);
    }
    return out;
}

function redactString(value: string, secrets: readonly string[]): string {
    let out = value;
    for (const secret of secrets) {
        out = out.split(secret).join(REDACTED_VALUE);
    }
    out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, `Bearer ${REDACTED_VALUE}`);
    out = out.replace(
        /("(?:authorization|token|api[_-]?key|secret|password)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
        `$1"${REDACTED_VALUE}"`,
    );
    out = out.replace(
        /\b(?!authorization\s*[:=]\s*Bearer\s)(authorization|token|api[_-]?key|secret|password)\s*([:=])\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}&]+)/gi,
        `$1$2${REDACTED_VALUE}`,
    );
    return out;
}
