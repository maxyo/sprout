import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import type {UserEntity} from '../../../src/features/identity/users/user.entity';
import {WorkflowRunRelationEntity} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {
  WorkflowRunEntity,
  type WorkflowRunScope,
  type WorkflowRunStatus,
} from '../../../src/features/workflows/entities/workflow-run.entity';
import {stableJson, stableSha256} from '../../../src/features/workflows/engine/common';
import {
  WorkflowRunInspectionError,
  WorkflowRunService,
} from '../../../src/features/workflows/runtime/workflow-run.service';

void test('WorkflowRunService exposes strict v3 envelopes under personal and team access', async () => {
  const dataSource = await setup();
  try {
    await saveRun(dataSource, {
      id: 'personal-completed',
      scope: 'personal',
      ownerUserId: 'U-owner',
      direction: null,
      createdByUserId: 'U-owner',
      status: 'completed',
      output: {result: 'personal'},
    });
    await saveRun(dataSource, {
      id: 'team-completed',
      scope: 'team',
      ownerUserId: null,
      direction: 'core',
      createdByUserId: 'U-creator',
      status: 'completed',
      output: {result: 'team'},
    });
    const service = new WorkflowRunService(
      dataSource.getRepository(WorkflowRunEntity),
    );

    assert.deepEqual(
      (await service.getAccessibleRun(user('U-owner'), 'personal-completed'))?.output,
      {result: 'personal'},
    );
    assert.equal(
      await service.getAccessibleRun(user('U-other'), 'personal-completed'),
      null,
    );
    assert.deepEqual(
      (await service.getAccessibleRun(user('U-creator', 'core'), 'team-completed'))?.output,
      {result: 'team'},
    );
    assert.deepEqual(
      (await service.getAccessibleRun(user('U-teammate', 'core'), 'team-completed'))?.output,
      {result: 'team'},
    );
    assert.equal(
      await service.getAccessibleRun(user('U-outsider', 'CORE'), 'team-completed'),
      null,
    );
    assert.equal(
      await service.getAccessibleRun(user('U-owner', '', 'user', false), 'personal-completed'),
      null,
    );
    assert.deepEqual(
      (await service.getAccessibleRun(user('U-admin', '', 'admin'), 'team-completed'))?.output,
      {result: 'team'},
    );

  } finally {
    await dataSource.destroy();
  }
});

void test('WorkflowRunService fails closed when the persisted envelope disagrees with the run row', async () => {
  const dataSource = await setup();
  try {
    await saveRun(dataSource, {
      id: 'mismatched-envelope',
      scope: 'personal',
      ownerUserId: 'U-owner',
      direction: null,
      createdByUserId: 'U-owner',
      status: 'completed',
      output: {ok: true},
    });
    await dataSource.getRepository(WorkflowRunEntity).update(
      {id: 'mismatched-envelope'},
      {
        resultEnvelopeJson: stableJson(resultEnvelope({
          id: 'mismatched-envelope',
          status: 'failed',
          error: 'wrong state',
          createdAt: new Date('2026-07-28T09:00:00.000Z'),
        })),
      },
    );
    const service = new WorkflowRunService(
      dataSource.getRepository(WorkflowRunEntity),
    );

    await assert.rejects(
      service.getAccessibleRun(user('U-owner'), 'mismatched-envelope'),
      WorkflowRunInspectionError,
    );
  } finally {
    await dataSource.destroy();
  }
});

