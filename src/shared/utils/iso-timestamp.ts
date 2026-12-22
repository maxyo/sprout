export function serializeIsoTimestamp(value: Date | string | null | undefined): string | null {
    if (value === null || value === undefined) return null;
    const timestamp = value instanceof Date ? value : new Date(value);
    return Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : null;
}
