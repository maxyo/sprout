import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {DataSource, type EntityManager} from 'typeorm';
import {z} from 'zod';
import {
    WorkflowRunRelationEntity,
    WorkflowSessionCheckpointEntity,
} from '../../entities/workflow-engine-state.entities';
import {WorkflowRunEntity} from '../../entities/workflow-run.entity';
import {
    LiteralModelNameSchema,
    Sha256DigestSchema,
    stableJson,
    stableSha256,
} from '../common';
import {
    EngineStateIdSchema,
    EngineStateTimestampSchema,
    WorkflowEngineStateConflictError,
    WorkflowEngineStateNotFoundError,
    assertRunExecutionLease,
    assertRunIsActive,
    parseStoredJson,
    requireWorkflowRun,
    workflowRunTeamId,
    workflowRunUserId,
} from './state-common';

const ProviderNameSchema = z.string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[a-z][a-z0-9_-]*$/)
    .refine((value) => !value.includes('${'), 'must be a literal provider name');

const SessionIdentitySchema = z.object({
    ownerUserId: EngineStateIdSchema,
    teamId: EngineStateIdSchema.nullable(),
    executableDigest: Sha256DigestSchema,
    subjectDigest: Sha256DigestSchema,
    provider: ProviderNameSchema,
    model: LiteralModelNameSchema,
}).strict();

const CreateSessionCheckpointSchema = SessionIdentitySchema.extend({
    launchExecutableDigest: Sha256DigestSchema,
    checkpointId: EngineStateIdSchema.optional(),
    workflowRunId: EngineStateIdSchema,
    executionEpoch: z.number().int().positive(),
    leaseToken: EngineStateIdSchema,
    stepId: EngineStateIdSchema,
    strategy: z.enum(['fresh', 'fork']),
    parentCheckpointId: EngineStateIdSchema.nullable().optional(),
    continuationId: EngineStateIdSchema,
    expiresAt: EngineStateTimestampSchema.nullable().optional(),
    now: EngineStateTimestampSchema.optional(),
}).strict().superRefine((value, context) => {
    const parentCheckpointId = value.parentCheckpointId ?? null;
    if (value.strategy === 'fresh' && parentCheckpointId !== null) {
        context.addIssue({
            code: 'custom',
            message: 'a fresh session cannot have a parent checkpoint',
            path: ['parentCheckpointId'],
        });
    }
    if (value.strategy === 'fork' && parentCheckpointId === null) {
        context.addIssue({
            code: 'custom',
            message: 'a forked session requires a parent checkpoint',
            path: ['parentCheckpointId'],
        });
    }
});

const ReadSessionCheckpointSchema = SessionIdentitySchema.extend({
    launchExecutableDigest: Sha256DigestSchema,
    checkpointId: EngineStateIdSchema,
    now: EngineStateTimestampSchema.optional(),
}).strict();

const RevokeSessionCheckpointSchema = z.object({
    checkpointId: EngineStateIdSchema,
    revokedAt: EngineStateTimestampSchema.optional(),
}).strict();

const CleanupSessionCheckpointsSchema = z.object({
    now: EngineStateTimestampSchema.optional(),
    limit: z.number().int().min(1).max(1_000).default(100),
}).strict();

const PersistedSessionContinuationSchema = SessionIdentitySchema.extend({
    checkpointId: EngineStateIdSchema,
    workflowRunId: EngineStateIdSchema,
    stepId: EngineStateIdSchema,
    bindingDigest: Sha256DigestSchema,
    strategy: z.enum(['fresh', 'fork']),
    parentCheckpointId: EngineStateIdSchema.nullable(),
    continuationId: EngineStateIdSchema,
}).strict();

export type CreateWorkflowSessionCheckpointInput = z.input<typeof CreateSessionCheckpointSchema>;
export type ReadWorkflowSessionCheckpointInput = z.input<typeof ReadSessionCheckpointSchema>;

export type WorkflowSessionCheckpoint = z.infer<typeof PersistedSessionContinuationSchema> & {
    expiresAt: Date | null;
    revokedAt: Date | null;
    lastUsedAt: Date | null;
    createdAt: Date;
};

export class WorkflowSessionCheckpointUnavailableError extends WorkflowEngineStateConflictError {
    override readonly name = 'WorkflowSessionCheckpointUnavailableError';

    public constructor(
        message: string,
        public readonly reason: 'expired',
    ) {
        super(message);
    }
}

@Injectable()
export class WorkflowSessionCheckpointService {
    public constructor(
        private readonly dataSource: DataSource,
    ) {}

    normalizeCheckpointPointer(pointer: string): string {
        return EngineStateIdSchema.parse(pointer);
    }

