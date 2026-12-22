import {CronExpressionParser} from 'cron-parser';

const CRON_FIELD_COUNT = 5;

export function validateTimeZone(timeZone: string): string {
    const trimmed = timeZone.trim();
    if (!trimmed) throw new Error('Timezone must not be empty.');
    try {
        new Intl.DateTimeFormat('en-US', {timeZone: trimmed}).format(new Date());
    } catch {
        throw new Error(`Invalid timezone "${timeZone}".`);
    }
    return trimmed;
}

export function defaultScheduleTimeZone(): string {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function parseCronExpression(expression: string): void {
    const normalized = normalizeCronExpression(expression);
    try {
        CronExpressionParser.parse(normalized, {currentDate: new Date(), tz: 'UTC'});
    } catch (error) {
        throw new Error(`Invalid cron expression: ${errorMessage(error)}`);
    }
}

export function nextCronRun(expression: string, timeZone: string, from: Date = new Date()): Date {
    const normalized = normalizeCronExpression(expression);
    const zone = validateTimeZone(timeZone);
    if (!Number.isFinite(from.getTime())) throw new Error('Cron start date must be valid.');
    try {
        return CronExpressionParser.parse(normalized, {
            currentDate: from,
            tz: zone,
        }).next().toDate();
    } catch (error) {
        throw new Error(`Unable to calculate next cron run: ${errorMessage(error)}`);
    }
}

function normalizeCronExpression(expression: string): string {
    const normalized = expression.trim().replace(/\s+/gu, ' ');
    const fields = normalized.length === 0 ? [] : normalized.split(' ');
    if (fields.length !== CRON_FIELD_COUNT) {
        throw new Error('Cron expression must have exactly 5 fields: minute hour day-of-month month day-of-week.');
    }
    return normalized;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
