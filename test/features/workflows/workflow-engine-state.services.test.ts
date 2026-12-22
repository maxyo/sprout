import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource, In} from 'typeorm';
import {parseWorkflowQuestionDelivery} from '../../../src/features/channels/core/workflow-question-delivery';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {
    WorkflowExternalEvaluationEntity,
    WorkflowQuestionAnswerEntity,
    WorkflowQuestionSetEntity,
    WorkflowResultOutboxEntity,
    WorkflowRunRelationEntity,
    WorkflowSessionCheckpointEntity,
    WorkflowThreadBindingEntity,
    WorkflowThreadInboxEntity,
} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {ApprovalDeliveryOutboxEntity} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {
    WorkflowRunEntity,
    type WorkflowRunScope,
    type WorkflowRunStatus,
} from '../../../src/features/workflows/entities/workflow-run.entity';
import {ResumeEventEntity} from '../../../src/features/workflows/entities/resume-event.entity';
import {WaitRequestEntity} from '../../../src/features/workflows/entities/wait-request.entity';
import {stableJson, stableSha256} from '../../../src/features/workflows/engine/common';
import {
    WorkflowEngineStateConflictError,
    WorkflowEngineStateFenceError,
} from '../../../src/features/workflows/engine/state/state-common';
import {WorkflowExternalEvaluationService} from '../../../src/features/workflows/engine/state/workflow-external-evaluation.service';
import {
    WorkflowEngineStateMaintenanceService,
} from '../../../src/features/workflows/engine/state/workflow-engine-state-maintenance.service';
import {WorkflowQuestionSetService} from '../../../src/features/workflows/engine/state/workflow-question-set.service';
import {WorkflowResultOutboxService} from '../../../src/features/workflows/engine/state/workflow-result-outbox.service';
import {WorkflowRunRelationService} from '../../../src/features/workflows/engine/state/workflow-run-relation.service';
import {WorkflowSessionCheckpointService} from '../../../src/features/workflows/engine/state/workflow-session-checkpoint.service';
import {WorkflowRunService} from '../../../src/features/workflows/runtime/workflow-run.service';

const EXECUTABLE_DIGEST = stableSha256({executable: 'test'});
const SUBJECT_DIGEST = stableSha256({subject: 'test'});
const EXECUTION_LEASE = {
    executionEpoch: 1,
    leaseToken: 'test-lease',
    now: new Date('2099-07-28T09:00:30.000Z'),
} as const;

function channelDestination(channelId: string) {
    return {
        channel: 'slack' as const,
        context: {
            channel: 'slack' as const,
            channelId,
            threadId: null,
            externalUserId: 'U1',
            userId: 'user-1',
            tenantId: 'T1',
            isDirectMessage: false,
        },
    };
}

function questionWaiter(waitRequestId: string, responderUserId: string) {
    return {
        waitRequestId,
        responderUserId,
        destination: {
            channel: 'slack' as const,
            context: {
                channel: 'slack' as const,
                channelId: 'C1',
                threadId: 'T1',
                externalUserId: responderUserId.replace(/^user-/u, 'U'),
                userId: responderUserId,
                tenantId: null,
                isDirectMessage: responderUserId === 'user-1',
            },
        },
    };
}

async function markQuestionRunWaiting(
    dataSource: DataSource,
    workflowRunId: string,
    questionSetId: string,
    questionSetRevision: number,
): Promise<void> {
    const run = await dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({
        id: workflowRunId,
    });
    const currentEnvelope = JSON.parse(run.resultEnvelopeJson) as Record<string, unknown>;
    const result = await dataSource.getRepository(WorkflowRunEntity).update(
        {id: workflowRunId},
        {
            status: 'waiting',
            pendingPromptJson: stableJson({
                kind: 'question_set',
                questionSetId,
                questionSetRevision,
            }),
            resumeRequestedAt: null,
            resultEnvelopeJson: stableJson({
                ...currentEnvelope,
                status: 'waiting',
                output: null,
                error: null,
                recovery: null,
            }),
        },
    );
    assert.equal(result.affected, 1);
}

async function markQuestionRunRunning(
    dataSource: DataSource,
    workflowRunId: string,
): Promise<void> {
    const heartbeatAt = new Date('2099-07-28T09:00:00.000Z');
    const run = await dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({
        id: workflowRunId,
    });
    const currentEnvelope = JSON.parse(run.resultEnvelopeJson) as Record<string, unknown>;
    const result = await dataSource.getRepository(WorkflowRunEntity).update(
        {id: workflowRunId},
        {
            status: 'running',
            pendingPromptJson: null,
            resumeRequestedAt: null,
            heartbeatAt,
            lockExpiresAt: new Date(heartbeatAt.getTime() + 60_000),
            resultEnvelopeJson: stableJson({
                ...currentEnvelope,
                status: 'running',
                output: null,
                error: null,
                recovery: null,
            }),
        },
    );
    assert.equal(result.affected, 1);
}

void test('result outbox is idempotent and fences expired publisher leases', async () => {
    const dataSource = await createStateDataSource();
    try {
        const envelope = {
            runId: 'completed-run',
            status: 'completed',
            output: {ok: true},
            error: null,
            recovery: null,
            runtimeMetadata: {},
        };
        await saveRun(dataSource, {
            id: 'completed-run',
            status: 'completed',
            completionSequence: 1,
            resultEnvelopeJson: stableJson(envelope),
        });
        const service = new WorkflowResultOutboxService(dataSource);
        const enqueued = await service.enqueue({
            workflowRunId: 'completed-run',
            completionSequence: 1,
            destination: channelDestination('C1'),
            envelope,
        });
        assert.equal(enqueued.status, 'pending');
        assert.equal((await service.enqueue({
            workflowRunId: 'completed-run',
            completionSequence: 1,
            destination: channelDestination('C1'),
            envelope,
        })).id, enqueued.id);
        await assert.rejects(
            service.enqueue({
                workflowRunId: 'completed-run',
                completionSequence: 1,
                destination: {channel: 'slack'} as never,
                envelope,
            }),
            /Invalid input/u,
        );
        await assert.rejects(
            service.enqueue({
                workflowRunId: 'completed-run',
                completionSequence: 1,
                destination: channelDestination('different'),
                envelope,
            }),
            WorkflowEngineStateConflictError,
        );

        const firstNow = new Date('2099-07-28T10:00:00.000Z');
        const [firstClaim] = await service.claim({
            claimOwnerId: 'publisher-1',
            limit: 1,
            leaseMs: 1_000,
            now: firstNow,
        });
        assert.ok(firstClaim);
        assert.equal(firstClaim.attempts, 1);
        const renewedClaim = await service.renewClaim({
            outboxId: firstClaim.id,
            claimToken: firstClaim.claimToken,
            claimOwnerId: 'publisher-1',
            leaseMs: 500,
            now: new Date(firstNow.getTime() + 100),
        });
        assert.equal(
            renewedClaim.claimExpiresAt.getTime(),
            firstNow.getTime() + 600,
        );
        await assert.rejects(
            service.completeClaim({
                outboxId: firstClaim.id,
                claimToken: 'wrong-token',
                claimOwnerId: 'publisher-1',
                outcome: 'published',
                now: new Date(firstNow.getTime() + 100),
            }),
            WorkflowEngineStateFenceError,
        );

        const [replacementClaim] = await service.claim({
            claimOwnerId: 'publisher-2',
            limit: 1,
            leaseMs: 1_000,
            now: new Date(firstNow.getTime() + 1_501),
        });
        assert.ok(replacementClaim);
        assert.notEqual(replacementClaim.claimToken, firstClaim.claimToken);
        assert.equal(replacementClaim.attempts, 2);
        await assert.rejects(
            service.completeClaim({
                outboxId: firstClaim.id,
                claimToken: firstClaim.claimToken,
                claimOwnerId: 'publisher-1',
                outcome: 'published',
                now: new Date(firstNow.getTime() + 1_600),
            }),
            WorkflowEngineStateFenceError,
        );
        const completed = await service.completeClaim({
            outboxId: replacementClaim.id,
            claimToken: replacementClaim.claimToken,
            claimOwnerId: 'publisher-2',
            outcome: 'published',
            now: new Date(firstNow.getTime() + 1_600),
        });
        assert.equal(completed.status, 'published');
        assert.equal((await service.claim({
            claimOwnerId: 'publisher-1',
            limit: 1,
            leaseMs: 1_000,
        })).length, 0);
    } finally {
        await dataSource.destroy();
    }
});

