import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {parseWorkflowQuestionDelivery} from '../../../src/features/channels/core/workflow-question-delivery';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {
    WorkflowQuestionAnswerEntity,
    WorkflowQuestionSetEntity,
    WorkflowRunRelationEntity,
    WorkflowSessionCheckpointEntity,
    WorkflowThreadBindingEntity,
    WorkflowThreadInboxEntity,
} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {ApprovalDeliveryOutboxEntity} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {ResumeEventEntity} from '../../../src/features/workflows/entities/resume-event.entity';
import {WaitRequestEntity} from '../../../src/features/workflows/entities/wait-request.entity';
import {
    WorkflowRunEntity,
    type WorkflowRunStatus,
} from '../../../src/features/workflows/entities/workflow-run.entity';
import {stableJson, stableSha256} from '../../../src/features/workflows/engine/common';
import {
    WorkflowEngineStateMaintenanceService,
} from '../../../src/features/workflows/engine/state/workflow-engine-state-maintenance.service';
import {WorkflowQuestionSetService} from '../../../src/features/workflows/engine/state/workflow-question-set.service';
import {WorkflowSessionCheckpointService} from '../../../src/features/workflows/engine/state/workflow-session-checkpoint.service';

const LEASE = {executionEpoch: 1, leaseToken: 'lease', now: new Date('2099-07-28T09:00:30.000Z')} as const;
const THREAD = {channel: 'slack' as const, channelId: 'C1', threadId: '1700000000.000100'};

async function createDataSource(): Promise<DataSource> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [
            UserEntity,
            TeamEntity,
            ApprovalDeliveryOutboxEntity,
            WorkflowQuestionAnswerEntity,
            WorkflowQuestionSetEntity,
            WorkflowRunRelationEntity,
            WorkflowSessionCheckpointEntity,
            WorkflowThreadBindingEntity,
            WorkflowThreadInboxEntity,
            ResumeEventEntity,
            WorkflowRunEntity,
            WaitRequestEntity,
        ],
    });
    await dataSource.initialize();
    await dataSource.getRepository(TeamEntity).insert({teamId: 'team-a', name: 'Team A'});
    await dataSource.getRepository(UserEntity).insert(
        ['user-1', 'user-2'].map((userId) => ({userId, teamId: 'team-a'})),
    );
    return dataSource;
}

async function saveRun(
    dataSource: DataSource,
    id: string,
    status: WorkflowRunStatus = 'running',
    threadId = THREAD.threadId,
): Promise<void> {
    const now = new Date('2099-07-28T09:00:00.000Z');
    const terminal = ['completed', 'failed', 'cancelled', 'recovery_required'].includes(status);
    await dataSource.getRepository(WorkflowRunEntity).save(dataSource.getRepository(WorkflowRunEntity).create({
        id,
        workflowName: 'dialog-test',
        scope: 'personal',
        ownerUserId: 'user-1',
        direction: null,
        createdByUserId: 'user-1',
        workflowConfigId: 'config',
        idempotencyScope: null,
        idempotencyKey: null,
        idempotencyRequestHash: null,
        catalogSnapshotId: 'snapshot',
        workflowSource: 'catalog',
        launchChannel: 'slack',
        launchChannelId: THREAD.channelId,
        launchThreadId: threadId,
        launchExternalUserId: 'U1',
        launchTenantId: null,
        launchIsDirectMessage: false,
        leaseOwnerId: 'owner',
        executionEpoch: 1,
        leaseToken: 'lease',
        executionPhase: 'source',
        resumeRequestedAt: null,
        completionMode: null,
        executableSnapshotJson: 'snapshot',
        launchExecutableDigest: stableSha256({executable: id}),
        launchInputDigest: stableSha256({inputs: {}}),
        launchCapabilityDigest: stableSha256({capabilities: []}),
        launchPolicyDigest: stableSha256({policy: {}}),
        heartbeatAt: now,
        lockExpiresAt: new Date(now.getTime() + 60_000),
        status,
        workflowConfigJson: '{}',
        inputsJson: '{}',
        callerContextJson: '{}',
        connectionBindingsJson: 'bindings',
        runtimePolicyJson: stableJson({limits: {parallelSteps: 64, selectedItems: 1_000}}),
        outputsJson: status === 'completed' ? stableJson({ok: true}) : null,
        pendingPromptJson: null,
        error: terminal && status !== 'completed' ? 'failed' : null,
        cancellationRequestedAt: null,
        resultEnvelopeJson: stableJson({runId: id, status}),
        completionSequence: terminal ? 1 : 0,
        recoveryJson: null,
        startedAt: now,
        finishedAt: terminal ? now : null,
    }));
}

