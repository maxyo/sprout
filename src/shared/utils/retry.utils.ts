import type {RetryPolicyConfig} from '../contracts/app.types';
import {sleep} from './sleep.util';

export const DEFAULT_RETRY_POLICY: RetryPolicyConfig = {
    maxAttempts: 3,
    initialDelayMs: 250,
    maxDelayMs: 60_000,
    backoffMultiplier: 2,
    jitterRatio: 0.2,
};

export type RetryOptions = RetryPolicyConfig & {
    shouldRetry?: (error: unknown, attempt: number) => boolean;
    minimumDelayMs?: (error: unknown, attempt: number) => number | null;
    onRetry?: (context: RetryContext) => void;
    sleep?: (ms: number) => Promise<void>;
    random?: () => number;
};

export type RetryContext = {
    attempt: number;
    maxAttempts: number;
    delayMs: number;
    error: unknown;
};

export async function withRetry<T>(
    operation: (attempt: number) => Promise<T>,
    options: RetryOptions,
): Promise<T> {
    const maxAttempts = Math.max(1, Math.floor(options.maxAttempts));
    const sleepFn = options.sleep ?? sleep;
    const random = options.random ?? Math.random;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await operation(attempt);
        } catch (error) {
            const isLastAttempt = attempt >= maxAttempts;
            const canRetry = options.shouldRetry ? options.shouldRetry(error, attempt) : true;
            if (isLastAttempt || !canRetry) {
                throw error;
            }

            const policyDelayMs = calculateRetryDelay(attempt, options, random);
            const requiredDelayMs = normalizeRequiredDelay(
                options.minimumDelayMs?.(error, attempt) ?? null,
                options.maxDelayMs,
            );
            const delayMs = Math.max(policyDelayMs, requiredDelayMs);
            options.onRetry?.({
                attempt,
                maxAttempts,
                delayMs,
                error,
            });

            if (delayMs > 0) {
                await sleepFn(delayMs);
            }
        }
    }

    throw new Error('Retry loop terminated unexpectedly.');
}

function normalizeRequiredDelay(value: number | null, maxDelayMs: number): number {
    if (value === null || !Number.isFinite(value) || value <= 0) return 0;
    return clamp(Math.ceil(value), 0, Math.max(0, maxDelayMs));
}

export function calculateRetryDelay(
    attempt: number,
    options: RetryPolicyConfig,
    random: () => number = Math.random,
): number {
    const baseDelay = calculateBaseDelay(attempt, options);
    if (baseDelay <= 0) return 0;

    const jitterRatio = clamp(options.jitterRatio, 0, 1);
    if (jitterRatio === 0) return baseDelay;

    const jitterFactor = 1 + (random() * 2 - 1) * jitterRatio;
    const jitteredDelay = Math.round(baseDelay * jitterFactor);
    return clamp(jitteredDelay, 0, options.maxDelayMs);
}

export function isLikelyTransientError(error: unknown): boolean {
    const message = getErrorMessage(error).toLowerCase();
    if (!message) return false;
    return [
        'timed out',
        'timeout',
        'econnreset',
        'socket hang up',
        'eai_again',
        'enotfound',
        'econnrefused',
        'temporary',
        'temporarily unavailable',
        'network error',
        'fetch error',
        'fetch failed',
    ].some((token) => message.includes(token));
}

function calculateBaseDelay(attempt: number, options: RetryPolicyConfig): number {
    const initialDelayMs = Math.max(0, options.initialDelayMs);
    const maxDelayMs = Math.max(0, options.maxDelayMs);
    const multiplier = Math.max(1, options.backoffMultiplier);

    const exponent = Math.max(0, attempt - 1);
    const rawDelay = Math.round(initialDelayMs * Math.pow(multiplier, exponent));
    return clamp(rawDelay, 0, maxDelayMs);
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function getErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    if (error && typeof error === 'object' && 'message' in error) {
        const message = (error as {message?: unknown}).message;
        if (typeof message === 'string') return message;
    }
    return '';
}
