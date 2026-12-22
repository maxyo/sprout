export type WorkflowNameProjection = 'exact' | 'dynamic' | 'overflow' | 'none';

export type WorkflowNameProjectionResult = {
    workflowName: string;
    projection: WorkflowNameProjection;
};

export class WorkflowNameProjector {
    private readonly exactNames: Set<string>;

    constructor(
        activeWorkflowNames: readonly string[],
        limit: number,
    ) {
        if (!Number.isInteger(limit) || limit < 1) {
            throw new Error('metrics.workflowNameLabelLimit must be a positive integer.');
        }
        this.exactNames = new Set([...new Set(activeWorkflowNames)].sort().slice(0, limit));
    }

    project(input: {workflowName?: string | null; source?: string | null}): WorkflowNameProjectionResult {
        if (!input.workflowName) return {workflowName: '__none__', projection: 'none'};
        if (this.exactNames.has(input.workflowName)) {
            return {workflowName: input.workflowName, projection: 'exact'};
        }
        if (input.source === 'inline' || input.source === 'dynamic') {
            return {workflowName: '__dynamic__', projection: 'dynamic'};
        }
        return {workflowName: '__overflow__', projection: 'overflow'};
    }

    get exactNameCount(): number {
        return this.exactNames.size;
    }
}
