import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {DataSource} from 'typeorm';
import type {DockerStorageBackendService} from '../../../src/features/storages/docker-storage-backend.service';
import {StorageCheckoutMetadataSchema} from '../../../src/features/storages/contracts/storage.contracts';
import {StorageLifecyclePinEntity} from '../../../src/features/storages/entities/storage-lifecycle-pin.entity';
import {StorageEntity} from '../../../src/features/storages/entities/storage.entity';
import {
  StorageService,
  StorageServiceError,
} from '../../../src/features/storages/storage.service';
import {StorageWorkflowCleanupListener} from '../../../src/features/storages/storage-workflow-cleanup.listener';
import type {
  WorkflowRunEventPayload,
  WorkflowRunEventType,
} from '../../../src/features/workflows/runtime/workflow-run-events';

class FakeDockerStorageBackend {
  readonly volumes = new Set<string>();

  getConfig(): {driver: 'local'; driverOptions: Record<string, string>} {
    return {driver: 'local', driverOptions: {}};
  }

  getBackendRef(storageId: string): string {
    return `test-storage-${storageId}`;
  }

  async create(storageId: string): Promise<string> {
    const ref = this.getBackendRef(storageId);
    this.volumes.add(ref);
    return ref;
  }

  async delete(backendRef: string): Promise<void> {
    this.volumes.delete(backendRef);
  }
}

let source: DataSource;
let backend: FakeDockerStorageBackend;
let storages: StorageService;

const CHECKOUT_METADATA = {
  repositoryIdentity: {
    provider: 'gitlab',
    externalId: '42',
    path: 'group/project',
  },
  repositoryUrl: 'https://gitlab.example.test/group/project.git',
  baseRef: 'main',
  baseSha: 'b'.repeat(40),
  headRef: 'feature/storage-cas',
  headSha: 'a'.repeat(40),
  connectionBindingRef: `sha256:${'c'.repeat(64)}`,
} as const;

beforeEach(async () => {
  source = new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    synchronize: true,
    entities: [
      StorageEntity,
      StorageLifecyclePinEntity,
    ],
  });
  await source.initialize();
  await createRetentionWorkflowTable();
  backend = new FakeDockerStorageBackend();
  storages = new StorageService(
    source.getRepository(StorageEntity),
    source.getRepository(StorageLifecyclePinEntity),
    source,
    backend as unknown as DockerStorageBackendService,
  );
});

afterEach(async () => {
  await source.destroy();
});

void test('checkout metadata has one exact canonical contract', () => {
  assert.equal(StorageCheckoutMetadataSchema.safeParse(CHECKOUT_METADATA).success, true);
  assert.equal(StorageCheckoutMetadataSchema.safeParse({
    ...CHECKOUT_METADATA,
    repository: 'group/project',
  }).success, false);
  const {headSha: _headSha, ...missingHeadSha} = CHECKOUT_METADATA;
  void _headSha;
  assert.equal(StorageCheckoutMetadataSchema.safeParse(missingHeadSha).success, false);
});

void test('workflow namespace wins over agent and live pins delay deletion', async () => {
  const requester = {
    workflowRunId: 'root-workflow-run',
    agentId: 'developer-agent-run',
    userId: 'user-1',
    teamId: 'team-1',
  };
  const storage = await storages.create({
    requester,
    name: 'developer_workspace',
    description: 'Repository workspace for development',
    type: 'docker',
  });
  assert.deepEqual(storage.owner, {kind: 'workflow', id: 'root-workflow-run'});
  assert.equal(storage.status, 'active');

  const first = await storages.resolveAndPin({
    requester,
    reference: {name: 'developer_workspace'},
    consumerId: 'agent-one',
    access: 'readWrite',
  });
  const second = await storages.resolveAndPin({
    requester,
    reference: {name: 'developer_workspace'},
    consumerId: 'agent-two',
    access: 'readOnly',
  });
  assert.equal(first.backendRef, second.backendRef);

  const deleting = await storages.delete({
    requester,
    reference: {name: 'developer_workspace'},
  });
  assert.equal(deleting.status, 'deleting');
  await assert.rejects(
    storages.resolveAndPin({
      requester,
      reference: {name: 'developer_workspace'},
      consumerId: 'late-agent',
      access: 'readWrite',
    }),
    (error: unknown) => error instanceof StorageServiceError && error.code === 'not_active',
  );

  await first.release();
  assert.equal((await storages.get(requester, {name: 'developer_workspace'})).status, 'deleting');
  await second.release();
  const rows = await storages.list({requester, statuses: ['deleted']});
  assert.equal(rows.storages[0]?.status, 'deleted');
  assert.equal(backend.volumes.size, 0);
});