async function relate(dataSource: DataSource, parent: string, child: string, stepId: string, item: string) {
    await dataSource.getRepository(WorkflowRunRelationEntity).insert({
        id: `relation-${child}`,
        parentWorkflowRunId: parent,
        childWorkflowRunId: child,
        stepId,
        itemKey: item,
        parentExecutionEpoch: 1,
        childExecutionEpoch: 1,
        status: 'active',
        cancellationRequestedAt: null,
        cancellationRequestDigest: null,
        terminalStatus: null,
        terminalCompletionSequence: null,
        terminalResultDigest: null,
        terminalAt: null,
    });
}

function waiter(waitRequestId: string, threadId = THREAD.threadId) {
    return {
        waitRequestId,
        responderUserId: 'user-1',
        destination: {
            channel: 'slack' as const,
            context: {
                channel: 'slack' as const,
                channelId: THREAD.channelId,
                threadId,
                externalUserId: 'U1',
                userId: 'user-1',
                tenantId: null,
                isDirectMessage: false,
            },
        },
    };
}

function openReply(
    service: WorkflowQuestionSetService,
    workflowRunId: string,
    waitRequestId: string,
    prompt: string,
    threadId = THREAD.threadId,
) {
    return service.open({
        ...LEASE,
        workflowRunId,
        stepId: 'interview/reply',
        questions: [{id: 'reply', prompt}],
        waiters: [waiter(waitRequestId, threadId)],
        policy: {kind: 'first'},
        mode: 'reply',
        expiresAt: new Date('2099-07-28T12:00:00.000Z'),
        now: LEASE.now,
    });
}

function reply(externalMessageId: string, text: string, actorUserId = 'user-1') {
    return {thread: THREAD, externalMessageId, actorUserId, text, now: new Date('2099-07-28T09:05:00.000Z')};
}

void test('a thread reply answers the open reply-mode question once, and redelivery is a duplicate', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'root');
        await saveRun(dataSource, 'turn-1');
        await relate(dataSource, 'root', 'turn-1', 'interview', '1');
        const service = new WorkflowQuestionSetService(dataSource);
        const opened = await openReply(service, 'turn-1', 'wait-1', 'Which service?');
        assert.equal(opened.mode, 'reply');
        assert.equal(opened.status, 'open');
        assert.ok(opened.threadBindingId);

        const binding = await dataSource.getRepository(WorkflowThreadBindingEntity)
            .findOneByOrFail({id: opened.threadBindingId});
        assert.equal(binding.rootWorkflowRunId, 'root');
        assert.equal(binding.ownerWorkflowRunId, 'root');
        assert.equal(binding.ownerStepId, 'interview');

        const [outbox] = await dataSource.getRepository(ApprovalDeliveryOutboxEntity).find();
        assert.ok(outbox);
        const delivery = parseWorkflowQuestionDelivery(
            JSON.parse(outbox.destinationJson),
            JSON.parse(outbox.payloadJson),
            'slack',
        );
        assert.equal(delivery?.payload.mode, 'reply');
        assert.equal(delivery?.payload.message, 'Which service?');

        assert.deepEqual(await service.submitThreadReply(reply('m1', 'billing', 'user-2')), {
            status: 'not_responder',
        });
        assert.deepEqual(await service.submitThreadReply(reply('m1', '  billing  ')), {
            status: 'answered',
            workflowRunId: 'turn-1',
            questionSetId: opened.id,
        });
        assert.deepEqual(await service.submitThreadReply(reply('m1', 'billing')), {status: 'duplicate'});

        const answered = await service.get({questionSetId: opened.id, ownerUserId: 'user-1', teamId: null});
        assert.equal(answered.status, 'answered');
        assert.deepEqual(answered.finalAnswerSet?.answers.map(({response}) => response), [{reply: 'billing'}]);
        const wait = await dataSource.getRepository(WaitRequestEntity).findOneByOrFail({id: 'wait-1'});
        assert.equal(wait.status, 'resumed');
    } finally {
        await dataSource.destroy();
    }
});