    async create(input: CreateWorkflowSessionCheckpointInput): Promise<WorkflowSessionCheckpoint> {
        const parsed = CreateSessionCheckpointSchema.parse(input);
        const now = parsed.now ?? new Date();
        const expiresAt = parsed.expiresAt ?? null;
        if (expiresAt !== null && expiresAt <= now) {
            throw new WorkflowEngineStateConflictError('Session checkpoint expiry must be in the future.');
        }
        return this.dataSource.transaction(async (manager) => {
            const run = await requireWorkflowRun(manager, parsed.workflowRunId);
            assertRunIsActive(run, 'create a session checkpoint');
            assertRunExecutionLease(run, {
                executionEpoch: parsed.executionEpoch,
                leaseToken: parsed.leaseToken,
                now,
            }, 'create a session checkpoint');
            await assertRunBinding(manager, run, parsed);
            const checkpointId = parsed.checkpointId ?? randomUUID();
            const bindingDigest = sessionBindingDigest(parsed);
            const repository = manager.getRepository(WorkflowSessionCheckpointEntity);
            const existing = await repository.findOneBy({id: checkpointId});
            if (existing !== null) {
                const value = this.readAndValidatePersisted(existing);
                assertSameCheckpoint(value, parsed, bindingDigest, expiresAt, existing.expiresAt);
                return toSessionCheckpoint(value, existing);
            }

            const parentCheckpointId = parsed.parentCheckpointId ?? null;
            if (parentCheckpointId !== null) {
                const parent = await repository.findOneBy({id: parentCheckpointId});
                if (parent === null) {
                    throw new WorkflowEngineStateNotFoundError(
                        `Parent session checkpoint "${parentCheckpointId}" does not exist.`,
                    );
                }
                assertCheckpointIsUsable(parent, now);
                const persistedParent = this.readAndValidatePersisted(parent);
                assertSessionIdentity(persistedParent, parsed);
                if (persistedParent.continuationId === parsed.continuationId) {
                    throw new WorkflowEngineStateConflictError(
                        `Forked session checkpoint "${checkpointId}" must reference a distinct `
                        + 'continuation from its parent.',
                    );
                }
            }

            const persisted = PersistedSessionContinuationSchema.parse({
                checkpointId,
                workflowRunId: parsed.workflowRunId,
                stepId: parsed.stepId,
                ownerUserId: parsed.ownerUserId,
                teamId: parsed.teamId,
                executableDigest: parsed.executableDigest,
                subjectDigest: parsed.subjectDigest,
                bindingDigest,
                strategy: parsed.strategy,
                provider: parsed.provider,
                model: parsed.model,
                parentCheckpointId,
                continuationId: parsed.continuationId,
            });
            const saved = await repository.save(repository.create({
                id: checkpointId,
                workflowRunId: parsed.workflowRunId,
                stepId: parsed.stepId,
                ownerUserId: parsed.ownerUserId,
                teamId: parsed.teamId,
                executableDigest: parsed.executableDigest,
                subjectDigest: parsed.subjectDigest,
                bindingDigest,
                strategy: parsed.strategy,
                provider: parsed.provider,
                model: parsed.model,
                parentCheckpointId,
                continuationId: persisted.continuationId,
                descriptorJson: stableJson(persisted),
                expiresAt,
                revokedAt: null,
                lastUsedAt: null,
            }));
            return toSessionCheckpoint(persisted, saved);
        });
    }