void test('a read-write pin is exclusive while a reader may still attach', async () => {
  const requester = {workflowRunId: 'root-workflow-run', userId: 'user-1'};
  await storages.create({
    requester,
    name: 'exclusive_workspace',
    description: 'Repository workspace for a writing agent',
    type: 'docker',
  });

  const writer = await storages.resolveAndPin({
    requester,
    reference: {name: 'exclusive_workspace'},
    consumerId: 'change-author',
    access: 'readWrite',
  });

  await assert.rejects(
    storages.resolveAndPin({
      requester,
      reference: {name: 'exclusive_workspace'},
      consumerId: 'autofix-author',
      access: 'readWrite',
    }),
    (error: unknown) => error instanceof StorageServiceError
      && error.code === 'conflict'
      && /active read-write lifecycle pin held by another consumer/u.test(error.message),
  );

  const reader = await storages.resolveAndPin({
    requester,
    reference: {name: 'exclusive_workspace'},
    consumerId: 'inspector',
    access: 'readOnly',
  });
  assert.equal(reader.backendRef, writer.backendRef);
  await reader.release();

  const sameConsumerRetry = await storages.resolveAndPin({
    requester,
    reference: {name: 'exclusive_workspace'},
    consumerId: 'change-author',
    access: 'readWrite',
  });
  await sameConsumerRetry.release();
  await writer.release();

  const afterRelease = await storages.resolveAndPin({
    requester,
    reference: {name: 'exclusive_workspace'},
    consumerId: 'autofix-author',
    access: 'readWrite',
  });
  await afterRelease.release();
  await storages.delete({requester, reference: {name: 'exclusive_workspace'}});
});

void test('a lost write lease aborts its holder before a replacement writer proceeds', async () => {
  const requester = {workflowRunId: 'lease-loss-run', userId: 'user-1'};
  const storage = await storages.create({
    requester,
    name: 'lease_loss_workspace',
    description: 'Workspace whose first write lease is fenced out',
    type: 'docker',
  });
  const reference = {id: storage.id, name: storage.name, owner: storage.owner};
  const first = await storages.resolveAndPin({
    requester,
    reference,
    consumerId: 'first-writer',
    access: 'readWrite',
  });
  await source.getRepository(StorageLifecyclePinEntity).update(
    {id: first.pinId},
    {expiresAt: new Date(0)},
  );

  const replacement = await storages.resolveAndPin({
    requester,
    reference,
    consumerId: 'replacement-writer',
    access: 'readWrite',
  });
  await assert.rejects(
    first.renew(),
    (error: unknown) => error instanceof StorageServiceError && error.code === 'not_active',
  );
  assert.equal(first.signal.aborted, true);
  assert.ok(first.signal.reason instanceof StorageServiceError);

  await first.release();
  await replacement.release();
  await storages.delete({requester, reference});
});

void test('deleted tombstone permits name reuse and is removed only by history cleanup', async () => {
  const requester = {userId: 'user-1'};
  const first = await storages.create({
    requester,
    name: 'scratch',
    description: 'Temporary diagnostic workspace',
    type: 'docker',
  });
  const deleted = await storages.delete({requester, reference: {name: 'scratch'}});
  assert.equal(deleted.status, 'deleted');

  const second = await storages.create({
    requester,
    name: 'scratch',
    description: 'Replacement diagnostic workspace',
    type: 'docker',
  });
  assert.notEqual(second.id, first.id);

  await source.getRepository(StorageEntity).update(
    {id: first.id},
    {deletedAt: new Date(0)},
  );
  assert.equal(await storages.purgeDeletedHistory(new Date(1)), 1);
  assert.equal(await source.getRepository(StorageEntity).findOne({where: {id: first.id}}), null);
  assert.notEqual(await source.getRepository(StorageEntity).findOne({where: {id: second.id}}), null);
});

