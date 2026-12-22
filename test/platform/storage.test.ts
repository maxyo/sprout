import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {DataSource} from 'typeorm';
import {z} from 'zod';
import {initDataSource} from '../../src/platform/persistence/data-source';
import {RunEntity} from '../../src/platform/persistence/entities/run.entity';
import {
  AgentRunCompletionOutboxEntity,
} from '../../src/features/agents/runtime/agent-run-completion-outbox.entity';
import {AgentActionEventEntity} from '../../src/platform/persistence/entities/agent-action-event.entity';
import {RunRepository} from '../../src/platform/persistence/repositories/run.repository';
import {ToolCallLogEntity} from '../../src/platform/persistence/entities/tool-call-log.entity';
import {ToolCallLogRepository} from '../../src/platform/persistence/repositories/tool-call-log.repository';
import {AgentActionEventService} from '../../src/features/agents/llm/actions/agent-action-event.service';
import type {LlmExecutionEvent} from '../../src/features/agents/llm/executors/cli/stream-events';
import type {McpToolDefinition} from '../../src/features/mcp/contracts/mcp-tool.types';
import {RunPromptMetadataV1Schema} from '../../src/features/agents/llm/run-prompt-metadata';
import {WorkflowProviderAttemptEntity} from '../../src/features/workflows/entities/workflow-recovery-state.entities';
import {WorkflowRunEntity} from '../../src/features/workflows/entities/workflow-run.entity';
import {catalogWorkflowRunFixture} from '../helpers/workflow-run.fixture';