void test('question answers reject revoked or transferred actors before changing durable state', async () => {
    const dataSource = await createStateDataSource();
    try {
        await saveRun(dataSource, {id: 'revoked-question-run', status: 'running', scope: 'team', ownerUserId: null, createdByUserId: 'user-1', direction: 'team-a'});
        const service = new WorkflowQuestionSetService(dataSource);
        const set = await service.open({...EXECUTION_LEASE, questionSetId: 'revoked-questions', workflowRunId: 'revoked-question-run', stepId: 'ask', questions: [{id: 'q1'}], waiters: [questionWaiter('revoked-wait', 'user-1')], policy: {kind: 'first'}});
        await markQuestionRunWaiting(dataSource, 'revoked-question-run', set.id, set.revision);
        const input = {questionSetId: set.id, questionSetRevision: set.revision, waitRequestId: 'revoked-wait', ownerUserId: 'user-1', actorUserId: 'user-1', teamId: 'team-a', response: {answer: 'yes'}};
        await dataSource.getRepository(UserEntity).update({userId: 'user-1'}, {active: false});
        await assert.rejects(service.submitAnswer(input), /current actor/u);
        await dataSource.getRepository(TeamEntity).insert({teamId: 'team-b', name: 'Team B'});
        await dataSource.getRepository(UserEntity).update({userId: 'user-1'}, {active: true, teamId: 'team-b'});
        await assert.rejects(service.submitAnswer(input), /current actor/u);
        assert.equal(await dataSource.getRepository(WorkflowQuestionAnswerEntity).count(), 0);
        assert.equal((await dataSource.getRepository(WaitRequestEntity).findOneByOrFail({id: 'revoked-wait'})).status, 'active');
        await dataSource.getRepository(UserEntity).update({userId: 'user-1'}, {teamId: 'team-a'});
        assert.equal((await service.submitAnswer(input)).status, 'answered');
    } finally { await dataSource.destroy(); }
});

