import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {DataSource, In, type EntityManager} from 'typeorm';
import {z} from 'zod';
import {WorkflowRunRelationEntity} from '../../entities/workflow-engine-state.entities';
import {WorkflowRunEntity, type WorkflowRunStatus} from '../../entities/workflow-run.entity';
import {WorkflowValueSchema, stableJson, stableSha256} from '../common';
import {WorkflowResultEnvelopeSchema} from '../result-envelope';
import {
    EngineStateIdSchema,
    EngineStateTimestampSchema,
    WorkflowEngineStateConflictError,
    WorkflowEngineStateNotFoundError,
    isActiveWorkflowRunStatus,
    isTerminalWorkflowRunStatus,
    parseStoredJson,
    requireWorkflowRun,
    workflowRunTeamId,
    workflowRunUserId,
} from './state-common';

const HARD_MAX_ACTIVE_CHILDREN = 50;
const DEFAULT_MAX_ACTIVE_CHILDREN = 10;
const MAX_RELATION_TRAVERSAL = 10_000;

const AncestorChildBudgetPolicySchema = z.object({
    limits: z.object({
        parallelSteps: z.number().int().nonnegative(),
        selectedItems: z.number().int().nonnegative(),
    }).loose(),
}).loose();

const CreateRunRelationSchema = z.object({
    relationId: EngineStateIdSchema.optional(),
    parentWorkflowRunId: EngineStateIdSchema,
    childWorkflowRunId: EngineStateIdSchema,
    expectedParentExecutionEpoch: z.number().int().nonnegative(),
    expectedParentLeaseToken: EngineStateIdSchema,
    stepId: EngineStateIdSchema,
    itemKey: EngineStateIdSchema.nullable().optional(),
    maxActiveChildren: z.number().int().min(1).max(HARD_MAX_ACTIVE_CHILDREN).optional(),
}).strict();

const MarkChildTerminalSchema = z.object({
    childWorkflowRunId: EngineStateIdSchema,
}).strict();

const AdoptChildExecutionEpochSchema = z.object({
    childWorkflowRunId: EngineStateIdSchema,
    previousExecutionEpoch: z.number().int().nonnegative(),
    executionEpoch: z.number().int().positive(),
    leaseToken: EngineStateIdSchema,
    now: EngineStateTimestampSchema.optional(),
}).strict().superRefine((value, context) => {
    if (value.executionEpoch !== value.previousExecutionEpoch + 1) {
        context.addIssue({
            code: 'custom',
            message: 'executionEpoch must advance previousExecutionEpoch by exactly one',
            path: ['executionEpoch'],
        });
    }
});

const FindRunRelationSchema = z.object({
    parentWorkflowRunId: EngineStateIdSchema,
    stepId: EngineStateIdSchema,
    itemKey: EngineStateIdSchema.nullable().optional(),
}).strict();

const CancellationCascadeSchema = z.object({
    parentWorkflowRunId: EngineStateIdSchema,
    requestedAt: EngineStateTimestampSchema.optional(),
}).strict();

export type CreateWorkflowRunRelationInput = z.input<typeof CreateRunRelationSchema>;
export type RequestWorkflowCancellationCascadeInput = z.input<typeof CancellationCascadeSchema>;
export type FindWorkflowRunRelationInput = z.input<typeof FindRunRelationSchema>;
export type AdoptChildExecutionEpochInput = z.input<typeof AdoptChildExecutionEpochSchema>;

export type WorkflowRunRelation = {
    id: string;
    parentWorkflowRunId: string;
    childWorkflowRunId: string;
    stepId: string;
    itemKey: string | null;
    parentExecutionEpoch: number;
    childExecutionEpoch: number;
    status: WorkflowRunRelationEntity['status'];
    cancellationRequestedAt: Date | null;
    cancellationRequestDigest: string | null;
    terminalStatus: WorkflowRunRelationEntity['terminalStatus'];
    terminalCompletionSequence: number | null;
    terminalResultDigest: string | null;
    terminalAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
};

