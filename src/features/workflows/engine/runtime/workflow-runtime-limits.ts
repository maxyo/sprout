export const WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS = 86_400_000;

const MAX_PERSISTED_ACTIVE_CHILDREN = 50;

export function isUnlimitedWorkflowRuntimeLimit(value: number): boolean {
    return value === 0;
}

export function exceedsWorkflowRuntimeLimit(value: number, limit: number): boolean {
    return !isUnlimitedWorkflowRuntimeLimit(limit) && value > limit;
}

export function reduceWorkflowRuntimeLimit(current: number, requested: number): number {
    if (isUnlimitedWorkflowRuntimeLimit(requested)) return current;
    if (isUnlimitedWorkflowRuntimeLimit(current)) return requested;
    return Math.min(current, requested);
}

export function workflowActionDeadlineMs(
    workflowRemainingMs: number,
    localLimitMs?: number,
): number {
    const localRemaining = localLimitMs === undefined
        || isUnlimitedWorkflowRuntimeLimit(localLimitMs)
        || !Number.isFinite(localLimitMs)
        ? WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS
        : localLimitMs;
    const workflowRemaining = Number.isFinite(workflowRemainingMs)
        ? workflowRemainingMs
        : WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS;
    return Math.max(
        0,
        Math.min(
            WORKFLOW_ACTION_DEADLINE_HARD_CAP_MS,
            workflowRemaining,
            localRemaining,
        ),
    );
}

export function persistedChildActiveLimit(
    configuredParallelSteps: number,
    requestedActiveChildren: number,
): number {
    const parallelLimit = isUnlimitedWorkflowRuntimeLimit(configuredParallelSteps)
        ? MAX_PERSISTED_ACTIVE_CHILDREN
        : configuredParallelSteps;
    return Math.max(
        1,
        Math.min(
            MAX_PERSISTED_ACTIVE_CHILDREN,
            requestedActiveChildren,
            parallelLimit,
        ),
    );
}
