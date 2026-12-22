import {
    SproutWorkflowFailureError,
    z,
    type SproutWorkflowFailureEvidenceKind,
} from '@sprout/sdk/package';
import {
    ClassificationPrepareInputSchema,
    TaskClassificationContextSchema,
    type ClassificationPrepareInput,
    type TaskClassificationContext,
} from '../../contracts/classification-contracts';
import {
    ClassificationEvidenceSchema,
    type HashValue,
} from '../../contracts/core-contracts';
import {TaskSchema, type Task} from '../../contracts/task-contracts';
import {sha256Rfc8785} from '../hashing/rfc8785';
import {
    calculateCanonicalPreparedTaskContextHash,
} from '../hashing/prepared-task-context-hash';
import {
    TaskJsonSchemaIdentity,
} from '../schema-generation/classification-contract-schemas';
import {
    sameHashIdentity,
    sameJson,
    stableIdentity,
} from '../value-semantics';
import {
    redactWorkflowSensitive,
} from '../redact-workflow-sensitive';

export type ClassificationWorkflowErrorCode =
    | 'classify_task.input_binding_invalid'
    | 'classify_task.catalog_invalid';

export class ClassificationWorkflowError extends SproutWorkflowFailureError {
    constructor(
        readonly code: ClassificationWorkflowErrorCode,
        message: string,
        kind: SproutWorkflowFailureEvidenceKind,
        cause?: unknown,
    ) {
        super(message, {
            kind,
            code,
            retryable: false,
            sideEffectState: 'none',
        }, cause);
        this.name = 'ClassificationWorkflowError';
    }
}

export function validateClassifyTaskInputBinding(input: unknown): ClassificationPrepareInput {
    let parsed: ClassificationPrepareInput;
    try {
        parsed = ClassificationPrepareInputSchema.parse(input);
    } catch (error) {
        throw classificationError(
            'classify_task.input_binding_invalid',
            'Task classification input does not match its strict contract.',
            'input_validation',
            error,
        );
    }
    if (parsed.task.key !== parsed.context.taskKey) {
        throw classificationError(
            'classify_task.input_binding_invalid',
            'Task and prepared context keys do not match.',
            'input_validation',
        );
    }
    if (!sameJson(parsed.task.target, parsed.context.primaryTarget)) {
        throw classificationError(
            'classify_task.input_binding_invalid',
            'Prepared context primary target does not match the exact Task snapshot target.',
            'input_validation',
        );
    }
    const expectedHash = hashContractNormalizedValue(
        parsed.task,
        TaskJsonSchemaIdentity.effectiveSchemaId,
    );
    if (!sameHashIdentity(parsed.context.taskSnapshotHash, expectedHash)) {
        throw classificationError(
            'classify_task.input_binding_invalid',
            'Prepared context does not bind the exact canonical Task.',
            'input_validation',
        );
    }
    if (
        parsed.context.taskSourceGuard !== null
        && !sameHashIdentity(
            parsed.context.taskSourceGuard.taskSnapshotHash,
            parsed.context.taskSnapshotHash,
        )
    ) {
        throw classificationError(
            'classify_task.input_binding_invalid',
            'Task source guard does not bind the exact canonical Task.',
            'input_validation',
        );
    }
    let expectedContextHash: HashValue;
    try {
        expectedContextHash = calculateCanonicalPreparedTaskContextHash(
            parsed.context,
        );
    } catch (error) {
        throw classificationError(
            'classify_task.input_binding_invalid',
            'Prepared context cannot be canonically normalized.',
            'input_validation',
            error,
        );
    }
    if (!sameHashIdentity(parsed.context.snapshotHash, expectedContextHash)) {
        throw classificationError(
            'classify_task.input_binding_invalid',
            'Prepared context snapshot hash does not bind its exact semantic content.',
            'input_validation',
        );
    }
    return parsed;
}

export function calculateCanonicalTaskHash(task: unknown): HashValue {
    const normalized = TaskSchema.parse(task);
    return hashContractNormalizedValue(
        normalized,
        TaskJsonSchemaIdentity.effectiveSchemaId,
    );
}

export function hashContractNormalizedValue(
    value: unknown,
    effectiveSchemaId: string,
): HashValue {
    return {
        algorithm: 'sha256',
        canonicalization: 'rfc8785',
        digest: sha256Rfc8785(value),
        valueType: 'object',
        normalization: 'contract_normalized',
        effectiveSchemaId,
    };
}

export type ClassificationPreparationData = {
    readonly task: Task;
    readonly context: TaskClassificationContext;
    readonly evidenceIds: readonly string[];
};

