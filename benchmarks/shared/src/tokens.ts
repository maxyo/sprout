export type TokenTotals = {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    incompleteReports: number;
};

export type TokenUsageLike = {
    inputTokens?: number | null;
    cachedInputTokens?: number | null;
    outputTokens?: number | null;
};

export function emptyTokenTotals(): TokenTotals {
    return {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, incompleteReports: 0};
}

export function addTokenUsage(total: TokenTotals, usage: TokenUsageLike | null): void {
    if (
        usage === null
        || usage.inputTokens === null || usage.inputTokens === undefined
        || usage.cachedInputTokens === null || usage.cachedInputTokens === undefined
        || usage.outputTokens === null || usage.outputTokens === undefined
    ) {
        total.incompleteReports += 1;
        return;
    }
    total.inputTokens += usage.inputTokens;
    total.cachedInputTokens += usage.cachedInputTokens;
    total.outputTokens += usage.outputTokens;
}

export function mergeTokenTotals(target: TokenTotals, source: TokenTotals): void {
    target.inputTokens += source.inputTokens;
    target.cachedInputTokens += source.cachedInputTokens;
    target.outputTokens += source.outputTokens;
    target.incompleteReports += source.incompleteReports;
}