void test('WorkflowRunEntity preserves a prior completion through recovered active states', async () => {
  const dataSource = await setup();
  try {
    const id = 'recovered-lifecycle';
    const createdAt = new Date('2026-07-28T09:00:00.000Z');
    const startedAt = new Date('2026-07-28T09:01:00.000Z');
    const digest = stableSha256({id});
    await saveRun(dataSource, {
      id,
      scope: 'personal',
      ownerUserId: 'U-owner',
      direction: null,
      createdByUserId: 'U-owner',
      status: 'failed',
      error: 'ambiguous result',
      createdAt,
    });
    const repository = dataSource.getRepository(WorkflowRunEntity);
    await repository.update(
      {id},
      {
        status: 'queued',
        completionMode: 'recovered_resumed',
        outputsJson: null,
        pendingPromptJson: null,
        error: null,
        recoveryJson: null,
        resumeRequestedAt: null,
        resultEnvelopeJson: stableJson(nonTerminalEnvelope({
          id,
          status: 'queued',
          executionEpoch: 1,
          createdAt,
          startedAt: null,
          digest,
        })),
        startedAt: null,
        finishedAt: null,
      },
    );
    await assert.rejects(
      repository.update({id}, {status: 'running'}),
      /CHK_workflow_runs_lifecycle/u,
    );
    await repository.update(
      {id},
      {
        status: 'running',
        executionEpoch: 2,
        leaseToken: 'lease:recovered-lifecycle:2',
        startedAt,
        resultEnvelopeJson: stableJson(nonTerminalEnvelope({
          id,
          status: 'running',
          executionEpoch: 2,
          createdAt,
          startedAt,
          digest,
        })),
      },
    );
    await repository.update(
      {id},
      {
        status: 'waiting',
        pendingPromptJson: stableJson({questionSetId: 'question-1'}),
        resultEnvelopeJson: stableJson(nonTerminalEnvelope({
          id,
          status: 'waiting',
          executionEpoch: 2,
          createdAt,
          startedAt,
          digest,
        })),
      },
    );
    await repository.update({id}, {resumeRequestedAt: new Date()});
    await repository.update(
      {id},
      {
        status: 'running',
        pendingPromptJson: null,
        resumeRequestedAt: null,
        resultEnvelopeJson: stableJson(nonTerminalEnvelope({
          id,
          status: 'running',
          executionEpoch: 2,
          createdAt,
          startedAt,
          digest,
        })),
      },
    );
    const cancellationRequestedAt = new Date('2026-07-28T09:02:00.000Z');
    await repository.update(
      {id},
      {
        status: 'cancelling',
        cancellationRequestedAt,
        resultEnvelopeJson: stableJson(nonTerminalEnvelope({
          id,
          status: 'cancelling',
          executionEpoch: 2,
          createdAt,
          startedAt,
          digest,
        })),
      },
    );
    const finishedAt = new Date('2026-07-28T09:03:00.000Z');
    await repository.update(
      {id},
      {
        status: 'cancelled',
        error: 'Cancellation requested.',
        completionSequence: 2,
        resultEnvelopeJson: stableJson({
          runId: id,
          status: 'cancelled',
          output: null,
          error: {
            code: 'workflow.cancelled',
            category: 'cancelled',
            message: 'Cancellation requested.',
            stepId: null,
            actionId: null,
          },
          recovery: null,
          runtimeMetadata: {
            catalogSnapshotHash: digest,
            workflowGraphHash: digest,
            executionEpoch: 2,
            createdAt: createdAt.toISOString(),
            startedAt: startedAt.toISOString(),
            finishedAt: finishedAt.toISOString(),
            durationMs: finishedAt.getTime() - startedAt.getTime(),
          },
        }),
        finishedAt,
      },
    );

    const terminal = await repository.findOneByOrFail({id});
    assert.equal(terminal.status, 'cancelled');
    assert.equal(terminal.completionMode, 'recovered_resumed');
    assert.equal(terminal.completionSequence, 2);
  } finally {
    await dataSource.destroy();
  }
});

type SaveRunInput = {
  id: string;
  workflowName?: string;
  scope: WorkflowRunScope;
  ownerUserId: string | null;
  direction: string | null;
  createdByUserId: string;
  status: Extract<WorkflowRunStatus, 'completed' | 'failed'>;
  output?: unknown;
  error?: string;
  createdAt?: Date;
};

async function setup(): Promise<DataSource> {
  const dataSource = new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    synchronize: true,
    entities: [WorkflowRunEntity, WorkflowRunRelationEntity],
  });
  await dataSource.initialize();
  return dataSource;
}

