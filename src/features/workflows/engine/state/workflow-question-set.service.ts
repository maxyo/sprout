import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {DataSource, type EntityManager} from 'typeorm';
import {z} from 'zod';
import {
    WorkflowChannelDeliveryDestinationSchema,
    WorkflowQuestionDeliveryPayloadSchema,
} from '../../../channels/core/workflow-question-delivery';
import {
    WorkflowQuestionAnswerEntity,
    WorkflowQuestionSetEntity,
    WorkflowThreadBindingEntity,
    type WorkflowThreadInboxEntity,
} from '../../entities/workflow-engine-state.entities';
import {ApprovalDeliveryOutboxEntity} from '../../entities/workflow-recovery-state.entities';
import {ResumeEventEntity} from '../../entities/resume-event.entity';
import {WaitRequestEntity} from '../../entities/wait-request.entity';
import {UserEntity} from '../../../identity/users/user.entity';
import {WorkflowRunEntity} from '../../entities/workflow-run.entity';
import {
    WorkflowValueSchema,
    stableJson,
    stableSha256,
    type WorkflowValue,
} from '../common';
import {
    EngineStateIdSchema,
    EngineStateNullableUserIdSchema,
    EngineStateTimestampSchema,
    WorkflowEngineStateConflictError,
    WorkflowEngineStateNotFoundError,
    assertRunExecutionLease,
    assertRunIsActive,
    parseStoredJson,
    requireWorkflowRun,
    isActiveWorkflowRunStatus,
    workflowRunTeamId,
    workflowRunUserId,
} from './state-common';
import {
    WorkflowThreadKeySchema,
    acquireThreadBindingWithManager,
    appendThreadInboxWithManager,
    closeThreadBindingsForOwnerWithManager,
    closeThreadBindingsForRunWithManager,
    closeThreadBindingsOfTerminalRunsWithManager,
    consumeThreadInboxWithManager,
    findActiveThreadBindingWithManager,
    pendingThreadInboxWithManager,
    threadBindingResponders,
} from './workflow-thread-binding';

const QuestionSetPolicySchema = z.discriminatedUnion('kind', [
    z.object({kind: z.literal('first')}).strict(),
    z.object({kind: z.literal('all')}).strict(),
    z.object({
        kind: z.literal('quorum'),
        quorum: z.number().int().min(1).max(1_000),
    }).strict(),
]);

const QuestionSetModeSchema = z.enum(['form', 'reply']);
const THREAD_REPLY_MAX_LENGTH = 40_000;

const ReplyQuestionSchema = z.object({
    id: z.string().min(1).max(128),
    prompt: z.string().min(1).max(10_000),
}).loose();

const QuestionWaiterSchema = z.object({
    waitRequestId: EngineStateIdSchema,
    responderUserId: EngineStateIdSchema,
    destination: WorkflowChannelDeliveryDestinationSchema,
}).strict();

const OpenQuestionSetSchema = z.object({
    questionSetId: EngineStateIdSchema.optional(),
    workflowRunId: EngineStateIdSchema,
    executionEpoch: z.number().int().positive(),
    leaseToken: EngineStateIdSchema,
    stepId: EngineStateIdSchema,
    revision: z.number().int().positive().optional(),
    questions: z.array(WorkflowValueSchema).min(1).max(1_000),
    waiters: z.array(QuestionWaiterSchema).min(1).max(1_000),
    policy: QuestionSetPolicySchema,
    mode: QuestionSetModeSchema.default('form'),
    expiresAt: EngineStateTimestampSchema.nullable().optional(),
    now: EngineStateTimestampSchema.optional(),
}).strict().superRefine((value, context) => {
    if (value.mode === 'reply') {
        if (value.questions.length !== 1 || !ReplyQuestionSchema.safeParse(value.questions[0]).success) {
            context.addIssue({
                code: 'custom',
                message: 'a reply-mode question set asks exactly one question with an id and a prompt',
                path: ['questions'],
            });
        }
        if (value.policy.kind !== 'first') {
            context.addIssue({
                code: 'custom',
                message: 'a reply-mode question set uses the first policy',
                path: ['policy'],
            });
        }
    }
    const waitRequestIds = value.waiters.map(({waitRequestId}) => waitRequestId);
    if (new Set(waitRequestIds).size !== waitRequestIds.length) {
        context.addIssue({
            code: 'custom',
            message: 'waiter waitRequestIds must be unique',
            path: ['waiters'],
        });
    }
    const responderUserIds = value.waiters.map(({responderUserId}) => responderUserId);
    if (new Set(responderUserIds).size !== responderUserIds.length) {
        context.addIssue({
            code: 'custom',
            message: 'waiter responderUserIds must be unique',
            path: ['waiters'],
        });
    }
    value.waiters.forEach((waiter, index) => {
        if (waiter.destination.context.userId !== waiter.responderUserId) {
            context.addIssue({
                code: 'custom',
                message: 'waiter destination userId must match responderUserId',
                path: ['waiters', index, 'destination', 'context', 'userId'],
            });
        }
    });
    if (value.policy.kind === 'quorum' && value.policy.quorum > value.waiters.length) {
        context.addIssue({
            code: 'custom',
            message: 'quorum cannot exceed the number of wait requests',
            path: ['policy', 'quorum'],
        });
    }
});

const SubmitQuestionAnswerSchema = z.object({
    answerId: EngineStateIdSchema.optional(),
    questionSetId: EngineStateIdSchema,
    questionSetRevision: z.number().int().positive(),
    waitRequestId: EngineStateIdSchema,
    ownerUserId: EngineStateIdSchema,
    teamId: EngineStateIdSchema.nullable(),
    actorUserId: EngineStateIdSchema,
    response: z.unknown(),
    now: EngineStateTimestampSchema.optional(),
}).strict();

const ReadQuestionSetSchema = z.object({
    questionSetId: EngineStateIdSchema,
    ownerUserId: EngineStateIdSchema,
    teamId: EngineStateIdSchema.nullable(),
    now: EngineStateTimestampSchema.optional(),
}).strict();

const SubmitThreadReplySchema = z.object({
    thread: WorkflowThreadKeySchema,
    externalMessageId: z.string().trim().min(1).max(256),
    actorUserId: EngineStateIdSchema,
    text: z.string().trim().min(1).max(THREAD_REPLY_MAX_LENGTH),
    now: EngineStateTimestampSchema.optional(),
}).strict();

const TerminalizeRunQuestionSetsSchema = z.object({
    workflowRunId: EngineStateIdSchema,
    terminalAt: EngineStateTimestampSchema.optional(),
}).strict();

const PendingQuestionPromptSchema = z.object({
    kind: z.literal('question_set'),
    questionSetId: EngineStateIdSchema,
    questionSetRevision: z.number().int().positive(),
}).loose();