export function buildClassificationPreparation(
    rawInput: unknown,
): ClassificationPreparationData {
    let input: ClassificationPrepareInput;
    try {
        input = ClassificationPrepareInputSchema.parse(rawInput);
        validateClassifyTaskInputBinding(input);
    } catch (error) {
        if (error instanceof ClassificationWorkflowError) throw error;
        throw classificationError(
            'classify_task.input_binding_invalid',
            'Task classification input does not match its strict contract.',
            'input_validation',
            error,
        );
    }
    return buildModelProjection(input);
}

function buildModelProjection(
    input: ClassificationPrepareInput,
): ClassificationPreparationData {
    let modelSafeInput: ClassificationPrepareInput;
    try {
        modelSafeInput = ClassificationPrepareInputSchema.parse(
            redactWorkflowSensitive(input),
        );
    } catch (error) {
        throw classificationError(
            'classify_task.catalog_invalid',
            'Task classification input cannot be safely projected for the model.',
            'input_validation',
            error,
        );
    }
    const orderedEvidences = stableProject(
        modelSafeInput.context.evidences,
        (evidence) => {
            try {
                const compatible = ClassificationEvidenceSchema.parse(evidence);
                return {
                    sourceKind: compatible.source.kind,
                    summary: compatible.summary,
                };
            } catch (error) {
                throw classificationError(
                    'classify_task.catalog_invalid',
                    'Prepared context contains classification-incompatible evidence.',
                    'input_validation',
                    error,
                );
            }
        },
    );
    const evidenceIndexById = new Map(orderedEvidences.map(({source}, evidenceIndex) => [
        source.id,
        evidenceIndex,
    ]));
    const evidenceIndices = (
        referencedIds: readonly string[],
        minimum: number,
    ): number[] => {
        const indices = referencedIds.map((evidenceId) => {
            const evidenceIndex = evidenceIndexById.get(evidenceId);
            if (evidenceIndex === undefined) {
                throw classificationError(
                    'classify_task.catalog_invalid',
                    'Prepared context contains an unresolved evidence reference.',
                    'input_validation',
                );
            }
            return evidenceIndex;
        }).sort((left, right) => left - right);
        if (indices.length < minimum || new Set(indices).size !== indices.length) {
            throw classificationError(
                'classify_task.catalog_invalid',
                'Prepared context contains an invalid evidence reference set.',
                'input_validation',
            );
        }
        return indices;
    };

    const context = TaskClassificationContextSchema.parse({
        coverage: {
            complete: modelSafeInput.context.coverage.complete,
            missingRequiredSourceCount:
                modelSafeInput.context.coverage.missingSourceIds.length,
            optionalOmittedSourceCount:
                modelSafeInput.context.coverage.optionalOmittedSourceIds.length,
            missingRequiredResolverCount:
                modelSafeInput.context.coverage.missingResolverIds.length,
        },
        facts: stableProject(
            modelSafeInput.context.facts,
            (fact) => ({
                statement: fact.statement,
                evidenceIndices: evidenceIndices(fact.evidenceIds, 1),
            }),
        ).map(({projected}) => projected),
        contradictions: stableProject(
            modelSafeInput.context.contradictions,
            (contradiction) => ({
                summary: contradiction.summary,
                evidenceIndices: evidenceIndices(
                    contradiction.evidenceIds,
                    2,
                ),
                blocking: contradiction.blocking,
            }),
        ).map(({projected}) => projected),
        evidenceCatalog: orderedEvidences.map(({projected}, evidenceIndex) => ({
            evidenceIndex,
            sourceKind: projected.sourceKind,
            summary: projected.summary,
        })),
    });
    return {
        task: modelSafeInput.task,
        context,
        evidenceIds: orderedEvidences.map(({source}) => source.id),
    };
}

function stableProject<TSource, TProjected>(
    values: readonly TSource[],
    project: (value: TSource) => TProjected,
): Array<{readonly source: TSource; readonly projected: TProjected}> {
    return values.map((source) => ({
        source,
        projected: project(source),
    })).sort((left, right) => {
        const semantic = stableIdentity(left.projected)
            .localeCompare(stableIdentity(right.projected));
        if (semantic !== 0) return semantic;
        return stableIdentity(left.source).localeCompare(stableIdentity(right.source));
    });
}

function classificationError(
    code: ClassificationWorkflowErrorCode,
    message: string,
    kind: SproutWorkflowFailureEvidenceKind,
    cause?: unknown,
): ClassificationWorkflowError {
    return new ClassificationWorkflowError(code, message, kind, sanitizeCause(cause));
}

function sanitizeCause(cause: unknown): unknown {
    if (cause instanceof z.ZodError) {
        return new Error(cause.issues.map((issue) =>
            `${issue.path.join('.') || '<root>'}: ${issue.message}`
        ).join('; '));
    }
    return cause;
}
