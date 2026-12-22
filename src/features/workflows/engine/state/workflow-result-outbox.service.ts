import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {DataSource, type EntityManager} from 'typeorm';
import {z} from 'zod';
import {
    WorkflowChannelDeliveryDestinationSchema,
    type WorkflowChannelDeliveryDestination,
} from '../../../channels/core/workflow-question-delivery';
import {WorkflowResultOutboxEntity} from '../../entities/workflow-engine-state.entities';
import {redactWorkflowSensitive} from '../../runtime/workflow-redaction';
import {WorkflowValueSchema, stableJson, type WorkflowValue} from '../common';
import {
    EngineStateIdSchema,
    EngineStateTimestampSchema,
    WorkflowEngineStateConflictError,
    WorkflowEngineStateFenceError,
    isTerminalWorkflowRunStatus,
    parseStoredJson,
    requireWorkflowRun,
} from './state-common';

const EnqueueResultSchema = z.object({
    workflowRunId: EngineStateIdSchema,
    completionSequence: z.number().int().positive(),
    destination: WorkflowChannelDeliveryDestinationSchema.nullable(),
    envelope: WorkflowValueSchema,
}).strict();

const ClaimResultsSchema = z.object({
    claimOwnerId: EngineStateIdSchema,
    limit: z.number().int().min(1).max(100),
    leaseMs: z.number().int().min(1).max(3_600_000),
    excludedIds: z.array(z.number().int().positive()).max(100).default([]),
    now: EngineStateTimestampSchema.optional(),
}).strict();

const CompleteClaimSchema = z.object({
    outboxId: z.number().int().positive(),
    claimToken: EngineStateIdSchema,
    claimOwnerId: EngineStateIdSchema,
    outcome: z.enum(['published', 'retry', 'failed']),
    error: z.string().trim().min(1).max(16_384).optional(),
    retryDelayMs: z.number().int().min(0).max(86_400_000).optional(),
    now: EngineStateTimestampSchema.optional(),
}).strict().superRefine((value, context) => {
    if (value.outcome !== 'published' && value.error === undefined) {
        context.addIssue({
            code: 'custom',
            message: `error is required for outcome "${value.outcome}"`,
            path: ['error'],
        });
    }
    if (value.outcome === 'published' && value.error !== undefined) {
        context.addIssue({
            code: 'custom',
            message: 'error is not allowed for a published result',
            path: ['error'],
        });
    }
    if (value.outcome !== 'retry' && value.retryDelayMs !== undefined) {
        context.addIssue({
            code: 'custom',
            message: 'retryDelayMs is only allowed for a retry',
            path: ['retryDelayMs'],
        });
    }
});

const RenewClaimSchema = z.object({
    outboxId: z.number().int().positive(),
    claimToken: EngineStateIdSchema,
    claimOwnerId: EngineStateIdSchema,
    leaseMs: z.number().int().min(1).max(3_600_000),
    now: EngineStateTimestampSchema.optional(),
}).strict();

export type EnqueueWorkflowResultInput = z.input<typeof EnqueueResultSchema>;
export type ClaimWorkflowResultsInput = z.input<typeof ClaimResultsSchema>;
export type CompleteWorkflowResultClaimInput = z.input<typeof CompleteClaimSchema>;
export type RenewWorkflowResultClaimInput = z.input<typeof RenewClaimSchema>;

export type WorkflowResultOutboxItem = {
    id: number;
    workflowRunId: string;
    completionSequence: number;
    destination: WorkflowChannelDeliveryDestination | null;
    envelope: WorkflowValue;
    status: WorkflowResultOutboxEntity['status'];
    attempts: number;
    availableAt: Date;
    claimToken: string | null;
    claimOwnerId: string | null;
    claimedAt: Date | null;
    claimExpiresAt: Date | null;
    claimRenewedAt: Date | null;
    lastError: string | null;
    publishedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
};

export type ClaimedWorkflowResult = WorkflowResultOutboxItem & {
    status: 'dispatching';
    claimToken: string;
    claimOwnerId: string;
    claimedAt: Date;
    claimExpiresAt: Date;
};

