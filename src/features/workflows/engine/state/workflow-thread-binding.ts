import {randomUUID} from 'node:crypto';
import {In, type EntityManager} from 'typeorm';
import {z} from 'zod';
import type {WorkflowChannelDeliveryDestination} from '../../../channels/core/workflow-question-delivery';
import {
    WorkflowRunRelationEntity,
    WorkflowThreadBindingEntity,
    WorkflowThreadInboxEntity,
} from '../../entities/workflow-engine-state.entities';
import {WorkflowRunEntity} from '../../entities/workflow-run.entity';
import {stableJson} from '../common';
import {
    EngineStateIdSchema,
    TERMINAL_WORKFLOW_RUN_STATUSES,
    WorkflowEngineStateConflictError,
    parseStoredJson,
} from './state-common';

const MAX_THREAD_ANCESTRY = 64;

export const WorkflowThreadKeySchema = z.object({
    channel: z.enum(['slack', 'telegram']),
    channelId: z.string().trim().min(1).max(256),
    threadId: z.string().trim().max(256),
}).strict();

export type WorkflowThreadKey = z.infer<typeof WorkflowThreadKeySchema>;

const ThreadRespondersSchema = z.array(EngineStateIdSchema).min(1).max(50);

export function workflowThreadKey(destination: WorkflowChannelDeliveryDestination): WorkflowThreadKey {
    return {
        channel: destination.channel,
        channelId: destination.context.channelId,
        threadId: destination.context.threadId ?? '',
    };
}

export function threadBindingResponders(binding: WorkflowThreadBindingEntity): string[] {
    return parseStoredJson(
        binding.respondersJson,
        ThreadRespondersSchema,
        `Thread binding "${binding.id}" responders`,
    );
}

/**
 * The scope a reply binding belongs to: the step that loops over reply-mode
 * question sets. A question set inside a persisted child is owned by the parent
 * step that launched the child, so every iteration of one `repeat` shares a
 * binding and completing that step is what closes it.
 */
export async function resolveThreadBindingOwner(
    manager: EntityManager,
    workflowRunId: string,
    stepId: string,
): Promise<{rootWorkflowRunId: string; ownerWorkflowRunId: string; ownerStepId: string}> {
    const relations = manager.getRepository(WorkflowRunRelationEntity);
    const parentRelation = await relations.findOneBy({childWorkflowRunId: workflowRunId});
    const owner = parentRelation === null
        ? {ownerWorkflowRunId: workflowRunId, ownerStepId: stepId}
        : {
            ownerWorkflowRunId: parentRelation.parentWorkflowRunId,
            ownerStepId: parentRelation.stepId,
        };
    let rootWorkflowRunId = workflowRunId;
    let relation = parentRelation;
    for (let depth = 0; relation !== null; depth += 1) {
        if (depth >= MAX_THREAD_ANCESTRY) {
            throw new WorkflowEngineStateConflictError(
                `Workflow run "${workflowRunId}" ancestry is too deep for a thread binding.`,
            );
        }
        rootWorkflowRunId = relation.parentWorkflowRunId;
        relation = await relations.findOneBy({childWorkflowRunId: rootWorkflowRunId});
    }
    return {rootWorkflowRunId, ...owner};
}

/**
 * Returns the active binding of the question's thread, opening one when the
 * thread is free. A thread already bound to another dialog stays with it, and
 * the caller falls back to an ordinary form question.
 */
export async function acquireThreadBindingWithManager(
    manager: EntityManager,
    input: {
        workflowRunId: string;
        stepId: string;
        destinations: readonly WorkflowChannelDeliveryDestination[];
        responderUserIds: readonly string[];
        now: Date;
    },
): Promise<WorkflowThreadBindingEntity | null> {
    const first = input.destinations.at(0);
    if (first === undefined) return null;
    const key = workflowThreadKey(first);
    if (input.destinations.some((destination) =>
        stableJson(workflowThreadKey(destination)) !== stableJson(key)
    )) {
        return null;
    }
    const owner = await resolveThreadBindingOwner(manager, input.workflowRunId, input.stepId);
    const repository = manager.getRepository(WorkflowThreadBindingEntity);
    const active = await repository.findOneBy({...key, status: 'active'});
    if (active !== null) {
        return active.rootWorkflowRunId === owner.rootWorkflowRunId
            && active.ownerWorkflowRunId === owner.ownerWorkflowRunId
            && active.ownerStepId === owner.ownerStepId
            ? active
            : null;
    }
    const responders = [...new Set(input.responderUserIds)].sort();
    const binding = repository.create({
        id: randomUUID(),
        ...owner,
        ...key,
        respondersJson: stableJson(ThreadRespondersSchema.parse(responders)),
        status: 'active',
        closedAt: null,
    });
    await repository.insert(binding);
    return binding;
}