void test('explicit owner must belong to requester context and workflow cleanup uses storage ownership', async () => {
  const requester = {workflowRunId: 'workflow-1', userId: 'user-1'};
  await assert.rejects(
    storages.create({
      requester,
      name: 'forbidden',
      description: 'Invalid destination owner',
      type: 'docker',
      owner: {kind: 'team', id: 'other-team'},
    }),
    (error: unknown) => error instanceof StorageServiceError && error.code === 'invalid_owner',
  );

  await storages.create({
    requester,
    name: 'workflow-data',
    description: 'Owned by the current workflow',
    type: 'docker',
  });
  await storages.create({
    requester,
    name: 'user-data',
    description: 'Transferred out of workflow cleanup scope',
    type: 'docker',
    owner: {kind: 'user', id: 'user-1'},
  });
  const result = await storages.cleanupWorkflowStorages('workflow-1');
  assert.deepEqual(result, {requested: 1, deleted: 1, pending: 0});

  const visible = await storages.list({requester});
  assert.equal(visible.storages.find((row) => row.name === 'workflow-data')?.status, 'deleted');
  assert.equal(visible.storages.find((row) => row.name === 'user-data')?.status, 'active');
});

void test('a user ACL can manage an explicitly referenced workflow-owned recovery storage', async () => {
  const created = await storages.create({
    requester: {workflowRunId: 'workflow-recovery', userId: 'user-1', teamId: 'team-1'},
    name: 'recovery-workspace',
    description: 'Workspace retained while workflow recovery is required',
    type: 'docker',
  });
  assert.deepEqual(created.owner, {kind: 'workflow', id: 'workflow-recovery'});

  const renamed = await storages.update({
    requester: {userId: 'user-1', teamId: 'team-1'},
    reference: {name: created.name, owner: created.owner},
    name: 'recovery-workspace-renamed',
  });
  assert.equal(renamed.name, 'recovery-workspace-renamed');

  await assert.rejects(
    storages.delete({
      requester: {userId: 'user-2'},
      reference: {name: renamed.name, owner: renamed.owner},
    }),
    (error: unknown) => error instanceof StorageServiceError && error.code === 'forbidden',
  );

  const deleted = await storages.delete({
    requester: {userId: 'user-1'},
    reference: {name: renamed.name, owner: renamed.owner},
  });
  assert.equal(deleted.status, 'deleted');
});

void test('terminal workflow events clean workflow-owned storage while recovery events have no listener', async () => {
  const listener = new StorageWorkflowCleanupListener(storages);
  const cases = [
    ['workflow.run.completed', 'completed'],
    ['workflow.run.failed', 'failed'],
    ['workflow.run.cancelled', 'cancelled'],
  ] as const;
  for (const [type, status] of cases) {
    const workflowRunId = `workflow-${status}`;
    const requester = {workflowRunId};
    await storages.create({
      requester,
      name: 'workspace',
      description: `Workspace for ${status} workflow`,
      type: 'docker',
    });
    const payload = workflowEvent(type, status, workflowRunId);
    if (type === 'workflow.run.completed') await listener.handleCompleted(payload);
    if (type === 'workflow.run.failed') await listener.handleFailed(payload);
    if (type === 'workflow.run.cancelled') await listener.handleCancelled(payload);
    const listed = await storages.list({requester, statuses: ['deleted']});
    assert.equal(listed.storages[0]?.status, 'deleted');
  }
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      StorageWorkflowCleanupListener.prototype,
      'handleRecoveryRequired',
    ),
    false,
  );
});

void test('startup reconciliation cleans storages for durable terminal workflow rows only', async () => {
  await source.query(`
    CREATE TABLE IF NOT EXISTS "workflow_runs" (
      "id" varchar PRIMARY KEY NOT NULL,
      "status" varchar NOT NULL
    )
  `);
  await storages.create({
    requester: {workflowRunId: 'terminal-workflow'},
    name: 'terminal-data',
    description: 'Storage awaiting crash reconciliation',
    type: 'docker',
  });
  await storages.create({
    requester: {workflowRunId: 'recoverable-workflow'},
    name: 'recoverable-data',
    description: 'Storage retained for workflow recovery',
    type: 'docker',
  });
  await source.query(
    `INSERT INTO "workflow_runs" ("id", "status") VALUES (?, ?), (?, ?)`,
    ['terminal-workflow', 'failed', 'recoverable-workflow', 'recovery_required'],
  );

  assert.equal(await storages.reconcileTerminalWorkflowStorages(), 1);
  assert.equal(
    (await storages.list({
      requester: {workflowRunId: 'terminal-workflow'},
      statuses: ['deleted'],
    })).storages.length,
    1,
  );
  assert.equal(
    (await storages.get(
      {workflowRunId: 'recoverable-workflow'},
      {name: 'recoverable-data'},
    )).status,
    'active',
  );
});

