import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {DataSource} from 'typeorm';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {UserIdentityEntity} from '../../../src/features/identity/users/entities/user-identity.entity';
import {ApprovalMaintenanceService} from '../../../src/features/approvals/approval-maintenance.service';
import {ApprovalService} from '../../../src/features/approvals/approval.service';
import {SlackApprovalGateway} from '../../../src/features/channels/slack/slack-approval.gateway';
import {TelegramApprovalGateway} from '../../../src/features/channels/telegram/approvals/telegram-approval.gateway';
import type {TelegramClientService} from '../../../src/features/channels/telegram/client/telegram-client.service';
import type {ChatContext, OutgoingMessage} from '../../../src/features/channels/core/contracts/chat.types';
import {ResumeEventEntity} from '../../../src/features/workflows/entities/resume-event.entity';
import {WaitRequestEntity} from '../../../src/features/workflows/entities/wait-request.entity';
import {
  ApprovalDeliveryOutboxEntity,
  WorkflowActionJournalEntity,
  WorkflowProviderAttemptEntity,
} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {createApprovalTestMetrics} from './approval-test-metrics';
import {WorkflowStepStateEntity} from '../../../src/features/workflows/entities/workflow-step-state.entity';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {createSlackPrivatePromptsDouble, createTestConfig} from '../slack/slack-private-prompts.helpers';
import {createAppConfig} from '../../helpers/config.helper';

let dataSource: DataSource | null = null;

afterEach(async () => {
  if (dataSource?.isInitialized) await dataSource.destroy();
  dataSource = null;
});

void test('persisted Slack maintenance approval delivery and external-actor callback survive a gateway restart', async () => {
  const {approvals, maintenance} = await createServices();
  const slack = createSlackPrivatePromptsDouble();
  const reportListener = {refreshApprovalReport: async () => Promise.resolve()};
  const firstGateway = new SlackApprovalGateway(
    slack.client,
    createTestConfig(),
    approvals,
    maintenance,
    reportListener as never,
  );
  firstGateway.onModuleInit();
  await seedMaintenanceRun('slack-maintenance-run', slackContext());
  const authorization = await approvals.authorize({
    originKind: 'workflow', level: 'critical', policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']},
    subject: maintenanceSubject('slack-maintenance-run', {token: 'raw-secret', issueKey: 'SP-1'}),
    requester: {userId: 'canonical-slack-user', externalUserId: 'U1', channel: 'slack', teamId: 'T1'},
    approverConstraints: {externalUserIds: ['U1'], channels: ['slack'], teamIds: ['T1'], requireRequesterMatch: true},
    display: {toolName: 'maintenance.retry', actionName: 'maintenance.retry', args: {token: 'raw-secret', issueKey: 'SP-1'}, level: 'critical'},
    deliveryReference: {channel: 'slack', context: slackContext()},
  });
  assert.equal(authorization.authorized, false);
  if (authorization.authorized) return;

  await maintenance.tick();
  assert.equal(slack.replies.length, 1);
  assert.equal(slack.replies[0]?.channelId, 'C1');
  assert.equal(slack.replies[0]?.threadTs, '171.000');
  const deliveredWait = await dataSource?.getRepository(WaitRequestEntity)
    .findOneByOrFail({id: authorization.waitRequestId});
  assert.doesNotMatch(deliveredWait?.deliveryReferenceJson ?? '', /workflow_report/u);
  assert.equal((deliveredWait?.deliveryReferenceJson ?? '').includes('raw-secret'), false);

  const restartedGateway = new SlackApprovalGateway(
    slack.client,
    createTestConfig(),
    approvals,
    maintenance,
    reportListener as never,
  );
  assert.equal(await restartedGateway.resolveApproval(authorization.waitRequestId, {action: 'approved'}, 'U1'), 'ok');
  assert.equal((await dataSource?.getRepository(WaitRequestEntity).findOneByOrFail({id: authorization.waitRequestId}))?.status, 'resumed');
});

