import {
    isSproutWorkflowFailureError,
    SproutWorkflowFailureError,
    type SproutWorkflowFailureEvidence,
    type SproutWorkflowFailureEvidenceKind,
} from '@sprout/sdk/package';
import type {RunTokenUsage} from '../../../shared/contracts/app.types';

export type WorkflowFailureEvidenceKind = SproutWorkflowFailureEvidenceKind;
export type WorkflowFailureEvidence = SproutWorkflowFailureEvidence;

export type WorkflowFailedStepContext = {
    workflowName: string;
    persistedStepId: string;
    logicalStepId: string;
    outputSchema: Record<string, unknown> | null;
};

export class WorkflowNodeError extends Error {
    constructor(
        message: string,
        readonly tokenUsage: RunTokenUsage | null = null,
    ) {
        super(message);
        this.name = 'WorkflowNodeError';
    }
}

export class WorkflowAdmissionError extends WorkflowNodeError {
    constructor(
        message: string,
        tokenUsage: RunTokenUsage | null = null,
    ) {
        super(message, tokenUsage);
        this.name = 'WorkflowAdmissionError';
    }
}

export class WorkflowTypedFailureError extends SproutWorkflowFailureError {
    constructor(
        message: string,
        workflowFailure: WorkflowFailureEvidence,
        readonly tokenUsage: RunTokenUsage | null = null,
        cause?: unknown,
    ) {
        super(message, workflowFailure, cause);
        this.name = 'WorkflowTypedFailureError';
    }
}

export function attachWorkflowFailureStepPath(error: unknown, stepPath: string[]): unknown {
    if (isSproutWorkflowFailureError(error)) {
        if (!error.workflowFailure.stepPath || error.workflowFailure.stepPath.length === 0) {
            error.workflowFailure.stepPath = [...stepPath];
        }
        return error;
    }
    if (error !== null && typeof error === 'object') {
        Object.defineProperty(error, 'workflowStepPath', {value: [...stepPath], enumerable: false, configurable: true});
        return error;
    }
    return new WorkflowTypedFailureError(String(error), {
        kind: 'unknown',
        code: 'non_error_throw',
        retryable: false,
        sideEffectState: 'none',
        stepPath: [...stepPath],
    });
}

export function attachWorkflowFailedStepContext(error: unknown, context: WorkflowFailedStepContext): unknown {
    if (error !== null && typeof error === 'object' && !('workflowFailedStepContext' in error)) {
        Object.defineProperty(error, 'workflowFailedStepContext', {value: context, enumerable: false, configurable: true});
    }
    return error;
}

export function readWorkflowFailedStepContext(error: unknown): WorkflowFailedStepContext | null {
    let current = error;
    for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
        if (typeof current === 'object' && 'workflowFailedStepContext' in current) {
            const value: unknown = current.workflowFailedStepContext;
            if (isWorkflowFailedStepContext(value)) return value;
        }
        current = typeof current === 'object' && 'cause' in current ? current.cause : undefined;
    }
    return null;
}

function isWorkflowFailedStepContext(value: unknown): value is WorkflowFailedStepContext {
    if (value === null || typeof value !== 'object') return false;
    return 'workflowName' in value && typeof value.workflowName === 'string'
        && 'persistedStepId' in value && typeof value.persistedStepId === 'string'
        && 'logicalStepId' in value && typeof value.logicalStepId === 'string'
        && 'outputSchema' in value
        && (value.outputSchema === null || typeof value.outputSchema === 'object' && !Array.isArray(value.outputSchema));
}

export class WorkflowToolResultTooLargeError extends WorkflowNodeError {
    readonly code = 'tool_result_too_large' as const;

    constructor(
        message: string,
        readonly operationCompleted: boolean | null,
        readonly sideEffectRisk: 'read_only' | 'mutating' | 'unknown',
    ) {
        super(message);
        this.name = 'WorkflowToolResultTooLargeError';
    }
}