void test('question sets finalize exactly once for first, all, and quorum policies', async () => {
    const dataSource = await createStateDataSource();
    try {
        await saveRun(dataSource, {id: 'question-run', status: 'running'});
        await saveRun(dataSource, {
            id: 'team-question-run',
            status: 'running',
            scope: 'team',
            ownerUserId: null,
            createdByUserId: 'user-1',
            direction: 'team-a',
        });
        const service = new WorkflowQuestionSetService(dataSource);

        const first = await service.open({
            ...EXECUTION_LEASE,
            questionSetId: 'questions-first',
            workflowRunId: 'question-run',
            stepId: 'first',
            questions: [{id: 'q1'}],
            waiters: [questionWaiter('wait-first', 'user-1')],
            policy: {kind: 'first'},
        });
        const firstDelivery = await dataSource
            .getRepository(ApprovalDeliveryOutboxEntity)
            .findOneByOrFail({waitRequestId: 'wait-first'});
        assert.deepEqual(JSON.parse(firstDelivery.destinationJson), {
            channel: 'slack',
            context: {
                channel: 'slack',
                channelId: 'C1',
                externalUserId: 'U1',
                isDirectMessage: true,
                tenantId: null,
                threadId: 'T1',
                userId: 'user-1',
            },
        });
        assert.deepEqual(JSON.parse(firstDelivery.payloadJson), {
            expiresAt: null,
            kind: 'workflow_question',
            message: null,
            mode: 'form',
            questionSetId: first.id,
            questionSetRevision: first.revision,
            questions: [{id: 'q1'}],
            waitRequestId: 'wait-first',
            workflowName: 'test-workflow',
            workflowRunId: 'question-run',
        });
        assert.ok(parseWorkflowQuestionDelivery(
            JSON.parse(firstDelivery.destinationJson),
            JSON.parse(firstDelivery.payloadJson),
            'slack',
        ));
        const restartedService = new WorkflowQuestionSetService(dataSource);
        assert.equal((await restartedService.open({
            ...EXECUTION_LEASE,
            questionSetId: first.id,
            workflowRunId: 'question-run',
            stepId: 'first',
            questions: [{id: 'q1'}],
            waiters: [questionWaiter('wait-first', 'user-1')],
            policy: {kind: 'first'},
        })).id, first.id);
        assert.equal(
            await dataSource.getRepository(ApprovalDeliveryOutboxEntity).countBy({
                waitRequestId: 'wait-first',
            }),
            1,
        );
        await markQuestionRunWaiting(dataSource, 'question-run', first.id, first.revision);
        const firstFinal = await service.submitAnswer({
            answerId: 'answer-first',
            questionSetId: first.id,
            questionSetRevision: first.revision,
            waitRequestId: 'wait-first',
            ownerUserId: 'user-1',
            teamId: null,
            actorUserId: 'user-1',
            response: {q1: 'yes'},
        });
        assert.equal(firstFinal.status, 'answered');
        assert.equal(firstFinal.finalAnswerSet?.answers.length, 1);
        assert.equal(
            (await dataSource.getRepository(WaitRequestEntity).findOneByOrFail({
                id: 'wait-first',
            })).status,
            'resumed',
        );
        assert.equal(
            await dataSource.getRepository(ResumeEventEntity).countBy({
                waitRequestId: 'wait-first',
            }),
            2,
        );
        await assert.rejects(
            service.get({
                questionSetId: first.id,
                ownerUserId: 'other-user',
                teamId: null,
            }),
            /not available/u,
        );
        assert.equal((await service.submitAnswer({
            answerId: 'answer-first',
            questionSetId: first.id,
            questionSetRevision: first.revision,
            waitRequestId: 'wait-first',
            ownerUserId: 'user-1',
            teamId: null,
            actorUserId: 'user-1',
            response: {q1: 'yes'},
        })).finalAnswerSet?.answers.length, 1);

        await assert.rejects(
            service.open({
                ...EXECUTION_LEASE,
                questionSetId: 'questions-duplicate-responder',
                workflowRunId: 'team-question-run',
                stepId: 'duplicate-responder',
                questions: [{id: 'q2'}],
                waiters: [
                    questionWaiter('wait-duplicate-1', 'user-1'),
                    questionWaiter('wait-duplicate-2', 'user-1'),
                ],
                policy: {kind: 'all'},
            }),
            /responderUserIds must be unique/u,
        );
        await markQuestionRunRunning(dataSource, 'team-question-run');
        const all = await service.open({
            ...EXECUTION_LEASE,
            questionSetId: 'questions-all',
            workflowRunId: 'team-question-run',
            stepId: 'all',
            questions: [{id: 'q2'}],
            waiters: [
                questionWaiter('wait-all-1', 'user-1'),
                questionWaiter('wait-all-2', 'user-2'),
            ],
            policy: {kind: 'all'},
        });
        assert.deepEqual(
            JSON.parse((await dataSource.getRepository(ApprovalDeliveryOutboxEntity)
                .findOneByOrFail({waitRequestId: 'wait-all-2'})).destinationJson),
            questionWaiter('wait-all-2', 'user-2').destination,
        );
        await markQuestionRunWaiting(
            dataSource,
            'team-question-run',
            all.id,
            all.revision,
        );
        const unauthorized = await service.submitAnswer({
            answerId: 'answer-all-unauthorized',
            questionSetId: all.id,
            questionSetRevision: all.revision,
            waitRequestId: 'wait-all-1',
            ownerUserId: 'intruder',
            teamId: 'team-a',
            actorUserId: 'intruder',
            response: {q2: 'unauthorized'},
        });
        assert.equal(unauthorized.answers.at(-1)?.disposition, 'rejected_wrong_waiter');
        assert.equal(
            (await dataSource.getRepository(WaitRequestEntity).findOneByOrFail({
                id: 'wait-all-1',
            })).status,
            'active',
        );
        assert.equal((await service.submitAnswer({
            answerId: 'answer-all-1',
            questionSetId: all.id,
            questionSetRevision: all.revision,
            waitRequestId: 'wait-all-1',
            ownerUserId: 'user-1',
            teamId: 'team-a',
            actorUserId: 'user-1',
            response: {q2: 'one'},
        })).status, 'open');
        const duplicate = await service.submitAnswer({
            answerId: 'answer-all-duplicate',
            questionSetId: all.id,
            questionSetRevision: all.revision,
            waitRequestId: 'wait-all-1',
            ownerUserId: 'user-1',
            teamId: 'team-a',
            actorUserId: 'user-1',
            response: {q2: 'duplicate'},
        });
        assert.equal(duplicate.answers.at(-1)?.disposition, 'rejected_duplicate');
        const allFinal = await service.submitAnswer({
            answerId: 'answer-all-2',
            questionSetId: all.id,
            questionSetRevision: all.revision,
            waitRequestId: 'wait-all-2',
            ownerUserId: 'user-2',
            teamId: 'team-a',
            actorUserId: 'user-2',
            response: {q2: 'two'},
        });
        assert.equal(allFinal.status, 'answered');
        assert.deepEqual(
            allFinal.finalAnswerSet?.answers.map(({answerOrdinal}) => answerOrdinal),
            [2, 4],
        );

        await markQuestionRunRunning(dataSource, 'team-question-run');
        const quorum = await service.open({
            ...EXECUTION_LEASE,
            questionSetId: 'questions-quorum',
            workflowRunId: 'team-question-run',
            stepId: 'quorum',
            questions: [{id: 'q3'}],
            waiters: [
                questionWaiter('wait-quorum-1', 'user-1'),
                questionWaiter('wait-quorum-2', 'user-2'),
                questionWaiter('wait-quorum-3', 'user-3'),
            ],
            policy: {kind: 'quorum', quorum: 2},
        });
        await markQuestionRunWaiting(
            dataSource,
            'team-question-run',
            quorum.id,
            quorum.revision,
        );
        await service.submitAnswer({
            answerId: 'answer-quorum-1',
            questionSetId: quorum.id,
            questionSetRevision: quorum.revision,
            waitRequestId: 'wait-quorum-1',
            ownerUserId: 'user-1',
            teamId: 'team-a',
            actorUserId: 'user-1',
            response: {q3: true},
        });
        assert.equal((await service.submitAnswer({
            answerId: 'answer-quorum-2',
            questionSetId: quorum.id,
            questionSetRevision: quorum.revision,
            waitRequestId: 'wait-quorum-2',
            ownerUserId: 'user-2',
            teamId: 'team-a',
            actorUserId: 'user-2',
            response: {q3: true},
        })).status, 'answered');
        assert.ok(
            (await dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({
                id: 'team-question-run',
            })).resumeRequestedAt,
        );
        assert.equal(
            await dataSource.getRepository(WorkflowQuestionAnswerEntity).countBy({
                questionSetId: quorum.id,
            }),
            2,
        );
        assert.equal(
            (await dataSource.getRepository(WaitRequestEntity).findOneByOrFail({
                id: 'wait-quorum-3',
            })).status,
            'cancelled',
        );

        await saveRun(dataSource, {id: 'expiring-question-run', status: 'running'});
        const expiresAt = new Date('2099-07-28T09:00:45.000Z');
        const expiring = await service.open({
            ...EXECUTION_LEASE,
            questionSetId: 'questions-expiring',
            workflowRunId: 'expiring-question-run',
            stepId: 'expiring',
            questions: [{id: 'q4'}],
            waiters: [questionWaiter('wait-expiring', 'user-1')],
            policy: {kind: 'first'},
            expiresAt,
            now: new Date(expiresAt.getTime() - 1_000),
        });
        await markQuestionRunWaiting(
            dataSource,
            'expiring-question-run',
            expiring.id,
            expiring.revision,
        );
        const maintenance = new WorkflowEngineStateMaintenanceService(
            new WorkflowSessionCheckpointService(
                dataSource,
            ),
            new WorkflowQuestionSetService(dataSource),
        );
        assert.deepEqual(await maintenance.tick(expiresAt), {
            expiredQuestionSets: 1,
            purgedSessionCheckpoints: 0,
            closedThreadBindings: 0,
        });
        const late = await service.submitAnswer({
            answerId: 'answer-too-late',
            questionSetId: expiring.id,
            questionSetRevision: expiring.revision,
            waitRequestId: 'wait-expiring',
            ownerUserId: 'user-1',
            teamId: null,
            actorUserId: 'user-1',
            response: {q4: 'late'},
            now: expiresAt,
        });
        assert.equal(late.answers.at(-1)?.disposition, 'rejected_terminal');
        assert.equal((await service.get({
            questionSetId: expiring.id,
            ownerUserId: 'user-1',
            teamId: null,
            now: expiresAt,
        })).status, 'expired');
        assert.equal(
            (await dataSource.getRepository(WaitRequestEntity).findOneByOrFail({
                id: 'wait-expiring',
            })).status,
            'expired',
        );
        assert.ok((await dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({
            id: 'expiring-question-run',
        })).resumeRequestedAt);
    } finally {
        await dataSource.destroy();
    }
});