    async read(input: ReadWorkflowSessionCheckpointInput): Promise<WorkflowSessionCheckpoint> {
        const parsed = ReadSessionCheckpointSchema.parse(input);
        const now = parsed.now ?? new Date();
        return this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(WorkflowSessionCheckpointEntity);
            const checkpoint = await repository.findOneBy({id: parsed.checkpointId});
            if (checkpoint === null) {
                throw new WorkflowEngineStateNotFoundError(
                    `Session checkpoint "${parsed.checkpointId}" does not exist.`,
                );
            }
            assertCheckpointIsUsable(checkpoint, now);
            const persisted = this.readAndValidatePersisted(checkpoint);
            assertSessionIdentity(persisted, parsed);
            const run = await manager.getRepository(WorkflowRunEntity).findOneBy({
                id: checkpoint.workflowRunId,
            });
            if (run === null) {
                throw new WorkflowEngineStateConflictError(
                    `Session checkpoint "${checkpoint.id}" references a missing workflow run.`,
                );
            }
            await assertRunBinding(manager, run, parsed);
            const update = await repository
                .createQueryBuilder()
                .update()
                .set({lastUsedAt: now})
                .where('"id" = :id', {id: checkpoint.id})
                .andWhere('"revokedAt" IS NULL')
                .execute();
            if (update.affected !== 1) {
                throw new WorkflowEngineStateConflictError(
                    `Session checkpoint "${checkpoint.id}" was revoked while it was read.`,
                );
            }
            checkpoint.lastUsedAt = now;
            return toSessionCheckpoint(persisted, checkpoint);
        });
    }

    async revoke(input: z.input<typeof RevokeSessionCheckpointSchema>): Promise<boolean> {
        const parsed = RevokeSessionCheckpointSchema.parse(input);
        const revokedAt = parsed.revokedAt ?? new Date();
        const result = await this.dataSource
            .getRepository(WorkflowSessionCheckpointEntity)
            .createQueryBuilder()
            .update()
            .set({revokedAt})
            .where('"id" = :id', {id: parsed.checkpointId})
            .andWhere('"revokedAt" IS NULL')
            .execute();
        return result.affected === 1;
    }

    async cleanupUnavailable(
        input: z.input<typeof CleanupSessionCheckpointsSchema> = {},
    ): Promise<number> {
        const parsed = CleanupSessionCheckpointsSchema.parse(input);
        const now = parsed.now ?? new Date();
        return this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(WorkflowSessionCheckpointEntity);
            const candidates = await repository
                .createQueryBuilder('checkpoint')
                .where(
                    '((checkpoint.expiresAt IS NOT NULL AND checkpoint.expiresAt <= :now) '
                    + 'OR (checkpoint.revokedAt IS NOT NULL AND checkpoint.revokedAt <= :now))',
                    {now},
                )
                .andWhere(
                    'NOT EXISTS (SELECT 1 FROM "workflow_session_checkpoints" "child" '
                    + 'WHERE "child"."parentCheckpointId" = checkpoint.id)',
                )
                .orderBy('checkpoint.createdAt', 'ASC')
                .addOrderBy('checkpoint.id', 'ASC')
                .limit(parsed.limit)
                .getMany();
            let deleted = 0;
            for (const checkpoint of candidates) {
                const result = await repository
                    .createQueryBuilder()
                    .delete()
                    .where('"id" = :id', {id: checkpoint.id})
                    .andWhere(
                        '(("expiresAt" IS NOT NULL AND "expiresAt" <= :now) '
                        + 'OR ("revokedAt" IS NOT NULL AND "revokedAt" <= :now))',
                        {now},
                    )
                    .andWhere(
                        'NOT EXISTS (SELECT 1 FROM "workflow_session_checkpoints" "child" '
                        + 'WHERE "child"."parentCheckpointId" = :id)',
                        {id: checkpoint.id},
                    )
                    .execute();
                deleted += result.affected ?? 0;
            }
            return deleted;
        });
    }

    private readAndValidatePersisted(
        checkpoint: WorkflowSessionCheckpointEntity,
    ): z.infer<typeof PersistedSessionContinuationSchema> {
        const persisted = parseStoredJson(
            checkpoint.descriptorJson,
            PersistedSessionContinuationSchema,
            `Session checkpoint "${checkpoint.id}" descriptor`,
        );
        if (
            persisted.checkpointId !== checkpoint.id
            || persisted.workflowRunId !== checkpoint.workflowRunId
            || persisted.stepId !== checkpoint.stepId
            || persisted.ownerUserId !== checkpoint.ownerUserId
            || persisted.teamId !== checkpoint.teamId
            || persisted.executableDigest !== checkpoint.executableDigest
            || persisted.subjectDigest !== checkpoint.subjectDigest
            || persisted.bindingDigest !== checkpoint.bindingDigest
            || persisted.strategy !== checkpoint.strategy
            || persisted.provider !== checkpoint.provider
            || persisted.model !== checkpoint.model
            || persisted.parentCheckpointId !== checkpoint.parentCheckpointId
            || persisted.continuationId !== checkpoint.continuationId
            || persisted.bindingDigest !== sessionBindingDigest(persisted)
        ) {
            throw new WorkflowEngineStateConflictError(
                `Session checkpoint "${checkpoint.id}" metadata is inconsistent.`,
            );
        }
        return persisted;
    }
}

function assertCheckpointIsUsable(
    checkpoint: WorkflowSessionCheckpointEntity,
    now: Date,
): void {
    if (checkpoint.revokedAt !== null) {
        throw new WorkflowEngineStateConflictError(
            `Session checkpoint "${checkpoint.id}" has been revoked.`,
        );
    }
    if (checkpoint.expiresAt !== null && checkpoint.expiresAt <= now) {
        throw new WorkflowSessionCheckpointUnavailableError(
            `Session checkpoint "${checkpoint.id}" has expired.`,
            'expired',
        );
    }
}