@Injectable()
export class WorkflowResultOutboxService {
    public constructor(private readonly dataSource: DataSource) {}

    async enqueue(input: EnqueueWorkflowResultInput): Promise<WorkflowResultOutboxItem> {
        const parsed = EnqueueResultSchema.parse(input);
        return this.dataSource.transaction((manager) => this.enqueueWithManager(manager, parsed));
    }

    async enqueueWithManager(
        manager: EntityManager,
        input: EnqueueWorkflowResultInput,
    ): Promise<WorkflowResultOutboxItem> {
        const parsed = EnqueueResultSchema.parse(input);
        const run = await requireWorkflowRun(manager, parsed.workflowRunId);
        if (!isTerminalWorkflowRunStatus(run.status)) {
            throw new WorkflowEngineStateConflictError(
                `Workflow run "${run.id}" is not terminal and cannot be published.`,
            );
        }
        if (run.completionSequence !== parsed.completionSequence) {
            throw new WorkflowEngineStateConflictError(
                `Completion sequence ${parsed.completionSequence} does not match workflow run `
                + `"${run.id}" sequence ${run.completionSequence}.`,
            );
        }
        const envelopeJson = stableJson(WorkflowValueSchema.parse(
            redactWorkflowSensitive(parsed.envelope),
        ));
        const persistedEnvelope = parseStoredJson(
            run.resultEnvelopeJson,
            WorkflowValueSchema,
            `Workflow run "${run.id}" result envelope`,
        );
        const persistedEnvelopeJson = stableJson(WorkflowValueSchema.parse(
            redactWorkflowSensitive(persistedEnvelope),
        ));
        if (persistedEnvelopeJson !== envelopeJson) {
            throw new WorkflowEngineStateConflictError(
                `Outbox envelope does not match workflow run "${run.id}" result envelope.`,
            );
        }

        const destinationJson = stableJson(parsed.destination);
        const repository = manager.getRepository(WorkflowResultOutboxEntity);
        const existing = await repository.findOneBy({
            workflowRunId: parsed.workflowRunId,
            completionSequence: parsed.completionSequence,
        });
        if (existing !== null) {
            if (existing.destinationJson !== destinationJson || existing.envelopeJson !== envelopeJson) {
                throw new WorkflowEngineStateConflictError(
                    `Workflow result outbox entry for run "${run.id}" and completion `
                    + `${parsed.completionSequence} already exists with different content.`,
                );
            }
            return toOutboxItem(existing);
        }

        const entity = repository.create({
            workflowRunId: parsed.workflowRunId,
            completionSequence: parsed.completionSequence,
            destinationJson,
            envelopeJson,
            status: 'pending',
            attempts: 0,
            availableAt: new Date(),
            claimToken: null,
            claimOwnerId: null,
            claimedAt: null,
            claimExpiresAt: null,
            claimRenewedAt: null,
            lastError: null,
            publishedAt: null,
        });
        return toOutboxItem(await repository.save(entity));
    }

