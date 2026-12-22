import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import type {UserEntity} from '../../../src/features/identity/users/user.entity';
import {WorkflowRunRelationEntity} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {
    WorkflowRunEntity,
    type WorkflowRunStatus,
} from '../../../src/features/workflows/entities/workflow-run.entity';
import {stableJson, stableSha256} from '../../../src/features/workflows/engine/common';
import {
    WorkflowRunRelationService,
} from '../../../src/features/workflows/engine/state/workflow-run-relation.service';
import {WorkflowRunService} from '../../../src/features/workflows/runtime/workflow-run.service';

void test('public cancellation atomically cascades and fences running and queued descendants', async () => {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [WorkflowRunEntity, WorkflowRunRelationEntity],
    });
    await dataSource.initialize();
    try {
        await saveRun(dataSource, 'cancel-parent', 'running');
        await saveRun(dataSource, 'cancel-running-child', 'running');
        await saveRun(dataSource, 'cancel-queued-child', 'queued');
        const relations = new WorkflowRunRelationService(dataSource);
        const repository = dataSource.getRepository(WorkflowRunEntity);
        const parent = await repository.findOneByOrFail({id: 'cancel-parent'});
        for (const [childWorkflowRunId, itemKey] of [
            ['cancel-running-child', 'running'],
            ['cancel-queued-child', 'queued'],
        ] as const) {
            await relations.create({
                parentWorkflowRunId: parent.id,
                childWorkflowRunId,
                expectedParentExecutionEpoch: parent.executionEpoch,
                expectedParentLeaseToken: parent.leaseToken,
                stepId: 'children',
                itemKey,
            });
        }
        const runningChildBefore = await repository.findOneByOrFail({
            id: 'cancel-running-child',
        });
        const queuedChildBefore = await repository.findOneByOrFail({
            id: 'cancel-queued-child',
        });
        const service = new WorkflowRunService(
            repository,
            relations,
        );

        const cancelled = await service.cancelAccessibleRun(
            {userId: 'U-owner', teamId: '', role: 'user', active: true} as UserEntity,
            parent.id,
        );

        assert.equal(cancelled.ok, true);
        for (const runId of [parent.id, runningChildBefore.id, queuedChildBefore.id]) {
            const run = await repository.findOneByOrFail({id: runId});
            assert.equal(run.status, 'cancelling');
            assert.equal(run.error, null);
            assert.equal(run.pendingPromptJson, null);
            assert.ok(run.cancellationRequestedAt);
            assert.equal(run.lockExpiresAt.getTime(), run.cancellationRequestedAt.getTime());
            assert.equal(JSON.parse(run.resultEnvelopeJson).status, 'cancelling');
        }
        assert.notEqual(
            (await repository.findOneByOrFail({id: runningChildBefore.id})).leaseToken,
            runningChildBefore.leaseToken,
        );
        assert.notEqual(
            (await repository.findOneByOrFail({id: queuedChildBefore.id})).leaseToken,
            queuedChildBefore.leaseToken,
        );
        assert.deepEqual(
            (await dataSource.getRepository(WorkflowRunRelationEntity).find({
                order: {itemKey: 'ASC'},
            })).map((relation) => relation.status),
            ['cancelling', 'cancelling'],
        );
    } finally {
        await dataSource.destroy();
    }
});

async function saveRun(
    dataSource: DataSource,
    id: string,
    status: Extract<WorkflowRunStatus, 'queued' | 'running'>,
): Promise<void> {
    const now = new Date('2099-07-28T09:00:00.000Z');
    const digest = stableSha256({id});
    await dataSource.getRepository(WorkflowRunEntity).insert({
        id,
        workflowName: 'cancellation-test',
        scope: 'personal',
        ownerUserId: 'U-owner',
        direction: null,
        createdByUserId: 'U-owner',
        workflowConfigId: 'workflow-config',
        idempotencyScope: null,
        idempotencyKey: null,
        idempotencyRequestHash: null,
        catalogSnapshotId: 'snapshot-cancellation',
        workflowSource: 'catalog',
        launchChannel: null,
        launchChannelId: null,
        launchThreadId: null,
        launchExternalUserId: null,
        launchTenantId: null,
        launchIsDirectMessage: false,
        leaseOwnerId: 'worker',
        executionEpoch: status === 'queued' ? 0 : 1,
        leaseToken: `${id}-lease`,
        executionPhase: 'source',
        resumeRequestedAt: null,
        completionMode: null,
        executableSnapshotJson: `encrypted:${id}`,
        launchExecutableDigest: digest,
        launchInputDigest: digest,
        launchCapabilityDigest: digest,
        launchPolicyDigest: digest,
        heartbeatAt: now,
        lockExpiresAt: new Date(now.getTime() + 60_000),
        status,
        workflowConfigJson: stableJson({name: 'cancellation-test'}),
        inputsJson: stableJson({}),
        callerContextJson: stableJson({}),
        connectionBindingsJson: `encrypted-bindings:${id}`,
        runtimePolicyJson: stableJson({
            limits: {parallelSteps: 64, selectedItems: 1_000},
        }),
        outputsJson: null,
        pendingPromptJson: stableJson({kind: 'test'}),
        error: null,
        cancellationRequestedAt: null,
        resultEnvelopeJson: stableJson({
            runId: id,
            status,
            output: null,
            error: null,
            recovery: null,
            runtimeMetadata: {
                catalogSnapshotHash: digest,
                workflowGraphHash: digest,
                executionEpoch: status === 'queued' ? 0 : 1,
                createdAt: now.toISOString(),
                startedAt: status === 'queued' ? null : now.toISOString(),
                finishedAt: null,
                durationMs: null,
            },
        }),
        completionSequence: 0,
        recoveryJson: null,
        startedAt: status === 'queued' ? null : now,
        finishedAt: null,
    });
}