void test('persisted Telegram maintenance approval accepts an external actor distinct from the canonical user after restart', async () => {
  const {approvals, maintenance} = await createServices();
  const posts: Array<{ctx: ChatContext; msg: OutgoingMessage}> = [];
  const updates: OutgoingMessage[] = [];
  const client = {
    async postPrivate(ctx: ChatContext, msg: OutgoingMessage) { posts.push({ctx, msg}); return {messageId: '77'}; },
    async updateMessage(_channelId: string, _messageId: string, msg: OutgoingMessage) { updates.push(msg); },
  } as unknown as TelegramClientService;
  const config = createAppConfig({mcpApprovalTimeoutMs: 30_000});
  const firstGateway = new TelegramApprovalGateway(config, client, approvals, maintenance);
  firstGateway.onModuleInit();
  const context: ChatContext = {channel: 'telegram', channelId: '100', threadId: null, externalUserId: '42', userId: 'canonical-telegram-user', tenantId: 'telegram-team', isDirectMessage: true};
  await seedMaintenanceRun('telegram-maintenance-run', context);
  const authorization = await approvals.authorize({
    originKind: 'workflow', level: 'critical', policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']},
    subject: maintenanceSubject('telegram-maintenance-run', {strategy: 'retry_original'}),
    requester: {userId: 'canonical-telegram-user', externalUserId: '42', channel: 'telegram', teamId: 'telegram-team'},
    approverConstraints: {externalUserIds: ['42'], channels: ['telegram'], teamIds: ['telegram-team'], requireRequesterMatch: true},
    display: {toolName: 'maintenance.retry', actionName: 'maintenance.retry', args: {strategy: 'retry_original'}, level: 'critical'},
    deliveryReference: {channel: 'telegram', context},
  });
  assert.equal(authorization.authorized, false);
  if (authorization.authorized) return;

  await maintenance.tick();
  assert.equal(posts.length, 1);
  const restartedGateway = new TelegramApprovalGateway(config, client, approvals, maintenance);
  assert.equal(await restartedGateway.resolveVerdict(authorization.waitRequestId, 'approved', '42'), 'ok');
  assert.equal(updates.length, 1);
  assert.equal((await dataSource?.getRepository(WaitRequestEntity).findOneByOrFail({id: authorization.waitRequestId}))?.status, 'resumed');
});

void test('durable Slack action approval uses the strict discriminated payload and nested destination', async () => {
  const {approvals, maintenance} = await createServices();
  const slack = createSlackPrivatePromptsDouble();
  const gateway = new SlackApprovalGateway(
    slack.client,
    createTestConfig(),
    approvals,
    maintenance,
    {refreshApprovalReport: async () => Promise.resolve()} as never,
  );
  gateway.onModuleInit();
  const context = slackContext();
  await seedActionRun('slack-action-run', context);
  const authorization = await approvals.authorize({
    originKind: 'workflow',
    level: 'critical',
    policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']},
    subject: actionSubject('slack-action-run'),
    requester: {
      userId: context.userId,
      externalUserId: context.externalUserId,
      channel: 'slack',
      teamId: context.tenantId ?? undefined,
    },
    approverConstraints: {
      userIds: [context.userId],
      externalUserIds: [context.externalUserId],
      channels: ['slack'],
      teamIds: context.tenantId ? [context.tenantId] : [],
      requireRequesterMatch: true,
    },
    display: actionApprovalPayload('slack-action-run'),
    deliveryReference: {channel: 'slack', context},
  });
  assert.equal(authorization.authorized, false);
  if (authorization.authorized) return;

  await maintenance.tick();

  assert.equal(slack.replies.length, 1);
  const outbox = await dataSource?.getRepository(ApprovalDeliveryOutboxEntity)
    .findOneByOrFail({waitRequestId: authorization.waitRequestId});
  assert.equal(JSON.parse(outbox?.payloadJson ?? '{}').kind, 'action_approval');
});

