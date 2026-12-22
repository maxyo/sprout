import {createHash} from 'node:crypto';
import {isRecord} from '../json-values';

export function stableJson(value: unknown): string {
    if (value === null) return 'null';
    if (typeof value === 'string' || typeof value === 'boolean') {
        return JSON.stringify(value);
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new TypeError('Cannot canonicalize a non-finite number.');
        }
        return Object.is(value, -0) ? '0' : JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => stableJson(item)).join(',')}]`;
    }
    if (isRecord(value)) {
        const entries = Object.entries(value)
            .filter(([, nested]) => nested !== undefined)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, nested]) =>
                `${JSON.stringify(key)}:${stableJson(nested)}`
            );
        return `{${entries.join(',')}}`;
    }
    throw new TypeError(`Cannot canonicalize value of type ${typeof value}.`);
}

export function stableSha256(value: unknown): string {
    const digest = createHash('sha256')
        .update(stableJson(value), 'utf8')
        .digest('hex');
    return `sha256:${digest}`;
}