const PersistedQuestionSpecSchema = z.object({
    questions: z.array(WorkflowValueSchema).min(1).max(1_000),
    waiters: z.array(QuestionWaiterSchema).min(1).max(1_000),
    policy: QuestionSetPolicySchema,
}).strict();

const PersistedFinalAnswerSchema = z.object({
    questionSetId: EngineStateIdSchema,
    questionSetRevision: z.number().int().positive(),
    answers: z.array(z.object({
        answerId: EngineStateIdSchema,
        answerOrdinal: z.number().int().positive(),
        waitRequestId: EngineStateIdSchema,
        responderUserId: EngineStateNullableUserIdSchema,
        response: WorkflowValueSchema,
    }).strict()).min(1),
}).strict();

const WaitApproverConstraintsSchema = z.object({
    responderUserId: EngineStateIdSchema,
    teamId: EngineStateIdSchema.nullable(),
}).strict();

export type QuestionSetPolicy = z.infer<typeof QuestionSetPolicySchema>;
export type OpenWorkflowQuestionSetInput = z.input<typeof OpenQuestionSetSchema>;
export type SubmitWorkflowQuestionAnswerInput = z.input<typeof SubmitQuestionAnswerSchema>;

export type WorkflowQuestionAnswer = {
    answerId: string;
    questionSetRevision: number;
    waitRequestId: string;
    answerOrdinal: number;
    responderUserId: string | null;
    response: WorkflowValue;
    canonicalAnswer: WorkflowValue | null;
    canonicalAnswerDigest: string | null;
    disposition: WorkflowQuestionAnswerEntity['disposition'];
    createdAt: Date;
};

export type WorkflowFinalAnswerSet = z.infer<typeof PersistedFinalAnswerSchema>;

export type SubmitWorkflowThreadReplyInput = z.input<typeof SubmitThreadReplySchema>;

/**
 * What happened to one channel message posted into a thread.
 *
 * `not_bound` and `not_responder` leave the message to the ordinary channel
 * handling; every other status means the dialog took it.
 */
export type WorkflowThreadReplyResult =
    | {status: 'not_bound' | 'not_responder'}
    | {status: 'duplicate'}
    | {status: 'queued'; workflowRunId: string}
    | {status: 'answered'; workflowRunId: string; questionSetId: string};

export type WorkflowQuestionSetState = {
    id: string;
    workflowRunId: string;
    stepId: string;
    revision: number;
    casVersion: number;
    questions: WorkflowValue[];
    waitRequestIds: string[];
    policy: QuestionSetPolicy;
    mode: WorkflowQuestionSetEntity['mode'];
    threadBindingId: string | null;
    expectedWaiterCount: number;
    quorumThreshold: number;
    status: WorkflowQuestionSetEntity['status'];
    answers: WorkflowQuestionAnswer[];
    finalAnswerSet: WorkflowFinalAnswerSet | null;
    canonicalAnswerDigest: string | null;
    expiresAt: Date | null;
    answeredAt: Date | null;
    terminalSequence: number | null;
    createdAt: Date;
    updatedAt: Date;
};

@Injectable()
export class WorkflowQuestionSetService {
    public constructor(private readonly dataSource: DataSource) {}

    async open(input: OpenWorkflowQuestionSetInput): Promise<WorkflowQuestionSetState> {
        const parsed = OpenQuestionSetSchema.parse(input);
        const now = parsed.now ?? new Date();
        const revision = parsed.revision ?? 1;
        const expiresAt = parsed.expiresAt ?? null;
        if (expiresAt !== null && expiresAt <= now) {
            throw new WorkflowEngineStateConflictError('Question set expiry must be in the future.');
        }
        return this.dataSource.transaction(async (manager) => {
            const run = await requireWorkflowRun(manager, parsed.workflowRunId);
            assertRunIsActive(run, 'open a question set');
            assertRunExecutionLease(run, {
                executionEpoch: parsed.executionEpoch,
                leaseToken: parsed.leaseToken,
                now,
            }, 'open a question set');
            const repository = manager.getRepository(WorkflowQuestionSetEntity);
            const existingRevision = await repository.findOneBy({
                workflowRunId: parsed.workflowRunId,
                stepId: parsed.stepId,
                revision,
            });
            const questionsJson = stableJson({
                questions: parsed.questions,
                waiters: parsed.waiters,
                policy: parsed.policy,
            });
            const expectedWaiterCount = parsed.waiters.length;
            const quorumThreshold = policyThreshold(parsed.policy, expectedWaiterCount);
            if (existingRevision !== null) {
                assertSameQuestionSet(
                    existingRevision,
                    parsed.questionSetId,
                    questionsJson,
                    expectedWaiterCount,
                    quorumThreshold,
                    expiresAt,
                );
                return readQuestionSetState(manager, existingRevision);
            }

            const currentlyOpen = await repository.findOneBy({
                workflowRunId: parsed.workflowRunId,
                stepId: parsed.stepId,
                status: 'open',
            });
            if (currentlyOpen !== null) {
                if (currentlyOpen.revision >= revision) {
                    throw new WorkflowEngineStateConflictError(
                        `Question set revision ${revision} does not advance current revision `
                        + `${currentlyOpen.revision}.`,
                    );
                }
                await finalizeWithoutAnswer(manager, currentlyOpen, 'superseded', now);
            }

            const entity = repository.create({
                id: parsed.questionSetId ?? randomUUID(),
                workflowRunId: parsed.workflowRunId,
                stepId: parsed.stepId,
                revision,
                casVersion: 0,
                policy: parsed.policy.kind,
                expectedWaiterCount,
                quorumThreshold,
                questionsJson,
                canonicalAnswerSetJson: null,
                canonicalAnswerDigest: null,
                status: 'open',
                expiresAt,
                answeredAt: null,
                terminalSequence: null,
            });
            const binding = parsed.mode === 'reply'
                ? await acquireThreadBindingWithManager(manager, {
                    workflowRunId: parsed.workflowRunId,
                    stepId: parsed.stepId,
                    destinations: parsed.waiters.map(({destination}) => destination),
                    responderUserIds: parsed.waiters.map(({responderUserId}) => responderUserId),
                    now,
                })
                : null;
            entity.mode = binding === null ? 'form' : 'reply';
            entity.threadBindingId = binding?.id ?? null;
            const saved = await repository.save(entity);
            await createQuestionWaitRequests(manager, saved, parsed.waiters, parsed.questions);
            if (binding !== null) {
                await answerFromThreadInbox(manager, saved, binding, now, false);
            }
            return readQuestionSetState(manager, await loadQuestionSet(manager, saved.id));
        });
    }