export type WorkflowCancellationCascade = {
    parentWorkflowRunId: string;
    descendantWorkflowRunIds: string[];
    newlyRequestedWorkflowRunIds: string[];
    cancellationRequestDigest: string;
    requestedAt: Date;
};

export type WorkflowActiveRunChainEntry = {
    workflowRunId: string;
    executionEpoch: number;
    status: WorkflowRunStatus;
    runtimePolicyJson: string;
};

@Injectable()
export class WorkflowRunRelationService {
    public constructor(private readonly dataSource: DataSource) {}

    async create(input: CreateWorkflowRunRelationInput): Promise<WorkflowRunRelation> {
        return this.dataSource.transaction((manager) => this.createWithManager(manager, input));
    }

    async createWithManager(
        manager: EntityManager,
        input: CreateWorkflowRunRelationInput,
    ): Promise<WorkflowRunRelation> {
        const parsed = CreateRunRelationSchema.parse(input);
        if (parsed.parentWorkflowRunId === parsed.childWorkflowRunId) {
            throw new WorkflowEngineStateConflictError('A workflow run cannot be its own child.');
        }
        const relations = manager.getRepository(WorkflowRunRelationEntity);
        const existingChild = await relations.findOneBy({
            childWorkflowRunId: parsed.childWorkflowRunId,
        });
        if (existingChild !== null) {
            assertSameRelation(existingChild, parsed);
            return toRunRelation(existingChild);
        }
        const [parent, child] = await Promise.all([
            requireWorkflowRun(manager, parsed.parentWorkflowRunId),
            requireWorkflowRun(manager, parsed.childWorkflowRunId),
        ]);
        if (
            parent.executionEpoch !== parsed.expectedParentExecutionEpoch
            || parent.leaseToken !== parsed.expectedParentLeaseToken
            || parent.lockExpiresAt <= new Date()
        ) {
            throw new WorkflowEngineStateConflictError(
                `Parent workflow run "${parent.id}" lease is stale or fenced.`,
            );
        }
        assertCanCreateRelation(parent, child);
        const initialRunChain = await this.requireActiveRunChainWithManager(manager, parent.id);
        await lockActiveRunChainForChildLaunch(manager, initialRunChain);
        const runChain = await this.requireActiveRunChainWithManager(manager, parent.id);
        await assertAncestorChildBudgetAvailable(manager, runChain);
        await assertNoRelationCycle(manager, parent.id, child.id);
        await assertStepItemAvailable(
            manager,
            parent.id,
            parsed.stepId,
            parsed.itemKey ?? null,
        );
        const maxActiveChildren = parsed.maxActiveChildren ?? DEFAULT_MAX_ACTIVE_CHILDREN;
        const activeChildren = await relations.countBy({
            parentWorkflowRunId: parent.id,
            status: In(['active', 'cancelling']),
        });
        if (activeChildren >= maxActiveChildren) {
            throw new WorkflowEngineStateConflictError(
                `Workflow run "${parent.id}" already has ${activeChildren} active children; `
                + `the configured limit is ${maxActiveChildren}.`,
            );
        }
        const relation = relations.create({
            id: parsed.relationId ?? randomUUID(),
            parentWorkflowRunId: parent.id,
            childWorkflowRunId: child.id,
            stepId: parsed.stepId,
            itemKey: parsed.itemKey ?? null,
            parentExecutionEpoch: parent.executionEpoch,
            childExecutionEpoch: child.executionEpoch,
            status: 'active',
            cancellationRequestedAt: null,
            cancellationRequestDigest: null,
            terminalStatus: null,
            terminalCompletionSequence: null,
            terminalResultDigest: null,
            terminalAt: null,
        });
        return toRunRelation(await relations.save(relation));
    }