void test('durable Slack workflow approval without a report stays in the launch thread', async () => {
  const {approvals, maintenance} = await createServices();
  const slack = createSlackPrivatePromptsDouble();
  const reportListener = {async refreshApprovalReport() {}};
  const gateway = new SlackApprovalGateway(
    slack.client,
    createTestConfig(),
    approvals,
    maintenance,
    reportListener as never,
  );
  gateway.onModuleInit();
  const context = slackContext();
  await seedActionRun('slack-report-action-run', context);
  const authorization = await approvals.authorize({
    originKind: 'workflow',
    level: 'critical',
    policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']},
    subject: actionSubject('slack-report-action-run'),
    requester: {
      userId: context.userId,
      externalUserId: context.externalUserId,
      channel: 'slack',
      teamId: context.tenantId ?? undefined,
    },
    approverConstraints: {
      externalUserIds: [context.externalUserId],
      channels: ['slack'],
      teamIds: context.tenantId ? [context.tenantId] : [],
      requireRequesterMatch: true,
    },
    display: actionApprovalPayload('slack-report-action-run'),
    deliveryReference: {channel: 'slack', context},
  });
  assert.equal(authorization.authorized, false);
  if (authorization.authorized) return;

  await maintenance.tick();

  assert.equal(slack.replies.length, 1);
  assert.equal(slack.replies[0]?.channelId, context.channelId);
  assert.equal(slack.replies[0]?.threadTs, context.threadId ?? undefined);
  const wait = await dataSource?.getRepository(WaitRequestEntity)
    .findOneByOrFail({id: authorization.waitRequestId});
  assert.doesNotMatch(wait?.deliveryReferenceJson ?? '', /workflow_report/u);
});

void test('durable Slack workflow approval refreshes an existing report without a second message', async () => {
  const {approvals, maintenance} = await createServices();
  const slack = createSlackPrivatePromptsDouble();
  const refreshed: string[] = [];
  const context = slackContext();
  const gateway = new SlackApprovalGateway(
    slack.client,
    createTestConfig(),
    approvals,
    maintenance,
    {async refreshApprovalReport(workflowRunId: string) { refreshed.push(workflowRunId); }} as never,
    {async find() { return {messageId: 'report-ts'}; }} as never,
  );
  gateway.onModuleInit();
  await seedActionRun('slack-inline-approval-run', context);
  const authorization = await approvals.authorize({
    originKind: 'workflow',
    level: 'critical',
    policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']},
    subject: actionSubject('slack-inline-approval-run'),
    requester: {
      userId: context.userId,
      externalUserId: context.externalUserId,
      channel: 'slack',
      teamId: context.tenantId ?? undefined,
    },
    approverConstraints: {
      externalUserIds: [context.externalUserId],
      channels: ['slack'],
      teamIds: context.tenantId ? [context.tenantId] : [],
      requireRequesterMatch: true,
    },
    display: actionApprovalPayload('slack-inline-approval-run'),
    deliveryReference: {channel: 'slack', context},
  });
  assert.equal(authorization.authorized, false);
  if (authorization.authorized) return;

  await maintenance.tick();

  assert.equal(slack.replies.length, 0);
  assert.deepEqual(refreshed, ['slack-inline-approval-run']);
  const wait = await dataSource?.getRepository(WaitRequestEntity)
    .findOneByOrFail({id: authorization.waitRequestId});
  assert.match(wait?.deliveryReferenceJson ?? '', /workflow_report|slack-inline-approval-run/u);
});

void test('durable Telegram action approval uses the same exact delivery contract', async () => {
  const {approvals, maintenance} = await createServices();
  const posts: Array<{ctx: ChatContext; msg: OutgoingMessage}> = [];
  const client = {
    async postPrivate(ctx: ChatContext, msg: OutgoingMessage) {
      posts.push({ctx, msg});
      return {messageId: 'action-77'};
    },
  } as unknown as TelegramClientService;
  const gateway = new TelegramApprovalGateway(
    createAppConfig({mcpApprovalTimeoutMs: 30_000}),
    client,
    approvals,
    maintenance,
  );
  gateway.onModuleInit();
  const context: ChatContext = {
    channel: 'telegram',
    channelId: '100',
    threadId: null,
    externalUserId: '42',
    userId: 'canonical-telegram-user',
    tenantId: 'telegram-team',
    isDirectMessage: true,
  };
  await seedActionRun('telegram-action-run', context);
  const authorization = await approvals.authorize({
    originKind: 'workflow',
    level: 'critical',
    policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']},
    subject: actionSubject('telegram-action-run'),
    requester: {
      userId: context.userId,
      externalUserId: context.externalUserId,
      channel: 'telegram',
      teamId: context.tenantId ?? undefined,
    },
    approverConstraints: {
      userIds: [context.userId],
      externalUserIds: [context.externalUserId],
      channels: ['telegram'],
      teamIds: context.tenantId ? [context.tenantId] : [],
      requireRequesterMatch: true,
    },
    display: actionApprovalPayload('telegram-action-run'),
    deliveryReference: {channel: 'telegram', context},
  });
  assert.equal(authorization.authorized, false);
  if (authorization.authorized) return;

  await maintenance.tick();

  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0]?.ctx, context);
  assert.match(posts[0]?.msg.text ?? '', /example\.publishReport/u);
});