void test('startup reconciliation idempotently finishes a persisted creating storage', async () => {
  const requester = {userId: 'user-1'};
  const created = await storages.create({
    requester,
    name: 'interrupted-create',
    description: 'Storage whose create process was interrupted',
    type: 'docker',
  });
  const row = await source.getRepository(StorageEntity).findOneByOrFail({id: created.id});
  const backendRef = row.backendRef;
  assert.ok(backendRef);
  backend.volumes.delete(backendRef);
  await source.getRepository(StorageEntity).update(
    {id: created.id},
    {status: 'creating', lastOperation: 'create', lastError: null},
  );

  assert.equal(await storages.retryPendingCreates(), 1);
  assert.equal((await storages.get(requester, {name: 'interrupted-create'})).status, 'active');
  assert.equal(backend.volumes.has(backendRef), true);
});

void test('declared terminal retention preserves a blocked workspace and its ACL until the deadline', async () => {
  await createRetentionWorkflowTable();
  const workflowRunId = 'blocked-development';
  const retentionMs = 604_800_000;
  await insertRetentionWorkflow(workflowRunId, 'completed', new Date());
  const storage = await storages.create({
    requester: {workflowRunId, userId: 'author-1'},
    name: 'unpublished-work', description: 'Uncommitted implementation', type: 'docker',
    postTerminalRetentionMs: retentionMs,
  });
  const reference = {id: storage.id, name: storage.name, owner: storage.owner};
  const listener = new StorageWorkflowCleanupListener(storages);
  await listener.handleCompleted(workflowEvent('workflow.run.completed', 'completed', workflowRunId));
  assert.equal((await storages.get({userId: 'author-1'}, reference)).status, 'active');
  assert.equal(await storages.reconcileTerminalWorkflowStorages(), 0);
  const lease = await storages.resolveAndPin({
    requester: {userId: 'author-1'}, reference, consumerId: 'manual-export', access: 'readOnly',
  });
  assert.equal(backend.volumes.has(lease.backendRef), true);
  await lease.release();
  assert.equal((await storages.get({admin: true}, reference)).status, 'active');
  await assert.rejects(storages.get({userId: 'unrelated-user'}, reference),
    (error: unknown) => error instanceof StorageServiceError && error.code === 'forbidden');

  await source.query('UPDATE workflow_runs SET finishedAt = ? WHERE id = ?',
    [new Date(Date.now() - retentionMs - 1_000).toISOString(), workflowRunId]);
  assert.equal(await storages.reconcileTerminalWorkflowStorages(), 1);
  assert.equal((await source.getRepository(StorageEntity).findOneByOrFail({id: storage.id})).status, 'deleted');
  assert.equal(backend.volumes.size, 0);
});

void test('explicit deletion can release a retained workspace before its terminal deadline', async () => {
  await createRetentionWorkflowTable();
  await insertRetentionWorkflow('manual-delete', 'failed', new Date());
  const storage = await storages.create({
    requester: {workflowRunId: 'manual-delete', userId: 'author-1'},
    name: 'failed-work', description: 'Failed implementation', type: 'docker',
    postTerminalRetentionMs: 604_800_000,
  });
  assert.deepEqual(await storages.cleanupWorkflowStorages('manual-delete'),
    {requested: 0, deleted: 0, pending: 0});
  const deleted = await storages.delete({requester: {userId: 'author-1'},
    reference: {id: storage.id, name: storage.name, owner: storage.owner}});
  assert.equal(deleted.status, 'deleted');
});

void test('future-retained owners do not starve due workflow cleanup batches', async () => {
  await createRetentionWorkflowTable();
  for (const id of ['a-retained', 'b-retained', 'c-retained', 'z-due']) {
    await insertRetentionWorkflow(id, 'cancelled', new Date());
    await storages.create({
      requester: {workflowRunId: id}, name: 'workspace', description: 'Batch cleanup workspace',
      type: 'docker', postTerminalRetentionMs: id === 'z-due' ? 0 : 604_800_000,
    });
  }
  assert.equal(await storages.reconcileTerminalWorkflowStorages(2), 1);
  assert.equal((await storages.list({requester: {workflowRunId: 'z-due'}, statuses: ['deleted']}))
    .storages.length, 1);
  assert.equal(backend.volumes.size, 3);
});

