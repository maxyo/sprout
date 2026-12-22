export type ApplicationLogSeverity = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export const APPLICATION_LOG_LEVEL_PRIORITY: Readonly<Record<ApplicationLogSeverity, number>> = {
    trace: 10,
    debug: 20,
    info: 30,
    warn: 40,
    error: 50,
    fatal: 60,
};

export function resolveApplicationLogLevel(value: string): ApplicationLogSeverity {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'verbose') return 'trace';
    if (normalized === 'log') return 'info';
    if (normalized === 'warning') return 'warn';
    return normalized in APPLICATION_LOG_LEVEL_PRIORITY
        ? normalized as ApplicationLogSeverity
        : 'info';
}
