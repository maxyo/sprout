import {createHash} from 'node:crypto';

export function canonicalJson(value: unknown): string {
    return JSON.stringify(canonicalize(value));
}

export function canonicalSha256(value: unknown): string {
    return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value !== null && typeof value === 'object') {
        const record = value as Readonly<Record<string, unknown>>;
        const output: Record<string, unknown> = {};
        for (const key of Object.keys(record).sort()) {
            const item = record[key];
            if (item !== undefined) output[key] = canonicalize(item);
        }
        return output;
    }
    return value;
}
