import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {WorkflowExternalEvaluationEntity} from '../../entities/workflow-engine-state.entities';
import {
    Sha256DigestSchema,
    WorkflowValueSchema,
    stableJson,
    stableSha256,
    type WorkflowValue,
} from '../common';
import {
    EngineStateIdSchema,
    EngineStateTimestampSchema,
    WorkflowEngineStateConflictError,
    assertRunExecutionLease,
    assertRunIsActive,
    parseStoredJson,
    requireWorkflowRun,
} from './state-common';

const SubmitOrGetEvaluationSchema = z.object({
    evaluationId: EngineStateIdSchema.optional(),
    workflowRunId: EngineStateIdSchema,
    executionEpoch: z.number().int().positive(),
    leaseToken: EngineStateIdSchema,
    submissionKey: EngineStateIdSchema,
    requestHash: Sha256DigestSchema,
    evaluatorExecutionId: EngineStateIdSchema.nullable().optional(),
    request: WorkflowValueSchema,
    now: EngineStateTimestampSchema.optional(),
}).strict();

const GetEvaluationSchema = z.object({
    submissionKey: EngineStateIdSchema,
    requestHash: Sha256DigestSchema,
}).strict();

const SettleEvaluationSchema = z.object({
    submissionKey: EngineStateIdSchema,
    requestHash: Sha256DigestSchema,
    status: z.enum(['submitted', 'completed', 'ambiguous', 'failed']),
    evaluatorExecutionId: EngineStateIdSchema.nullable().optional(),
    manifestId: EngineStateIdSchema.nullable().optional(),
    manifestDigest: Sha256DigestSchema.nullable().optional(),
    response: WorkflowValueSchema.nullable().optional(),
    responseSignature: z.string().trim().min(1).max(8_192).nullable().optional(),
    costNanoUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
}).strict().superRefine((value, context) => {
    if (value.status === 'completed' && value.response === undefined) {
        context.addIssue({
            code: 'custom',
            message: 'a completed evaluation requires a response',
            path: ['response'],
        });
    }
    if (value.status === 'completed' && (value.responseSignature === undefined || value.responseSignature === null)) {
        context.addIssue({
            code: 'custom',
            message: 'a completed evaluation requires a verified response signature',
            path: ['responseSignature'],
        });
    }
    if (value.status === 'completed' && (value.evaluatorExecutionId === undefined || value.evaluatorExecutionId === null)) {
        context.addIssue({
            code: 'custom',
            message: 'a completed evaluation requires an evaluator execution ID',
            path: ['evaluatorExecutionId'],
        });
    }
    if (
        (value.manifestId === undefined || value.manifestId === null)
        !== (value.manifestDigest === undefined || value.manifestDigest === null)
    ) {
        context.addIssue({
            code: 'custom',
            message: 'manifestId and manifestDigest must be provided together',
            path: ['manifestId'],
        });
    }
    if (
        value.status === 'completed'
        && (value.manifestId === undefined || value.manifestId === null)
    ) {
        context.addIssue({
            code: 'custom',
            message: 'a completed evaluation requires a signed manifest',
            path: ['manifestId'],
        });
    }
    if (value.status === 'submitted' && value.response !== undefined) {
        context.addIssue({
            code: 'custom',
            message: 'a submitted evaluation cannot have a response',
            path: ['response'],
        });
    }
});

export type SubmitOrGetWorkflowEvaluationInput = z.input<typeof SubmitOrGetEvaluationSchema>;
export type SettleWorkflowEvaluationInput = z.input<typeof SettleEvaluationSchema>;

export type WorkflowExternalEvaluation = {
    id: string;
    workflowRunId: string;
    submissionKey: string;
    requestHash: string;
    evaluatorExecutionId: string | null;
    manifestId: string | null;
    manifestDigest: string | null;
    request: WorkflowValue;
    response: WorkflowValue | null;
    responseSignature: string | null;
    costNanoUsd: number | null;
    status: WorkflowExternalEvaluationEntity['status'];
    attempts: number;
    createdAt: Date;
    updatedAt: Date;
};

export type SubmitOrGetWorkflowEvaluationResult = {
    created: boolean;
    evaluation: WorkflowExternalEvaluation;
};

@Injectable()
export class WorkflowExternalEvaluationService {
    public constructor(private readonly dataSource: DataSource) {}

    async submitOrGet(
        input: SubmitOrGetWorkflowEvaluationInput,
    ): Promise<SubmitOrGetWorkflowEvaluationResult> {
        const parsed = SubmitOrGetEvaluationSchema.parse(input);
        const now = parsed.now ?? new Date();
        const calculatedHash = stableSha256(parsed.request);
        if (calculatedHash !== parsed.requestHash) {
            throw new WorkflowEngineStateConflictError(
                `External evaluation request hash mismatch: expected ${calculatedHash}, `
                + `received ${parsed.requestHash}.`,
            );
        }
        const requestJson = stableJson(parsed.request);
        return this.dataSource.transaction(async (manager) => {
            const run = await requireWorkflowRun(manager, parsed.workflowRunId);
            assertRunIsActive(run, 'submit an external evaluation');
            assertRunExecutionLease(run, {
                executionEpoch: parsed.executionEpoch,
                leaseToken: parsed.leaseToken,
                now,
            }, 'submit an external evaluation');
            const repository = manager.getRepository(WorkflowExternalEvaluationEntity);
            const existing = await repository.findOneBy({submissionKey: parsed.submissionKey});
            if (existing !== null) {
                assertSameEvaluation(existing, parsed, requestJson);
                return {created: false, evaluation: toExternalEvaluation(existing)};
            }

            const entity = repository.create({
                id: parsed.evaluationId ?? randomUUID(),
                workflowRunId: parsed.workflowRunId,
                submissionKey: parsed.submissionKey,
                requestHash: parsed.requestHash,
                evaluatorExecutionId: parsed.evaluatorExecutionId ?? null,
                manifestId: null,
                manifestDigest: null,
                requestJson,
                responseJson: null,
                responseSignature: null,
                costNanoUsd: null,
                status: 'pending',
                attempts: 0,
            });
            return {
                created: true,
                evaluation: toExternalEvaluation(await repository.save(entity)),
            };
        });
    }

