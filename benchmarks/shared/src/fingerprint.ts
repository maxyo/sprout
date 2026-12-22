import {createHash} from 'node:crypto';

export function canonicalJson(value: unknown): string {
    return JSON.stringify(canonicalize(value));
}

export function sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function fingerprintOf(value: unknown): string {
    return sha256Hex(canonicalJson(value));
}

export function assertFingerprintMatch(expected: string, actual: string, subject: string): void {
    if (expected !== actual) {
        throw new Error(`${subject} fingerprint mismatch: expected ${expected}, got ${actual}`);
    }
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => canonicalize(item));
    if (value === null || typeof value !== 'object') return value;
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
        const entry = source[key];
        if (entry === undefined) continue;
        result[key] = canonicalize(entry);
    }
    return result;
}