async function saveRun(dataSource: DataSource, input: SaveRunInput): Promise<void> {
  const createdAt = input.createdAt ?? new Date('2026-07-28T09:00:00.000Z');
  const startedAt = new Date(createdAt.getTime() + 1_000);
  const finishedAt = new Date(createdAt.getTime() + 2_000);
  const digest = stableSha256({id: input.id});
  const output = input.status === 'completed' ? input.output ?? {ok: true} : null;
  const error = input.status === 'failed' ? input.error ?? 'failed' : null;
  await dataSource.getRepository(WorkflowRunEntity).insert({
    id: input.id,
    workflowName: input.workflowName ?? 'access-check',
    scope: input.scope,
    ownerUserId: input.ownerUserId,
    direction: input.direction,
    createdByUserId: input.createdByUserId,
    workflowConfigId: `config:${input.id}`,
    idempotencyScope: null,
    idempotencyKey: null,
    idempotencyRequestHash: null,
    catalogSnapshotId: `snapshot:${input.id}`,
    workflowSource: 'catalog',
    launchChannel: null,
    launchChannelId: null,
    launchThreadId: null,
    launchExternalUserId: null,
    launchTenantId: null,
    launchIsDirectMessage: false,
    leaseOwnerId: 'terminal',
    executionEpoch: 1,
    leaseToken: `lease:${input.id}`,
    executionPhase: 'source',
    resumeRequestedAt: null,
    completionMode: 'original',
    executableSnapshotJson: `encrypted:${input.id}`,
    launchExecutableDigest: digest,
    launchInputDigest: digest,
    launchCapabilityDigest: digest,
    launchPolicyDigest: digest,
    heartbeatAt: finishedAt,
    lockExpiresAt: finishedAt,
    status: input.status,
    workflowConfigJson: stableJson({name: input.workflowName ?? 'access-check'}),
    inputsJson: stableJson({}),
    callerContextJson: stableJson({}),
    connectionBindingsJson: `bindings:${input.id}`,
    runtimePolicyJson: stableJson({}),
    outputsJson: output === null ? null : stableJson(output),
    pendingPromptJson: null,
    error,
    cancellationRequestedAt: null,
    resultEnvelopeJson: stableJson(resultEnvelope({
      id: input.id,
      status: input.status,
      output,
      error,
      createdAt,
      startedAt,
      finishedAt,
      digest,
    })),
    completionSequence: 1,
    recoveryJson: null,
    startedAt,
    finishedAt,
    createdAt,
    updatedAt: finishedAt,
  });
}

function resultEnvelope(input: {
  id: string;
  status: Extract<WorkflowRunStatus, 'completed' | 'failed'>;
  output?: unknown;
  error?: string | null;
  createdAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
  digest?: string;
}): Record<string, unknown> {
  const digest = input.digest ?? stableSha256({id: input.id});
  const startedAt = input.startedAt ?? new Date(input.createdAt.getTime() + 1_000);
  const finishedAt = input.finishedAt ?? new Date(input.createdAt.getTime() + 2_000);
  return {
    runId: input.id,
    status: input.status,
    output: input.status === 'completed' ? input.output ?? {ok: true} : null,
    error: input.status === 'failed'
      ? {
          code: 'workflow.failed',
          category: 'execution',
          message: input.error ?? 'failed',
          stepId: null,
          actionId: null,
        }
      : null,
    recovery: null,
    runtimeMetadata: {
      catalogSnapshotHash: digest,
      workflowGraphHash: digest,
      executionEpoch: 1,
      createdAt: input.createdAt.toISOString(),
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    },
  };
}

function nonTerminalEnvelope(input: {
  id: string;
  status: Extract<WorkflowRunStatus, 'queued' | 'running' | 'waiting' | 'cancelling'>;
  executionEpoch: number;
  createdAt: Date;
  startedAt: Date | null;
  digest: string;
}): Record<string, unknown> {
  return {
    runId: input.id,
    status: input.status,
    output: null,
    error: null,
    recovery: null,
    runtimeMetadata: {
      catalogSnapshotHash: input.digest,
      workflowGraphHash: input.digest,
      executionEpoch: input.executionEpoch,
      createdAt: input.createdAt.toISOString(),
      startedAt: input.startedAt?.toISOString() ?? null,
      finishedAt: null,
      durationMs: null,
    },
  };
}

function user(
  slackUserId: string,
  teamId: string = '',
  role: 'user' | 'admin' = 'user',
  active: boolean = true,
): UserEntity {
  return {userId: slackUserId, teamId, role, active} as UserEntity;
}