    async findByParentStepItemWithManager(
        manager: EntityManager,
        input: FindWorkflowRunRelationInput,
    ): Promise<WorkflowRunRelation | null> {
        const parsed = FindRunRelationSchema.parse(input);
        const builder = manager
            .getRepository(WorkflowRunRelationEntity)
            .createQueryBuilder('relation')
            .where('relation.parentWorkflowRunId = :parentWorkflowRunId', {
                parentWorkflowRunId: parsed.parentWorkflowRunId,
            })
            .andWhere('relation.stepId = :stepId', {stepId: parsed.stepId});
        if (parsed.itemKey === undefined || parsed.itemKey === null) {
            builder.andWhere('relation.itemKey IS NULL');
        } else {
            builder.andWhere('relation.itemKey = :itemKey', {itemKey: parsed.itemKey});
        }
        const relation = await builder.getOne();
        return relation === null ? null : toRunRelation(relation);
    }

    async listActiveChildren(parentWorkflowRunId: string): Promise<WorkflowRunRelation[]> {
        const parentId = EngineStateIdSchema.parse(parentWorkflowRunId);
        const rows = await this.dataSource.getRepository(WorkflowRunRelationEntity).find({
            where: {
                parentWorkflowRunId: parentId,
                status: In(['active', 'cancelling']),
            },
            order: {createdAt: 'ASC', id: 'ASC'},
        });
        return rows.map(toRunRelation);
    }

    async listChildren(parentWorkflowRunId: string): Promise<WorkflowRunRelation[]> {
        const parentId = EngineStateIdSchema.parse(parentWorkflowRunId);
        const rows = await this.dataSource.getRepository(WorkflowRunRelationEntity).find({
            where: {parentWorkflowRunId: parentId},
            order: {createdAt: 'ASC', id: 'ASC'},
        });
        return rows.map(toRunRelation);
    }

    async requireActiveRunChainWithManager(
        manager: EntityManager,
        workflowRunId: string,
    ): Promise<WorkflowActiveRunChainEntry[]> {
        const runId = EngineStateIdSchema.parse(workflowRunId);
        const chain: WorkflowActiveRunChainEntry[] = [];
        const visited = new Set<string>();
        let current = await requireWorkflowRun(manager, runId);
        for (;;) {
            if (visited.has(current.id) || visited.size >= MAX_RELATION_TRAVERSAL) {
                throw new WorkflowEngineStateConflictError(
                    'Workflow run relation ancestry is cyclic or too deep.',
                );
            }
            visited.add(current.id);
            if (
                current.cancellationRequestedAt !== null
                || !['queued', 'running', 'waiting'].includes(current.status)
            ) {
                throw new WorkflowEngineStateConflictError(
                    `Workflow run "${current.id}" has an inactive or cancelling ancestor chain.`,
                );
            }
            chain.push({
                workflowRunId: current.id,
                executionEpoch: current.executionEpoch,
                status: current.status,
                runtimePolicyJson: current.runtimePolicyJson,
            });
            const relation = await manager.getRepository(WorkflowRunRelationEntity).findOneBy({
                childWorkflowRunId: current.id,
            });
            if (relation === null) break;
            if (relation.status !== 'active') {
                throw new WorkflowEngineStateConflictError(
                    `Workflow run "${current.id}" has a non-active parent relation.`,
                );
            }
            const parent = await requireWorkflowRun(manager, relation.parentWorkflowRunId);
            if (
                parent.id === current.id
                || relation.childExecutionEpoch !== current.executionEpoch
                || !['running', 'waiting'].includes(parent.status)
            ) {
                throw new WorkflowEngineStateConflictError(
                    `Workflow run relation "${relation.id}" has an invalid active ancestor binding.`,
                );
            }
            current = parent;
        }
        return chain.reverse();
    }