void test('durable Slack workflow question delivery renders once with a form button for the exact child run', async () => {
  const {approvals, maintenance} = await createServices();
  const slack = createSlackPrivatePromptsDouble();
  const gateway = new SlackApprovalGateway(slack.client, createTestConfig(), approvals, maintenance);
  gateway.onModuleInit();
  const context = slackContext();
  await seedWorkflowQuestionDelivery('wait-question-slack', context);

  await maintenance.tick();
  await maintenance.tick();

  assert.equal(slack.replies.length, 1);
  assert.equal(slack.replies[0]?.channelId, context.channelId);
  assert.equal(slack.replies[0]?.threadTs, context.threadId ?? undefined);
  assert.doesNotMatch(slack.replies[0]?.text ?? '', /\$workflow answer|JSON answer/u);
  const blocks = slack.replies[0]?.blocks;
  assert.ok(blocks);
  assert.match(JSON.stringify(blocks), /"action_id":"wf_answer_questions"/u);
  assert.match(JSON.stringify(blocks), /"value":"question-run"/u);
  assert.match(JSON.stringify(blocks), /Ответить/u);
  const wait = await dataSource?.getRepository(WaitRequestEntity)
    .findOneByOrFail({id: 'wait-question-slack'});
  assert.match(wait?.deliveryReferenceJson ?? '', /question-run|C1/u);
});

void test('durable Telegram workflow question delivery uses a plain-text exact answer descriptor', async () => {
  const {approvals, maintenance} = await createServices();
  const posts: Array<{ctx: ChatContext; msg: OutgoingMessage}> = [];
  const client = {
    async postReply(ctx: ChatContext, msg: OutgoingMessage) {
      posts.push({ctx, msg});
      return {messageId: '88'};
    },
  } as unknown as TelegramClientService;
  const gateway = new TelegramApprovalGateway(
    createAppConfig({mcpApprovalTimeoutMs: 30_000}),
    client,
    approvals,
    maintenance,
  );
  gateway.onModuleInit();
  const context: ChatContext = {
    channel: 'telegram',
    channelId: '100',
    threadId: null,
    externalUserId: '42',
    userId: 'canonical-telegram-user',
    tenantId: 'telegram-team',
    isDirectMessage: true,
  };
  await seedWorkflowQuestionDelivery('wait-question-telegram', context);

  await maintenance.tick();

  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0]?.ctx, context);
  assert.equal(posts[0]?.msg.parseMode, undefined);
  assert.match(
    posts[0]?.msg.text ?? '',
    /\/workflow answer question-run questions-1 2 wait-question-telegram <JSON answer>/u,
  );
  assert.match(posts[0]?.msg.text ?? '', /Wait request: `wait-question-telegram`/u);
});