async function createRetentionWorkflowTable(): Promise<void> {
  await source.query(`CREATE TABLE IF NOT EXISTS workflow_runs (
    id varchar PRIMARY KEY NOT NULL, status varchar NOT NULL, finishedAt datetime,
    outputsJson text
  )`);
}

void test('retention is bounded to seven days and requires a workflow owner', async () => {
  for (const postTerminalRetentionMs of [-1, 0.5, 604_800_001]) {
    await assert.rejects(storages.create({requester: {workflowRunId: 'bounded-retention'},
      name: 'bounded', description: 'Invalid retention', type: 'docker', postTerminalRetentionMs}));
  }
  await assert.rejects(storages.create({requester: {userId: 'author-1'},
    name: 'bounded', description: 'Not a workflow owner', type: 'docker', postTerminalRetentionMs: 1}),
  (error: unknown) => error instanceof StorageServiceError && error.code === 'invalid_owner');
});

void test('retained storage cannot be cleaned through a premature or orphaned terminal event', async () => {
  for (const workflowRunId of ['running-owner', 'missing-owner']) {
    if (workflowRunId === 'running-owner') {
      await insertRetentionWorkflow(workflowRunId, 'running', new Date(0));
    }
    await storages.create({requester: {workflowRunId}, name: 'workspace',
      description: 'Retain until a durable owner terminal deadline', type: 'docker',
      postTerminalRetentionMs: 604_800_000});
    assert.deepEqual(await storages.cleanupWorkflowStorages(workflowRunId),
      {requested: 0, deleted: 0, pending: 0});
  }
  assert.equal(backend.volumes.size, 2);
});

async function insertRetentionWorkflow(id: string, status: string, finishedAt: Date): Promise<void> {
  await source.query('INSERT INTO workflow_runs (id, status, finishedAt, outputsJson) VALUES (?, ?, ?, ?)',
    [id, status, finishedAt.toISOString(), JSON.stringify({implementation: {state: 'blocked'}})]);
}

void test('only write pins can record canonical checkout receipts and CAS preserves concurrent receipts', async () => {
  const requester = {userId: 'user-1'};
  const storage = await storages.create({
    requester,
    name: 'checkout-cas',
    description: 'Storage with an exact checkout receipt',
    type: 'docker',
  });
  const reference = {id: storage.id, name: storage.name, owner: storage.owner};
  const readOnly = await storages.resolveAndPin({
    requester,
    reference,
    consumerId: 'readonly-metadata',
    access: 'readOnly',
  });
  await assert.rejects(
    storages.recordCheckoutMetadata({pinId: readOnly.pinId, metadata: CHECKOUT_METADATA}),
    (error: unknown) => error instanceof StorageServiceError && error.code === 'forbidden',
  );
  await readOnly.release();

  const write = await storages.resolveAndPin({
    requester,
    reference,
    consumerId: 'write-metadata',
    access: 'readWrite',
  });
  await storages.recordCheckoutMetadata({pinId: write.pinId, metadata: CHECKOUT_METADATA});
  await Promise.all([
    storages.recordNpmInstallReceipt({
      pinId: write.pinId,
      receipt: {
        requestDigest: `sha256:${'d'.repeat(64)}`,
        path: 'repo',
        command: 'ci',
        lockfile: 'package-lock.json',
        inputDigest: `sha256:${'e'.repeat(64)}`,
      },
    }),
    storages.recordRepositoryPublicationReceipt({
      pinId: write.pinId,
      receipt: {
        requestDigest: `sha256:${'f'.repeat(64)}`,
        path: 'repo',
        branch: 'feature/storage-cas',
        committed: true,
        pushed: true,
        commitSha: 'a'.repeat(40),
        connectionBindingRef: CHECKOUT_METADATA.connectionBindingRef,
      },
    }),
  ]);

  const deleting = await storages.delete({requester, reference});
  assert.equal(deleting.status, 'deleting');
  await storages.recordNpmInstallReceipt({
    pinId: write.pinId,
    receipt: {
      requestDigest: `sha256:${'d'.repeat(64)}`,
      path: 'repo',
      command: 'ci',
      lockfile: 'package-lock.json',
      inputDigest: `sha256:${'e'.repeat(64)}`,
    },
  });
  const persisted = await storages.getIncludingDeleted(requester, reference);
  assert.deepEqual(persisted.checkoutMetadata, {
    ...CHECKOUT_METADATA,
    currentHeadSha: 'a'.repeat(40),
    lastNpmInstall: {
      requestDigest: `sha256:${'d'.repeat(64)}`,
      path: 'repo',
      command: 'ci',
      lockfile: 'package-lock.json',
      inputDigest: `sha256:${'e'.repeat(64)}`,
    },
    lastPublication: {
      requestDigest: `sha256:${'f'.repeat(64)}`,
      path: 'repo',
      branch: 'feature/storage-cas',
      committed: true,
      pushed: true,
      commitSha: 'a'.repeat(40),
      connectionBindingRef: CHECKOUT_METADATA.connectionBindingRef,
    },
  });
  await write.release();
  assert.equal((await storages.getIncludingDeleted(requester, reference)).status, 'deleted');
});