    /**
     * Takes one message posted into a thread bound to a reply-mode dialog.
     *
     * The message is stored first, so a redelivery is recognised and a reply
     * that arrives while the agent is still thinking waits for the next
     * question instead of being lost. When a question is open, the stored
     * replies answer it in the same transaction.
     */
    async submitThreadReply(input: SubmitWorkflowThreadReplyInput): Promise<WorkflowThreadReplyResult> {
        const parsed = SubmitThreadReplySchema.parse(input);
        const now = parsed.now ?? new Date();
        return this.dataSource.transaction(async (manager) => {
            const binding = await findActiveThreadBindingWithManager(manager, parsed.thread);
            if (binding === null) return {status: 'not_bound'};
            if (!threadBindingResponders(binding).includes(parsed.actorUserId)) {
                return {status: 'not_responder'};
            }
            const entry = await appendThreadInboxWithManager(manager, {
                binding,
                externalMessageId: parsed.externalMessageId,
                actorUserId: parsed.actorUserId,
                text: parsed.text,
            });
            if (entry === null) return {status: 'duplicate'};
            const open = await manager.getRepository(WorkflowQuestionSetEntity).find({
                where: {threadBindingId: binding.id, status: 'open'},
                order: {createdAt: 'ASC', id: 'ASC'},
            });
            for (const questionSet of open) {
                await expireIfDue(manager, questionSet, now);
                const current = await loadQuestionSet(manager, questionSet.id);
                if (current.status !== 'open') continue;
                if (await answerFromThreadInbox(manager, current, binding, now, true)) {
                    return {
                        status: 'answered',
                        workflowRunId: current.workflowRunId,
                        questionSetId: current.id,
                    };
                }
            }
            return {status: 'queued', workflowRunId: binding.rootWorkflowRunId};
        });
    }

    async hasActiveThreadBinding(thread: z.input<typeof WorkflowThreadKeySchema>): Promise<boolean> {
        const binding = await findActiveThreadBindingWithManager(
            this.dataSource.manager,
            WorkflowThreadKeySchema.parse(thread),
        );
        return binding !== null;
    }

    async closeThreadBindingsForOwnerWithManager(
        manager: EntityManager,
        input: {ownerWorkflowRunId: string; ownerStepId: string; now?: Date},
    ): Promise<number> {
        return closeThreadBindingsForOwnerWithManager(manager, {
            ownerWorkflowRunId: EngineStateIdSchema.parse(input.ownerWorkflowRunId),
            ownerStepId: EngineStateIdSchema.parse(input.ownerStepId),
            now: input.now ?? new Date(),
        });
    }

    async closeThreadBindingsForOwner(
        input: {ownerWorkflowRunId: string; ownerStepId: string; now?: Date},
    ): Promise<number> {
        return this.dataSource.transaction((manager) =>
            this.closeThreadBindingsForOwnerWithManager(manager, input)
        );
    }

    async closeThreadBindingsForRunWithManager(
        manager: EntityManager,
        input: {workflowRunId: string; now?: Date},
    ): Promise<number> {
        return closeThreadBindingsForRunWithManager(manager, {
            workflowRunId: EngineStateIdSchema.parse(input.workflowRunId),
            now: input.now ?? new Date(),
        });
    }

    async closeThreadBindingsOfTerminalRuns(now = new Date(), limit = 100): Promise<number> {
        const parsedLimit = z.number().int().min(1).max(1_000).parse(limit);
        return this.dataSource.transaction((manager) =>
            closeThreadBindingsOfTerminalRunsWithManager(manager, {now, limit: parsedLimit})
        );
    }

    /** True while a descendant of the run waits for a reply in the run's thread. */
    async isWaitingForThreadReply(rootWorkflowRunId: string): Promise<boolean> {
        const count = await this.dataSource.getRepository(WorkflowQuestionSetEntity)
            .createQueryBuilder('questionSet')
            .innerJoin(
                WorkflowThreadBindingEntity,
                'binding',
                'binding.id = questionSet.threadBindingId',
            )
            .where(`questionSet.status = 'open'`)
            .andWhere(`questionSet.mode = 'reply'`)
            .andWhere(`binding.status = 'active'`)
            .andWhere('binding.rootWorkflowRunId = :rootWorkflowRunId', {
                rootWorkflowRunId: EngineStateIdSchema.parse(rootWorkflowRunId),
            })
            .getCount();
        return count > 0;
    }

    async submitAnswer(input: SubmitWorkflowQuestionAnswerInput): Promise<WorkflowQuestionSetState> {
        const parsed = SubmitQuestionAnswerSchema.parse(input);
        const answerId = parsed.answerId ?? randomUUID();
        const responderUserId = parsed.actorUserId;
        const now = parsed.now ?? new Date();
        const canonicalResult = WorkflowValueSchema.safeParse(parsed.response);
        const response = canonicalResult.success
            ? canonicalResult.data
            : malformedResponseEnvelope(parsed.response);
        const responseJson = stableJson(response);

        return this.dataSource.transaction(async (manager) => {
            const actor = await manager.getRepository(UserEntity).findOneBy({userId: parsed.actorUserId});
            if (actor === null || !actor.active || (parsed.teamId !== null && actor.teamId !== parsed.teamId)) {
                throw new WorkflowEngineStateNotFoundError('Question set is not available to the current actor.');
            }
            const questionSet = await loadQuestionSet(manager, parsed.questionSetId);
            await assertQuestionSetAccess(
                manager,
                questionSet,
                parsed.ownerUserId,
                parsed.teamId,
            );
            await expireIfDue(manager, questionSet, now);
            const current = await loadQuestionSet(manager, parsed.questionSetId);
            const existingAnswer = await manager
                .getRepository(WorkflowQuestionAnswerEntity)
                .findOneBy({id: answerId});
            if (existingAnswer !== null) {
                assertSameAnswer(existingAnswer, parsed, responderUserId, responseJson);
                return readQuestionSetState(manager, current);
            }

            const runAcceptsAnswer = await lockQuestionAnswerRunState(manager, current);
            const specification = parseQuestionSpecification(current);
            const disposition = await resolveAnswerDisposition(
                manager,
                current,
                specification,
                parsed,
                responderUserId,
                canonicalResult.success,
                runAcceptsAnswer,
            );
            const answerOrdinal = await nextAnswerOrdinal(manager, current.id);
            const canonicalAnswerJson = disposition === 'accepted' && canonicalResult.success
                ? stableJson(canonicalResult.data)
                : null;
            await manager.getRepository(WorkflowQuestionAnswerEntity).insert({
                id: answerId,
                workflowRunId: current.workflowRunId,
                questionSetId: current.id,
                questionSetRevision: parsed.questionSetRevision,
                waitRequestId: parsed.waitRequestId,
                answerOrdinal,
                responderUserId,
                responseJson,
                canonicalAnswerJson,
                canonicalAnswerDigest: canonicalAnswerJson === null
                    ? null
                    : stableSha256(canonicalResult.data),
                disposition,
            });

            if (disposition === 'accepted') {
                await completeAcceptedAnswer(
                    manager,
                    current,
                    parsed.waitRequestId,
                    responderUserId,
                    now,
                    true,
                );
            }
            return readQuestionSetState(
                manager,
                await loadQuestionSet(manager, current.id),
            );
        });
    }