    async adoptChildExecutionEpochWithManager(
        manager: EntityManager,
        input: AdoptChildExecutionEpochInput,
    ): Promise<WorkflowRunRelation | null> {
        const parsed = AdoptChildExecutionEpochSchema.parse(input);
        const now = parsed.now ?? new Date();
        const repository = manager.getRepository(WorkflowRunRelationEntity);
        const relation = await repository.findOneBy({
            childWorkflowRunId: parsed.childWorkflowRunId,
        });
        if (relation === null) return null;
        const child = await requireWorkflowRun(manager, parsed.childWorkflowRunId);
        if (
            child.executionEpoch !== parsed.executionEpoch
            || child.leaseToken !== parsed.leaseToken
            || child.lockExpiresAt <= now
            || !['running', 'cancelling'].includes(child.status)
        ) {
            throw new WorkflowEngineStateConflictError(
                `Child workflow run "${child.id}" has a stale or invalid execution lease.`,
            );
        }
        if (relation.status === 'active') {
            await this.requireActiveRunChainWithManager(
                manager,
                relation.parentWorkflowRunId,
            );
        } else if (
            relation.status !== 'cancelling'
            || child.status !== 'cancelling'
            || child.cancellationRequestedAt === null
        ) {
            throw new WorkflowEngineStateConflictError(
                `Child workflow relation "${relation.id}" cannot adopt a new execution epoch.`,
            );
        }
        const update = await manager
            .createQueryBuilder()
            .update(WorkflowRunRelationEntity)
            .set({childExecutionEpoch: parsed.executionEpoch})
            .where('"id" = :id', {id: relation.id})
            .andWhere('"childExecutionEpoch" = :previousExecutionEpoch', {
                previousExecutionEpoch: parsed.previousExecutionEpoch,
            })
            .andWhere('"status" = :status', {status: relation.status})
            .execute();
        if (update.affected !== 1) {
            throw new WorkflowEngineStateConflictError(
                `Child workflow relation "${relation.id}" execution epoch changed concurrently.`,
            );
        }
        return toRunRelation(await repository.findOneByOrFail({id: relation.id}));
    }

