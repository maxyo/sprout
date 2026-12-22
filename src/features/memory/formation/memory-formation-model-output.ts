import type {RunTokenUsage} from '../../../shared/contracts/app.types';

export type MemoryFormationModelPhase = 'curator' | 'reconciliation';
export type MemoryFormationModelFailure = 'invalid' | 'too_large' | 'provider_failed';

export type MemoryFormationModelOutputErrorCode =
    `memory_formation_${MemoryFormationModelPhase}_output_${MemoryFormationModelFailure}`;

export type MemoryFormationFailedModelUsage = Readonly<{
    phase: MemoryFormationModelPhase;
    tokenUsage: RunTokenUsage | null;
    tokenUsageComplete: boolean;
    modelCallCount: number;
    modelCallCountComplete: boolean;
    repairCount: number;
}>;

class MemoryFormationFailedModelUsageError extends Error {
    readonly originalError!: Error;

    constructor(originalError: Error) {
        super('Memory formation model call failed.');
        this.name = 'MemoryFormationFailedModelUsageError';
        Object.defineProperty(this, 'originalError', {
            value: originalError,
            enumerable: false,
        });
    }
}

const failedModelUsage = new WeakMap<
    MemoryFormationFailedModelUsageError,
    MemoryFormationFailedModelUsage
>();

/** A retryable, durable-safe account of a model-output failure. */
export class MemoryFormationModelOutputError extends Error {
    readonly code: MemoryFormationModelOutputErrorCode;
    readonly originalCause!: unknown;

    constructor(
        phase: MemoryFormationModelPhase,
        failure: MemoryFormationModelFailure,
        cause?: unknown,
    ) {
        const label = phase === 'curator' ? 'Memory curator' : 'Memory reconciliation';
        const detail = failure === 'invalid'
            ? 'output was invalid.'
            : failure === 'too_large'
                ? 'output exceeded the configured byte limit.'
                : 'model request failed.';
        super(`${label} ${detail}`);
        this.name = 'MemoryFormationModelOutputError';
        this.code = `memory_formation_${phase}_output_${failure}`;
        Object.defineProperty(this, 'originalCause', {
            value: cause,
            enumerable: false,
        });
    }
}

export function attachMemoryFormationFailedModelUsage(
    error: Error,
    phase: MemoryFormationModelPhase,
    tokenUsage: RunTokenUsage | null,
    tokenUsageComplete = isMemoryFormationTokenUsageComplete(tokenUsage),
    modelCallCount = 0,
    repairCount = 0,
    modelCallCountComplete = false,
): Error {
    const carrier = new MemoryFormationFailedModelUsageError(
        memoryFormationFailedModelError(error),
    );
    failedModelUsage.set(carrier, {
        phase,
        tokenUsage,
        tokenUsageComplete,
        modelCallCount,
        modelCallCountComplete,
        repairCount,
    });
    return carrier;
}

export function memoryFormationFailedModelUsage(
    error: unknown,
): MemoryFormationFailedModelUsage | null {
    return error instanceof MemoryFormationFailedModelUsageError
        ? failedModelUsage.get(error) ?? null
        : null;
}

export function memoryFormationFailedModelError(error: unknown): Error {
    let current = error;
    const visited = new Set<Error>();
    while (current instanceof MemoryFormationFailedModelUsageError) {
        if (visited.has(current)) return new Error('Memory formation model call failed.');
        visited.add(current);
        current = current.originalError;
    }
    return current instanceof Error
        ? current
        : new Error('Memory formation model call failed.');
}

export function isMemoryFormationTokenUsageComplete(
    tokenUsage: RunTokenUsage | null,
): boolean {
    return tokenUsage !== null
        && isTokenCount(tokenUsage.inputTokens)
        && isTokenCount(tokenUsage.cachedInputTokens)
        && isTokenCount(tokenUsage.outputTokens);
}

export function parseMemoryFormationModelJson(
    output: string,
    phase: MemoryFormationModelPhase,
    maxBytes: number,
): unknown {
    if (Buffer.byteLength(output, 'utf8') > maxBytes) {
        throw new MemoryFormationModelOutputError(phase, 'too_large');
    }
    try {
        return JSON.parse(output) as unknown;
    } catch {
        throw new MemoryFormationModelOutputError(phase, 'invalid');
    }
}

export async function runMemoryFormationModelCall<T>(
    phase: MemoryFormationModelPhase,
    signal: AbortSignal,
    call: () => Promise<T>,
): Promise<T> {
    try {
        return await call();
    } catch (error) {
        const failure = signal.aborted
            ? signal.reason instanceof Error
                ? signal.reason
                : new Error('Memory formation model call was aborted.')
            : error instanceof MemoryFormationModelOutputError
                ? error
                : new MemoryFormationModelOutputError(phase, 'provider_failed', error);
        throw attachMemoryFormationFailedModelUsage(failure, phase, null, false);
    }
}

function isTokenCount(value: number | null): boolean {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