    async get(input: z.input<typeof ReadQuestionSetSchema>): Promise<WorkflowQuestionSetState> {
        const parsed = ReadQuestionSetSchema.parse(input);
        const now = parsed.now ?? new Date();
        return this.dataSource.transaction(async (manager) => {
            const questionSet = await loadQuestionSet(manager, parsed.questionSetId);
            await assertQuestionSetAccess(
                manager,
                questionSet,
                parsed.ownerUserId,
                parsed.teamId,
            );
            await expireIfDue(manager, questionSet, now);
            return readQuestionSetState(
                manager,
                await loadQuestionSet(manager, parsed.questionSetId),
            );
        });
    }

    /**
     * Resolves which wait request the given actor is allowed to answer, plus its questions.
     *
     * Guessing a `waitRequestId` is not an option: `submitAnswer` still *persists* an answer row
     * with `disposition: 'rejected_wrong_waiter'` when the actor does not match, so a
     * fire-and-hope UI button would pollute the audit trail on every wrong click. Returning null
     * lets the caller render an explicit refusal instead.
     *
     * Note that `assertQuestionSetAccess` scopes a personal run to its owner, so a non-owner
     * responder on a personal run legitimately resolves to null.
     */
    async resolveWaiterForActor(input: {
        questionSetId: string;
        ownerUserId: string;
        teamId: string | null;
        actorUserId: string;
    }): Promise<{
        waitRequestId: string;
        questions: WorkflowValue[];
        revision: number;
        workflowRunId: string;
    } | null> {
        const parsed = ReadQuestionSetSchema.parse({
            questionSetId: input.questionSetId,
            ownerUserId: input.ownerUserId,
            teamId: input.teamId,
        });
        const actorUserId = EngineStateIdSchema.parse(input.actorUserId);
        return this.dataSource.transaction(async (manager) => {
            const questionSet = await loadQuestionSet(manager, parsed.questionSetId);
            await assertQuestionSetAccess(
                manager,
                questionSet,
                parsed.ownerUserId,
                parsed.teamId,
            );
            if (questionSet.status !== 'open') return null;
            const specification = parseQuestionSpecification(questionSet);
            const waiter = specification.waiters.find(
                (candidate) => candidate.responderUserId === actorUserId,
            );
            if (waiter === undefined) return null;
            return {
                waitRequestId: waiter.waitRequestId,
                questions: specification.questions,
                revision: questionSet.revision,
                workflowRunId: questionSet.workflowRunId,
            };
        });
    }

    async expireDue(now = new Date(), limit = 100): Promise<number> {
        const parsedNow = EngineStateTimestampSchema.parse(now);
        const parsedLimit = z.number().int().min(1).max(1_000).parse(limit);
        return this.dataSource.transaction(async (manager) => {
            const due = await manager
                .getRepository(WorkflowQuestionSetEntity)
                .createQueryBuilder('questionSet')
                .where(`questionSet.status = 'open'`)
                .andWhere('questionSet.expiresAt IS NOT NULL AND questionSet.expiresAt <= :now', {
                    now: parsedNow,
                })
                .orderBy('questionSet.expiresAt', 'ASC')
                .addOrderBy('questionSet.id', 'ASC')
                .limit(parsedLimit)
                .getMany();
            let expired = 0;
            for (const questionSet of due) {
                await finalizeWithoutAnswer(manager, questionSet, 'expired', parsedNow);
                expired += 1;
            }
            return expired;
        });
    }

    async terminalizeOpenForRun(
        input: z.input<typeof TerminalizeRunQuestionSetsSchema>,
    ): Promise<number> {
        return this.dataSource.transaction((manager) =>
            this.terminalizeOpenForRunWithManager(manager, input)
        );
    }

    async terminalizeOpenForRunWithManager(
        manager: EntityManager,
        input: z.input<typeof TerminalizeRunQuestionSetsSchema>,
    ): Promise<number> {
        const parsed = TerminalizeRunQuestionSetsSchema.parse(input);
        const terminalAt = parsed.terminalAt ?? new Date();
        await requireWorkflowRun(manager, parsed.workflowRunId);
        const openQuestionSets = await manager
            .getRepository(WorkflowQuestionSetEntity)
            .find({
                where: {
                    workflowRunId: parsed.workflowRunId,
                    status: 'open',
                },
                order: {createdAt: 'ASC', id: 'ASC'},
            });
        for (const questionSet of openQuestionSets) {
            await finalizeWithoutAnswer(
                manager,
                questionSet,
                'cancelled',
                terminalAt,
                false,
            );
        }
        return openQuestionSets.length;
    }
}

async function loadQuestionSet(
    manager: EntityManager,
    questionSetId: string,
): Promise<WorkflowQuestionSetEntity> {
    const value = await manager.getRepository(WorkflowQuestionSetEntity).findOneBy({id: questionSetId});
    if (value === null) {
        throw new WorkflowEngineStateNotFoundError(`Question set "${questionSetId}" does not exist.`);
    }
    return value;
}

async function assertQuestionSetAccess(
    manager: EntityManager,
    questionSet: WorkflowQuestionSetEntity,
    requestingUserId: string,
    teamId: string | null,
): Promise<void> {
    const run = await requireWorkflowRun(manager, questionSet.workflowRunId);
    const runTeamId = workflowRunTeamId(run);
    const accessible = runTeamId === null
        ? teamId === null && workflowRunUserId(run) === requestingUserId
        : runTeamId === teamId;
    if (!accessible) {
        throw new WorkflowEngineStateNotFoundError(
            `Question set "${questionSet.id}" is not available to the requested user and team.`,
        );
    }
}