async function createServices(): Promise<{approvals: ApprovalService; maintenance: ApprovalMaintenanceService}> {
  dataSource = new DataSource({
    type: 'better-sqlite3', database: ':memory:', synchronize: true,
    entities: [UserEntity, TeamEntity, UserIdentityEntity,WaitRequestEntity, ResumeEventEntity, WorkflowRunEntity, WorkflowStepStateEntity, ApprovalDeliveryOutboxEntity, WorkflowActionJournalEntity, WorkflowProviderAttemptEntity],
  });
  await dataSource.initialize();
  await dataSource.getRepository(TeamEntity).insert([{teamId: 'T1', name: 'Slack'}, {teamId: 'telegram-team', name: 'Telegram'}]);
  await dataSource.getRepository(UserEntity).insert([{userId: 'canonical-slack-user', teamId: 'T1'}, {userId: 'canonical-telegram-user', teamId: 'telegram-team'}]);
  await dataSource.getRepository(UserIdentityEntity).insert([{channel: 'slack', externalId: 'U1', userId: 'canonical-slack-user'}, {channel: 'telegram', externalId: '42', userId: 'canonical-telegram-user'}]);
  const approvals = new ApprovalService(dataSource, createApprovalTestMetrics());
  const maintenance = new ApprovalMaintenanceService(
    approvals,
    dataSource.getRepository(ApprovalDeliveryOutboxEntity),
    dataSource.getRepository(WaitRequestEntity),
    dataSource.getRepository(WorkflowActionJournalEntity),
    dataSource.getRepository(WorkflowProviderAttemptEntity),
    dataSource.getRepository(ResumeEventEntity),
  );
  return {approvals, maintenance};
}

function maintenanceSubject(runId: string, args: unknown) {
  return {
    kind: 'maintenance_action', key: `${runId}:maintenance`, actionName: 'maintenance.retry', args,
    capabilityDigest: stableSha256({capability: 'maintenance'}),
    policyDigest: stableSha256({policy: 'maintenance'}),
    rootWorkflowRunId: runId, workflowRunId: runId,
    workflowName: 'maintenance-workflow', stepId: null, stepPath: [], executionEpoch: 1, leaseToken: 'lease-1',
  };
}

async function seedMaintenanceRun(id: string, context: ChatContext): Promise<void> {
  await seedRun(id, context, 'maintenance-workflow');
}

async function seedActionRun(id: string, context: ChatContext): Promise<void> {
  await seedRun(id, context, 'action-workflow');
}

async function seedRun(
  id: string,
  context: ChatContext,
  workflowName: string,
): Promise<void> {
  if (!dataSource) throw new Error('Approval test data source is unavailable.');
  const now = new Date();
  await dataSource.getRepository(WorkflowRunEntity).save({
    id,
    workflowName,
    scope: 'personal',
    ownerUserId: context.userId,
    direction: null,
    createdByUserId: context.userId,
    workflowConfigId: 'catalog-config-1',
    catalogSnapshotId: 'catalog-snapshot-1',
    workflowSource: 'catalog',
    launchChannel: context.channel,
    launchChannelId: context.channelId,
    launchThreadId: context.threadId,
    launchExternalUserId: context.externalUserId,
    launchTenantId: context.tenantId,
    launchIsDirectMessage: context.isDirectMessage,
    leaseOwnerId: 'test-owner',
    executionEpoch: 1,
    leaseToken: 'lease-1',
    executionPhase: 'source',
    resumeRequestedAt: null,
    completionMode: null,
    executableSnapshotJson: 'encrypted-snapshot',
    launchExecutableDigest: stableSha256({executable: id}),
    launchInputDigest: stableSha256({inputs: {}}),
    launchCapabilityDigest: stableSha256({capabilities: []}),
    launchPolicyDigest: stableSha256({policy: {}}),
    heartbeatAt: now,
    lockExpiresAt: new Date(now.getTime() + 60_000),
    status: 'running',
    workflowConfigJson: '{}',
    inputsJson: '{}',
    callerContextJson: '{}',
    connectionBindingsJson: 'encrypted-bindings',
    runtimePolicyJson: '{}',
    outputsJson: null,
    pendingPromptJson: null,
    error: null,
    cancellationRequestedAt: null,
    resultEnvelopeJson: JSON.stringify({
      runId: id,
      status: 'running',
      output: null,
      error: null,
      recovery: null,
      runtimeMetadata: {
        catalogSnapshotHash: stableSha256({catalog: 'catalog-snapshot-1'}),
        workflowGraphHash: stableSha256({graph: workflowName}),
        executionEpoch: 1,
        createdAt: now.toISOString(),
        startedAt: now.toISOString(),
        finishedAt: null,
        durationMs: null,
      },
    }),
    completionSequence: 0,
    recoveryJson: null,
    startedAt: now,
    finishedAt: null,
  });
}