    async claim(input: ClaimWorkflowResultsInput): Promise<ClaimedWorkflowResult[]> {
        const parsed = ClaimResultsSchema.parse(input);
        const now = parsed.now ?? new Date();
        const claimExpiresAt = new Date(now.getTime() + parsed.leaseMs);
        return this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(WorkflowResultOutboxEntity);
            const tableName = manager.connection.driver.escape(repository.metadata.tablePath);
            const candidateQuery = repository
                .createQueryBuilder('outbox')
                .where(
                    `((outbox.status = 'pending' AND outbox.availableAt <= :now) `
                    + `OR (outbox.status = 'dispatching' `
                    + `AND outbox.claimExpiresAt IS NOT NULL `
                    + `AND outbox.claimExpiresAt <= :now))`,
                    {now},
                )
                .orderBy('outbox.createdAt', 'ASC')
                .addOrderBy('outbox.id', 'ASC')
                .limit(parsed.limit);
            if (parsed.excludedIds.length > 0) {
                candidateQuery.andWhere('outbox.id NOT IN (:...excludedIds)', {
                    excludedIds: parsed.excludedIds,
                });
            }
            candidateQuery.andWhere(noEarlierUnsettledResult(tableName, 'outbox'));
            const candidates = await candidateQuery.getMany();

            const claimed: ClaimedWorkflowResult[] = [];
            for (const candidate of candidates) {
                const claimToken = randomUUID();
                const result = await manager
                    .createQueryBuilder()
                    .update(WorkflowResultOutboxEntity)
                    .set({
                        status: 'dispatching',
                        claimToken,
                        claimOwnerId: parsed.claimOwnerId,
                        claimedAt: now,
                        claimExpiresAt,
                        claimRenewedAt: null,
                        attempts: () => '"attempts" + 1',
                    })
                    .where('"id" = :id', {id: candidate.id})
                    .andWhere(
                        `(("status" = 'pending' AND "availableAt" <= :now) `
                        + `OR ("status" = 'dispatching' `
                        + `AND "claimExpiresAt" IS NOT NULL AND "claimExpiresAt" <= :now))`,
                        {now},
                    )
                    .andWhere(noEarlierUnsettledResult(tableName, tableName))
                    .execute();
                if (result.affected !== 1) continue;
                const row = await manager
                    .getRepository(WorkflowResultOutboxEntity)
                    .findOneByOrFail({id: candidate.id});
                const item = toOutboxItem(row);
                if (
                    item.status !== 'dispatching'
                    || item.claimToken === null
                    || item.claimOwnerId === null
                    || item.claimedAt === null
                    || item.claimExpiresAt === null
                ) {
                    throw new WorkflowEngineStateConflictError(
                        `Claimed workflow result outbox entry ${item.id} has invalid lease state.`,
                    );
                }
                claimed.push({
                    ...item,
                    status: 'dispatching',
                    claimToken: item.claimToken,
                    claimOwnerId: item.claimOwnerId,
                    claimedAt: item.claimedAt,
                    claimExpiresAt: item.claimExpiresAt,
                });
            }
            return claimed;
        });
    }

    async completeClaim(input: CompleteWorkflowResultClaimInput): Promise<WorkflowResultOutboxItem> {
        const parsed = CompleteClaimSchema.parse(input);
        const now = parsed.now ?? new Date();
        return this.dataSource.transaction(async (manager) => {
            const next = completionUpdate(
                parsed.outcome,
                parsed.error,
                parsed.retryDelayMs,
                now,
            );
            const result = await manager
                .createQueryBuilder()
                .update(WorkflowResultOutboxEntity)
                .set(next)
                .where('"id" = :id', {id: parsed.outboxId})
                .andWhere(`"status" = 'dispatching'`)
                .andWhere('"claimToken" = :claimToken', {claimToken: parsed.claimToken})
                .andWhere('"claimOwnerId" = :claimOwnerId', {claimOwnerId: parsed.claimOwnerId})
                .andWhere('"claimExpiresAt" IS NOT NULL AND "claimExpiresAt" > :now', {now})
                .execute();
            if (result.affected !== 1) {
                throw new WorkflowEngineStateFenceError(
                    `Workflow result outbox claim ${parsed.outboxId} is missing, expired, or fenced.`,
                );
            }
            const row = await manager
                .getRepository(WorkflowResultOutboxEntity)
                .findOneByOrFail({id: parsed.outboxId});
            return toOutboxItem(row);
        });
    }

    async renewClaim(input: RenewWorkflowResultClaimInput): Promise<ClaimedWorkflowResult> {
        const parsed = RenewClaimSchema.parse(input);
        const now = parsed.now ?? new Date();
        return this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(WorkflowResultOutboxEntity);
            const current = await repository.findOneBy({id: parsed.outboxId});
            if (
                current === null
                || current.status !== 'dispatching'
                || current.claimToken !== parsed.claimToken
                || current.claimOwnerId !== parsed.claimOwnerId
                || current.claimExpiresAt === null
                || current.claimExpiresAt <= now
            ) {
                throw new WorkflowEngineStateFenceError(
                    `Workflow result outbox claim ${parsed.outboxId} is missing, expired, or fenced.`,
                );
            }
            const claimExpiresAt = new Date(now.getTime() + parsed.leaseMs);
            const result = await manager
                .createQueryBuilder()
                .update(WorkflowResultOutboxEntity)
                .set({claimExpiresAt, claimRenewedAt: now})
                .where('"id" = :id', {id: current.id})
                .andWhere(`"status" = 'dispatching'`)
                .andWhere('"claimToken" = :claimToken', {claimToken: parsed.claimToken})
                .andWhere('"claimOwnerId" = :claimOwnerId', {claimOwnerId: parsed.claimOwnerId})
                .andWhere('"claimExpiresAt" = :previousClaimExpiresAt', {
                    previousClaimExpiresAt: current.claimExpiresAt,
                })
                .execute();
            if (result.affected !== 1) {
                throw new WorkflowEngineStateFenceError(
                    `Workflow result outbox claim ${parsed.outboxId} changed while it was renewed.`,
                );
            }
            const item = toOutboxItem(await repository.findOneByOrFail({id: current.id}));
            if (
                item.status !== 'dispatching'
                || item.claimToken === null
                || item.claimOwnerId === null
                || item.claimedAt === null
                || item.claimExpiresAt === null
            ) {
                throw new WorkflowEngineStateConflictError(
                    `Renewed workflow result outbox entry ${item.id} has invalid lease state.`,
                );
            }
            return {
                ...item,
                status: 'dispatching',
                claimToken: item.claimToken,
                claimOwnerId: item.claimOwnerId,
                claimedAt: item.claimedAt,
                claimExpiresAt: item.claimExpiresAt,
            };
        });
    }
}