async function createQuestionWaitRequests(
    manager: EntityManager,
    questionSet: WorkflowQuestionSetEntity,
    waiters: readonly z.infer<typeof QuestionWaiterSchema>[],
    questions: readonly WorkflowValue[],
): Promise<void> {
    const run = await requireWorkflowRun(manager, questionSet.workflowRunId);
    const ownerUserId = workflowRunUserId(run);
    if (ownerUserId === null) {
        throw new WorkflowEngineStateConflictError(
            `Workflow run "${run.id}" has no user for question wait ownership.`,
        );
    }
    const teamId = workflowRunTeamId(run);
    const repository = manager.getRepository(WaitRequestEntity);
    for (const waiter of waiters) {
        if (waiter.destination.channel !== run.launchChannel) {
            throw new WorkflowEngineStateConflictError(
                `Question waiter "${waiter.waitRequestId}" destination channel does not match `
                + `workflow run "${run.id}" launch channel.`,
            );
        }
        const destinationJson = stableJson(waiter.destination);
        const subjectDigest = stableSha256({
            questionSetId: questionSet.id,
            revision: questionSet.revision,
            waitRequestId: waiter.waitRequestId,
            responderUserId: waiter.responderUserId,
            destination: waiter.destination,
        });
        const existing = await repository.findOneBy({id: waiter.waitRequestId});
        if (existing !== null) {
            if (
                existing.workflowRunId !== run.id
                || existing.stepId !== questionSet.stepId
                || existing.subjectKey !== questionSet.id
                || existing.subjectDigest !== subjectDigest
                || existing.type !== 'question'
            ) {
                throw new WorkflowEngineStateConflictError(
                    `Wait request "${waiter.waitRequestId}" already has a different binding.`,
                );
            }
            continue;
        }
        await repository.insert({
            id: waiter.waitRequestId,
            workflowRunId: run.id,
            workflowName: run.workflowName,
            workflowSource: run.workflowSource,
            stepId: questionSet.stepId,
            originKind: 'workflow',
            subjectKind: 'question_set',
            subjectKey: questionSet.id,
            subjectDigest,
            executableDigest: run.launchExecutableDigest,
            inputDigest: run.launchInputDigest,
            capabilityDigest: run.launchCapabilityDigest,
            rootWorkflowRunId: run.id,
            executionEpoch: run.executionEpoch,
            stepPathJson: stableJson([questionSet.stepId]),
            agentRunId: null,
            definitionRevision: String(questionSet.revision),
            type: 'question',
            status: 'active',
            promptJson: stableJson({
                questionSetId: questionSet.id,
                questionSetRevision: questionSet.revision,
                questions,
            }),
            resumeContractJson: stableJson({
                questionSetId: questionSet.id,
                questionSetRevision: questionSet.revision,
                waitRequestId: waiter.waitRequestId,
            }),
            approvalLevel: null,
            policyDigest: null,
            requesterConstraintsJson: stableJson({ownerUserId, teamId}),
            approverConstraintsJson: stableJson({
                responderUserId: waiter.responderUserId,
                teamId,
            }),
            deliveryReferenceJson: destinationJson,
            expiresAt: questionSet.expiresAt,
            consumedAt: null,
            consumedByIdempotencyKey: null,
        });
        await manager.getRepository(ResumeEventEntity).insert({
            id: randomUUID(),
            waitRequestId: waiter.waitRequestId,
            sequence: 1,
            type: 'wait_request.created',
            actorUserId: ownerUserId,
            actorJson: stableJson({ownerUserId, teamId}),
            action: null,
            idempotencyKey: null,
            payloadJson: stableJson({
                questionSetId: questionSet.id,
                questionSetRevision: questionSet.revision,
            }),
        });
        await manager.getRepository(ApprovalDeliveryOutboxEntity).insert({
            waitRequestId: waiter.waitRequestId,
            destinationJson,
            payloadJson: stableJson(WorkflowQuestionDeliveryPayloadSchema.parse({
                kind: 'workflow_question',
                workflowRunId: run.id,
                workflowName: run.workflowName,
                questionSetId: questionSet.id,
                questionSetRevision: questionSet.revision,
                waitRequestId: waiter.waitRequestId,
                questions,
                expiresAt: questionSet.expiresAt?.toISOString() ?? null,
                mode: questionSet.mode,
                message: questionSet.mode === 'reply' ? replyQuestion(questions).prompt : null,
            })),
            attempts: 0,
            deliveredAt: null,
            lastError: null,
            claimToken: null,
            claimExpiresAt: null,
        });
    }
}

async function expireIfDue(
    manager: EntityManager,
    questionSet: WorkflowQuestionSetEntity,
    now: Date,
): Promise<void> {
    if (
        questionSet.status === 'open'
        && questionSet.expiresAt !== null
        && questionSet.expiresAt <= now
    ) {
        await finalizeWithoutAnswer(manager, questionSet, 'expired', now);
    }
}

async function finalizeWithoutAnswer(
    manager: EntityManager,
    questionSet: WorkflowQuestionSetEntity,
    status: 'expired' | 'cancelled' | 'superseded',
    terminalAt: Date,
    requestResume = true,
): Promise<void> {
    const terminalSequence = await nextQuestionTerminalSequence(manager, questionSet.workflowRunId);
    const result = await manager
        .createQueryBuilder()
        .update(WorkflowQuestionSetEntity)
        .set({
            status,
            canonicalAnswerSetJson: null,
            canonicalAnswerDigest: null,
            answeredAt: null,
            terminalSequence,
            casVersion: () => '"casVersion" + 1',
        })
        .where('"id" = :id', {id: questionSet.id})
        .andWhere('"revision" = :revision', {revision: questionSet.revision})
        .andWhere('"casVersion" = :casVersion', {casVersion: questionSet.casVersion})
        .andWhere(`"status" = 'open'`)
        .execute();
    if (result.affected !== 1) {
        throw new WorkflowEngineStateConflictError(
            `Question set "${questionSet.id}" changed while it was finalized.`,
        );
    }
    await terminalizeRemainingQuestionWaits(
        manager,
        questionSet,
        status === 'expired' ? 'expired' : 'cancelled',
        terminalAt,
    );
    await closeSelfOwnedThreadBinding(manager, questionSet, terminalAt);
    if (requestResume) {
        await requestWorkflowResume(manager, questionSet.workflowRunId, terminalAt);
    }
}

async function lockQuestionAnswerRunState(
    manager: EntityManager,
    questionSet: WorkflowQuestionSetEntity,
): Promise<boolean> {
    const run = await requireWorkflowRun(manager, questionSet.workflowRunId);
    if (
        run.status !== 'waiting'
        || run.cancellationRequestedAt !== null
        || run.pendingPromptJson === null
    ) {
        return false;
    }
    const pendingPromptValue = parseStoredJson(
        run.pendingPromptJson,
        WorkflowValueSchema,
        `Workflow run "${run.id}" pending question prompt`,
    );
    const pendingPromptResult = PendingQuestionPromptSchema.safeParse(pendingPromptValue);
    if (!pendingPromptResult.success) return false;
    const pendingPrompt = pendingPromptResult.data;
    if (
        pendingPrompt.questionSetId !== questionSet.id
        || pendingPrompt.questionSetRevision !== questionSet.revision
    ) {
        return false;
    }
    const lock = await manager.getRepository(WorkflowRunEntity)
        .createQueryBuilder()
        .update()
        .set({executionEpoch: () => '"executionEpoch"'})
        .where('"id" = :id', {id: run.id})
        .andWhere(`"status" = 'waiting'`)
        .andWhere('"cancellationRequestedAt" IS NULL')
        .andWhere('"pendingPromptJson" = :pendingPromptJson', {
            pendingPromptJson: run.pendingPromptJson,
        })
        .execute();
    return lock.affected === 1;
}

