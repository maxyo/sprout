import type {MutationReport} from '@sprout/sdk';
import type {WorkflowToolExecution} from './compiler';

export const WORKFLOW_MUTATION_REPORT_NOT_APPLIED_CODE = 'not_applied';
export const WORKFLOW_MUTATION_REPORT_NOT_APPLIED_MESSAGE =
    'The mutation Tool was not applied.';

/**
 * `steps.<id>.report` is a pure projection of data the run already persists —
 * the step's execution envelope — flattened into the engine-owned
 * `sprout://contracts/mutation-report` shape. It is sugar in the same sense as
 * `steps.<id>.outcome`: nothing new is stored, and nothing here can disagree
 * with `steps.<id>.execution`.
 *
 * A mutation step that never ran — excluded by `when` or by an unselected
 * branch — has no execution envelope and reports `skipped`.
 */
export function projectWorkflowMutationReport(
    execution: WorkflowToolExecution | null | undefined,
): MutationReport {
    if (execution === null || execution === undefined) {
        return {
            status: 'skipped',
            errorCode: null,
            errorMessage: null,
            actionRefs: [],
        };
    }
    if (execution.state === 'not_applied') {
        return {
            status: 'not_applied',
            errorCode: execution.failure?.code
                ?? WORKFLOW_MUTATION_REPORT_NOT_APPLIED_CODE,
            errorMessage: execution.failure?.message
                ?? WORKFLOW_MUTATION_REPORT_NOT_APPLIED_MESSAGE,
            actionRefs: execution.actionRef === null ? [] : [{...execution.actionRef}],
        };
    }
    return {
        status: execution.state,
        errorCode: null,
        errorMessage: null,
        actionRefs: [{...execution.actionRef}],
    };
}