    async get(
        input: z.input<typeof GetEvaluationSchema>,
    ): Promise<WorkflowExternalEvaluation | null> {
        const parsed = GetEvaluationSchema.parse(input);
        const row = await this.dataSource
            .getRepository(WorkflowExternalEvaluationEntity)
            .findOneBy({submissionKey: parsed.submissionKey});
        if (row === null) return null;
        if (row.requestHash !== parsed.requestHash) {
            throw new WorkflowEngineStateConflictError(
                `Submission key "${parsed.submissionKey}" is already bound to a different request hash.`,
            );
        }
        return toExternalEvaluation(row);
    }

    async settle(input: SettleWorkflowEvaluationInput): Promise<WorkflowExternalEvaluation> {
        const parsed = SettleEvaluationSchema.parse(input);
        return this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(WorkflowExternalEvaluationEntity);
            const current = await repository.findOneBy({submissionKey: parsed.submissionKey});
            if (current === null) {
                throw new WorkflowEngineStateConflictError(
                    `External evaluation "${parsed.submissionKey}" does not exist.`,
                );
            }
            if (current.requestHash !== parsed.requestHash) {
                throw new WorkflowEngineStateConflictError(
                    `Submission key "${parsed.submissionKey}" is bound to a different request hash.`,
                );
            }
            if (current.status === 'completed' || current.status === 'failed') {
                const expectedResponseJson = parsed.response === undefined
                    ? current.responseJson
                    : stableJson(parsed.response);
                if (
                    current.status !== parsed.status
                    || current.evaluatorExecutionId
                        !== (parsed.evaluatorExecutionId ?? current.evaluatorExecutionId)
                    || current.manifestId !== (parsed.manifestId ?? current.manifestId)
                    || current.manifestDigest !== (parsed.manifestDigest ?? current.manifestDigest)
                    || current.responseJson !== expectedResponseJson
                    || current.responseSignature !== (parsed.responseSignature ?? current.responseSignature)
                    || current.costNanoUsd !== (parsed.costNanoUsd ?? current.costNanoUsd)
                ) {
                    throw new WorkflowEngineStateConflictError(
                        `External evaluation "${parsed.submissionKey}" is already terminal.`,
                    );
                }
                return toExternalEvaluation(current);
            }

            const responseJson = parsed.response === undefined ? null : stableJson(parsed.response);
            const update = await manager
                .createQueryBuilder()
                .update(WorkflowExternalEvaluationEntity)
                .set({
                    status: parsed.status,
                    evaluatorExecutionId: parsed.evaluatorExecutionId ?? current.evaluatorExecutionId,
                    manifestId: parsed.manifestId ?? null,
                    manifestDigest: parsed.manifestDigest ?? null,
                    responseJson,
                    responseSignature: parsed.responseSignature ?? null,
                    costNanoUsd: parsed.costNanoUsd ?? null,
                    attempts: () => '"attempts" + 1',
                })
                .where('"id" = :id', {id: current.id})
                .andWhere('"requestHash" = :requestHash', {requestHash: parsed.requestHash})
                .andWhere(`"status" IN ('pending', 'submitted', 'ambiguous')`)
                .execute();
            if (update.affected !== 1) {
                throw new WorkflowEngineStateConflictError(
                    `External evaluation "${parsed.submissionKey}" changed concurrently.`,
                );
            }
            return toExternalEvaluation(await repository.findOneByOrFail({id: current.id}));
        });
    }
}

function assertSameEvaluation(
    existing: WorkflowExternalEvaluationEntity,
    input: z.infer<typeof SubmitOrGetEvaluationSchema>,
    requestJson: string,
): void {
    if (existing.requestHash !== input.requestHash) {
        throw new WorkflowEngineStateConflictError(
            `Submission key "${input.submissionKey}" is already bound to a different request hash.`,
        );
    }
    if (
        existing.workflowRunId !== input.workflowRunId
        || existing.requestJson !== requestJson
        || (
            input.evaluatorExecutionId !== undefined
            && existing.evaluatorExecutionId !== input.evaluatorExecutionId
        )
        || (input.evaluationId !== undefined && existing.id !== input.evaluationId)
    ) {
        throw new WorkflowEngineStateConflictError(
            `Submission key "${input.submissionKey}" is already bound to a different request.`,
        );
    }
}

function toExternalEvaluation(row: WorkflowExternalEvaluationEntity): WorkflowExternalEvaluation {
    return {
        id: row.id,
        workflowRunId: row.workflowRunId,
        submissionKey: row.submissionKey,
        requestHash: row.requestHash,
        evaluatorExecutionId: row.evaluatorExecutionId,
        manifestId: row.manifestId,
        manifestDigest: row.manifestDigest,
        request: parseStoredJson(
            row.requestJson,
            WorkflowValueSchema,
            `External evaluation "${row.submissionKey}" request`,
        ),
        response: row.responseJson === null
            ? null
            : parseStoredJson(
                row.responseJson,
                WorkflowValueSchema,
                `External evaluation "${row.submissionKey}" response`,
            ),
        responseSignature: row.responseSignature,
        costNanoUsd: row.costNanoUsd,
        status: row.status,
        attempts: row.attempts,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}