function noEarlierUnsettledResult(tableName: string, outerAlias: string): string {
    return `NOT EXISTS (`
        + `SELECT 1 FROM ${tableName} AS "earlier" `
        + `WHERE "earlier"."workflowRunId" = ${outerAlias}."workflowRunId" `
        + `AND "earlier"."completionSequence" < ${outerAlias}."completionSequence" `
        + `AND "earlier"."status" NOT IN ('published', 'failed')`
        + `)`;
}

function completionUpdate(
    outcome: 'published' | 'retry' | 'failed',
    error: string | undefined,
    retryDelayMs: number | undefined,
    now: Date,
): Partial<WorkflowResultOutboxEntity> {
    if (outcome === 'published') {
        return {
            status: 'published',
            claimToken: null,
            claimOwnerId: null,
            claimedAt: null,
            claimExpiresAt: null,
            claimRenewedAt: null,
            lastError: null,
            publishedAt: now,
        };
    }
    return {
        status: outcome === 'retry' ? 'pending' : 'failed',
        availableAt: outcome === 'retry'
            ? new Date(now.getTime() + (retryDelayMs ?? 0))
            : now,
        claimToken: null,
        claimOwnerId: null,
        claimedAt: null,
        claimExpiresAt: null,
        claimRenewedAt: null,
        lastError: error ?? null,
        publishedAt: null,
    };
}

function toOutboxItem(row: WorkflowResultOutboxEntity): WorkflowResultOutboxItem {
    return {
        id: row.id,
        workflowRunId: row.workflowRunId,
        completionSequence: row.completionSequence,
        destination: parseStoredJson(
            row.destinationJson,
            WorkflowChannelDeliveryDestinationSchema.nullable(),
            `Workflow result outbox destination ${row.id}`,
        ),
        envelope: parseStoredJson(
            row.envelopeJson,
            WorkflowValueSchema,
            `Workflow result outbox envelope ${row.id}`,
        ),
        status: row.status,
        attempts: row.attempts,
        availableAt: row.availableAt,
        claimToken: row.claimToken,
        claimOwnerId: row.claimOwnerId,
        claimedAt: row.claimedAt,
        claimExpiresAt: row.claimExpiresAt,
        claimRenewedAt: row.claimRenewedAt,
        lastError: row.lastError,
        publishedAt: row.publishedAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}