    async markChildTerminal(
        input: z.input<typeof MarkChildTerminalSchema>,
    ): Promise<WorkflowRunRelation> {
        const parsed = MarkChildTerminalSchema.parse(input);
        return this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(WorkflowRunRelationEntity);
            const relation = await repository.findOneBy({
                childWorkflowRunId: parsed.childWorkflowRunId,
            });
            if (relation === null) {
                throw new WorkflowEngineStateNotFoundError(
                    `Workflow run "${parsed.childWorkflowRunId}" has no parent relation.`,
                );
            }
            const child = await requireWorkflowRun(manager, parsed.childWorkflowRunId);
            if (!isTerminalWorkflowRunStatus(child.status)) {
                throw new WorkflowEngineStateConflictError(
                    `Child workflow run "${child.id}" is not terminal.`,
                );
            }
            if (child.executionEpoch !== relation.childExecutionEpoch) {
                throw new WorkflowEngineStateConflictError(
                    `Child workflow run "${child.id}" execution epoch does not match its relation.`,
                );
            }
            if (
                child.completionSequence <= 0
                || child.finishedAt === null
            ) {
                throw new WorkflowEngineStateConflictError(
                    `Child workflow run "${child.id}" has incomplete terminal attestation.`,
                );
            }
            const terminalStatus = relationStatusForRun(child.status);
            const terminalResultDigest = stableSha256(parseStoredJson(
                child.resultEnvelopeJson,
                WorkflowValueSchema,
                `Child workflow run "${child.id}" result envelope`,
            ));
            if (relation.status !== 'active' && relation.status !== 'cancelling') {
                assertSameTerminalAttestation(
                    relation,
                    terminalStatus,
                    child.completionSequence,
                    terminalResultDigest,
                );
                await requestParentResume(
                    manager,
                    relation.parentWorkflowRunId,
                    child.finishedAt,
                );
                return toRunRelation(relation);
            }
            const update = await manager
                .createQueryBuilder()
                .update(WorkflowRunRelationEntity)
                .set({
                    status: terminalStatus,
                    terminalStatus,
                    terminalCompletionSequence: child.completionSequence,
                    terminalResultDigest,
                    terminalAt: child.finishedAt,
                })
                .where('"id" = :id', {id: relation.id})
                .andWhere('"childExecutionEpoch" = :childExecutionEpoch', {
                    childExecutionEpoch: child.executionEpoch,
                })
                .andWhere(`"status" IN ('active', 'cancelling')`)
                .execute();
            if (update.affected !== 1) {
                throw new WorkflowEngineStateConflictError(
                    `Child workflow relation "${relation.id}" changed concurrently.`,
                );
            }
            await requestParentResume(
                manager,
                relation.parentWorkflowRunId,
                child.finishedAt,
            );
            return toRunRelation(await repository.findOneByOrFail({id: relation.id}));
        });
    }

    async requestCancellationCascade(
        input: RequestWorkflowCancellationCascadeInput,
    ): Promise<WorkflowCancellationCascade> {
        return this.dataSource.transaction((manager) =>
            this.requestCancellationCascadeWithManager(manager, input)
        );
    }

    async requestCancellationCascadeWithManager(
        manager: EntityManager,
        input: RequestWorkflowCancellationCascadeInput,
    ): Promise<WorkflowCancellationCascade> {
        const parsed = CancellationCascadeSchema.parse(input);
        const cancellationRoot = await requireWorkflowRun(manager, parsed.parentWorkflowRunId);
        const requestedAt = cancellationRoot.cancellationRequestedAt
            ?? parsed.requestedAt
            ?? new Date();
        const cancellationRequestDigest = stableSha256({
            parentWorkflowRunId: parsed.parentWorkflowRunId,
            requestedAt: requestedAt.toISOString(),
        });
        await lockCancellationRoot(manager, cancellationRoot);
        const descendants = await findActiveDescendants(manager, parsed.parentWorkflowRunId);
        const targets = [parsed.parentWorkflowRunId, ...descendants];
        await manager
            .createQueryBuilder()
            .update(WorkflowRunRelationEntity)
            .set({
                status: 'cancelling',
                cancellationRequestedAt: requestedAt,
                cancellationRequestDigest,
            })
            .where('"parentWorkflowRunId" IN (:...parentWorkflowRunIds)', {
                parentWorkflowRunIds: targets,
            })
            .andWhere(`"status" = 'active'`)
            .execute();

        const runs = await manager.getRepository(WorkflowRunEntity).findBy({id: In(targets)});
        const runsById = new Map(runs.map((run) => [run.id, run]));
        const newlyRequested: string[] = [];
        for (const targetId of targets) {
            const run = runsById.get(targetId);
            if (run === undefined || !isActiveWorkflowRunStatus(run.status)) continue;
            const currentEnvelope = parseStoredJson(
                run.resultEnvelopeJson,
                WorkflowResultEnvelopeSchema,
                `Workflow run "${run.id}" result envelope`,
            );
            if (currentEnvelope.runId !== run.id || currentEnvelope.status !== run.status) {
                throw new WorkflowEngineStateConflictError(
                    `Workflow run "${run.id}" result envelope does not match its active state.`,
                );
            }
            const cancellationEnvelope = WorkflowResultEnvelopeSchema.parse({
                ...currentEnvelope,
                status: 'cancelling',
                output: null,
                error: null,
                recovery: null,
                runtimeMetadata: {
                    ...currentEnvelope.runtimeMetadata,
                    executionEpoch: run.executionEpoch,
                    finishedAt: null,
                    durationMs: null,
                },
            });
            const update = await manager.getRepository(WorkflowRunEntity).update(
                {id: run.id, executionEpoch: run.executionEpoch, status: run.status},
                {
                    status: 'cancelling',
                    error: null,
                    pendingPromptJson: null,
                    resumeRequestedAt: null,
                    cancellationRequestedAt: run.cancellationRequestedAt ?? requestedAt,
                    resultEnvelopeJson: stableJson(cancellationEnvelope),
                    leaseToken: run.cancellationRequestedAt === null
                        ? randomUUID()
                        : run.leaseToken,
                    heartbeatAt: run.cancellationRequestedAt === null
                        ? requestedAt
                        : run.heartbeatAt,
                    lockExpiresAt: run.cancellationRequestedAt === null
                        ? requestedAt
                        : run.lockExpiresAt,
                },
            );
            if (update.affected !== 1) {
                throw new WorkflowEngineStateConflictError(
                    `Workflow run "${run.id}" changed while cancellation was propagated.`,
                );
            }
            if (run.cancellationRequestedAt === null) newlyRequested.push(run.id);
        }
        return {
            parentWorkflowRunId: parsed.parentWorkflowRunId,
            descendantWorkflowRunIds: descendants,
            newlyRequestedWorkflowRunIds: newlyRequested,
            cancellationRequestDigest,
            requestedAt,
        };
    }
}