void test('terminal cancellation atomically closes questions and rejects a late answer', async () => {
    const dataSource = await createStateDataSource();
    try {
        await saveRun(dataSource, {id: 'cancelled-question-run', status: 'running'});
        const service = new WorkflowQuestionSetService(dataSource);
        const questionSet = await service.open({
            ...EXECUTION_LEASE,
            questionSetId: 'cancelled-questions',
            workflowRunId: 'cancelled-question-run',
            stepId: 'clarify',
            questions: [{id: 'blocking-question'}],
            waiters: [questionWaiter('cancelled-question-wait', 'user-1')],
            policy: {kind: 'first'},
        });
        await markQuestionRunWaiting(
            dataSource,
            'cancelled-question-run',
            questionSet.id,
            questionSet.revision,
        );

        const terminalAt = new Date('2099-07-28T10:30:00.000Z');
        await dataSource.transaction(async (manager) => {
            const update = await manager.getRepository(WorkflowRunEntity).update(
                {id: 'cancelled-question-run', status: 'waiting'},
                {
                    status: 'cancelled',
                    pendingPromptJson: null,
                    cancellationRequestedAt: terminalAt,
                    completionSequence: 1,
                    finishedAt: terminalAt,
                    error: 'Workflow execution was cancelled.',
                    resultEnvelopeJson: stableJson({
                        runId: 'cancelled-question-run',
                        status: 'cancelled',
                        output: null,
                        error: {
                            code: 'workflow.cancelled',
                            category: 'cancelled',
                            message: 'Workflow execution was cancelled.',
                            stepId: null,
                            actionId: null,
                        },
                        recovery: null,
                        runtimeMetadata: {},
                    }),
                },
            );
            assert.equal(update.affected, 1);
            assert.equal(
                await service.terminalizeOpenForRunWithManager(manager, {
                    workflowRunId: 'cancelled-question-run',
                    terminalAt,
                }),
                1,
            );
        });

        assert.equal((await service.get({
            questionSetId: questionSet.id,
            ownerUserId: 'user-1',
            teamId: null,
        })).status, 'cancelled');
        assert.equal(
            (await dataSource.getRepository(WaitRequestEntity).findOneByOrFail({
                id: 'cancelled-question-wait',
            })).status,
            'cancelled',
        );
        const late = await service.submitAnswer({
            answerId: 'cancelled-question-late-answer',
            questionSetId: questionSet.id,
            questionSetRevision: questionSet.revision,
            waitRequestId: 'cancelled-question-wait',
            ownerUserId: 'user-1',
            teamId: null,
            actorUserId: 'user-1',
            response: {answer: 'too late'},
            now: new Date(terminalAt.getTime() + 1),
        });
        assert.equal(late.answers.at(-1)?.disposition, 'rejected_terminal');
        assert.equal(
            (await dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({
                id: 'cancelled-question-run',
            })).resumeRequestedAt,
            null,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('run relations enforce ownership, snapshot, acyclicity, bounds, and cancellation propagation', async () => {
    const dataSource = await createStateDataSource();
    try {
        await saveRun(dataSource, {id: 'parent', status: 'running'});
        await saveRun(dataSource, {id: 'child', status: 'running'});
        await saveRun(dataSource, {id: 'grandchild', status: 'running'});
        await saveRun(dataSource, {id: 'extra-child', status: 'queued'});
        await saveRun(dataSource, {id: 'wrong-owner', status: 'queued', ownerUserId: 'other'});
        await saveRun(dataSource, {
            id: 'budget-parent',
            status: 'running',
            runtimePolicyJson: stableJson({
                limits: {parallelSteps: 10, selectedItems: 1},
            }),
        });
        await saveRun(dataSource, {
            id: 'unlimited-budget-parent',
            status: 'running',
            runtimePolicyJson: stableJson({
                limits: {parallelSteps: 0, selectedItems: 0},
            }),
        });
        await saveRun(dataSource, {id: 'budget-child-1', status: 'queued'});
        await saveRun(dataSource, {id: 'budget-child-2', status: 'queued'});
        await saveRun(dataSource, {id: 'unlimited-budget-child-1', status: 'queued'});
        await saveRun(dataSource, {id: 'unlimited-budget-child-2', status: 'queued'});
        const service = new WorkflowRunRelationService(dataSource);
        await service.create({
            parentWorkflowRunId: 'budget-parent',
            childWorkflowRunId: 'budget-child-1',
            expectedParentExecutionEpoch: 1,
            expectedParentLeaseToken: 'test-lease',
            stepId: 'budget-children',
            itemKey: 'one',
        });
        await assert.rejects(
            service.create({
                parentWorkflowRunId: 'budget-parent',
                childWorkflowRunId: 'budget-child-2',
                expectedParentExecutionEpoch: 1,
                expectedParentLeaseToken: 'test-lease',
                stepId: 'budget-children',
                itemKey: 'two',
            }),
            /selected item limit 1/u,
        );
        await service.create({
            parentWorkflowRunId: 'unlimited-budget-parent',
            childWorkflowRunId: 'unlimited-budget-child-1',
            expectedParentExecutionEpoch: 1,
            expectedParentLeaseToken: 'test-lease',
            stepId: 'budget-children',
            itemKey: 'one',
        });
        await service.create({
            parentWorkflowRunId: 'unlimited-budget-parent',
            childWorkflowRunId: 'unlimited-budget-child-2',
            expectedParentExecutionEpoch: 1,
            expectedParentLeaseToken: 'test-lease',
            stepId: 'budget-children',
            itemKey: 'two',
        });
        await service.create({
            relationId: 'relation-parent-child',
            parentWorkflowRunId: 'parent',
            childWorkflowRunId: 'child',
            expectedParentExecutionEpoch: 1,
            expectedParentLeaseToken: 'test-lease',
            stepId: 'children',
            itemKey: 'one',
        });
        assert.equal(
            (await dataSource.transaction((manager) =>
                service.findByParentStepItemWithManager(manager, {
                    parentWorkflowRunId: 'parent',
                    stepId: 'children',
                    itemKey: 'one',
                })
            ))?.childWorkflowRunId,
            'child',
        );
        await service.create({
            relationId: 'relation-child-grandchild',
            parentWorkflowRunId: 'child',
            childWorkflowRunId: 'grandchild',
            expectedParentExecutionEpoch: 1,
            expectedParentLeaseToken: 'test-lease',
            stepId: 'children',
            itemKey: 'one',
        });
        await saveRun(dataSource, {
            id: 'epoch-child',
            status: 'queued',
            executionEpoch: 0,
            leaseToken: '',
        });
        await service.create({
            relationId: 'relation-parent-epoch-child',
            parentWorkflowRunId: 'parent',
            childWorkflowRunId: 'epoch-child',
            expectedParentExecutionEpoch: 1,
            expectedParentLeaseToken: 'test-lease',
            stepId: 'epoch-child',
        });
        const acquiredAt = new Date('2099-07-28T12:30:00.000Z');
        await dataSource.transaction(async (manager) => {
            await manager.getRepository(WorkflowRunEntity).update(
                {id: 'epoch-child', executionEpoch: 0, status: 'queued'},
                {
                    status: 'running',
                    executionEpoch: 1,
                    leaseOwnerId: 'child-worker',
                    leaseToken: 'child-lease-1',
                    heartbeatAt: acquiredAt,
                    lockExpiresAt: new Date(acquiredAt.getTime() + 60_000),
                },
            );
            const adopted = await service.adoptChildExecutionEpochWithManager(manager, {
                childWorkflowRunId: 'epoch-child',
                previousExecutionEpoch: 0,
                executionEpoch: 1,
                leaseToken: 'child-lease-1',
                now: acquiredAt,
            });
            assert.equal(adopted?.childExecutionEpoch, 1);
        });
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'epoch-child', executionEpoch: 1, leaseToken: 'child-lease-1'},
            {
                status: 'completed',
                completionSequence: 1,
                outputsJson: stableJson({ok: true}),
                resultEnvelopeJson: stableJson({
                    runId: 'epoch-child',
                    status: 'completed',
                    output: {ok: true},
                    error: null,
                    recovery: null,
                    runtimeMetadata: {},
                }),
                finishedAt: new Date(acquiredAt.getTime() + 1_000),
            },
        );
        const parentBeforeWait = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: 'parent'});
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'parent'},
            {
                status: 'waiting',
                resumeRequestedAt: null,
                resultEnvelopeJson: stableJson({
                    ...(JSON.parse(parentBeforeWait.resultEnvelopeJson) as Record<string, unknown>),
                    status: 'waiting',
                    output: null,
                    error: null,
                    recovery: null,
                }),
            },
        );
        const epochTerminal = await service.markChildTerminal({
            childWorkflowRunId: 'epoch-child',
        });
        assert.equal(epochTerminal.childExecutionEpoch, 1);
        assert.equal(epochTerminal.status, 'completed');
        assert.ok((await dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({
            id: 'parent',
        })).resumeRequestedAt);
        await assert.rejects(
            service.create({
                parentWorkflowRunId: 'parent',
                childWorkflowRunId: 'extra-child',
                expectedParentExecutionEpoch: 1,
                expectedParentLeaseToken: 'test-lease',
                stepId: 'children',
                itemKey: 'two',
                maxActiveChildren: 1,
            }),
            /configured limit/u,
        );
        await assert.rejects(
            service.create({
                parentWorkflowRunId: 'parent',
                childWorkflowRunId: 'wrong-owner',
                expectedParentExecutionEpoch: 1,
                expectedParentLeaseToken: 'test-lease',
                stepId: 'children',
                itemKey: 'wrong',
            }),
            /same user and team/u,
        );
        await assert.rejects(
            service.create({
                parentWorkflowRunId: 'grandchild',
                childWorkflowRunId: 'parent',
                expectedParentExecutionEpoch: 1,
                expectedParentLeaseToken: 'test-lease',
                stepId: 'cycle',
            }),
            /would create a cycle/u,
        );

        await saveRun(dataSource, {id: 'entry-parent', status: 'running'});
        await saveRun(dataSource, {id: 'entry-child', status: 'queued'});
        await service.create({
            parentWorkflowRunId: 'entry-parent',
            childWorkflowRunId: 'entry-child',
            expectedParentExecutionEpoch: 1,
            expectedParentLeaseToken: 'test-lease',
            stepId: 'entry-children',
        });
        const runService = new WorkflowRunService(
            dataSource.getRepository(WorkflowRunEntity),
            service,
        );
        const entryCancellation = await runService.cancelAccessibleRun(
            {
                userId: 'user-1',
                active: true,
                role: 'user',
                teamId: '',
            } as UserEntity,
            'entry-parent',
        );
        assert.equal(entryCancellation.ok, true);
        const entryRuns = await dataSource.getRepository(WorkflowRunEntity).findBy({
            id: In(['entry-parent', 'entry-child']),
        });
        assert.equal(entryRuns.length, 2);
        for (const run of entryRuns) {
            assert.equal(run.status, 'cancelling');
            assert.ok(run.cancellationRequestedAt);
            assert.notEqual(run.leaseToken, 'test-lease');
            assert.equal(run.lockExpiresAt.getTime(), run.cancellationRequestedAt.getTime());
        }

        const requestedAt = new Date('2099-07-28T13:00:00.000Z');
        const cascade = await service.requestCancellationCascade({
            parentWorkflowRunId: 'parent',
            requestedAt,
        });
        assert.deepEqual(cascade.descendantWorkflowRunIds, ['child', 'grandchild']);
        assert.deepEqual(cascade.newlyRequestedWorkflowRunIds, ['parent', 'child', 'grandchild']);
        const cancelledRuns = await dataSource.getRepository(WorkflowRunEntity).findBy({
            id: In(['parent', 'child', 'grandchild']),
        });
        assert.equal(cancelledRuns.length, 3);
        for (const run of cancelledRuns) {
            assert.equal(run.status, 'cancelling');
            assert.equal(run.cancellationRequestedAt?.getTime(), requestedAt.getTime());
            assert.notEqual(run.leaseToken, 'test-lease');
            assert.equal(run.lockExpiresAt.getTime(), requestedAt.getTime());
        }
        await assert.rejects(
            dataSource.transaction((manager) =>
                service.requireActiveRunChainWithManager(manager, 'grandchild')
            ),
            /inactive or cancelling ancestor chain|non-active parent relation/u,
        );

        await dataSource.getRepository(WorkflowRunEntity).update({id: 'child'}, {
            status: 'cancelled',
            completionSequence: 1,
            outputsJson: null,
            pendingPromptJson: null,
            error: 'cancelled',
            recoveryJson: null,
            resultEnvelopeJson: stableJson({
                runId: 'child',
                status: 'cancelled',
                output: null,
                error: {message: 'cancelled'},
                recovery: null,
                runtimeMetadata: {},
            }),
            finishedAt: requestedAt,
        });
        assert.equal((await service.markChildTerminal({childWorkflowRunId: 'child'})).status, 'cancelled');
    } finally {
        await dataSource.destroy();
    }
});

