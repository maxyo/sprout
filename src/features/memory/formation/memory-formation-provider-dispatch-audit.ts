import {randomUUID} from 'node:crypto';
import type {
    LlmProviderBudgetHooks,
} from '../../agents/llm/contracts/executor.types';
import type {RunTokenUsage} from '../../../shared/contracts/app.types';

const MAX_PENDING_PROVIDER_DISPATCHES = 64;

export type MemoryFormationProviderDispatchSnapshot = Readonly<{
    modelCallCount: number;
    modelCallCountComplete: boolean;
    tokenUsageComplete: boolean;
    settledTokenUsage: RunTokenUsage | null;
}>;

export type MemoryFormationAuditedTokenUsage = Readonly<{
    tokenUsage: RunTokenUsage | null;
    tokenUsageComplete: boolean;
}>;

type ProviderCallState = {
    observedHook: boolean;
    finished: boolean;
    dispatched: number;
    pending: Set<string>;
};

/**
 * Counts physical provider dispatches through the executor's existing budget hooks.
 * The hooks deliberately never throw: broken observability must not alter model execution.
 */
export class MemoryFormationProviderDispatchAudit {
    private modelCallCount = 0;
    private modelCallCountComplete = true;
    private providerTokenUsageComplete = true;
    private settledCallCount = 0;
    private settledInputTokens: number | null = 0;
    private settledCachedInputTokens: number | null = 0;
    private settledOutputTokens: number | null = 0;

    async observe<T>(
        call: (providerBudget: LlmProviderBudgetHooks) => Promise<T>,
    ): Promise<T> {
        const state: ProviderCallState = {
            observedHook: false,
            finished: false,
            dispatched: 0,
            pending: new Set(),
        };
        const hooks = this.hooks(state);
        try {
            const result = await call(hooks);
            this.finish(state, true);
            return result;
        } catch (error) {
            this.finish(state, false);
            throw error;
        }
    }

    snapshot(): MemoryFormationProviderDispatchSnapshot {
        return Object.freeze({
            modelCallCount: this.modelCallCount,
            modelCallCountComplete: this.modelCallCountComplete,
            tokenUsageComplete: this.providerTokenUsageComplete,
            settledTokenUsage: this.settledCallCount === 0
                ? null
                : Object.freeze({
                    inputTokens: this.settledInputTokens,
                    cachedInputTokens: this.settledCachedInputTokens,
                    outputTokens: this.settledOutputTokens,
                }),
        });
    }

    private hooks(state: ProviderCallState): LlmProviderBudgetHooks {
        return {
            reserve: () => {
                state.observedHook = true;
                const attemptId = randomUUID();
                if (state.finished || state.pending.size >= MAX_PENDING_PROVIDER_DISPATCHES) {
                    this.markIncomplete();
                    return Promise.resolve({attemptId});
                }
                state.pending.add(attemptId);
                return Promise.resolve({attemptId});
            },
            settle: (attemptId, usage) => {
                this.completeDispatch(state, attemptId, usage);
                return Promise.resolve();
            },
            release: (attemptId) => {
                state.observedHook = true;
                if (state.finished || !state.pending.delete(attemptId)) {
                    this.markIncomplete();
                }
                return Promise.resolve();
            },
            chargeUnknown: (attemptId) => {
                this.completeDispatch(state, attemptId, null);
                return Promise.resolve();
            },
        };
    }

    private completeDispatch(
        state: ProviderCallState,
        attemptId: string,
        usage: RunTokenUsage | null,
    ): void {
        state.observedHook = true;
        if (state.finished || !state.pending.delete(attemptId)) {
            this.markIncomplete();
            return;
        }
        state.dispatched += 1;
        if (this.modelCallCount === Number.MAX_SAFE_INTEGER) {
            this.markIncomplete();
        } else {
            this.modelCallCount += 1;
        }
        if (usage === null) {
            this.providerTokenUsageComplete = false;
            return;
        }
        this.settledCallCount += 1;
        this.settledInputTokens = this.addTokenCount(
            this.settledInputTokens,
            usage.inputTokens,
        );
        this.settledCachedInputTokens = this.addTokenCount(
            this.settledCachedInputTokens,
            usage.cachedInputTokens,
        );
        this.settledOutputTokens = this.addTokenCount(
            this.settledOutputTokens,
            usage.outputTokens,
        );
    }

    private finish(state: ProviderCallState, succeeded: boolean): void {
        if (state.finished) {
            this.markIncomplete();
            return;
        }
        state.finished = true;
        if (
            !state.observedHook
            || state.pending.size > 0
            || (succeeded && state.dispatched === 0)
        ) {
            this.markIncomplete();
        }
        state.pending.clear();
    }

    private markIncomplete(): void {
        this.modelCallCountComplete = false;
        this.providerTokenUsageComplete = false;
    }

    private addTokenCount(current: number | null, value: number | null): number | null {
        if (current === null || !isTokenCount(value)) {
            this.providerTokenUsageComplete = false;
            return null;
        }
        const sum = current + value;
        if (!Number.isSafeInteger(sum)) {
            this.providerTokenUsageComplete = false;
            return null;
        }
        return sum;
    }
}

export function memoryFormationReportedUsageMatchesDispatch(
    usage: RunTokenUsage | null,
    dispatch: MemoryFormationProviderDispatchSnapshot,
): boolean {
    if (!dispatch.modelCallCountComplete || !dispatch.tokenUsageComplete) return false;
    if (dispatch.modelCallCount === 0) return usage === null;
    const settled = dispatch.settledTokenUsage;
    return settled !== null
        && usage !== null
        && usage.inputTokens === settled.inputTokens
        && usage.cachedInputTokens === settled.cachedInputTokens
        && usage.outputTokens === settled.outputTokens;
}

export function memoryFormationAuditedTokenUsage(
    reportedUsage: RunTokenUsage | null,
    dispatch: MemoryFormationProviderDispatchSnapshot,
): MemoryFormationAuditedTokenUsage {
    const tokenUsageComplete = memoryFormationReportedUsageMatchesDispatch(
        reportedUsage,
        dispatch,
    );
    return Object.freeze({
        tokenUsage: tokenUsageComplete
            ? reportedUsage
            : dispatch.settledTokenUsage ?? reportedUsage,
        tokenUsageComplete,
    });
}

function isTokenCount(value: number | null): value is number {
    return typeof value === 'number'
        && Number.isSafeInteger(value)
        && value >= 0;
}