async function assertRunBinding(
    manager: EntityManager,
    run: WorkflowRunEntity,
    expected: z.infer<typeof SessionIdentitySchema> & {launchExecutableDigest: string},
): Promise<void> {
    const rootLaunchExecutableDigest = await resolveRootLaunchExecutableDigest(manager, run);
    if (
        workflowRunUserId(run) !== expected.ownerUserId
        || workflowRunTeamId(run) !== expected.teamId
        || rootLaunchExecutableDigest !== expected.launchExecutableDigest
        || run.launchCapabilityDigest !== expected.executableDigest
    ) {
        throw new WorkflowEngineStateConflictError(
            `Workflow run "${run.id}" does not match the checkpoint identity and executable binding.`,
        );
    }
}

async function resolveRootLaunchExecutableDigest(
    manager: EntityManager,
    run: WorkflowRunEntity,
): Promise<string> {
    const visited = new Set<string>();
    let current = run;
    for (;;) {
        if (visited.has(current.id) || visited.size >= 50) {
            throw new WorkflowEngineStateConflictError(
                `Workflow run "${run.id}" has an invalid ancestor chain.`,
            );
        }
        visited.add(current.id);
        const relation = await manager.getRepository(WorkflowRunRelationEntity).findOneBy({
            childWorkflowRunId: current.id,
        });
        if (relation === null) return current.launchExecutableDigest;
        const parent = await manager.getRepository(WorkflowRunEntity).findOneBy({
            id: relation.parentWorkflowRunId,
        });
        if (parent === null) {
            throw new WorkflowEngineStateConflictError(
                `Workflow run "${run.id}" references a missing ancestor workflow run.`,
            );
        }
        current = parent;
    }
}

function assertSessionIdentity(
    persisted: z.infer<typeof PersistedSessionContinuationSchema>,
    expected: z.infer<typeof SessionIdentitySchema>,
): void {
    if (
        persisted.ownerUserId !== expected.ownerUserId
        || persisted.teamId !== expected.teamId
        || persisted.executableDigest !== expected.executableDigest
        || persisted.subjectDigest !== expected.subjectDigest
        || persisted.provider !== expected.provider
        || persisted.model !== expected.model
        || persisted.bindingDigest !== sessionBindingDigest(expected)
    ) {
        throw new WorkflowEngineStateConflictError(
            `Session checkpoint "${persisted.checkpointId}" does not match the requested `
            + 'user, team, catalog, executable, subject binding, provider, and model.',
        );
    }
}

function sessionBindingDigest(identity: z.infer<typeof SessionIdentitySchema>): string {
    return stableSha256({
        ownerUserId: identity.ownerUserId,
        teamId: identity.teamId,
        executableDigest: identity.executableDigest,
        subjectDigest: identity.subjectDigest,
        provider: identity.provider,
        model: identity.model,
    });
}

function assertSameCheckpoint(
    existing: z.infer<typeof PersistedSessionContinuationSchema>,
    input: z.infer<typeof CreateSessionCheckpointSchema>,
    bindingDigest: string,
    expiresAt: Date | null,
    existingExpiresAt: Date | null,
): void {
    const expected = {
        checkpointId: existing.checkpointId,
        workflowRunId: input.workflowRunId,
        stepId: input.stepId,
        ownerUserId: input.ownerUserId,
        teamId: input.teamId,
        executableDigest: input.executableDigest,
        subjectDigest: input.subjectDigest,
        bindingDigest,
        strategy: input.strategy,
        provider: input.provider,
        model: input.model,
        parentCheckpointId: input.parentCheckpointId ?? null,
        continuationId: input.continuationId,
    };
    if (
        stableJson(existing) !== stableJson(expected)
        || dateMillis(expiresAt) !== dateMillis(existingExpiresAt)
    ) {
        throw new WorkflowEngineStateConflictError(
            `Session checkpoint "${existing.checkpointId}" already exists with different content.`,
        );
    }
}

function toSessionCheckpoint(
    persisted: z.infer<typeof PersistedSessionContinuationSchema>,
    row: WorkflowSessionCheckpointEntity,
): WorkflowSessionCheckpoint {
    return {
        ...persisted,
        expiresAt: row.expiresAt,
        revokedAt: row.revokedAt,
        lastUsedAt: row.lastUsedAt,
        createdAt: row.createdAt,
    };
}

function dateMillis(value: Date | null): number | null {
    return value?.getTime() ?? null;
}