async function requestParentResume(
    manager: EntityManager,
    parentWorkflowRunId: string,
    requestedAt: Date,
): Promise<void> {
    await manager.getRepository(WorkflowRunEntity)
        .createQueryBuilder()
        .update()
        .set({
            resumeRequestedAt: requestedAt,
            lockExpiresAt: requestedAt,
        })
        .where('"id" = :id', {id: parentWorkflowRunId})
        .andWhere(`"status" = 'waiting'`)
        .andWhere('"resumeRequestedAt" IS NULL')
        .execute();
}

async function lockActiveRunChainForChildLaunch(
    manager: EntityManager,
    runChain: readonly WorkflowActiveRunChainEntry[],
): Promise<void> {
    for (const run of runChain) {
        const result = await manager
            .createQueryBuilder()
            .update(WorkflowRunEntity)
            .set({executionEpoch: () => '"executionEpoch"'})
            .where('"id" = :id', {id: run.workflowRunId})
            .andWhere('"executionEpoch" = :executionEpoch', {
                executionEpoch: run.executionEpoch,
            })
            .andWhere('"status" = :status', {status: run.status})
            .andWhere('"cancellationRequestedAt" IS NULL')
            .execute();
        if (result.affected !== 1) {
            throw new WorkflowEngineStateConflictError(
                `Workflow run "${run.workflowRunId}" changed while its child launch was fenced.`,
            );
        }
    }
}

async function lockCancellationRoot(
    manager: EntityManager,
    run: WorkflowRunEntity,
): Promise<void> {
    if (!isActiveWorkflowRunStatus(run.status)) {
        throw new WorkflowEngineStateConflictError(
            `Workflow run "${run.id}" is not active and cannot start cancellation propagation.`,
        );
    }
    const result = await manager
        .createQueryBuilder()
        .update(WorkflowRunEntity)
        .set({executionEpoch: () => '"executionEpoch"'})
        .where('"id" = :id', {id: run.id})
        .andWhere('"executionEpoch" = :executionEpoch', {
            executionEpoch: run.executionEpoch,
        })
        .andWhere('"status" = :status', {status: run.status})
        .execute();
    if (result.affected !== 1) {
        throw new WorkflowEngineStateConflictError(
            `Workflow run "${run.id}" changed while cancellation propagation was fenced.`,
        );
    }
}

async function assertAncestorChildBudgetAvailable(
    manager: EntityManager,
    runChain: readonly WorkflowActiveRunChainEntry[],
): Promise<void> {
    for (const ancestor of runChain) {
        const policy = parseStoredJson(
            ancestor.runtimePolicyJson,
            AncestorChildBudgetPolicySchema,
            `Workflow run "${ancestor.workflowRunId}" runtime policy`,
        );
        const counts = await descendantRelationCounts(manager, ancestor.workflowRunId);
        if (policy.limits.selectedItems !== 0 && counts.total >= policy.limits.selectedItems) {
            throw new WorkflowEngineStateConflictError(
                `Workflow run "${ancestor.workflowRunId}" exhausted its persisted-child `
                + `selected item limit ${policy.limits.selectedItems}.`,
            );
        }
        if (policy.limits.parallelSteps !== 0 && counts.active >= policy.limits.parallelSteps) {
            throw new WorkflowEngineStateConflictError(
                `Workflow run "${ancestor.workflowRunId}" exhausted its persisted-child `
                + `parallel step limit ${policy.limits.parallelSteps}.`,
            );
        }
    }
}