export async function findActiveThreadBindingWithManager(
    manager: EntityManager,
    key: WorkflowThreadKey,
): Promise<WorkflowThreadBindingEntity | null> {
    return manager.getRepository(WorkflowThreadBindingEntity).findOneBy({
        ...WorkflowThreadKeySchema.parse(key),
        status: 'active',
    });
}

export async function appendThreadInboxWithManager(
    manager: EntityManager,
    input: {
        binding: WorkflowThreadBindingEntity;
        externalMessageId: string;
        actorUserId: string;
        text: string;
    },
): Promise<WorkflowThreadInboxEntity | null> {
    const repository = manager.getRepository(WorkflowThreadInboxEntity);
    const duplicate = await repository.findOneBy({
        channel: input.binding.channel,
        channelId: input.binding.channelId,
        externalMessageId: input.externalMessageId,
    });
    if (duplicate !== null) return null;
    const maximum = await repository.createQueryBuilder('inbox')
        .select('MAX(inbox.sequence)', 'maximum')
        .where('inbox.bindingId = :bindingId', {bindingId: input.binding.id})
        .getRawOne<{maximum: number | string | null}>();
    const entry = repository.create({
        id: randomUUID(),
        bindingId: input.binding.id,
        channel: input.binding.channel,
        channelId: input.binding.channelId,
        externalMessageId: input.externalMessageId,
        sequence: Number(maximum?.maximum ?? 0) + 1,
        actorUserId: input.actorUserId,
        text: input.text,
        status: 'pending',
        questionSetId: null,
        consumedAt: null,
    });
    await repository.insert(entry);
    return entry;
}

export async function pendingThreadInboxWithManager(
    manager: EntityManager,
    bindingId: string,
): Promise<WorkflowThreadInboxEntity[]> {
    return manager.getRepository(WorkflowThreadInboxEntity).find({
        where: {bindingId, status: 'pending'},
        order: {sequence: 'ASC'},
    });
}

export async function consumeThreadInboxWithManager(
    manager: EntityManager,
    entries: readonly WorkflowThreadInboxEntity[],
    questionSetId: string,
    now: Date,
): Promise<void> {
    if (entries.length === 0) return;
    const result = await manager.getRepository(WorkflowThreadInboxEntity).update(
        {id: In(entries.map(({id}) => id)), status: 'pending'},
        {status: 'consumed', questionSetId, consumedAt: now},
    );
    if (result.affected !== entries.length) {
        throw new WorkflowEngineStateConflictError(
            'Thread replies changed while they were consumed.',
        );
    }
}

async function closeBindingsWithManager(
    manager: EntityManager,
    bindings: readonly WorkflowThreadBindingEntity[],
    now: Date,
): Promise<number> {
    if (bindings.length === 0) return 0;
    const ids = bindings.map(({id}) => id);
    await manager.getRepository(WorkflowThreadInboxEntity).update(
        {bindingId: In(ids), status: 'pending'},
        {status: 'discarded', consumedAt: now},
    );
    const result = await manager.getRepository(WorkflowThreadBindingEntity).update(
        {id: In(ids), status: 'active'},
        {status: 'closed', closedAt: now},
    );
    return result.affected ?? 0;
}

export async function closeThreadBindingsForOwnerWithManager(
    manager: EntityManager,
    input: {ownerWorkflowRunId: string; ownerStepId: string; now: Date},
): Promise<number> {
    const bindings = await manager.getRepository(WorkflowThreadBindingEntity).findBy({
        ownerWorkflowRunId: input.ownerWorkflowRunId,
        ownerStepId: input.ownerStepId,
        status: 'active',
    });
    return closeBindingsWithManager(manager, bindings, input.now);
}

export async function closeThreadBindingsForRunWithManager(
    manager: EntityManager,
    input: {workflowRunId: string; now: Date},
): Promise<number> {
    const repository = manager.getRepository(WorkflowThreadBindingEntity);
    const bindings = [
        ...await repository.findBy({rootWorkflowRunId: input.workflowRunId, status: 'active'}),
        ...await repository.findBy({ownerWorkflowRunId: input.workflowRunId, status: 'active'}),
    ];
    const unique = [...new Map(bindings.map((binding) => [binding.id, binding])).values()];
    return closeBindingsWithManager(manager, unique, input.now);
}

/** Closes bindings whose root run has already finished by a path that skipped the run hook. */
export async function closeThreadBindingsOfTerminalRunsWithManager(
    manager: EntityManager,
    input: {now: Date; limit: number},
): Promise<number> {
    const bindings = await manager.getRepository(WorkflowThreadBindingEntity)
        .createQueryBuilder('binding')
        .innerJoin(WorkflowRunEntity, 'run', 'run.id = binding.rootWorkflowRunId')
        .where(`binding.status = 'active'`)
        .andWhere('run.status IN (:...statuses)', {statuses: [...TERMINAL_WORKFLOW_RUN_STATUSES]})
        .orderBy('binding.createdAt', 'ASC')
        .limit(input.limit)
        .getMany();
    return closeBindingsWithManager(manager, bindings, input.now);
}
