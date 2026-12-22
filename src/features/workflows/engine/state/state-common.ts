import {type EntityManager} from 'typeorm';
import {z} from 'zod';
import {WorkflowRunEntity, type WorkflowRunStatus} from '../../entities/workflow-run.entity';

export const EngineStateIdSchema = z.string().trim().min(1).max(512);
export const EngineStateTimestampSchema = z.date();
export const EngineStateNullableUserIdSchema = EngineStateIdSchema.nullable();

export const ACTIVE_WORKFLOW_RUN_STATUSES: ReadonlySet<WorkflowRunStatus> = new Set([
    'queued',
    'running',
    'waiting',
    'cancelling',
] satisfies readonly WorkflowRunStatus[]);

export const TERMINAL_WORKFLOW_RUN_STATUSES: ReadonlySet<WorkflowRunStatus> = new Set([
    'completed',
    'failed',
    'cancelled',
    'recovery_required',
] satisfies readonly WorkflowRunStatus[]);

export class WorkflowEngineStateConflictError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'WorkflowEngineStateConflictError';
    }
}

export class WorkflowEngineStateNotFoundError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'WorkflowEngineStateNotFoundError';
    }
}

export class WorkflowEngineStateFenceError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'WorkflowEngineStateFenceError';
    }
}

export async function requireWorkflowRun(
    manager: EntityManager,
    workflowRunId: string,
): Promise<WorkflowRunEntity> {
    const run = await manager.getRepository(WorkflowRunEntity).findOneBy({id: workflowRunId});
    if (run === null) {
        throw new WorkflowEngineStateNotFoundError(`Workflow run "${workflowRunId}" does not exist.`);
    }
    return run;
}

export function assertRunIsActive(run: WorkflowRunEntity, operation: string): void {
    if (!isActiveWorkflowRunStatus(run.status) || run.status === 'cancelling') {
        throw new WorkflowEngineStateConflictError(
            `Cannot ${operation} for workflow run "${run.id}" in status "${run.status}".`,
        );
    }
}

export function assertRunExecutionLease(
    run: WorkflowRunEntity,
    input: {
        executionEpoch: number;
        leaseToken: string;
        now: Date;
    },
    operation: string,
    allowedStatuses: readonly WorkflowRunStatus[] = ['running'],
): void {
    if (
        run.executionEpoch !== input.executionEpoch
        || run.leaseToken !== input.leaseToken
        || run.lockExpiresAt <= input.now
        || !allowedStatuses.includes(run.status)
    ) {
        throw new WorkflowEngineStateFenceError(
            `Cannot ${operation} for workflow run "${run.id}" with a stale execution lease.`,
        );
    }
}

export function isActiveWorkflowRunStatus(status: WorkflowRunStatus): boolean {
    return ACTIVE_WORKFLOW_RUN_STATUSES.has(status);
}

export function isTerminalWorkflowRunStatus(status: WorkflowRunStatus): boolean {
    return TERMINAL_WORKFLOW_RUN_STATUSES.has(status);
}

export function parseStoredJson<T>(
    value: string,
    schema: z.ZodType<T>,
    label: string,
): T {
    let parsed: unknown;
    try {
        parsed = JSON.parse(value) as unknown;
    } catch {
        throw new WorkflowEngineStateConflictError(`${label} contains invalid JSON.`);
    }
    const result = schema.safeParse(parsed);
    if (!result.success) {
        throw new WorkflowEngineStateConflictError(`${label} does not satisfy its persisted contract.`);
    }
    return result.data;
}

export function workflowRunUserId(run: WorkflowRunEntity): string | null {
    return run.scope === 'team'
        ? run.createdByUserId
        : run.ownerUserId ?? run.createdByUserId;
}

export function workflowRunTeamId(run: WorkflowRunEntity): string | null {
    return run.scope === 'team' ? run.direction : null;
}