async function descendantRelationCounts(
    manager: EntityManager,
    workflowRunId: string,
): Promise<{active: number; total: number}> {
    const visited = new Set<string>([workflowRunId]);
    let active = 0;
    let total = 0;
    let frontier = [workflowRunId];
    while (frontier.length > 0) {
        const relations = await manager.getRepository(WorkflowRunRelationEntity).find({
            where: {parentWorkflowRunId: In(frontier)},
            order: {createdAt: 'ASC', id: 'ASC'},
        });
        const next: string[] = [];
        for (const relation of relations) {
            if (visited.has(relation.childWorkflowRunId)) {
                throw new WorkflowEngineStateConflictError(
                    'Workflow run relation graph contains a cycle.',
                );
            }
            visited.add(relation.childWorkflowRunId);
            total += 1;
            if (relation.status === 'active' || relation.status === 'cancelling') {
                active += 1;
            }
            next.push(relation.childWorkflowRunId);
            if (total > MAX_RELATION_TRAVERSAL) {
                throw new WorkflowEngineStateConflictError(
                    'Workflow run relation graph exceeds its safety bound.',
                );
            }
        }
        frontier = next;
    }
    return {active, total};
}

function assertCanCreateRelation(parent: WorkflowRunEntity, child: WorkflowRunEntity): void {
    if (!['running', 'waiting'].includes(parent.status)) {
        throw new WorkflowEngineStateConflictError(
            `Parent workflow run "${parent.id}" cannot create a child in status "${parent.status}".`,
        );
    }
    if (!['queued', 'running', 'waiting'].includes(child.status)) {
        throw new WorkflowEngineStateConflictError(
            `Child workflow run "${child.id}" cannot be attached in status "${child.status}".`,
        );
    }
    if (parent.cancellationRequestedAt !== null || child.cancellationRequestedAt !== null) {
        throw new WorkflowEngineStateConflictError('A cancelling workflow run cannot create a child relation.');
    }
    if (
        parent.scope !== child.scope
        || workflowRunUserId(parent) !== workflowRunUserId(child)
        || workflowRunTeamId(parent) !== workflowRunTeamId(child)
    ) {
        throw new WorkflowEngineStateConflictError(
            'Parent and child workflow runs must have the same user and team ownership.',
        );
    }
}

async function assertNoRelationCycle(
    manager: EntityManager,
    parentWorkflowRunId: string,
    childWorkflowRunId: string,
): Promise<void> {
    const visited = new Set<string>();
    let current: string | null = parentWorkflowRunId;
    while (current !== null) {
        if (current === childWorkflowRunId) {
            throw new WorkflowEngineStateConflictError(
                `Attaching "${childWorkflowRunId}" below "${parentWorkflowRunId}" would create a cycle.`,
            );
        }
        if (visited.has(current) || visited.size >= MAX_RELATION_TRAVERSAL) {
            throw new WorkflowEngineStateConflictError('Workflow run relation ancestry is cyclic or too deep.');
        }
        visited.add(current);
        const parentRelation = await manager.getRepository(WorkflowRunRelationEntity).findOneBy({
            childWorkflowRunId: current,
        });
        current = parentRelation?.parentWorkflowRunId ?? null;
    }
}

async function assertStepItemAvailable(
    manager: EntityManager,
    parentWorkflowRunId: string,
    stepId: string,
    itemKey: string | null,
): Promise<void> {
    const builder = manager
        .getRepository(WorkflowRunRelationEntity)
        .createQueryBuilder('relation')
        .where('relation.parentWorkflowRunId = :parentWorkflowRunId', {parentWorkflowRunId})
        .andWhere('relation.stepId = :stepId', {stepId});
    if (itemKey === null) {
        builder.andWhere('relation.itemKey IS NULL');
    } else {
        builder.andWhere('relation.itemKey = :itemKey', {itemKey});
    }
    const existing = await builder.getOne();
    if (existing !== null) {
        throw new WorkflowEngineStateConflictError(
            `Workflow run "${parentWorkflowRunId}" already has a child for step "${stepId}" `
            + `and item key ${itemKey === null ? '<none>' : `"${itemKey}"`}.`,
        );
    }
}

