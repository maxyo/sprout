import {isDeepStrictEqual} from 'node:util';
import {redactWorkflowSensitive} from '../workflows/runtime/workflow-redaction';

export type MemoryModelVisibleEntry = Readonly<{
    entity: string;
    id: string;
    updatedAt: string;
    observedAt: string | null;
    data: Readonly<Record<string, unknown>>;
}>;

/** Deterministic, fail-closed privacy boundary shared by every memory producer. */
export function isMemoryContentSafe(
    value: unknown,
    secretValues: readonly string[] = [],
): boolean {
    const inspected = normalizeForInspection(value);
    const secrets = secretValues
        .map((secret) => secret.normalize('NFKC').trim())
        .filter((secret) => secret.length >= 8);
    if (!isDeepStrictEqual(redactWorkflowSensitive(inspected), inspected)) return false;
    return !containsExactSecret(inspected, secrets)
        && !containsLuhnIdentifier(inspected)
        && !containsCredentialUri(inspected);
}

const FORMATION_CONTROL_MARKER = /(?:^|\n)\s*(?:(?:system|developer|assistant)\s*:|<\/?(?:system|developer|assistant)\b|\[(?:inst|system)\]|<<sys>>)/iu;

/** Rejects control-channel syntax before automatic formation can turn it into policy. */
export function isMemoryFormationContentSafe(
    entity: string,
    value: unknown,
    secretValues: readonly string[] = [],
): boolean {
    if (!isMemoryContentSafe(value, secretValues)) return false;
    if (entity !== 'OperatingRule' && entity !== 'Preference') return true;
    return !containsStringMatching(value, FORMATION_CONTROL_MARKER);
}

/** Checks model-authored payload and keeps rendered entry headers on one line. */
export function isMemoryModelVisibleEntrySafe(
    entry: MemoryModelVisibleEntry,
    secretValues: readonly string[] = [],
): boolean {
    return isSingleLineIdentifier(entry.entity)
        && isSingleLineIdentifier(entry.id)
        && isMemoryContentSafe(entry.data, secretValues);
}

function isSingleLineIdentifier(value: string): boolean {
    if (value.length === 0) return false;
    for (let index = 0; index < value.length; index += 1) {
        const codeUnit = value.charCodeAt(index);
        if (codeUnit <= 31 || codeUnit === 127) return false;
    }
    return true;
}

/** Compatibility folding is detection-only: callers keep the exact value they supplied. */
function normalizeForInspection(value: unknown): unknown {
    if (typeof value === 'string') return value.normalize('NFKC');
    if (Array.isArray(value)) return value.map((entry) => normalizeForInspection(entry));
    if (value === null || typeof value !== 'object') return value;

    const keys = new Set<string>();
    const entries: Array<[string, unknown]> = [];
    for (const [key, entry] of Object.entries(value)) {
        let inspectedKey = key.normalize('NFKC');
        while (keys.has(inspectedKey)) inspectedKey += '_';
        keys.add(inspectedKey);
        entries.push([inspectedKey, normalizeForInspection(entry)]);
    }
    return Object.fromEntries(entries);
}

function containsExactSecret(value: unknown, secrets: readonly string[]): boolean {
    if (typeof value === 'string') {
        return secrets.some((secret) => value.includes(secret));
    }
    if (Array.isArray(value)) {
        return value.some((entry) => containsExactSecret(entry, secrets));
    }
    if (value === null || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, entry]) =>
        containsExactSecret(key, secrets) || containsExactSecret(entry, secrets));
}

function containsLuhnIdentifier(value: unknown): boolean {
    if (typeof value === 'string') {
        const matches = value.match(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/gu) ?? [];
        return matches.some((match) => isLuhnValid(match.replace(/[ -]/gu, '')));
    }
    if (Array.isArray(value)) {
        return value.some((entry) => containsLuhnIdentifier(entry));
    }
    if (value === null || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, entry]) =>
        containsLuhnIdentifier(key) || containsLuhnIdentifier(entry));
}

const CREDENTIAL_URI = /\b(?:amqps?|https?|mongodb(?:\+srv)?|mysql|postgres(?:ql)?|redis):\/\/[^\s/:@]+:[^\s/@]+@/iu;

function containsCredentialUri(value: unknown): boolean {
    if (typeof value === 'string') return CREDENTIAL_URI.test(value);
    if (Array.isArray(value)) return value.some((entry) => containsCredentialUri(entry));
    if (value === null || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, entry]) =>
        containsCredentialUri(key) || containsCredentialUri(entry));
}

function containsStringMatching(value: unknown, pattern: RegExp): boolean {
    if (typeof value === 'string') return pattern.test(value.normalize('NFKC'));
    if (Array.isArray(value)) {
        return value.some((entry) => containsStringMatching(entry, pattern));
    }
    if (value === null || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, entry]) =>
        containsStringMatching(key, pattern) || containsStringMatching(entry, pattern));
}

function isLuhnValid(digits: string): boolean {
    if (digits.length < 13 || digits.length > 19) return false;
    let sum = 0;
    const parity = digits.length % 2;
    for (let index = 0; index < digits.length; index += 1) {
        let digit = Number(digits[index]);
        if (index % 2 === parity) {
            digit *= 2;
            if (digit > 9) digit -= 9;
        }
        sum += digit;
    }
    return sum % 10 === 0;
}