function workflowEvent(
  type: Extract<WorkflowRunEventType, 'workflow.run.completed' | 'workflow.run.failed' | 'workflow.run.cancelled'>,
  status: 'completed' | 'failed' | 'cancelled',
  workflowRunId: string,
): WorkflowRunEventPayload {
  return {
    type,
    workflowRunId,
    workflowName: 'test-workflow',
    status,
    scope: 'personal',
    ownerUserId: 'user-1',
    direction: null,
    createdByUserId: 'user-1',
    triggerAncestry: [],
    startedAt: new Date(0).toISOString(),
    finishedAt: new Date(1).toISOString(),
    updatedAt: new Date(1).toISOString(),
    output: null,
    error: null,
    pendingPrompt: null,
  };
}

void test('a checkout records its head as the current head and every push advances it', async () => {
  const requester = {workflowRunId: 'root-workflow-run-head', userId: 'user-1'};
  const reference = {name: 'head_tracking_workspace'};
  await storages.create({
    requester,
    name: reference.name,
    description: 'Repository workspace tracking its working head',
    type: 'docker',
  });
  const write = await storages.resolveAndPin({
    requester,
    reference,
    consumerId: 'head-tracking',
    access: 'readWrite',
  });

  await storages.recordCheckoutMetadata({pinId: write.pinId, metadata: CHECKOUT_METADATA});
  const afterCheckout = await storages.get(requester, reference);
  assert.equal(
    afterCheckout.checkoutMetadata?.currentHeadSha,
    CHECKOUT_METADATA.headSha,
    'a fresh checkout sits on its own head',
  );

  const firstCommit = 'c'.repeat(40);
  await storages.recordRepositoryPublicationReceipt({
    pinId: write.pinId,
    receipt: {
      requestDigest: `sha256:${'1'.repeat(64)}`,
      path: 'repo',
      branch: 'feature/head-tracking',
      committed: true,
      pushed: true,
      commitSha: firstCommit,
      connectionBindingRef: CHECKOUT_METADATA.connectionBindingRef,
    },
  });
  const afterFirstPush = await storages.get(requester, reference);
  assert.equal(afterFirstPush.checkoutMetadata?.currentHeadSha, firstCommit);
  assert.equal(
    afterFirstPush.checkoutMetadata?.headSha,
    CHECKOUT_METADATA.headSha,
    'the checkout identity stays pinned so a replayed checkout is not seen as stale',
  );

  const secondCommit = 'd'.repeat(40);
  await storages.recordRepositoryPublicationReceipt({
    pinId: write.pinId,
    receipt: {
      requestDigest: `sha256:${'2'.repeat(64)}`,
      path: 'repo',
      branch: 'feature/head-tracking',
      committed: true,
      pushed: true,
      commitSha: secondCommit,
      connectionBindingRef: CHECKOUT_METADATA.connectionBindingRef,
    },
  });
  const afterSecondPush = await storages.get(requester, reference);
  assert.equal(afterSecondPush.checkoutMetadata?.currentHeadSha, secondCommit);
  assert.equal(afterSecondPush.checkoutMetadata?.lastPublication?.commitSha, secondCommit);

  await write.release();
  await storages.delete({requester, reference});
});
