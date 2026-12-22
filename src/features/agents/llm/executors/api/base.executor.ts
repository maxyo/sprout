import {Logger} from '@nestjs/common';
import type {LlmExecutor, LlmRunContext, LlmRunResult} from '../../contracts/executor.types';
import type {RunTokenUsage} from '../../../../../shared/contracts/app.types';
import type {CliProvider} from '../cli/stream-events';
import {toRunAbortedError} from '../../contracts/executor.errors';
export abstract class BaseApiExecutorService implements LlmExecutor {
    protected readonly logger: Logger;
    private readonly inflight = new Set<AbortController>();
    private readonly inflightCleanup = new Map<AbortController, () => void>();
    private isShuttingDown = false;
    protected constructor(protected readonly executorName: string) {
        this.logger = new Logger(executorName);
    }
    async run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
        if (this.isShuttingDown) {
            throw new Error(`${this.executorName} executor is shutting down`);
        }
        return this.invoke(prompt, context);
    }
    shutdown(): Promise<void> {
        this.isShuttingDown = true;
        for (const controller of this.inflight) {
            try {
                controller.abort();
            } catch {
            }
        }
        this.inflight.clear();
        return Promise.resolve();
    }
    protected abstract invoke(prompt: string, context: LlmRunContext): Promise<LlmRunResult>;
    protected trackAbort(signal?: AbortSignal): AbortController {
        if (signal?.aborted) {
            throw toRunAbortedError(signal);
        }
        const controller = new AbortController();
        this.inflight.add(controller);
        if (signal) {
            const onAbort = () => {
                controller.abort(toRunAbortedError(signal));
            };
            signal.addEventListener('abort', onAbort, {once: true});
            this.inflightCleanup.set(controller, () => {
                signal.removeEventListener('abort', onAbort);
            });
        }
        return controller;
    }
    protected releaseAbort(controller: AbortController): void {
        this.inflight.delete(controller);
        const cleanup = this.inflightCleanup.get(controller);
        this.inflightCleanup.delete(controller);
        cleanup?.();
    }
    protected releaseAbortIfTracked(controller: AbortController | null): void {
        if (controller !== null) {
            this.releaseAbort(controller);
        }
    }
}
export function buildBareEvent(provider: CliProvider, raw: Record<string, unknown> = {}): {
    provider: CliProvider;
    timestamp: string | null;
    raw: Record<string, unknown>;
} {
    return {provider, timestamp: new Date().toISOString(), raw};
}
export function mergeTokenUsage(
    accumulator: RunTokenUsage | null,
    next: RunTokenUsage | null,
): RunTokenUsage | null {
    if (!accumulator) return next;
    if (!next) return accumulator;
    return {
        inputTokens: addNullable(accumulator.inputTokens, next.inputTokens),
        cachedInputTokens: addNullable(accumulator.cachedInputTokens, next.cachedInputTokens),
        outputTokens: addNullable(accumulator.outputTokens, next.outputTokens),
        totalTokens: addNullable(accumulator.totalTokens ?? null, next.totalTokens ?? null),
        cachedInputStatus: mergeCachedStatus(accumulator, next),
        cachedInputSource: accumulator.cachedInputSource === next.cachedInputSource ? accumulator.cachedInputSource : null,
        rawUsage: {segments: [accumulator.rawUsage ?? null, next.rawUsage ?? null]},
    };
}
function addNullable(a: number | null, b: number | null): number | null {
    return a === null || b === null ? null : a + b;
}
function mergeCachedStatus(left: RunTokenUsage, right: RunTokenUsage): RunTokenUsage['cachedInputStatus'] {
    if (left.cachedInputStatus === 'unsupported' && right.cachedInputStatus === 'unsupported') return 'unsupported';
    const value = addNullable(left.cachedInputTokens, right.cachedInputTokens);
    return value === null ? 'unavailable' : value === 0 ? 'zero' : 'actual';
}
export {toErrorMessage} from '../../internal/errors';