async function findActiveDescendants(
    manager: EntityManager,
    parentWorkflowRunId: string,
): Promise<string[]> {
    const visited = new Set<string>([parentWorkflowRunId]);
    const descendants: string[] = [];
    let frontier = [parentWorkflowRunId];
    while (frontier.length > 0) {
        const relations = await manager.getRepository(WorkflowRunRelationEntity).find({
            where: {
                parentWorkflowRunId: In(frontier),
                status: In(['active', 'cancelling']),
            },
            order: {createdAt: 'ASC', id: 'ASC'},
        });
        const next: string[] = [];
        for (const relation of relations) {
            if (visited.has(relation.childWorkflowRunId)) {
                throw new WorkflowEngineStateConflictError('Workflow run relation graph contains a cycle.');
            }
            visited.add(relation.childWorkflowRunId);
            descendants.push(relation.childWorkflowRunId);
            next.push(relation.childWorkflowRunId);
            if (descendants.length > MAX_RELATION_TRAVERSAL) {
                throw new WorkflowEngineStateConflictError('Workflow run relation graph exceeds its safety bound.');
            }
        }
        frontier = next;
    }
    return descendants;
}

function relationStatusForRun(
    status: WorkflowRunStatus,
): Exclude<WorkflowRunRelationEntity['status'], 'active' | 'cancelling'> {
    switch (status) {
        case 'completed':
        case 'failed':
        case 'cancelled':
        case 'recovery_required':
            return status;
        default:
            throw new WorkflowEngineStateConflictError(`Workflow run status "${status}" is not terminal.`);
    }
}

function assertSameTerminalAttestation(
    relation: WorkflowRunRelationEntity,
    terminalStatus: Exclude<WorkflowRunRelationEntity['status'], 'active' | 'cancelling'>,
    completionSequence: number,
    resultDigest: string,
): void {
    if (
        relation.status !== terminalStatus
        || relation.terminalStatus !== terminalStatus
        || relation.terminalCompletionSequence !== completionSequence
        || relation.terminalResultDigest !== resultDigest
    ) {
        throw new WorkflowEngineStateConflictError(
            `Child workflow relation "${relation.id}" has a different terminal attestation.`,
        );
    }
}

function assertSameRelation(
    existing: WorkflowRunRelationEntity,
    input: z.infer<typeof CreateRunRelationSchema>,
): void {
    if (
        existing.parentWorkflowRunId !== input.parentWorkflowRunId
        || existing.stepId !== input.stepId
        || existing.itemKey !== (input.itemKey ?? null)
        || (input.relationId !== undefined && existing.id !== input.relationId)
    ) {
        throw new WorkflowEngineStateConflictError(
            `Child workflow run "${input.childWorkflowRunId}" already has a different parent relation.`,
        );
    }
}

function toRunRelation(row: WorkflowRunRelationEntity): WorkflowRunRelation {
    return {
        id: row.id,
        parentWorkflowRunId: row.parentWorkflowRunId,
        childWorkflowRunId: row.childWorkflowRunId,
        stepId: row.stepId,
        itemKey: row.itemKey,
        parentExecutionEpoch: row.parentExecutionEpoch,
        childExecutionEpoch: row.childExecutionEpoch,
        status: row.status,
        cancellationRequestedAt: row.cancellationRequestedAt,
        cancellationRequestDigest: row.cancellationRequestDigest,
        terminalStatus: row.terminalStatus,
        terminalCompletionSequence: row.terminalCompletionSequence,
        terminalResultDigest: row.terminalResultDigest,
        terminalAt: row.terminalAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}
