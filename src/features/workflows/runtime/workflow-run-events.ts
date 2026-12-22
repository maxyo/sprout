import type {WorkflowRunScope, WorkflowRunStatus} from '../entities/workflow-run.entity';

export type WorkflowRunEventType =
    | 'workflow.run.completed'
    | 'workflow.run.failed'
    | 'workflow.run.cancelled'
    | 'workflow.run.recovery_required'
    | 'workflow.run.waiting';

export type WorkflowRunEventPayload = {
    eventId?: string;
    completionSequence?: number;
    type: WorkflowRunEventType;
    workflowRunId: string;
    workflowName: string;
    status: WorkflowRunStatus;
    scope: WorkflowRunScope;
    ownerUserId: string | null;
    direction: string | null;
    createdByUserId: string | null;
    triggerAncestry: readonly string[];
    startedAt: string | null;
    finishedAt: string | null;
    updatedAt: string;
    output: unknown;
    error: string | null;
    pendingPrompt: unknown;
};

/**
 * Fine-grained run/step transition signal, emitted after the owning transaction commits.
 *
 * Deliberately not a `WorkflowRunEventType`: the payload carries no run output and is a
 * pointer to freshly committed state rather than a durable, at-least-once lifecycle event.
 * Schedules and triggers must keep subscribing to the terminal types only.
 */
export const WORKFLOW_RUN_PROGRESS_EVENT = 'workflow.run.progress';

export type WorkflowRunStepTransition = 'started' | 'waiting' | 'completed' | 'failed';

export type WorkflowRunProgressEventPayload = {
    workflowRunId: string;
    workflowName: string;
    status: WorkflowRunStatus;
    completionSequence: number;
    stateScope: string | null;
    stepId: string | null;
    stepStatus: WorkflowRunStepTransition | null;
};