async function requestWorkflowResume(
    manager: EntityManager,
    workflowRunId: string,
    requestedAt: Date,
): Promise<void> {
    await manager.getRepository(WorkflowRunEntity)
        .createQueryBuilder()
        .update()
        .set({resumeRequestedAt: requestedAt, lockExpiresAt: requestedAt})
        .where('"id" = :id', {id: workflowRunId})
        .andWhere(`"status" = 'waiting'`)
        .andWhere('"resumeRequestedAt" IS NULL')
        .execute();
}

async function resumeQuestionWaitRequest(
    manager: EntityManager,
    questionSet: WorkflowQuestionSetEntity,
    waitRequestId: string,
    actorUserId: string,
    answeredAt: Date,
): Promise<void> {
    const result = await manager.getRepository(WaitRequestEntity).update(
        {
            id: waitRequestId,
            workflowRunId: questionSet.workflowRunId,
            status: 'active',
        },
        {status: 'resumed'},
    );
    if (result.affected !== 1) {
        throw new WorkflowEngineStateConflictError(
            `Question wait request "${waitRequestId}" changed while its answer was accepted.`,
        );
    }
    await appendResumeEvent(manager, {
        waitRequestId,
        type: 'wait_request.resumed',
        actorUserId,
        action: 'answer',
        payload: {
            questionSetId: questionSet.id,
            questionSetRevision: questionSet.revision,
            answeredAt: answeredAt.toISOString(),
        },
    });
}

async function terminalizeRemainingQuestionWaits(
    manager: EntityManager,
    questionSet: WorkflowQuestionSetEntity,
    status: 'expired' | 'cancelled',
    terminalAt: Date,
): Promise<void> {
    const repository = manager.getRepository(WaitRequestEntity);
    const active = await repository.find({
        where: {
            workflowRunId: questionSet.workflowRunId,
            subjectKey: questionSet.id,
            status: 'active',
            type: 'question',
        },
        order: {createdAt: 'ASC', id: 'ASC'},
    });
    for (const waitRequest of active) {
        const update = await repository.update(
            {id: waitRequest.id, status: 'active'},
            {status},
        );
        if (update.affected !== 1) {
            throw new WorkflowEngineStateConflictError(
                `Question wait request "${waitRequest.id}" changed while it was finalized.`,
            );
        }
        await appendResumeEvent(manager, {
            waitRequestId: waitRequest.id,
            type: status === 'expired'
                ? 'wait_request.expired'
                : 'wait_request.cancelled',
            actorUserId: null,
            action: status === 'expired' ? 'expire' : 'cancel',
            payload: {
                questionSetId: questionSet.id,
                questionSetRevision: questionSet.revision,
                terminalAt: terminalAt.toISOString(),
            },
        });
    }
}

async function appendResumeEvent(
    manager: EntityManager,
    input: {
        waitRequestId: string;
        type: ResumeEventEntity['type'];
        actorUserId: string | null;
        action: NonNullable<ResumeEventEntity['action']>;
        payload: WorkflowValue;
    },
): Promise<void> {
    const result = await manager.getRepository(ResumeEventEntity)
        .createQueryBuilder('event')
        .select('MAX(event.sequence)', 'maximum')
        .where('event.waitRequestId = :waitRequestId', {waitRequestId: input.waitRequestId})
        .getRawOne<{maximum: number | string | null}>();
    await manager.getRepository(ResumeEventEntity).insert({
        id: randomUUID(),
        waitRequestId: input.waitRequestId,
        sequence: nextPositiveInteger(
            result?.maximum,
            `Wait request "${input.waitRequestId}" resume event sequence`,
        ),
        type: input.type,
        actorUserId: input.actorUserId,
        actorJson: input.actorUserId === null
            ? null
            : stableJson({userId: input.actorUserId}),
        action: input.action,
        idempotencyKey: null,
        payloadJson: stableJson(input.payload),
    });
}

function parseQuestionSpecification(
    questionSet: WorkflowQuestionSetEntity,
): z.infer<typeof PersistedQuestionSpecSchema> {
    const specification = parseStoredJson(
        questionSet.questionsJson,
        PersistedQuestionSpecSchema,
        `Question set "${questionSet.id}" specification`,
    );
    if (
        specification.policy.kind !== questionSet.policy
        || specification.waiters.length !== questionSet.expectedWaiterCount
        || policyThreshold(specification.policy, specification.waiters.length)
            !== questionSet.quorumThreshold
    ) {
        throw new WorkflowEngineStateConflictError(
            `Question set "${questionSet.id}" policy metadata is inconsistent.`,
        );
    }
    return specification;
}

async function readQuestionSetState(
    manager: EntityManager,
    questionSet: WorkflowQuestionSetEntity,
): Promise<WorkflowQuestionSetState> {
    const specification = parseQuestionSpecification(questionSet);
    const answers = await loadAnswers(manager, questionSet.id);
    const finalAnswerSet = questionSet.canonicalAnswerSetJson === null
        ? null
        : parseStoredJson(
            questionSet.canonicalAnswerSetJson,
            PersistedFinalAnswerSchema,
            `Question set "${questionSet.id}" final answer`,
        );
    if (
        (questionSet.status === 'answered') !== (finalAnswerSet !== null)
        || (finalAnswerSet !== null
            && stableSha256(finalAnswerSet) !== questionSet.canonicalAnswerDigest)
    ) {
        throw new WorkflowEngineStateConflictError(
            `Question set "${questionSet.id}" final answer state is inconsistent.`,
        );
    }
    return {
        id: questionSet.id,
        workflowRunId: questionSet.workflowRunId,
        stepId: questionSet.stepId,
        revision: questionSet.revision,
        casVersion: questionSet.casVersion,
        questions: specification.questions,
        waitRequestIds: specification.waiters.map(({waitRequestId}) => waitRequestId),
        policy: specification.policy,
        mode: questionSet.mode,
        threadBindingId: questionSet.threadBindingId,
        expectedWaiterCount: questionSet.expectedWaiterCount,
        quorumThreshold: questionSet.quorumThreshold,
        status: questionSet.status,
        answers,
        finalAnswerSet,
        canonicalAnswerDigest: questionSet.canonicalAnswerDigest,
        expiresAt: questionSet.expiresAt,
        answeredAt: questionSet.answeredAt,
        terminalSequence: questionSet.terminalSequence,
        createdAt: questionSet.createdAt,
        updatedAt: questionSet.updatedAt,
    };
}