void test('RunRepository persists and queries records', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-db-'));
  const dbPath = path.join(tmpDir, 'tasks.sqlite');

  const dataSource = await initDataSource(dbPath);
  const runRepository = new RunRepository(dataSource.getRepository(RunEntity));
  const toolCallLogRepository = new ToolCallLogRepository(dataSource.getRepository(ToolCallLogEntity));
  const actionEventService = new AgentActionEventService(dataSource.getRepository(AgentActionEventEntity));
  const runEntityRepository = dataSource.getRepository(RunEntity);

  const run = await runRepository.createRun('worker', 'agent', 'session-1', 'ABC-1');
  assert.equal(run.status, 'running');
  assert.equal(run.promptMetadataJson, null);

  const runWithNormalizedSessionId = await runRepository.createRun('worker', 'agent', '   ', 'ABC-3');
  assert.equal(runWithNormalizedSessionId.sessionId, null);

  await runRepository.finishRun(run.id, 'completed', 'session-2', {
    inputTokens: 101,
    cachedInputTokens: 55,
    outputTokens: 46,
  }, null, {
    status: 'fallback', accuracy: 'catalog', currency: 'USD', provider: 'codex', model: 'gpt-test',
    apiModel: 'gpt-test', pricingVersion: 'v1', effectiveFrom: '2026-01-01T00:00:00.000Z',
    effectiveUntil: null, source: 'verified catalog', fallbackReason: 'endpoint unavailable',
    inputCost: 0.0001, cachedInputCost: 0.00001, outputCost: 0.0002, totalCost: 0.00031,
  });
  await runRepository.finishRun(runWithNormalizedSessionId.id, 'completed', '   ', null);

  const durableRun = await runRepository.createRun('assistant', 'direct', null);
  await runRepository.finishRun(
    durableRun.id,
    'completed',
    'continuation-1',
    null,
    'answer',
    null,
    null,
    '{"result":"answer"}',
  );
  const durableCompletion = await dataSource.getRepository(AgentRunCompletionOutboxEntity)
    .findOneByOrFail({runId: durableRun.id});
  assert.equal(durableCompletion.payloadJson, '{"result":"answer"}');

  const rolledBackRun = await runRepository.createRun('assistant', 'direct', null);
  await assert.rejects(
    runRepository.finishRun(
      rolledBackRun.id,
      'completed',
      null,
      null,
      'must roll back',
      null,
      null,
      'plaintext is forbidden',
    ),
  );
  assert.equal(
    (await runEntityRepository.findOneByOrFail({id: rolledBackRun.id})).status,
    'running',
  );

  const runWithNormalizedSessionIdAfterFinish = await runEntityRepository.findOneByOrFail({
    id: runWithNormalizedSessionId.id,
  });
  assert.equal(runWithNormalizedSessionIdAfterFinish.sessionId, null);

  const latest = await runRepository.findLatestByAgent('worker', 'ABC-1');
  assert.equal(latest?.status, 'completed');
  assert.equal(latest?.sessionId, 'session-2');
  assert.equal(latest?.scopeSource, 'jira');
  assert.equal(latest?.scopeId, 'jira:ABC-1');
  assert.equal(latest?.inputTokens, 101);
  assert.match(latest?.pricingAttributionJson ?? '', /"pricingVersion":"v1"/);
  assert.equal(latest?.cachedInputTokens, 55);
  assert.equal(latest?.outputTokens, 46);

  const byScope = await runRepository.findLatestByAgent('worker', undefined, 'jira:ABC-1', 'jira');
  assert.equal(byScope?.id, latest?.id);

  const chronologicalOlder = await runRepository.createRun(
    'chronological-worker',
    'direct',
    null,
    undefined,
    'manual:chronology',
    'manual',
  );
  const chronologicalNewer = await runRepository.createRun(
    'chronological-worker',
    'direct',
    null,
    undefined,
    'manual:chronology',
    'manual',
  );
  await runEntityRepository.update(chronologicalOlder.id, {
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  });
  await runEntityRepository.update(chronologicalNewer.id, {
    createdAt: new Date('2026-01-01T00:01:00.000Z'),
  });
  await runEntityRepository.update(chronologicalOlder.id, {
    memoryFormationAdmissionStatus: 'skipped',
  });
  assert.equal(
    (await runRepository.findLatestByAgent(
      'chronological-worker',
      undefined,
      'manual:chronology',
      'manual',
    ))?.id,
    chronologicalNewer.id,
    'lifecycle updates on an older run must not make it the previous conversation turn',
  );

  const slackScopedRun = await runRepository.createRun('worker', 'agent', 'session-slack-1', undefined, 'slack:C123:1731000000.111');
  assert.equal(slackScopedRun.scopeId, 'slack:C123:1731000000.111');
  assert.equal(slackScopedRun.scopeSource, 'slack');

  const manualScopedRun = await runRepository.createRun('worker', 'agent', 'session-manual-1', undefined, 'manual-scope');
  assert.equal(manualScopedRun.scopeSource, 'manual');

  const issueScopedRun = await runRepository.createRun('worker', 'agent', 'session-issue-2', 'ABC-2');
  const fallbackByIssue = await runRepository.findLatestByAgent('worker', 'ABC-2', 'slack:missing', 'slack');
  assert.equal(fallbackByIssue?.id, issueScopedRun.id);

  const scopeIdOnlyRun = await runEntityRepository.save(runEntityRepository.create({
    agent: 'worker',
    mode: 'agent',
    sessionId: 'session-scope-only',
    issueKey: null,
    scopeId: 'slack:C999:1731000000.999',
    scopeSource: null,
    status: 'completed',
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
  }));
  const fallbackByScopeIdOnly = await runRepository.findLatestByAgent(
    'worker',
    undefined,
    'slack:C999:1731000000.999',
    'slack',
  );
  assert.equal(fallbackByScopeIdOnly?.id, scopeIdOnlyRun.id);

  const agentOnlyRun = await runRepository.createRun('worker', 'agent', 'session-agent-only');
  assert.equal(agentOnlyRun.scopeId, null);
  assert.equal(agentOnlyRun.scopeSource, null);
  const fallbackByAgent = await runRepository.findLatestByAgent('worker');
  assert.equal(fallbackByAgent, null);

  const credentialTrackedRun = await runRepository.createRun(
    'worker',
    'agent',
    'session-credential-tracked',
    undefined,
    'slack:C123:1731000000.111',
    'slack',
    null,
    null,
    'codex',
    'U-owner',
    'team',
  );
  assert.equal(credentialTrackedRun.llmCredentialOwnerUserId, 'U-owner');
  assert.equal(credentialTrackedRun.llmCredentialSource, 'team');
  assert.equal(credentialTrackedRun.mode, 'agent');

  const promptMetadata = RunPromptMetadataV1Schema.parse({
    schemaVersion: 1,
    appRevision: 'revision-42',
    systemPrompt: {sha256: 'a'.repeat(64), charCount: 120},
    responseContract: {sha256: 'b'.repeat(64), charCount: 80, source: 'explicit'},
    compiledInstructions: {sha256: 'c'.repeat(64), charCount: 221},
  });
  assert.equal(RunPromptMetadataV1Schema.safeParse({...promptMetadata, rawPrompt: 'secret'}).success, false);
  const workflowRun = await runRepository.createRun(
    'workflow-child',
    'direct',
    null,
    undefined,
    'workflow:child',
    'workflow',
    null,
    'do work',
    null,
    null,
    null,
    'wf-run-1',
    'gpt-x',
    'high',
    'implement-repository-work-item',
    'developer',
    1,
    promptMetadata,
  );
  assert.equal(workflowRun.model, 'gpt-x');
  assert.equal(workflowRun.reasoningEffort, 'high');
  assert.equal(workflowRun.workflowName, 'implement-repository-work-item');
  assert.equal(workflowRun.workflowNodeId, 'developer');
  assert.equal(workflowRun.workflowStepAttemptId, 1);
  assert.deepEqual(JSON.parse(workflowRun.promptMetadataJson ?? ''), promptMetadata);
  const workflowRuns = await runRepository.findByWorkflowRunId('wf-run-1');
  assert.deepEqual(workflowRuns.map((item) => item.id), [workflowRun.id]);
  await runRepository.finishRun(workflowRun.id, 'completed', null, {
    inputTokens: 100,
    cachedInputTokens: 20,
    outputTokens: 30,
    totalTokens: 130,
    cachedInputStatus: 'actual',
    cachedInputSource: 'cached_input_tokens',
    rawUsage: {input_tokens: 100, cached_input_tokens: 20, output_tokens: 30, total_tokens: 130},
  }, null, {
    status: 'complete', accuracy: 'exact', currency: 'USD', provider: 'codex', model: 'gpt-x',
    apiModel: 'gpt-x', pricingVersion: 'api-v2', effectiveFrom: '2026-02-01T00:00:00.000Z',
    effectiveUntil: null, source: 'official endpoint', fallbackReason: null,
    inputCost: 0.0001, cachedInputCost: 0.00001, outputCost: 0.0003, totalCost: 0.00041,
  });
  const recoveryRun = await runRepository.createRun(
    'recovery-supervisor', 'direct', null, undefined, 'workflow:recovery', 'workflow', null, null,
    'codex', null, null, 'wf-run-1', 'gpt-x', 'high',
    'implement-repository-work-item', 'recovery', null, null, 'recovery_replay',
    'implement-repository-work-item', 'nested-recovery',
  );
  await runRepository.finishRun(recoveryRun.id, 'completed', null, {
    inputTokens: 40,
    cachedInputTokens: 10,
    outputTokens: 20,
    totalTokens: 60,
  }, null, {
    status: 'complete', accuracy: 'exact', currency: 'USD', provider: 'codex', model: 'gpt-x',
    apiModel: 'gpt-x', pricingVersion: 'api-v2', effectiveFrom: '2026-02-01T00:00:00.000Z',
    effectiveUntil: null, source: 'official endpoint', fallbackReason: null,
    inputCost: 0.00004, cachedInputCost: 0.000005, outputCost: 0.0002, totalCost: 0.000245,
  });
  const persistedUsage = await runEntityRepository.findOneByOrFail({id: workflowRun.id});
  assert.equal(persistedUsage.totalTokens, 130);
  assert.equal(persistedUsage.cachedInputStatus, 'actual');
  assert.equal(persistedUsage.cachedInputSource, 'cached_input_tokens');
  assert.match(persistedUsage.tokenUsageRawJson ?? '', /cached_input_tokens/);

  await toolCallLogRepository.record({
    runId: workflowRun.id,
    workflowRunId: 'wf-run-1',
    agentName: 'workflow',
    toolName: 'get_issue',
    params: '{"key":"ABC-1"}',
    response: '{"ok":true}',
    status: 'success',
  });
  await toolCallLogRepository.record({
    runId: null,
    workflowRunId: null,
    agentName: 'assistant',
    toolName: 'unrelated',
    params: null,
    response: null,
    status: 'success',
  });
  const workflowToolCalls = await toolCallLogRepository.findByWorkflowRunId('wf-run-1');
  assert.equal(workflowToolCalls.length, 1);
  assert.equal(workflowToolCalls[0]?.toolName, 'get_issue');
  assert.equal(workflowToolCalls[0]?.workflowRunId, 'wf-run-1');

  const actionEvents: LlmExecutionEvent[] = [
    {
      kind: 'session_started',
      provider: 'codex',
      timestamp: '2026-01-01T00:00:00.000Z',
      raw: {token: 'raw-secret'},
      sessionId: 'session-action',
    },
    {
      kind: 'reasoning',
      provider: 'codex',
      timestamp: '2026-01-01T00:00:01.000Z',
      raw: {text: 'hidden'},
      text: 'hidden reasoning',
    },
    {
      kind: 'tool_call_started',
      provider: 'codex',
      timestamp: '2026-01-01T00:00:02.000Z',
      raw: {token: 'raw-tool-secret'},
      toolKind: 'mcp_tool_call',
      toolName: 'get_issue',
      toolId: 'tool-1',
      input: {issueKey: 'ABC-1', token: 'tool-secret'},
      mcpIdentity: {server: 'sprout', operation: 'get_issue'},
    },
    {
      kind: 'agent_message',
      provider: 'codex',
      timestamp: '2026-01-01T00:00:03.000Z',
      raw: {},
      text: 'Authorization: Bearer secret-token',
    },
    {
      kind: 'result_envelope',
      provider: 'codex',
      timestamp: '2026-01-01T00:00:04.000Z',
      raw: {},
      isError: false,
      finalText: 'done',
      sessionId: 'session-action',
      tokenUsage: {inputTokens: 3, cachedInputTokens: 1, outputTokens: 2},
    },
  ];
  await actionEventService.recordLlmEvents({
    workflowRunId: 'wf-run-1',
    runId: workflowRun.id,
    agentName: 'workflow-child',
    events: actionEvents,
    toolDefinitions: [{
      name: 'get_issue',
      description: 'Read a test issue',
      parameters: z.unknown(),
      redaction: {input: ['token']},
      async handler(input: unknown): Promise<unknown> {
        return input;
      },
    } satisfies McpToolDefinition],
  });
  const actionPage = await actionEventService.list({workflowRunId: 'wf-run-1', limit: 10});
  assert.equal(actionPage.totalCount, 4);
  assert.deepEqual(actionPage.events.map((event) => event.kind), [
    'session_started',
    'tool_call_started',
    'agent_message',
    'result_envelope',
  ]);
  assert.deepEqual(actionPage.events[1]?.input, {issueKey: 'ABC-1', token: '[REDACTED]'});
  assert.deepEqual(actionPage.events[1]?.metadata, {server: 'sprout', operation: 'get_issue'});
  assert.equal(actionPage.events[2]?.text, 'Authorization: Bearer [REDACTED]');
  assert.equal(actionPage.events[3]?.tokenUsage?.outputTokens, 2);
  const actionCounts = await actionEventService.countByKind('wf-run-1');
  assert.equal(actionPage.events.some((event) => (event.kind as string) === 'reasoning'), false);
  assert.equal(actionCounts.find((item) => item.kind === 'tool_call_started')?.count, 1);

  await dataSource.destroy();
  assert.equal(fs.existsSync(dbPath), true);
});