void test('session checkpoints are plaintext and require exact user, team, subject, provider, and model', async () => {
    const dataSource = await createStateDataSource();
    try {
        await saveRun(dataSource, {
            id: 'session-run',
            status: 'running',
            launchCapabilityDigest: EXECUTABLE_DIGEST,
        });
        const service = new WorkflowSessionCheckpointService(
            dataSource,
        );
        assert.equal(service.normalizeCheckpointPointer('checkpoint-secret'), 'checkpoint-secret');
        const checkpoint = await service.create({
            ...EXECUTION_LEASE,
            checkpointId: 'checkpoint-fresh',
            workflowRunId: 'session-run',
            stepId: 'research',
            strategy: 'fresh',
            ownerUserId: 'user-1',
            teamId: null,
            launchExecutableDigest: EXECUTABLE_DIGEST,
            executableDigest: EXECUTABLE_DIGEST,
            subjectDigest: SUBJECT_DIGEST,
            provider: 'openai',
            model: 'gpt-5.6',
            continuationId: 'provider-secret-session-continuation',
        });
        assert.equal(checkpoint.continuationId, 'provider-secret-session-continuation');
        const stored = await dataSource
            .getRepository(WorkflowSessionCheckpointEntity)
            .findOneByOrFail({id: checkpoint.checkpointId});
        assert.equal(stored.continuationId, checkpoint.continuationId);
        assert.doesNotThrow(() => JSON.parse(stored.descriptorJson));
        assert.match(stored.descriptorJson, /provider-secret-session-continuation/u);

        const read = await service.read({
            checkpointId: checkpoint.checkpointId,
            ownerUserId: 'user-1',
            teamId: null,
            launchExecutableDigest: EXECUTABLE_DIGEST,
            executableDigest: EXECUTABLE_DIGEST,
            subjectDigest: SUBJECT_DIGEST,
            provider: 'openai',
            model: 'gpt-5.6',
        });
        assert.equal(read.continuationId, checkpoint.continuationId);
        const differentCapabilityDigest = stableSha256({capability: 'different'});
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'session-run'},
            {launchCapabilityDigest: differentCapabilityDigest},
        );
        await assert.rejects(
            service.read({
                checkpointId: checkpoint.checkpointId,
                ownerUserId: 'user-1',
                teamId: null,
                launchExecutableDigest: EXECUTABLE_DIGEST,
                executableDigest: EXECUTABLE_DIGEST,
                subjectDigest: SUBJECT_DIGEST,
                provider: 'openai',
                model: 'gpt-5.6',
            }),
            /does not match the checkpoint identity and executable binding/u,
        );
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'session-run'},
            {launchCapabilityDigest: EXECUTABLE_DIGEST},
        );
        await assert.rejects(
            service.read({
                checkpointId: checkpoint.checkpointId,
                ownerUserId: 'user-1',
                teamId: null,
                launchExecutableDigest: EXECUTABLE_DIGEST,
                executableDigest: EXECUTABLE_DIGEST,
                subjectDigest: stableSha256({subject: 'different'}),
                provider: 'openai',
                model: 'gpt-5.6',
            }),
            /does not match/u,
        );
        await assert.rejects(
            service.create({
                ...EXECUTION_LEASE,
                checkpointId: 'checkpoint-wrong-capability',
                workflowRunId: 'session-run',
                stepId: 'review',
                strategy: 'fresh',
                ownerUserId: 'user-1',
                teamId: null,
                launchExecutableDigest: EXECUTABLE_DIGEST,
                executableDigest: differentCapabilityDigest,
                subjectDigest: SUBJECT_DIGEST,
                provider: 'openai',
                model: 'gpt-5.6',
                continuationId: 'wrong-capability-continuation',
            }),
            /does not match the checkpoint identity and executable binding/u,
        );
        await assert.rejects(
            service.create({
                ...EXECUTION_LEASE,
                checkpointId: 'checkpoint-wrong-model-fork',
                workflowRunId: 'session-run',
                stepId: 'review',
                strategy: 'fork',
                ownerUserId: 'user-1',
                teamId: null,
                launchExecutableDigest: EXECUTABLE_DIGEST,
                executableDigest: EXECUTABLE_DIGEST,
                subjectDigest: SUBJECT_DIGEST,
                provider: 'openai',
                model: 'gpt-5.6-mini',
                parentCheckpointId: checkpoint.checkpointId,
                continuationId: 'wrong-model-fork-continuation',
            }),
            /does not match/u,
        );
        await assert.rejects(
            service.create({
                ...EXECUTION_LEASE,
                checkpointId: 'checkpoint-reused-continuation-fork',
                workflowRunId: 'session-run',
                stepId: 'review',
                strategy: 'fork',
                ownerUserId: 'user-1',
                teamId: null,
                launchExecutableDigest: EXECUTABLE_DIGEST,
                executableDigest: EXECUTABLE_DIGEST,
                subjectDigest: SUBJECT_DIGEST,
                provider: 'openai',
                model: 'gpt-5.6',
                parentCheckpointId: checkpoint.checkpointId,
                continuationId: checkpoint.continuationId,
            }),
            /must reference a distinct continuation from its parent/u,
        );
        const fork = await service.create({
            ...EXECUTION_LEASE,
            checkpointId: 'checkpoint-fork',
            workflowRunId: 'session-run',
            stepId: 'review',
            strategy: 'fork',
            ownerUserId: 'user-1',
            teamId: null,
            launchExecutableDigest: EXECUTABLE_DIGEST,
            executableDigest: EXECUTABLE_DIGEST,
            subjectDigest: SUBJECT_DIGEST,
            provider: 'openai',
            model: 'gpt-5.6',
            parentCheckpointId: checkpoint.checkpointId,
            continuationId: 'fork-continuation',
        });
        assert.equal(fork.parentCheckpointId, checkpoint.checkpointId);
        assert.notEqual(fork.continuationId, checkpoint.continuationId);

        await saveRun(dataSource, {
            id: 'team-session-run',
            status: 'running',
            scope: 'team',
            ownerUserId: null,
            createdByUserId: 'user-1',
            direction: 'team-a',
            launchCapabilityDigest: EXECUTABLE_DIGEST,
        });
        await service.create({
            ...EXECUTION_LEASE,
            checkpointId: 'checkpoint-team',
            workflowRunId: 'team-session-run',
            stepId: 'team',
            strategy: 'fresh',
            ownerUserId: 'user-1',
            teamId: 'team-a',
            launchExecutableDigest: EXECUTABLE_DIGEST,
            executableDigest: EXECUTABLE_DIGEST,
            subjectDigest: stableSha256({subject: 'team'}),
            provider: 'anthropic',
            model: 'claude-opus',
            continuationId: 'team-continuation',
        });
        await assert.rejects(
            service.read({
                checkpointId: 'checkpoint-team',
                ownerUserId: 'user-1',
                teamId: 'team-b',
                launchExecutableDigest: EXECUTABLE_DIGEST,
                executableDigest: EXECUTABLE_DIGEST,
                subjectDigest: stableSha256({subject: 'team'}),
                provider: 'anthropic',
                model: 'claude-opus',
            }),
            /does not match/u,
        );

        const nestedExecutableDigest = stableSha256({executable: 'nested-child'});
        const nestedLaunchExecutableDigest = stableSha256({executable: 'nested-launch'});
        const wrongLaunchExecutableDigest = stableSha256({executable: 'wrong-root'});
        await saveRun(dataSource, {
            id: 'session-child-run',
            status: 'running',
            executionEpoch: 2,
            leaseToken: 'child-lease',
            launchExecutableDigest: nestedLaunchExecutableDigest,
            launchCapabilityDigest: nestedExecutableDigest,
        });
        await new WorkflowRunRelationService(dataSource).create({
            parentWorkflowRunId: 'session-run',
            childWorkflowRunId: 'session-child-run',
            expectedParentExecutionEpoch: EXECUTION_LEASE.executionEpoch,
            expectedParentLeaseToken: EXECUTION_LEASE.leaseToken,
            stepId: 'audit',
        });
        const nestedCheckpoint = await service.create({
            ...EXECUTION_LEASE,
            executionEpoch: 2,
            leaseToken: 'child-lease',
            checkpointId: 'checkpoint-nested-child',
            workflowRunId: 'session-child-run',
            stepId: 'child-review',
            strategy: 'fresh',
            ownerUserId: 'user-1',
            teamId: null,
            launchExecutableDigest: EXECUTABLE_DIGEST,
            executableDigest: nestedExecutableDigest,
            subjectDigest: SUBJECT_DIGEST,
            provider: 'openai',
            model: 'gpt-5.6',
            continuationId: 'nested-continuation',
        });
        assert.equal(nestedCheckpoint.continuationId, 'nested-continuation');
        const nestedRead = await service.read({
            checkpointId: nestedCheckpoint.checkpointId,
            ownerUserId: 'user-1',
            teamId: null,
            launchExecutableDigest: EXECUTABLE_DIGEST,
            executableDigest: nestedExecutableDigest,
            subjectDigest: SUBJECT_DIGEST,
            provider: 'openai',
            model: 'gpt-5.6',
        });
        assert.equal(nestedRead.continuationId, nestedCheckpoint.continuationId);
        await assert.rejects(
            service.read({
                checkpointId: nestedCheckpoint.checkpointId,
                ownerUserId: 'user-1',
                teamId: null,
                launchExecutableDigest: wrongLaunchExecutableDigest,
                executableDigest: nestedExecutableDigest,
                subjectDigest: SUBJECT_DIGEST,
                provider: 'openai',
                model: 'gpt-5.6',
            }),
            /does not match the checkpoint identity and executable binding/u,
        );

        const cleanupIdentity = {
            ...EXECUTION_LEASE,
            workflowRunId: 'session-run',
            ownerUserId: 'user-1',
            teamId: null,
            launchExecutableDigest: EXECUTABLE_DIGEST,
            executableDigest: EXECUTABLE_DIGEST,
            subjectDigest: SUBJECT_DIGEST,
            provider: 'openai',
            model: 'gpt-5.6',
        } as const;
        const cleanupParent = await service.create({
            ...cleanupIdentity,
            checkpointId: 'checkpoint-cleanup-parent',
            stepId: 'cleanup-parent',
            strategy: 'fresh',
            continuationId: 'cleanup-parent-continuation',
            expiresAt: new Date('2099-07-28T09:00:40.000Z'),
        });
        await service.create({
            ...cleanupIdentity,
            checkpointId: 'checkpoint-cleanup-child',
            stepId: 'cleanup-child',
            strategy: 'fork',
            parentCheckpointId: cleanupParent.checkpointId,
            continuationId: 'cleanup-child-continuation',
            expiresAt: new Date('2099-07-28T09:00:50.000Z'),
        });
        await service.create({
            ...cleanupIdentity,
            checkpointId: 'checkpoint-cleanup-revoked',
            stepId: 'cleanup-revoked',
            strategy: 'fresh',
            continuationId: 'cleanup-revoked-continuation',
        });
        await service.revoke({
            checkpointId: 'checkpoint-cleanup-revoked',
            revokedAt: new Date('2099-07-28T09:00:35.000Z'),
        });
        const restartedService = new WorkflowSessionCheckpointService(
            dataSource,
        );
        assert.equal(await restartedService.cleanupUnavailable({
            now: new Date('2099-07-28T09:00:45.000Z'),
            limit: 10,
        }), 1);
        assert.ok(await dataSource.getRepository(WorkflowSessionCheckpointEntity)
            .findOneBy({id: cleanupParent.checkpointId}));
        const firstDependencyCleanup = await restartedService.cleanupUnavailable({
            now: new Date('2099-07-28T09:00:55.000Z'),
            limit: 10,
        });
        const secondDependencyCleanup = await restartedService.cleanupUnavailable({
            now: new Date('2099-07-28T09:00:55.000Z'),
            limit: 10,
        });
        assert.equal(firstDependencyCleanup + secondDependencyCleanup, 2);
        assert.equal(
            await dataSource.getRepository(WorkflowSessionCheckpointEntity).countBy({
                workflowRunId: 'session-run',
                stepId: 'cleanup-parent',
            }),
            0,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('session checkpoint cleanup filters dependent parents before applying the batch limit', async () => {
    const dataSource = await createStateDataSource();
    try {
        await saveRun(dataSource, {
            id: 'session-cleanup-starvation-run',
            status: 'running',
            launchCapabilityDigest: EXECUTABLE_DIGEST,
        });
        const service = new WorkflowSessionCheckpointService(
            dataSource,
        );
        const identity = {
            ...EXECUTION_LEASE,
            workflowRunId: 'session-cleanup-starvation-run',
            ownerUserId: 'user-1',
            teamId: null,
            launchExecutableDigest: EXECUTABLE_DIGEST,
            executableDigest: EXECUTABLE_DIGEST,
            subjectDigest: SUBJECT_DIGEST,
            provider: 'openai',
            model: 'gpt-5.6',
            expiresAt: new Date('2099-07-28T09:00:40.000Z'),
        } as const;
        const pairs = [
            {
                parentCheckpointId: 'checkpoint-starvation-00-parent',
                parentContinuationId: 'continuation-starvation-00-parent',
                childCheckpointId: 'checkpoint-starvation-90-child',
                childContinuationId: 'continuation-starvation-90-child',
            },
            {
                parentCheckpointId: 'checkpoint-starvation-01-parent',
                parentContinuationId: 'continuation-starvation-01-parent',
                childCheckpointId: 'checkpoint-starvation-91-child',
                childContinuationId: 'continuation-starvation-91-child',
            },
            {
                parentCheckpointId: 'checkpoint-starvation-02-parent',
                parentContinuationId: 'continuation-starvation-02-parent',
                childCheckpointId: 'checkpoint-starvation-92-child',
                childContinuationId: 'continuation-starvation-92-child',
            },
        ] as const;

        for (const pair of pairs) {
            await service.create({
                ...identity,
                checkpointId: pair.parentCheckpointId,
                stepId: pair.parentCheckpointId,
                strategy: 'fresh',
                continuationId: pair.parentContinuationId,
            });
        }
        for (const pair of pairs) {
            await service.create({
                ...identity,
                checkpointId: pair.childCheckpointId,
                stepId: pair.childCheckpointId,
                strategy: 'fork',
                parentCheckpointId: pair.parentCheckpointId,
                continuationId: pair.childContinuationId,
            });
        }

        assert.equal(await service.cleanupUnavailable({
            now: new Date('2099-07-28T09:00:50.000Z'),
            limit: 2,
        }), 2);
        assert.equal(await dataSource.getRepository(WorkflowSessionCheckpointEntity).countBy({
            workflowRunId: 'session-cleanup-starvation-run',
            strategy: 'fresh',
        }), 3);
        assert.equal(await dataSource.getRepository(WorkflowSessionCheckpointEntity).countBy({
            workflowRunId: 'session-cleanup-starvation-run',
            strategy: 'fork',
        }), 1);
    } finally {
        await dataSource.destroy();
    }
});

void test('external evaluation submitOrGet is idempotent and fails closed on key or hash mismatch', async () => {
    const dataSource = await createStateDataSource();
    try {
        await saveRun(dataSource, {id: 'evaluation-run', status: 'running'});
        const service = new WorkflowExternalEvaluationService(dataSource);
        const request = {revision: 'abc', checks: ['build', 'test']};
        const requestHash = stableSha256(request);
        const created = await service.submitOrGet({
            ...EXECUTION_LEASE,
            evaluationId: 'evaluation-1',
            workflowRunId: 'evaluation-run',
            submissionKey: 'submission-1',
            requestHash,
            request,
        });
        assert.equal(created.created, true);
        assert.equal((await service.submitOrGet({
            ...EXECUTION_LEASE,
            evaluationId: 'evaluation-1',
            workflowRunId: 'evaluation-run',
            submissionKey: 'submission-1',
            requestHash,
            request,
        })).created, false);
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'evaluation-run'},
            {leaseToken: 'replacement-lease'},
        );
        await assert.rejects(
            service.submitOrGet({
                ...EXECUTION_LEASE,
                evaluationId: 'evaluation-1',
                workflowRunId: 'evaluation-run',
                submissionKey: 'submission-1',
                requestHash,
                request,
            }),
            WorkflowEngineStateFenceError,
        );
        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'evaluation-run'},
            {leaseToken: EXECUTION_LEASE.leaseToken},
        );

        const conflictingRequest = {revision: 'different', checks: ['build']};
        await assert.rejects(
            service.submitOrGet({
                ...EXECUTION_LEASE,
                workflowRunId: 'evaluation-run',
                submissionKey: 'submission-1',
                requestHash: stableSha256(conflictingRequest),
                request: conflictingRequest,
            }),
            /different request hash/u,
        );
        await assert.rejects(
            service.submitOrGet({
                ...EXECUTION_LEASE,
                workflowRunId: 'evaluation-run',
                submissionKey: 'submission-2',
                requestHash,
                request: conflictingRequest,
            }),
            /request hash mismatch/u,
        );
        assert.equal((await service.settle({
            submissionKey: 'submission-1',
            requestHash,
            status: 'submitted',
        })).status, 'submitted');
        const completed = await service.settle({
            submissionKey: 'submission-1',
            requestHash,
            status: 'completed',
            evaluatorExecutionId: 'evaluator-execution-1',
            manifestId: 'manifest-1',
            manifestDigest: stableSha256({manifest: 'manifest-1'}),
            response: {outcome: 'passed'},
            responseSignature: 'signature',
            costNanoUsd: 42,
        });
        assert.equal(completed.status, 'completed');
        assert.deepEqual(completed.response, {outcome: 'passed'});
        assert.equal(completed.attempts, 2);
    } finally {
        await dataSource.destroy();
    }
});