async function resolveAnswerDisposition(
    manager: EntityManager,
    questionSet: WorkflowQuestionSetEntity,
    specification: z.infer<typeof PersistedQuestionSpecSchema>,
    input: z.infer<typeof SubmitQuestionAnswerSchema>,
    responderUserId: string | null,
    responseIsValid: boolean,
    runAcceptsAnswer: boolean,
): Promise<WorkflowQuestionAnswerEntity['disposition']> {
    if (input.questionSetRevision !== questionSet.revision) return 'rejected_stale_revision';
    if (questionSet.status === 'superseded') return 'rejected_superseded';
    if (questionSet.status !== 'open') return 'rejected_terminal';
    if (!runAcceptsAnswer) return 'rejected_terminal';
    const waiter = specification.waiters.find(
        ({waitRequestId}) => waitRequestId === input.waitRequestId,
    );
    if (
        waiter === undefined
        || waiter.responderUserId !== input.actorUserId
        || responderUserId !== input.actorUserId
    ) {
        return 'rejected_wrong_waiter';
    }
    const waitRequest = await manager.getRepository(WaitRequestEntity).findOneBy({
        id: input.waitRequestId,
    });
    if (
        waitRequest === null
        || waitRequest.workflowRunId !== questionSet.workflowRunId
        || waitRequest.stepId !== questionSet.stepId
        || waitRequest.subjectKey !== questionSet.id
        || waitRequest.definitionRevision !== String(questionSet.revision)
        || waitRequest.type !== 'question'
    ) {
        return 'rejected_wrong_waiter';
    }
    const constraints = waitRequest.approverConstraintsJson === null
        ? null
        : parseStoredJson(
            waitRequest.approverConstraintsJson,
            WaitApproverConstraintsSchema,
            `Question wait request "${waitRequest.id}" approver constraints`,
        );
    if (
        constraints === null
        || constraints.responderUserId !== input.actorUserId
        || constraints.teamId !== input.teamId
    ) {
        return 'rejected_wrong_waiter';
    }
    if (waitRequest.status !== 'active') {
        return waitRequest.status === 'resumed' ? 'rejected_duplicate' : 'rejected_terminal';
    }
    if (!responseIsValid) return 'rejected_malformed';
    const repository = manager.getRepository(WorkflowQuestionAnswerEntity);
    const previousWaiter = await repository.findOneBy({
        questionSetId: questionSet.id,
        waitRequestId: input.waitRequestId,
        disposition: 'accepted',
    });
    if (previousWaiter !== null) return 'rejected_duplicate';
    return 'accepted';
}

async function nextAnswerOrdinal(manager: EntityManager, questionSetId: string): Promise<number> {
    const result = await manager
        .getRepository(WorkflowQuestionAnswerEntity)
        .createQueryBuilder('answer')
        .select('MAX(answer.answerOrdinal)', 'maximum')
        .where('answer.questionSetId = :questionSetId', {questionSetId})
        .getRawOne<{maximum: number | string | null}>();
    return nextPositiveInteger(result?.maximum, `Question set "${questionSetId}" answer ordinal`);
}

async function nextQuestionTerminalSequence(
    manager: EntityManager,
    workflowRunId: string,
): Promise<number> {
    const result = await manager
        .getRepository(WorkflowQuestionSetEntity)
        .createQueryBuilder('questionSet')
        .select('MAX(questionSet.terminalSequence)', 'maximum')
        .where('questionSet.workflowRunId = :workflowRunId', {workflowRunId})
        .getRawOne<{maximum: number | string | null}>();
    return nextPositiveInteger(
        result?.maximum,
        `Workflow run "${workflowRunId}" question terminal sequence`,
    );
}

function nextPositiveInteger(value: number | string | null | undefined, label: string): number {
    if (value === null || value === undefined) return 1;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new WorkflowEngineStateConflictError(`${label} is invalid.`);
    }
    return parsed + 1;
}

async function loadAnswers(
    manager: EntityManager,
    questionSetId: string,
): Promise<WorkflowQuestionAnswer[]> {
    const rows = await manager.getRepository(WorkflowQuestionAnswerEntity).find({
        where: {questionSetId},
        order: {answerOrdinal: 'ASC'},
    });
    return rows.map((row) => ({
        answerId: row.id,
        questionSetRevision: row.questionSetRevision,
        waitRequestId: row.waitRequestId,
        answerOrdinal: row.answerOrdinal,
        responderUserId: row.responderUserId,
        response: parseStoredJson(
            row.responseJson,
            WorkflowValueSchema,
            `Question answer "${row.id}" response`,
        ),
        canonicalAnswer: row.canonicalAnswerJson === null
            ? null
            : parseStoredJson(
                row.canonicalAnswerJson,
                WorkflowValueSchema,
                `Question answer "${row.id}" canonical response`,
            ),
        canonicalAnswerDigest: row.canonicalAnswerDigest,
        disposition: row.disposition,
        createdAt: row.createdAt,
    }));
}

function policyThreshold(policy: QuestionSetPolicy, expectedWaiterCount: number): number {
    switch (policy.kind) {
        case 'first':
            return 1;
        case 'all':
            return expectedWaiterCount;
        case 'quorum':
            return policy.quorum;
    }
}

function toFinalAnswerSet(
    questionSet: WorkflowQuestionSetEntity,
    answers: readonly WorkflowQuestionAnswer[],
): WorkflowFinalAnswerSet {
    const waiterOrder = new Map(
        parseQuestionSpecification(questionSet).waiters.map(
            (waiter, index) => [waiter.waitRequestId, index] as const,
        ),
    );
    const orderedAnswers = [...answers].sort((left, right) => {
        const leftOrder = waiterOrder.get(left.waitRequestId);
        const rightOrder = waiterOrder.get(right.waitRequestId);
        if (leftOrder === undefined || rightOrder === undefined) {
            throw new WorkflowEngineStateConflictError(
                `Question set "${questionSet.id}" has an accepted answer outside its waiter set.`,
            );
        }
        return leftOrder - rightOrder;
    });
    return {
        questionSetId: questionSet.id,
        questionSetRevision: questionSet.revision,
        answers: orderedAnswers.map((answer) => ({
            answerId: answer.answerId,
            answerOrdinal: answer.answerOrdinal,
            waitRequestId: answer.waitRequestId,
            responderUserId: answer.responderUserId,
            response: answer.canonicalAnswer ?? answer.response,
        })),
    };
}

function assertSameQuestionSet(
    existing: WorkflowQuestionSetEntity,
    requestedId: string | undefined,
    questionsJson: string,
    expectedWaiterCount: number,
    quorumThreshold: number,
    expiresAt: Date | null,
): void {
    if (
        existing.questionsJson !== questionsJson
        || existing.expectedWaiterCount !== expectedWaiterCount
        || existing.quorumThreshold !== quorumThreshold
        || dateMillis(existing.expiresAt) !== dateMillis(expiresAt)
        || (requestedId !== undefined && existing.id !== requestedId)
    ) {
        throw new WorkflowEngineStateConflictError(
            `Question set revision ${existing.revision} already exists with different content.`,
        );
    }
}

