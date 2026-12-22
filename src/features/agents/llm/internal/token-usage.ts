import type {RunTokenUsage} from '../../../../shared/contracts/app.types';
import {z} from 'zod';
const ProviderUsageSchema = z.record(z.string(), z.unknown());
export function parseTokenUsage(value: unknown): RunTokenUsage | null {
    const parsedUsage = ProviderUsageSchema.safeParse(value);
    if (!parsedUsage.success) return null;
    const usage = parsedUsage.data;
    const parsedDetails = ProviderUsageSchema.safeParse(usage.input_tokens_details);
    const inputDetails = parsedDetails.success ? parsedDetails.data : null;
    const providerInputTokens = parseTokenCount(
        usage.input_tokens
        ?? usage.inputTokens
        ?? usage.input
        ?? usage.prompt_tokens
        ?? usage.promptTokens,
    );
    const inputTokens = normalizeInputTokens(usage, providerInputTokens);
    const completionTokens = parseTokenCount(
        usage.output_tokens
        ?? usage.outputTokens
        ?? usage.output
        ?? usage.completion_tokens
        ?? usage.completionTokens,
    );
    const reportedTotalTokens = parseTokenCount(usage.total_tokens ?? usage.totalTokens ?? usage.total);
    const totalTokens = reportedTotalTokens ?? completeTokenTotal(inputTokens, completionTokens);
    const cachedField = firstTokenField([
        ['cached_input_tokens', usage.cached_input_tokens],
        ['cachedInputTokens', usage.cachedInputTokens],
        ['cache_read_input_tokens', usage.cache_read_input_tokens],
        ['cacheReadTokens', usage.cacheReadTokens],
        ['cacheReadInputTokens', usage.cacheReadInputTokens],
        ['input_tokens_details.cached_tokens', inputDetails?.cached_tokens],
    ]);
    if (inputTokens === null && cachedField.value === null && completionTokens === null && totalTokens === null) {
        return null;
    }
    return {
        inputTokens,
        cachedInputTokens: cachedField.value,
        outputTokens: completionTokens,
        totalTokens,
        cachedInputStatus: cachedField.value === null ? 'unavailable' : cachedField.value === 0 ? 'zero' : 'actual',
        cachedInputSource: cachedField.source,
        rawUsage: usage,
    };
}
function completeTokenTotal(inputTokens: number | null, outputTokens: number | null): number | null {
    if (inputTokens === null || outputTokens === null) return null;
    return inputTokens + outputTokens;
}
function normalizeInputTokens(usage: Record<string, unknown>, providerInputTokens: number | null): number | null {
    const hasAnthropicCacheUsage = usage.cache_read_input_tokens !== undefined
        || usage.cache_creation_input_tokens !== undefined;
    if (!hasAnthropicCacheUsage) return providerInputTokens;
    if (providerInputTokens === null) return null;
    const cacheReadTokens = optionalTokenCount(usage.cache_read_input_tokens);
    const cacheCreationTokens = optionalTokenCount(usage.cache_creation_input_tokens);
    if (cacheReadTokens === null || cacheCreationTokens === null) return null;
    return providerInputTokens + cacheReadTokens + cacheCreationTokens;
}
function optionalTokenCount(value: unknown): number | null {
    return value === undefined || value === null ? 0 : parseTokenCount(value);
}
function firstTokenField(fields: ReadonlyArray<readonly [string, unknown]>): {value: number | null; source: string | null} {
    for (const [source, raw] of fields) {
        if (raw === undefined || raw === null) continue;
        return {value: parseTokenCount(raw), source};
    }
    return {value: null, source: null};
}
export function parseTokenCount(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        return Math.floor(value);
    }
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
}