void test('RunRepository aggregates only exactly linked provider attempts and rejects inconsistent linkage', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-provider-trace-'));
  const dataSource = await initDataSource(path.join(tmpDir, 'trace.sqlite'));
  try {
    await insertExactTraceWorkflowRuntime(dataSource, 'wf-provider-trace', 'budget');
    const runRepository = new RunRepository(dataSource.getRepository(RunEntity));
    const finalRun = await runRepository.createRun(
      'final-agent', 'direct', null, undefined, undefined, undefined, null, null, 'codex', null, null,
      'wf-provider-trace', 'gpt-x', null, 'workflow', 'final', null, null, 'source', 'workflow', 'workflow',
    );
    await runRepository.finishRun(finalRun.id, 'completed', null, {
      inputTokens: 10, cachedInputTokens: 1, outputTokens: 2, totalTokens: 12,
    }, null, {
      status: 'complete', accuracy: 'exact', currency: 'USD', provider: 'codex', model: 'gpt-x', apiModel: 'gpt-x',
      pricingVersion: 'test', effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveUntil: null, source: 'test',
      fallbackReason: null, inputCost: 0.004, cachedInputCost: 0.001, outputCost: 0.005, totalCost: 0.01,
    });
    const unfinishedRun = await runRepository.createRun(
      'unfinished-agent', 'direct', null, undefined, undefined, undefined, null, null, 'codex', null, null,
      'wf-provider-trace', 'gpt-x', null, 'workflow', 'unfinished', null, null, 'source', 'workflow', 'workflow',
    );
    const attempts = dataSource.getRepository(WorkflowProviderAttemptEntity);
    const exactAttempt = (
      id: string,
      agentRunId: number | null,
      inputTokens: number,
      cachedInputTokens: number,
      outputTokens: number,
      totalTokens: number,
      costNanoUsd: number,
    ) => attempts.create({
      id,
      workflowRunId: 'wf-provider-trace',
      executionEpoch: 1,
      leaseToken: 'trace-lease',
      stepId: id,
      stepAttempt: 1,
      agentRunId,
      budgetAccountId: 'budget',
      executionPhase: 'source',
      turn: 1,
      retry: 0,
      provider: 'codex',
      model: 'gpt-x',
      pricingStatus: 'priced',
      reservedTokens: totalTokens,
      reservedCostNanoUsd: costNanoUsd,
      actualTokens: totalTokens,
      actualInputTokens: inputTokens,
      actualCachedInputTokens: cachedInputTokens,
      actualOutputTokens: outputTokens,
      actualCostNanoUsd: costNanoUsd,
      status: 'settled' as const,
      denialReason: null,
      quotaReservationsJson: null,
      settledAt: new Date(),
    });
    await attempts.save([
      exactAttempt('represented', finalRun.id, 10, 1, 2, 12, 10_000_000),
      exactAttempt('unfinished', unfinishedRun.id, 20, 2, 3, 23, 20_000_000),
    ]);

    await runRepository.createRun(
      'pre-provider-failure', 'direct', null, undefined, undefined, undefined, null, null, 'codex', null, null,
      'wf-provider-trace', 'gpt-x', null, 'workflow', 'pre-provider-failure', null, null, 'source', 'workflow', 'workflow',
    );

    assert.deepEqual(await runRepository.aggregateWorkflowTraceUsage('wf-provider-trace'), [{
      executionPhase: 'source', runCount: 3, meteredRunCount: 2,
      inputKnownRunCount: 2, cachedInputKnownRunCount: 2, outputKnownRunCount: 2,
      totalKnownRunCount: 2, completeUsageRunCount: 2,
      inputTokens: 30, cachedInputTokens: 3, outputTokens: 5, totalTokens: 35,
      pricedRunCount: 2, estimatedApiCostUsd: 0.03,
    }]);

    await attempts.save(exactAttempt(
      'unlinked-settled',
      null,
      1_000,
      100,
      200,
      1_200,
      1_000_000_000,
    ));
    await assert.rejects(
      () => runRepository.aggregateWorkflowTraceUsage('wf-provider-trace'),
      /exact workflow trace linkage is inconsistent.*unlinkedSettledCount=1/iu,
    );
  } finally {
    await dataSource.destroy();
  }
});

