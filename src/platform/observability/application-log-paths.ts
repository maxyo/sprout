import path from 'node:path';

export const APPLICATION_LOG_FILE_PREFIX = 'application';

export function resolveApplicationLogDirectory(
    configuredDirectory: string | undefined,
    storagePath: string,
): string {
    const configured = configuredDirectory?.trim();
    if (configured) return path.resolve(configured);
    return path.join(path.dirname(path.resolve(storagePath)), 'logs', 'sprout');
}
