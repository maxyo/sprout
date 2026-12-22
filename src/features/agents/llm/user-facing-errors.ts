import {z} from 'zod';
import {isRecord} from '../../../shared/utils/unknown.utils';
import {LlmApiProviderError} from './executors/api/ax-shared';
export type FormatLlmUserFacingErrorOptions = {
    now?: Date;
    referenceId?: string | null;
};
type ProviderLimitKind = 'usage_limit' | 'rate_limit';
type ProviderLimitDetails = {
    kind: ProviderLimitKind;
    resetsAt: number | null;
    resetsInSeconds: number | null;
};
const ProviderErrorDetailsSchema = z.looseObject({
    type: z.string().optional(),
    message: z.string().optional(),
    resets_at: z.number().optional(),
    resets_in_seconds: z.number().optional(),
});
const ProviderErrorBodySchema = z.looseObject({error: ProviderErrorDetailsSchema});
export function formatLlmUserFacingError(error: unknown, options: FormatLlmUserFacingErrorOptions = {}): string | null {
    const details = extractProviderLimitDetails(error);
    if (!details) return null;
    const reset = formatResetDelay(details, options.now ?? new Date());
    const reference = options.referenceId ? `\n\n_(reference: ${options.referenceId})_` : '';
    if (details.kind === 'usage_limit') {
        const retryText = reset
            ? `Повторите запрос примерно через ${reset} или подключите другой API-ключ LLM.`
            : 'Повторите запрос позже или подключите другой API-ключ LLM.';
        return `Лимит используемого API-ключа LLM исчерпан. ${retryText}${reference}`;
    }
    const retryText = reset
        ? `Повторите запрос примерно через ${reset}.`
        : 'Подождите немного и повторите запрос.';
    return `LLM-сервис временно ограничил запросы. ${retryText}${reference}`;
}
export function isLlmUsageLimitReached(error: unknown): boolean {
    return extractProviderLimitDetails(error)?.kind === 'usage_limit';
}
export function getLlmUsageLimitResetAt(error: unknown): Date | null {
    const details = extractProviderLimitDetails(error);
    if (!details || details.kind !== 'usage_limit') return null;
    if (details.resetsAt !== null) return new Date(details.resetsAt * 1000);
    if (details.resetsInSeconds !== null) return new Date(Date.now() + details.resetsInSeconds * 1000);
    return null;
}
function extractProviderLimitDetails(error: unknown): ProviderLimitDetails | null {
    const queue: unknown[] = [error];
    const visited = new Set<unknown>();
    while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined || current === null || visited.has(current)) continue;
        visited.add(current);
        const bodyDetails = extractFromProviderBody(readProviderResponseBody(current));
        const status = readHttpStatus(current);
        const text = renderErrorText(current);
        const textDetails = extractFromText(text, status);
        const details = chooseProviderLimitDetails(bodyDetails, textDetails, status, text);
        if (details) return details;
        for (const nested of readNestedErrors(current)) {
            queue.push(nested);
        }
    }
    return null;
}
function chooseProviderLimitDetails(
    bodyDetails: ProviderLimitDetails | null,
    textDetails: ProviderLimitDetails | null,
    status: number | null,
    text: string,
): ProviderLimitDetails | null {
    if (bodyDetails?.kind === 'usage_limit') return bodyDetails;
    if (textDetails?.kind === 'usage_limit') return textDetails;
    if (bodyDetails) return bodyDetails;
    if (textDetails) return textDetails;
    const lower = text.toLowerCase();
    if (status === 429 || lower.includes('too many requests') || lower.includes('rate limit')) {
        return {kind: 'rate_limit', resetsAt: null, resetsInSeconds: null};
    }
    return null;
}
function extractFromProviderBody(body: unknown): ProviderLimitDetails | null {
    const normalized = parseMaybeJson(body);
    const details = parseProviderErrorDetails(normalized);
    if (!details) return null;
    const type = details.type?.toLowerCase() ?? '';
    const message = details.message?.toLowerCase() ?? '';
    const kind = classifyLimitKind(type, message);
    if (!kind) return null;
    return {
        kind,
        resetsAt: normalizeSeconds(details.resets_at),
        resetsInSeconds: normalizeSeconds(details.resets_in_seconds),
    };
}
function parseProviderErrorDetails(value: unknown): z.infer<typeof ProviderErrorDetailsSchema> | null {
    const body = ProviderErrorBodySchema.safeParse(value);
    if (body.success) return body.data.error;
    const details = ProviderErrorDetailsSchema.safeParse(value);
    return details.success ? details.data : null;
}
function extractFromText(text: string, status: number | null): ProviderLimitDetails | null {
    const lower = text.toLowerCase();
    const kind = classifyLimitKind(lower, lower);
    if (!kind && status !== 429 && !lower.includes('too many requests') && !lower.includes('rate limit')) {
        return null;
    }
    return {
        kind: kind ?? 'rate_limit',
        resetsAt: parseTextNumber(text, /\\?"?resets_at\\?"?\s*:\s*(\d+)/i),
        resetsInSeconds: parseTextNumber(text, /\\?"?resets_in_seconds\\?"?\s*:\s*(\d+)/i),
    };
}
function classifyLimitKind(type: string, message: string): ProviderLimitKind | null {
    if (
        type.includes('usage_limit_reached')
        || message.includes('usage limit has been reached')
        || message.includes('usage limit reached')
    ) {
        return 'usage_limit';
    }
    if (
        type.includes('rate_limit')
        || type.includes('too_many_requests')
        || message.includes('too many requests')
        || message.includes('rate limit')
    ) {
        return 'rate_limit';
    }
    return null;
}
function readProviderResponseBody(error: unknown): unknown {
    if (error instanceof LlmApiProviderError) return error.responseBody;
    if (isRecord(error) && 'responseBody' in error) return error.responseBody;
    return null;
}
function readHttpStatus(error: unknown): number | null {
    if (error instanceof LlmApiProviderError) return normalizeHttpStatus(error.status);
    if (!isRecord(error)) return null;
    return normalizeHttpStatus(error.status) ?? normalizeHttpStatus(error.statusCode);
}
function readNestedErrors(error: unknown): unknown[] {
    if (!isRecord(error)) return [];
    return [error.cause, error.originalError].filter((value) => value !== undefined && value !== null);
}
function renderErrorText(error: unknown): string {
    if (error instanceof Error) {
        return [error.message, error.stack].filter((value): value is string => typeof value === 'string').join('\n');
    }
    if (typeof error === 'string') return error;
    if (isRecord(error)) {
        try {
            return JSON.stringify(error);
        } catch {
            return '';
        }
    }
    return String(error);
}
function parseMaybeJson(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return value;
    try {
        return JSON.parse(trimmed) as unknown;
    } catch {
        return value;
    }
}
function parseTextNumber(text: string, pattern: RegExp): number | null {
    const match = pattern.exec(text);
    if (!match) return null;
    return normalizeSeconds(Number(match[1]));
}
function normalizeHttpStatus(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const status = Math.trunc(value);
    return status >= 100 && status <= 599 ? status : null;
}
function normalizeSeconds(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const seconds = Math.trunc(value);
    return seconds >= 0 ? seconds : null;
}
function formatResetDelay(details: ProviderLimitDetails, now: Date): string | null {
    const seconds = details.resetsInSeconds ?? secondsUntil(details.resetsAt, now);
    if (seconds === null) return null;
    if (seconds <= 0) return 'несколько минут';
    const totalMinutes = Math.max(1, Math.round(seconds / 60));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours > 0 && minutes > 0) return `${hours} ч ${minutes} мин`;
    if (hours > 0) return `${hours} ч`;
    return `${minutes} мин`;
}
function secondsUntil(epochSeconds: number | null, now: Date): number | null {
    if (epochSeconds === null) return null;
    return Math.round((epochSeconds * 1000 - now.getTime()) / 1000);
}
