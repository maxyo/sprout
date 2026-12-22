export type UnknownRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is UnknownRecord {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function asRecord(value: unknown): UnknownRecord | null {
    return isRecord(value) ? value : null;
}

export function asRecordArray(value: unknown): UnknownRecord[] {
    return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function toStringValue(value: unknown): string | null {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return null;
}

export function toTrimmedString(value: unknown): string | null {
    const stringValue = toStringValue(value);
    if (stringValue === null) return null;
    const trimmed = stringValue.trim();
    return trimmed.length > 0 ? trimmed : null;
}

export function toStringOrEmpty(value: unknown): string {
    return toStringValue(value) ?? '';
}

export function toInteger(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return Math.trunc(value);
}

export function toBoolean(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

export function readRecord(value: unknown, key: string): UnknownRecord | null {
    const record = asRecord(value);
    return record ? asRecord(record[key]) : null;
}

export function readString(value: unknown, key: string): string | null {
    const record = asRecord(value);
    return record ? toStringValue(record[key]) : null;
}