async function insertExactTraceWorkflowRuntime(
    dataSource: DataSource,
    workflowRunId: string,
    budgetAccountId: string,
): Promise<void> {
  const workflowName = `${workflowRunId}-workflow`;
  const now = new Date();
  await dataSource.getRepository(WorkflowRunEntity).save(catalogWorkflowRunFixture({
    id: workflowRunId,
    workflowName,
    scope: 'personal',
    ownerUserId: 'trace-user',
    direction: null,
    createdByUserId: 'trace-user',
    leaseOwnerId: 'trace-worker',
    executionEpoch: 1,
    leaseToken: 'trace-lease',
    executionPhase: 'source',
    launchExecutableDigest: 'sha256:graph',
    launchInputDigest: 'sha256:input',
    launchCapabilityDigest: 'sha256:capabilities',
    launchPolicyDigest: 'sha256:policy',
    heartbeatAt: now,
    lockExpiresAt: new Date(Date.now() + 60_000),
    status: 'running',
    workflowConfigJson: '{}',
    inputsJson: '{}',
    callerContextJson: '{}',
    connectionBindingsJson: '{}',
    runtimePolicyJson: '{}',
    resultEnvelopeJson: '{}',
    completionSequence: 0,
    startedAt: now,
  }));
  await dataSource.query(
    `INSERT INTO "workflow_budget_accounts" (
        "id",
        "workflowRunId",
        "maxTokens",
        "maxCostNanoUsd",
        "maxActiveWallClockMs",
        "maxCalendarAgeMs",
        "maxLlmTurns",
        "maxToolCalls",
        "maxAgentCalls"
     ) VALUES (?, ?, 10000, 2000000000, 60000, 60000, 100, 100, 100)`,
    [budgetAccountId, workflowRunId],
  );
}