function assertSameAnswer(
    existing: WorkflowQuestionAnswerEntity,
    input: z.infer<typeof SubmitQuestionAnswerSchema>,
    responderUserId: string | null,
    responseJson: string,
): void {
    if (
        existing.questionSetId !== input.questionSetId
        || existing.questionSetRevision !== input.questionSetRevision
        || existing.waitRequestId !== input.waitRequestId
        || existing.responderUserId !== responderUserId
        || existing.responseJson !== responseJson
    ) {
        throw new WorkflowEngineStateConflictError(
            `Question answer "${existing.id}" already exists with different content.`,
        );
    }
}

async function completeAcceptedAnswer(
    manager: EntityManager,
    current: WorkflowQuestionSetEntity,
    waitRequestId: string,
    responderUserId: string,
    now: Date,
    requestResume: boolean,
): Promise<void> {
    await resumeQuestionWaitRequest(manager, current, waitRequestId, responderUserId, now);
    const accepted = (await loadAnswers(manager, current.id))
        .filter((answer) => answer.disposition === 'accepted');
    if (accepted.length < current.quorumThreshold) return;
    const finalAnswerSet = toFinalAnswerSet(current, accepted);
    const terminalSequence = await nextQuestionTerminalSequence(manager, current.workflowRunId);
    const update = await manager
        .createQueryBuilder()
        .update(WorkflowQuestionSetEntity)
        .set({
            status: 'answered',
            canonicalAnswerSetJson: stableJson(finalAnswerSet),
            canonicalAnswerDigest: stableSha256(finalAnswerSet),
            answeredAt: now,
            terminalSequence,
            casVersion: () => '"casVersion" + 1',
        })
        .where('"id" = :id', {id: current.id})
        .andWhere('"revision" = :revision', {revision: current.revision})
        .andWhere('"casVersion" = :casVersion', {casVersion: current.casVersion})
        .andWhere(`"status" = 'open'`)
        .execute();
    if (update.affected !== 1) {
        throw new WorkflowEngineStateConflictError(
            `Question set "${current.id}" was finalized concurrently.`,
        );
    }
    await terminalizeRemainingQuestionWaits(manager, current, 'cancelled', now);
    await closeSelfOwnedThreadBinding(manager, current, now);
    if (requestResume) await requestWorkflowResume(manager, current.workflowRunId, now);
}

/**
 * Answers an open reply-mode question from the replies stored for its thread.
 *
 * Every pending reply is consumed at once: messages written while the agent
 * was still composing its next question are one answer, not several. The
 * answer is attributed to the first author, who must be a waiter of this set.
 */
async function answerFromThreadInbox(
    manager: EntityManager,
    questionSet: WorkflowQuestionSetEntity,
    binding: WorkflowThreadBindingEntity,
    now: Date,
    requestResume: boolean,
): Promise<boolean> {
    if (questionSet.status !== 'open' || questionSet.threadBindingId !== binding.id) return false;
    const run = await requireWorkflowRun(manager, questionSet.workflowRunId);
    if (!isActiveWorkflowRunStatus(run.status) || run.cancellationRequestedAt !== null) return false;
    const specification = parseQuestionSpecification(questionSet);
    const pending = await pendingThreadInboxWithManager(manager, binding.id);
    const answering = pending.filter((entry) =>
        specification.waiters.some(({responderUserId}) => responderUserId === entry.actorUserId)
    );
    const first = answering.at(0);
    if (first === undefined) return false;
    const waiter = specification.waiters.find(({responderUserId}) =>
        responderUserId === first.actorUserId
    );
    if (waiter === undefined) return false;
    const waitRequest = await manager.getRepository(WaitRequestEntity).findOneBy({
        id: waiter.waitRequestId,
    });
    if (waitRequest === null || waitRequest.status !== 'active') return false;
    const question = replyQuestion(specification.questions);
    const response: WorkflowValue = {[question.id]: threadReplyText(answering)};
    const answerJson = stableJson(response);
    await manager.getRepository(WorkflowQuestionAnswerEntity).insert({
        id: stableSha256({
            questionSetId: questionSet.id,
            questionSetRevision: questionSet.revision,
            inbox: answering.map(({id}) => id),
        }),
        workflowRunId: questionSet.workflowRunId,
        questionSetId: questionSet.id,
        questionSetRevision: questionSet.revision,
        waitRequestId: waiter.waitRequestId,
        answerOrdinal: await nextAnswerOrdinal(manager, questionSet.id),
        responderUserId: first.actorUserId,
        responseJson: answerJson,
        canonicalAnswerJson: answerJson,
        canonicalAnswerDigest: stableSha256(response),
        disposition: 'accepted',
    });
    await consumeThreadInboxWithManager(manager, answering, questionSet.id, now);
    await completeAcceptedAnswer(
        manager,
        questionSet,
        waiter.waitRequestId,
        first.actorUserId,
        now,
        requestResume,
    );
    return true;
}

function threadReplyText(entries: readonly WorkflowThreadInboxEntity[]): string {
    const text = entries.map(({text: entry}) => entry.trim()).join('\n\n');
    return text.length <= THREAD_REPLY_MAX_LENGTH ? text : `${text.slice(0, THREAD_REPLY_MAX_LENGTH - 1)}…`;
}

function replyQuestion(questions: readonly WorkflowValue[]): z.infer<typeof ReplyQuestionSchema> {
    const [question] = questions;
    const parsed = ReplyQuestionSchema.safeParse(question);
    if (questions.length !== 1 || !parsed.success) {
        throw new WorkflowEngineStateConflictError(
            'A reply-mode question set must ask exactly one question.',
        );
    }
    return parsed.data;
}

/**
 * A reply-mode set that no loop owns holds its thread only while it is open.
 * Inside a loop the binding outlives each question and closes with the loop.
 */
async function closeSelfOwnedThreadBinding(
    manager: EntityManager,
    questionSet: WorkflowQuestionSetEntity,
    now: Date,
): Promise<void> {
    if (questionSet.threadBindingId === null) return;
    await closeThreadBindingsForOwnerWithManager(manager, {
        ownerWorkflowRunId: questionSet.workflowRunId,
        ownerStepId: questionSet.stepId,
        now,
    });
}

function malformedResponseEnvelope(value: unknown): WorkflowValue {
    return {
        malformed: true,
        receivedType: value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value,
    };
}

function dateMillis(value: Date | null): number | null {
    return value?.getTime() ?? null;
}