async function createStateDataSource(): Promise<DataSource> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [UserEntity, TeamEntity,
            ApprovalDeliveryOutboxEntity,
            WorkflowExternalEvaluationEntity,
            WorkflowQuestionAnswerEntity,
            WorkflowQuestionSetEntity,
            ResumeEventEntity,
            WorkflowResultOutboxEntity,
            WorkflowRunEntity,
            WorkflowRunRelationEntity,
            WorkflowSessionCheckpointEntity,
            WorkflowThreadBindingEntity,
            WorkflowThreadInboxEntity,
            WaitRequestEntity,
        ],
    });
    await dataSource.initialize();
    await dataSource.getRepository(TeamEntity).insert({teamId: 'team-a', name: 'Team A'});
    await dataSource.getRepository(UserEntity).insert(['user-1', 'user-2', 'intruder'].map((userId) => ({userId, teamId: 'team-a'})));
    return dataSource;
}

type SaveRunOptions = {
    id: string;
    status: WorkflowRunStatus;
    scope?: WorkflowRunScope;
    ownerUserId?: string | null;
    createdByUserId?: string;
    direction?: string | null;
    catalogSnapshotId?: string | null;
    completionSequence?: number;
    resultEnvelopeJson?: string | null;
    executionEpoch?: number;
    leaseToken?: string;
    runtimePolicyJson?: string;
    launchExecutableDigest?: string;
    launchCapabilityDigest?: string;
};