void test('replies sent between turns are drained by the next question even after a restart', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'root');
        await saveRun(dataSource, 'turn-1');
        await relate(dataSource, 'root', 'turn-1', 'interview', '1');
        const first = new WorkflowQuestionSetService(dataSource);
        const opened = await openReply(first, 'turn-1', 'wait-1', 'Which service?');
        await first.submitThreadReply(reply('m1', 'billing'));

        assert.deepEqual(await first.submitThreadReply(reply('m2', 'also the invoices job')), {
            status: 'queued',
            workflowRunId: 'root',
        });
        assert.deepEqual(await first.submitThreadReply(reply('m3', 'and exports')), {
            status: 'queued',
            workflowRunId: 'root',
        });

        await saveRun(dataSource, 'turn-2');
        await relate(dataSource, 'root', 'turn-2', 'interview', '2');
        const restarted = new WorkflowQuestionSetService(dataSource);
        const next = await openReply(restarted, 'turn-2', 'wait-2', 'Anything else?');
        assert.equal(next.threadBindingId, opened.threadBindingId);
        assert.equal(next.status, 'answered');
        assert.deepEqual(next.finalAnswerSet?.answers.map(({response}) => response), [
            {reply: 'also the invoices job\n\nand exports'},
        ]);
        const inbox = await dataSource.getRepository(WorkflowThreadInboxEntity).find({order: {sequence: 'ASC'}});
        assert.deepEqual(inbox.map(({status, questionSetId}) => [status, questionSetId]), [
            ['consumed', opened.id],
            ['consumed', next.id],
            ['consumed', next.id],
        ]);
    } finally {
        await dataSource.destroy();
    }
});

void test('an expired reply question keeps later replies queued; closing the loop discards them', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'root');
        await saveRun(dataSource, 'turn-1');
        await relate(dataSource, 'root', 'turn-1', 'interview', '1');
        const service = new WorkflowQuestionSetService(dataSource);
        const opened = await openReply(service, 'turn-1', 'wait-1', 'Which service?');
        const late = {...reply('late', 'too late'), now: new Date('2099-07-28T13:00:00.000Z')};
        assert.deepEqual(await service.submitThreadReply(late), {status: 'queued', workflowRunId: 'root'});
        const expired = await service.get({questionSetId: opened.id, ownerUserId: 'user-1', teamId: null});
        assert.equal(expired.status, 'expired');

        assert.equal(await service.closeThreadBindingsForOwner({
            ownerWorkflowRunId: 'root',
            ownerStepId: 'interview',
        }), 1);
        const [entry] = await dataSource.getRepository(WorkflowThreadInboxEntity).find();
        assert.equal(entry?.status, 'discarded');
        assert.deepEqual(await service.submitThreadReply(reply('after', 'hello')), {status: 'not_bound'});
        assert.equal(await service.hasActiveThreadBinding(THREAD), false);
    } finally {
        await dataSource.destroy();
    }
});

void test('a thread bound to another dialog falls back to a form question', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'first-root');
        await saveRun(dataSource, 'second-root');
        const service = new WorkflowQuestionSetService(dataSource);
        const first = await openReply(service, 'first-root', 'wait-a', 'First?');
        assert.equal(first.mode, 'reply');
        const second = await openReply(service, 'second-root', 'wait-b', 'Second?');
        assert.equal(second.mode, 'form');
        assert.equal(second.threadBindingId, null);
    } finally {
        await dataSource.destroy();
    }
});

void test('a self-owned reply question releases its thread when answered, and terminal runs release theirs', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'solo');
        const service = new WorkflowQuestionSetService(dataSource);
        await openReply(service, 'solo', 'wait-solo', 'Ready?');
        assert.equal((await service.submitThreadReply(reply('s1', 'yes'))).status, 'answered');
        assert.equal(await service.hasActiveThreadBinding(THREAD), false);

        await saveRun(dataSource, 'finished-root', 'failed', '1700000000.000200');
        await saveRun(dataSource, 'finished-turn', 'running', '1700000000.000200');
        await relate(dataSource, 'finished-root', 'finished-turn', 'interview', '1');
        await openReply(service, 'finished-turn', 'wait-f', 'Still there?', '1700000000.000200');
        const maintenance = new WorkflowEngineStateMaintenanceService(
            new WorkflowSessionCheckpointService(dataSource),
            service,
        );
        const result = await maintenance.tick(new Date('2099-07-28T09:10:00.000Z'));
        assert.equal(result.closedThreadBindings, 1);
    } finally {
        await dataSource.destroy();
    }
});

void test('reply mode requires exactly one question and the first policy', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'invalid');
        const service = new WorkflowQuestionSetService(dataSource);
        await assert.rejects(service.open({
            ...LEASE,
            workflowRunId: 'invalid',
            stepId: 'ask',
            questions: [{id: 'a', prompt: 'A?'}, {id: 'b', prompt: 'B?'}],
            waiters: [waiter('wait-x')],
            policy: {kind: 'first'},
            mode: 'reply',
        }), /exactly one question/u);
    } finally {
        await dataSource.destroy();
    }
});
