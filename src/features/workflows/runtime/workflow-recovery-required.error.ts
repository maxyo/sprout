export class WorkflowRecoveryRequiredError extends Error {
    readonly code = 'workflow_recovery_required' as const;
    constructor(message: string) {
        super(message);
        this.name = 'WorkflowRecoveryRequiredError';
    }
}

export class WorkflowSuspendedError extends Error {
    readonly code = 'workflow_suspended' as const;
    constructor(readonly waitRequestId: string) {
        super(`Workflow execution suspended on durable wait request "${waitRequestId}".`);
        this.name = 'WorkflowSuspendedError';
    }
}

export type WorkflowDurableActionOutcome =
    | Readonly<{
        status: 'waiting_approval';
        actionSetId: string;
        waitRequestId: string;
    }>
    | Readonly<{
        status: 'waiting_execution';
        actionSetId: string;
        pollAfterMs: number;
    }>
    | Readonly<{
        status: 'recovery_required';
        actionId: string | null;
        authoritativeLookup: string | null;
    }>;

export class WorkflowDurableActionOutcomeError extends Error {
    readonly code = 'workflow_durable_action_outcome' as const;

    constructor(readonly outcome: WorkflowDurableActionOutcome, message: string) {
        super(message);
        this.name = 'WorkflowDurableActionOutcomeError';
    }
}
