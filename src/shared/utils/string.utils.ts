export function escapeQueryString(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export const trimTrailingSlash = (u: string): string => u.replace(/\/+$/, '');