async function saveRun(
    dataSource: DataSource,
    options: SaveRunOptions,
): Promise<WorkflowRunEntity> {
    const now = new Date('2099-07-28T09:00:00.000Z');
    const scope = options.scope ?? 'personal';
    const terminal = ['completed', 'failed', 'cancelled', 'recovery_required']
        .includes(options.status);
    const completed = options.status === 'completed';
    const terminalError = options.status === 'failed'
        ? 'Test failure.'
        : options.status === 'cancelled'
            ? 'Cancellation requested.'
            : options.status === 'recovery_required'
                ? 'Recovery required.'
                : null;
    const resultEnvelopeJson = options.resultEnvelopeJson ?? stableJson({
        runId: options.id,
        status: options.status,
        output: completed ? {ok: true} : null,
        error: terminalError === null
            ? null
            : {
                code: options.status === 'cancelled'
                    ? 'workflow.cancelled'
                    : options.status === 'recovery_required'
                        ? 'workflow.recovery_required'
                        : 'workflow.failed',
                category: options.status === 'cancelled'
                    ? 'cancelled'
                    : options.status === 'recovery_required'
                        ? 'recovery'
                        : 'execution',
                message: terminalError,
                stepId: null,
                actionId: null,
            },
        recovery: options.status === 'recovery_required'
            ? {
                reason: 'Recovery required.',
                actionId: null,
                reconciliationRequired: true,
                authoritativeLookup: null,
            }
            : null,
        runtimeMetadata: {
            catalogSnapshotHash: stableSha256({catalogSnapshotId: 'snapshot-1'}),
            workflowGraphHash: EXECUTABLE_DIGEST,
            executionEpoch: options.executionEpoch ?? 1,
            createdAt: now.toISOString(),
            startedAt: options.status === 'queued' ? null : now.toISOString(),
            finishedAt: terminal ? now.toISOString() : null,
            durationMs: terminal ? 0 : null,
        },
    });
    const entity = dataSource.getRepository(WorkflowRunEntity).create({
        id: options.id,
        workflowName: 'test-workflow',
        scope,
        ownerUserId: options.ownerUserId === undefined ? 'user-1' : options.ownerUserId,
        direction: options.direction ?? null,
        createdByUserId: options.createdByUserId === undefined ? 'user-1' : options.createdByUserId,
        workflowConfigId: 'workflow-config-1',
        idempotencyScope: null,
        idempotencyKey: null,
        idempotencyRequestHash: null,
        catalogSnapshotId: options.catalogSnapshotId ?? 'snapshot-1',
        workflowSource: 'catalog',
        launchChannel: 'slack',
        launchChannelId: 'C1',
        launchThreadId: 'T1',
        launchExternalUserId: 'U1',
        launchTenantId: null,
        launchIsDirectMessage: true,
        leaseOwnerId: 'test-owner',
        executionEpoch: options.executionEpoch ?? 1,
        leaseToken: options.leaseToken ?? 'test-lease',
        executionPhase: 'source',
        resumeRequestedAt: null,
        completionMode: null,
        executableSnapshotJson: 'encrypted-executable-snapshot',
        launchExecutableDigest: options.launchExecutableDigest ?? EXECUTABLE_DIGEST,
        launchInputDigest: stableSha256({inputs: {}}),
        launchCapabilityDigest: options.launchCapabilityDigest
            ?? stableSha256({capabilities: []}),
        launchPolicyDigest: stableSha256({policy: {}}),
        heartbeatAt: now,
        lockExpiresAt: new Date(now.getTime() + 60_000),
        status: options.status,
        workflowConfigJson: '{}',
        inputsJson: '{}',
        callerContextJson: '{}',
        connectionBindingsJson: 'encrypted-connection-bindings',
        runtimePolicyJson: options.runtimePolicyJson ?? stableJson({
            limits: {
                parallelSteps: 64,
                selectedItems: 1_000,
            },
        }),
        outputsJson: completed ? stableJson({ok: true}) : null,
        pendingPromptJson: null,
        error: terminalError,
        cancellationRequestedAt: null,
        resultEnvelopeJson,
        completionSequence: options.completionSequence ?? (terminal ? 1 : 0),
        recoveryJson: options.status === 'recovery_required'
            ? stableJson({reason: 'test'})
            : null,
        startedAt: options.status === 'queued' ? null : now,
        finishedAt: terminal ? now : null,
    });
    return dataSource.getRepository(WorkflowRunEntity).save(entity);
}