async function seedWorkflowQuestionDelivery(
  waitRequestId: string,
  context: ChatContext,
): Promise<void> {
  if (!dataSource) throw new Error('Approval test data source is unavailable.');
  const expiresAt = new Date('2099-07-28T08:00:00.000Z');
  await dataSource.getRepository(WaitRequestEntity).save({
    id: waitRequestId,
    workflowRunId: 'question-run',
    workflowName: 'catalog-review',
    workflowSource: 'catalog',
    stepId: 'clarify',
    originKind: 'workflow',
    subjectKind: 'question_set',
    subjectKey: 'questions-1',
    subjectDigest: `digest-${waitRequestId}`,
    executableDigest: null,
    inputDigest: null,
    capabilityDigest: null,
    rootWorkflowRunId: 'question-run',
    executionEpoch: 1,
    stepPathJson: '["clarify"]',
    agentRunId: null,
    definitionRevision: '2',
    type: 'question',
    status: 'active',
    promptJson: JSON.stringify({
      kind: 'workflow_question',
      workflowRunId: 'question-run',
      workflowName: 'catalog-review',
      questionSetId: 'questions-1',
      questionSetRevision: 2,
      waitRequestId,
      questions: [{id: 'scope', text: 'Which scope? `unsafe`'}],
      expiresAt: expiresAt.toISOString(),
    }),
    resumeContractJson: JSON.stringify({
      questionSetId: 'questions-1',
      questionSetRevision: 2,
      waitRequestId,
    }),
    approvalLevel: null,
    policyDigest: null,
    requesterConstraintsJson: JSON.stringify({
      ownerUserId: context.userId,
      teamId: context.tenantId,
    }),
    approverConstraintsJson: JSON.stringify({
      responderUserId: context.userId,
      teamId: context.tenantId,
    }),
    deliveryReferenceJson: null,
    expiresAt,
    consumedAt: null,
    consumedByIdempotencyKey: null,
  });
  await dataSource.getRepository(ApprovalDeliveryOutboxEntity).save({
    waitRequestId,
    destinationJson: JSON.stringify({channel: context.channel, context}),
    payloadJson: JSON.stringify({
      kind: 'workflow_question',
      workflowRunId: 'question-run',
      workflowName: 'catalog-review',
      questionSetId: 'questions-1',
      questionSetRevision: 2,
      waitRequestId,
      questions: [{id: 'scope', text: 'Which scope? `unsafe`'}],
      expiresAt: expiresAt.toISOString(),
    }),
    attempts: 0,
    deliveredAt: null,
    lastError: null,
  });
}

function slackContext(): ChatContext {
  return {channel: 'slack', channelId: 'C1', threadId: '171.000', externalUserId: 'U1', userId: 'canonical-slack-user', tenantId: 'T1', isDirectMessage: false};
}

function actionSubject(workflowRunId: string) {
  return {
    kind: 'workflow_action_set',
    key: `${workflowRunId}:publish`,
    actionName: 'workflow.action-set',
    args: {actionSetId: 'action-set-1'},
    capabilityDigest: 'capability-digest',
    policyDigest: 'policy-digest',
    rootWorkflowRunId: workflowRunId,
    workflowRunId,
    workflowName: 'action-workflow',
    stepId: 'publish',
    stepPath: ['publish'],
    executionEpoch: 1,
    executionPhase: 'source' as const,
    leaseToken: 'lease-1',
    executableDigest: 'action-digest',
    inputDigest: 'action-digest',
  };
}

function actionApprovalPayload(workflowRunId: string) {
  return {
    kind: 'action_approval',
    workflowRunId,
    workflowName: 'action-workflow',
    actionSetId: 'action-set-1',
    actionName: 'example.publishReport',
    level: 'critical',
    args: {
      actionDigest: 'action-digest',
      actions: [{id: 'publish', operation: 'example.publishReport'}],
    },
  };
}
