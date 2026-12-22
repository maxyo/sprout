export function normalizeStatusKey(value: string): string {
    return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
}
