import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import {DataSource} from 'typeorm';
import {DB_ENTITIES} from '../../../src/platform/persistence/schema';
import {databaseMigrationGlob} from '../../../src/platform/persistence/migration-source';
import {AddPanelAnalytics1789000100000} from '../../../src/platform/persistence/migrations/1789000100000-add-panel-analytics';
import {RunEntity} from '../../../src/platform/persistence/entities/run.entity';
import {RunRepository} from '../../../src/platform/persistence/repositories/run.repository';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {WorkflowBudgetAccountEntity, WorkflowProviderAttemptEntity} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {WorkflowRunRelationEntity} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {MemoryFormationJobEntity} from '../../../src/features/memory/formation/memory-formation-job.entity';
import {ConversationTurnQueueEntity} from '../../../src/features/channels/core/queue/conversation-turn-queue.entity';
import {LlmContinuationEntity} from '../../../src/platform/persistence/entities/llm-continuation.entity';
import {PanelAnalyticsService, calendarBucket} from '../../../src/features/panel/analytics/panel-analytics.service';
import {PanelAnalyticsQuerySchema} from '../../../src/features/panel/analytics/panel-analytics.contracts';
import {directProviderUsageHooks, reconcileInterruptedDirectProviderUsage} from '../../../src/platform/persistence/direct-provider-usage';
import {PanelAnalyticsMaintenanceService} from '../../../src/features/panel/analytics/panel-analytics-maintenance.service';
import {ApiTokenPricingService} from '../../../src/features/agents/llm/api-token-pricing.service';
import {ApiTokenPricingSchema} from '../../../src/features/agents/llm/internal/api-token-pricing';
import {OpenAiEmbeddingProvider, OpenAiEmbeddingClient} from '../../../src/features/memory/embedding/openai-embedding.provider';
import {Secret} from '../../../src/platform/config/config-value';
import type {AppConfig} from '../../../src/platform/config/app.config';
import {catalogWorkflowRunFixture} from '../../helpers/workflow-run.fixture';

async function database(): Promise<DataSource> {
    return new DataSource({
        type: 'better-sqlite3', database: ':memory:', entities: DB_ENTITIES,
        migrations: [databaseMigrationGlob()], migrationsRun: true, synchronize: false,
    }).initialize();
}

void test('all-unpriced usage is unknown, empty usage is zero, mixed usage keeps only the known subtotal', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    const analytics = new PanelAnalyticsService(db);
    assert.equal((await analytics.totals(query())).estimatedCostUsd, 0);
    await agent(db);
    assert.equal((await analytics.totals(query())).estimatedCostUsd, null);
    const series = await analytics.timeseries({...query(), bucket: 'day', timezone: 'UTC'});
    assert.equal(series.items[0]?.usage.estimatedCostUsd, null);
    const priced = await agent(db);
    await db.query('UPDATE panel_usage_facts SET estimatedCostNanoUsd = 123000000 WHERE agentRunId = ?', [priced.id]);
    const mixed = await analytics.totals(query());
    assert.equal(mixed.estimatedCostUsd, 0.123);
    assert.equal(mixed.unpricedRecords, 1);
});

void test('interrupted direct reservations become unknown without releasing possible charges or closing live attempts', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    const run = await agent(db, {status: 'running', finishedAt: null});
    const hooks = directProviderUsageHooks(db, {agent: 'assistant', mode: 'direct', parentRunId: run.id});
    const input = {provider: 'codex', model: 'gpt-5.6-sol', reasoningEffort: null,
        mode: 'direct' as const, maxInputTokens: null, maxOutputTokens: null, retry: 0};
    const old = await hooks.reserve(input);
    const live = await hooks.reserve(input);
    const released = await hooks.reserve(input);
    await hooks.release(released.attemptId);
    await db.query("UPDATE panel_usage_facts SET occurredAt = datetime('now', '-1 day') WHERE id = ?", [old.attemptId]);
    await reconcileInterruptedDirectProviderUsage(db, new Date(Date.now() - 60_000));
    await reconcileInterruptedDirectProviderUsage(db, new Date(Date.now() - 60_000));
    const rows = await db.query<Array<{id: string; status: string; calls: number; totalTokens: number | null}>>(
        'SELECT id, status, calls, totalTokens FROM panel_usage_facts',
    );
    assert.deepEqual(rows.find((row) => row.id === old.attemptId), {id: old.attemptId, status: 'charged_unknown', calls: 1, totalTokens: null});
    assert.equal(rows.find((row) => row.id === live.attemptId)?.status, 'reserved');
    assert.equal(rows.find((row) => row.id === released.attemptId)?.status, 'released');
});

void test('analytics maintenance retries unavailable prices and prices agent facts after a catalog update', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    const run = await agent(db, {model: 'gpt-6-astra', inputTokens: 100, cachedInputTokens: 40, outputTokens: 20});
    await db.query("UPDATE panel_usage_facts SET pricingStatus = 'unavailable' WHERE agentRunId = ?", [run.id]);
    const pricing = new ApiTokenPricingService({llmApiTokenPricing: []} as unknown as AppConfig);
    const maintenance = new PanelAnalyticsMaintenanceService(db, pricing);
    await maintenance.maintain();
    const usage = await new PanelAnalyticsService(db).totals(query());
    assert.equal(usage.estimatedCostUsd, 0.00164);
    assert.equal(usage.unpricedRecords, 0);
});

void test('analytics backfill preserves the source run reasoning variant and leaves unrecoverable variants unpriced', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    const tokens = {inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0, totalTokens: 1_000_000};
    const high = await agent(db, {...tokens, reasoningEffort: 'high'});
    const normal = await agent(db, {...tokens, reasoningEffort: null});
    const orphan = await agent(db, {...tokens, reasoningEffort: 'high'});
    await db.getRepository(RunEntity).delete(orphan.id);
    const directRun = await agent(db, {...tokens, reasoningEffort: 'high'});
    const hooks = directProviderUsageHooks(db, {agent: 'assistant', mode: 'direct', parentRunId: directRun.id});
    const direct = await hooks.reserve({provider: 'openai', model: 'gpt-test', reasoningEffort: 'high',
        mode: 'direct', maxInputTokens: null, maxOutputTokens: null, retry: 0});
    await hooks.settle(direct.attemptId, tokens);
    const otherModel = await hooks.reserve({provider: 'codex', model: 'gpt-other', reasoningEffort: null,
        mode: 'direct', maxInputTokens: null, maxOutputTokens: null, retry: 1});
    await hooks.settle(otherModel.attemptId, tokens);
    const pricing = new ApiTokenPricingService({llmApiTokenPricing: ApiTokenPricingSchema.parse([
        {provider: 'codex', model: 'gpt-test', inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 0},
        {provider: 'codex', model: 'gpt-test', reasoningEffort: 'high', inputUsdPerMillion: 9, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 0},
        {provider: 'codex', model: 'gpt-other', inputUsdPerMillion: 2, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 0},
    ])} as unknown as AppConfig);
    const maintenance = new PanelAnalyticsMaintenanceService(db, pricing);
    await maintenance.maintain();
    await maintenance.maintain();
    const rows = await db.query<Array<{id: string; estimatedCostNanoUsd: number | null}>>(
        'SELECT id, estimatedCostNanoUsd FROM panel_usage_facts',
    );
    const costs = new Map(rows.map((row) => [row.id, row.estimatedCostNanoUsd]));
    assert.equal(costs.get(`run:${high.id}`), 9_000_000_000);
    assert.equal(costs.get(`run:${normal.id}`), 1_000_000_000);
    assert.equal(costs.get(`run:${orphan.id}`), null);
    assert.equal(costs.get(direct.attemptId), 9_000_000_000);
    assert.equal(costs.get(otherModel.attemptId), null);
});

void test('direct pricing uses the dispatched model and the reservation date', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    const run = await agent(db);
    const pricing = new ApiTokenPricingService({llmApiTokenPricing: []} as unknown as AppConfig);
    const hooks = directProviderUsageHooks(db, {
        agent: 'assistant', mode: 'direct', provider: 'codex', model: 'gpt-5.6-terra', parentRunId: run.id,
    }, pricing);
    const attempt = await hooks.reserve({provider: 'codex', model: 'gpt-5.6-sol', reasoningEffort: null,
        mode: 'direct', maxInputTokens: null, maxOutputTokens: null, retry: 0});
    await db.query('UPDATE panel_usage_facts SET occurredAt = ? WHERE id = ?', ['2026-08-22T00:00:00.000Z', attempt.attemptId]);
    await hooks.settle(attempt.attemptId, {inputTokens: 1000, cachedInputTokens: 0, outputTokens: 0});
    const rows = await db.query<Array<{estimatedCostNanoUsd: number}>>('SELECT estimatedCostNanoUsd FROM panel_usage_facts WHERE id = ?', [attempt.attemptId]);
    assert.equal(rows[0]?.estimatedCostNanoUsd, 4_000_000);
});

function query(extra: Record<string, unknown> = {}) {
    return PanelAnalyticsQuerySchema.parse({
        from: new Date(Date.now() - 86400000).toISOString(),
        to: new Date(Date.now() + 86400000).toISOString(), ...extra,
    });
}

async function agent(dataSource: DataSource, extra: Partial<RunEntity> = {}): Promise<RunEntity> {
    return dataSource.getRepository(RunEntity).save({
        agent: 'assistant', provider: 'codex', model: 'gpt-test', mode: 'direct',
        status: 'completed', principalUserId: 'initiator', teamId: 'original-team',
        llmCredentialOwnerUserId: 'payer', llmCredentialSource: 'team',
        inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, totalTokens: 120,
        createdAt: new Date(), finishedAt: new Date(), ...extra,
    });
}

async function workflow(dataSource: DataSource, id: string): Promise<void> {
    await dataSource.getRepository(WorkflowRunEntity).save(catalogWorkflowRunFixture({
        id, workflowName: 'review', createdByUserId: 'initiator', startedAt: new Date(),
        callerContextJson: JSON.stringify({teamId: 'original-team'}), createdAt: new Date(),
        conversationTraceId: 'slack:workspace:channel:thread',
    }));
    await dataSource.getRepository(WorkflowBudgetAccountEntity).save({
        id: 'budget:' + id, workflowRunId: id, maxTokens: 0, maxCostNanoUsd: 0,
        maxActiveWallClockMs: 0, maxCalendarAgeMs: 0, maxLlmTurns: 0, maxToolCalls: 0,
        maxAgentCalls: 0, usedTokens: 99999, usedCostNanoUsd: 99999,
    });
}

async function attempt(dataSource: DataSource, id: string, runId: number, status: 'settled' | 'released' | 'charged_unknown', retry: number) {
    await dataSource.getRepository(WorkflowProviderAttemptEntity).save({
        id, workflowRunId: 'workflow', agentRunId: runId, budgetAccountId: 'budget:workflow',
        executionEpoch: 1, leaseToken: 'lease', stepId: 'audit', stepAttempt: 1,
        executionPhase: 'source', turn: 0, retry, provider: 'codex', model: 'gpt-test',
        pricingStatus: status === 'settled' ? 'priced' : 'unpriced', reservedTokens: 0, reservedCostNanoUsd: 0,
        status, actualInputTokens: status === 'settled' ? 10 : null,
        actualCachedInputTokens: status === 'settled' ? 4 : null,
        actualOutputTokens: status === 'settled' ? 2 : null,
        actualTokens: status === 'settled' ? 12 : null,
        actualCostNanoUsd: status === 'settled' ? 1000000 : null,
        settledAt: new Date(), createdAt: new Date(),
    });
}

void test('workflow provider attempts replace run totals and ignore rolled-up budget totals', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    await workflow(db, 'workflow');
    const run = await agent(db, {workflowRunId: 'workflow', workflowNodeId: 'audit', rootWorkflowName: 'review'});
    const analytics = new PanelAnalyticsService(db);
    assert.equal((await analytics.totals(query())).totalTokens, 120);
    await attempt(db, 'first', run.id, 'settled', 0);
    await attempt(db, 'released', run.id, 'released', 1);
    await attempt(db, 'unknown', run.id, 'charged_unknown', 2);
    await db.getRepository(RunEntity).update(run.id, {response: 'finished', sessionId: 'new-session'});
    const usage = await analytics.totals(query());
    assert.equal(usage.totalTokens, 12);
    assert.equal(usage.cachedInputTokens, 4);
    assert.equal(usage.inputTokens + usage.outputTokens, 12);
    assert.equal(usage.estimatedCostUsd, 0.001);
    assert.equal(usage.calls, 2);
    assert.equal(usage.unknownRecords, 1);
    assert.equal((await analytics.totals(query({sessionId: 'new-session'}))).totalTokens, 12);
    assert.equal((await analytics.totals(query({userId: 'payer'}))).totalTokens, 0);
    assert.equal((await analytics.totals(query({payerId: 'payer'}))).totalTokens, 12);
    assert.equal((await analytics.summary(query())).workflows.total, 1);
    assert.equal((await analytics.usage(query())).items.some((row) => row.sourceType === 'agent_run'), false);
});

void test('migration backfill is idempotent and durable provider usage survives source deletion', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    await workflow(db, 'workflow');
    const run = await agent(db, {workflowRunId: 'workflow', rootWorkflowName: 'review'});
    await attempt(db, 'first', run.id, 'settled', 0);
    const migration = new AddPanelAnalytics1789000100000();
    const runner = db.createQueryRunner();
    await migration.up(runner);
    await migration.up(runner);
    await runner.release();
    const analytics = new PanelAnalyticsService(db);
    assert.equal((await analytics.totals(query())).totalTokens, 12);
    await db.query('DELETE FROM workflow_provider_attempts');
    await db.getRepository(RunEntity).update(run.id, {response: 'updated after provider cleanup'});
    assert.equal((await analytics.totals(query())).totalTokens, 12);
    const replayRunner = db.createQueryRunner();
    await migration.up(replayRunner);
    await replayRunner.release();
    assert.equal((await analytics.totals(query())).totalTokens, 12);
    await db.query('DELETE FROM runs');
    assert.equal((await analytics.totals(query())).totalTokens, 12);
});

void test('workflow counts and actual errors follow provider and payer filters through descendant runs', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    await workflow(db, 'root');
    await workflow(db, 'child');
    await workflow(db, 'unrelated');
    await db.getRepository(WorkflowRunRelationEntity).save({id: 'relation', parentWorkflowRunId: 'root', childWorkflowRunId: 'child', stepId: 'invoke', parentExecutionEpoch: 1, childExecutionEpoch: 1, status: 'active'});
    await agent(db, {workflowRunId: 'child', rootWorkflowName: 'review', model: 'nested-model', llmCredentialOwnerUserId: 'nested-payer'});
    await db.getRepository(WorkflowRunEntity).update('root', {status: 'recovery_required', error: 'password=secret-value', finishedAt: null});
    const analytics = new PanelAnalyticsService(db);
    assert.equal((await analytics.summary(query())).workflows.total, 2);
    assert.equal((await analytics.summary(query({model: 'nested-model', payerId: 'nested-payer'}))).workflows.total, 1);
    assert.equal((await analytics.summary(query({payerId: 'not-the-payer'}))).workflows.total, 0);
    const errors = await analytics.errors(query({model: 'nested-model'}));
    assert.equal(errors.items.length, 1);
    assert.equal(errors.items[0].exampleRunId, 'root');
    assert.equal(errors.items[0].count, 1);
    assert.ok(errors.items[0].lastSeenAt);
    assert.equal(errors.items[0].message?.includes('secret-value'), false);
});

void test('direct API usage counts each dispatch once and includes failed unknown attempts', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    const run = await agent(db);
    const hooks = directProviderUsageHooks(db, {
        agent: 'assistant', mode: 'direct', provider: 'codex', model: 'gpt-test',
        userId: 'initiator', teamId: 'original-team', llmCredentialOwnerUserId: 'payer',
        parentRunId: run.id, scopeSource: 'slack', scopeId: 'slack:workspace:channel:thread',
    });
    const reservation = {provider: 'codex', model: 'gpt-test', reasoningEffort: null,
        mode: 'direct' as const, maxInputTokens: null, maxOutputTokens: null, retry: 0};
    const first = await hooks.reserve(reservation);
    await hooks.settle(first.attemptId, {inputTokens: 5, cachedInputTokens: 2, outputTokens: 3});
    await hooks.settle(first.attemptId, {inputTokens: 5, cachedInputTokens: 2, outputTokens: 3});
    const second = await hooks.reserve({...reservation, retry: 1});
    await hooks.chargeUnknown(second.attemptId);
    const third = await hooks.reserve({...reservation, retry: 2});
    await hooks.release(third.attemptId);
    await new RunRepository(db.getRepository(RunEntity)).finishRun(run.id, 'completed', 'session-result', {
        inputTokens: 500, cachedInputTokens: 200, outputTokens: 300,
    });
    const analytics = new PanelAnalyticsService(db);
    const usage = await analytics.totals(query());
    assert.equal(usage.totalTokens, 8);
    assert.equal(usage.calls, 2);
    assert.equal(usage.unknownRecords, 1);
    assert.equal((await analytics.totals(query({sessionId: 'session-result'}))).totalTokens, 8);
    assert.equal((await analytics.breakdown({...query(), dimension: 'user'})).items[0].key, 'initiator');
});

void test('formation phases retain usage after source-job cleanup', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    const run = await agent(db);
    const now = new Date();
    await db.getRepository(MemoryFormationJobEntity).save({
        id: 'formation-job', jobKind: 'turn', observationKey: 'observation', curatorVersion: 'v1',
        extractionModel: 'gpt-test', reconcileModel: 'gpt-test', sourceRunId: run.id,
        sourceAgentName: 'assistant', formationPolicyJson: '{}', teamId: 'original-team',
        sourceProvider: 'openai', sourceModel: 'gpt-test', requestingUserId: 'initiator',
        credentialOwnerUserId: 'payer', credentialSource: 'team', memoryDefinitionDigest: 'digest',
        status: 'failed', attempts: 1, availableAt: now, expiresAt: now, finishedAt: now,
        evidenceRegistryJson: '{}', phaseTelemetryJson: JSON.stringify({
            version: 1, complete: true, truncated: false,
            phases: [{jobId: 'formation-job', attempt: 1, leaseEpoch: 1, phase: 'extraction',
                status: 'completed', provider: 'openai', model: 'gpt-test',
                tokens: {input: 20, cachedInput: 10, output: 5}, tokenUsageComplete: true,
                modelCallCount: 2, modelCallCountComplete: true, repairCount: 1,
                startedAt: now.toISOString(), finishedAt: now.toISOString(), durationMs: 0, errorCode: null}],
        }),
    });
    const analytics = new PanelAnalyticsService(db);
    assert.equal((await analytics.totals(query({kind: 'formation'}))).totalTokens, 25);
    const before = (await analytics.usage(query({kind: 'formation'}))).items[0];
    assert.equal(before.status, 'completed');
    assert.equal(before.formation?.jobStatus, 'failed');
    assert.equal(before.formation.validationIssues, null);
    const issues = [{path: '$.candidates[0].dataJson', code: 'schema_invalid_type', expected: 'the declared field type'}];
    await db.query(`UPDATE memory_formation_jobs SET
        phaseTelemetryJson = json_set(phaseTelemetryJson, '$.phases[0].status', 'failed',
            '$.phases[0].errorCode', 'memory_formation_curator_output_invalid',
            '$.phases[0].validationIssues', json(?)),
        sourceMaterialJson = ? WHERE id = ?`,
    [JSON.stringify(issues), JSON.stringify({raw: 'never-expose-source'}), 'formation-job']);
    const settledPhase = {jobId: 'formation-job', attempt: 2, leaseEpoch: 2, phase: 'extraction',
        status: 'completed', provider: 'openai', model: 'gpt-test',
        tokens: {input: 0, cachedInput: 0, output: 0}, tokenUsageComplete: true,
        modelCallCount: 1, modelCallCountComplete: true, repairCount: 0,
        startedAt: now.toISOString(), finishedAt: now.toISOString(), durationMs: 0, errorCode: null};
    await db.query(`UPDATE memory_formation_jobs SET attempts = 2,
        phaseTelemetryJson = json_insert(phaseTelemetryJson, '$.phases[#]', json(?), '$.phases[#]', json(?)),
        publicationReceiptJson = ?, publicationPlanJson = '{}' WHERE id = ?`,
    [JSON.stringify(settledPhase), JSON.stringify({...settledPhase, phase: 'reconciliation', modelCallCount: 0}),
        JSON.stringify({version: 1, entryCount: 0, invalidatedCount: 0, blockedCount: 1}), 'formation-job']);
    const after = (await analytics.usage(query({kind: 'formation'}))).items.find((item) => item.sourceId.endsWith(':1:1:extraction'));
    assert.ok(after);
    assert.deepEqual(after.formation?.validationIssues, issues);
    assert.equal(after.formation?.receipt?.blockedCount, 1);
    assert.doesNotMatch(JSON.stringify(after.formation), /never-expose-source|raw/);
    await db.query('DELETE FROM memory_formation_jobs');
    const usage = await analytics.totals(query({kind: 'formation'}));
    assert.equal(usage.totalTokens, 25);
    assert.equal(usage.calls, 3);
    assert.equal((await analytics.usage(query({kind: 'formation'}))).items[0].formation, null);
});

void test('archived thread messages and session metadata survive cleanup and redact diagnostics', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    const now = new Date();
    const run = await agent(db, {sessionId: 'session', prompt: 'token=hidden prompt', response: 'Bearer abcdefghijklmnop',
        conversationTraceId: 'thread', createdAt: now, finishedAt: now});
    await db.getRepository(LlmContinuationEntity).save({
        id: 'session', parentId: null, usage: 'interactive', provider: 'codex', model: 'gpt-test',
        runtimeMode: 'api', principalUserId: 'initiator', credentialOwnerUserId: 'payer',
        teamId: 'original-team', credentialFingerprint: 'never-expose', compatibilityDigest: 'compat',
        agentName: 'assistant', scopeId: 'thread', credentialSource: 'team', stateKind: 'openai_responses_input',
        stateJson: '{"secret":"never-expose-state"}', stateDigest: 'digest', createdAt: now,
        expiresAt: new Date(now.getTime() + 86400000),
    });
    await db.getRepository(ConversationTurnQueueEntity).save({
        id: 'turn', idempotencyKey: 'turn', conversationKey: 'thread', kind: 'user_messages',
        channel: 'slack', channelId: 'channel', threadId: 'thread', externalUserId: 'external',
        userId: 'initiator', isDirectMessage: true, payloadJson: JSON.stringify({kind: 'user_messages', message: {text: 'token=hidden hello'}}),
        status: 'completed', stage: 'delivering', agentRunId: run.id,
        resultJson: JSON.stringify({outputText: 'Bearer abcdefghijklmnop', agentSessionId: 'session'}),
        createdAt: now, finishedAt: now, expiresAt: now,
    });
    await db.query('DELETE FROM conversation_turn_queue');
    await db.query('DELETE FROM llm_continuations');
    const analytics = new PanelAnalyticsService(db);
    const thread = await analytics.thread('thread', query());
    assert.equal(thread.messages.length, 2);
    assert.doesNotMatch(JSON.stringify(thread), /hidden|abcdefghijklmnop/u);
    assert.equal(thread.usage.totalTokens, 120);
    const session = await analytics.session('session', query());
    assert.equal(session.session.available, false);
    assert.doesNotMatch(JSON.stringify(session), /hidden|abcdefghijklmnop|never-expose/u);
    assert.equal((await analytics.threads(query())).total, 1);
    assert.equal((await analytics.sessions(query())).total, 1);
    const expectedInstant = now.toISOString();
    assert.ok(thread.messages.every(message => message.createdAt === expectedInstant));
    assert.ok(session.messages.every(message => message.createdAt === expectedInstant));
    assert.equal(thread.thread.firstSeenAt, expectedInstant);
    assert.equal(thread.thread.lastSeenAt, expectedInstant);
    assert.equal(session.session.createdAt, expectedInstant);
    assert.equal(session.session.expiresAt, new Date(now.getTime() + 86400000).toISOString());
    assert.equal((await analytics.threads(query())).items[0].firstSeenAt, expectedInstant);
    assert.equal((await analytics.sessions(query())).items[0].createdAt, expectedInstant);
    const usage = await analytics.usage(query());
    assert.equal(usage.items[0].occurredAt, expectedInstant);
    assert.equal(usage.coverage.earliestRecordAt, expectedInstant);
    const nicosia = new Intl.DateTimeFormat('en-GB', {timeZone: 'Asia/Nicosia', hour: '2-digit', minute: '2-digit'});
    assert.equal(nicosia.format(new Date(thread.messages[0].createdAt)), nicosia.format(new Date(expectedInstant)));
});

void test('raw workflow error timestamps preserve UTC and explicit offsets as the same instant', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    const now = new Date();
    await db.getRepository(WorkflowRunEntity).save(catalogWorkflowRunFixture({id: 'timestamp-workflow', status: 'failed',
        workflowName: 'review', createdByUserId: 'initiator', createdAt: now, updatedAt: now, finishedAt: now}));
    const analytics = new PanelAnalyticsService(db);
    assert.equal((await analytics.errors(query())).items[0].lastSeenAt, now.toISOString());
    const plusThree = new Date(now.getTime() + 3 * 3600000).toISOString().replace('Z', '+03:00');
    await db.query('UPDATE workflow_runs SET finishedAt=? WHERE id=?', [plusThree, 'timestamp-workflow']);
    assert.equal((await analytics.errors(query())).items[0].lastSeenAt, now.toISOString());
});

void test('embedding HTTP retries produce separate durable usage and preserve input-only token semantics', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    let calls = 0;
    const config = {
        proxyUrl: '', memoryEmbeddingApiKey: new Secret('test-key'), memoryEmbeddingApiUrl: 'https://embedding.test',
        memoryEmbeddingModel: 'text-embedding-3-small', memoryEmbeddingDimensions: 2,
        memoryEmbeddingTimeoutMs: 1000, memoryEmbeddingBatchSize: 10, memoryEmbeddingMaxInputChars: 1000,
        llmRetryMaxAttempts: 2, llmRetryInitialDelayMs: 0, llmRetryMaxDelayMs: 0,
        llmRetryBackoffMultiplier: 1, llmRetryJitterRatio: 0,
    } as AppConfig;
    const provider = new OpenAiEmbeddingProvider(config, (params) => new OpenAiEmbeddingClient({
        ...params, fetch: async () => {
            calls += 1;
            return calls === 1 ? new Response('{}', {status: 503}) : new Response(JSON.stringify({
                model: 'text-embedding-3-small', data: [{index: 0, embedding: [0.1, 0.2]}],
                usage: {prompt_tokens: 7, total_tokens: 7},
            }), {status: 200});
        },
    }), db);
    assert.deepEqual(await provider.embed(['hello'], {attribution: {userId: 'initiator', teamId: 'original-team', operation: 'recall'}}), [[0.1, 0.2]]);
    const usage = await new PanelAnalyticsService(db).totals(query({kind: 'embedding'}));
    assert.equal(usage.totalTokens, 7);
    assert.equal(usage.inputTokens, 7);
    assert.equal(usage.outputTokens, 0);
    assert.equal(usage.cachedInputTokens, 0);
    assert.equal(usage.calls, 2);
    assert.equal(usage.unknownRecords, 1);
});

void test('calendar buckets preserve repeated DST hours and reject invalid periods', async (t) => {
    assert.equal(calendarBucket('2026-10-25T00:00:00Z', 'hour', 'Europe/Berlin'), '2026-10-25T02:00:00+02:00');
    assert.equal(calendarBucket('2026-10-25T01:00:00Z', 'hour', 'Europe/Berlin'), '2026-10-25T02:00:00+01:00');
    assert.equal(calendarBucket('2026-09-06T22:00:00Z', 'week', 'Asia/Nicosia'), '2026-09-07');
    const db = await database(); t.after(() => db.destroy());
    const analytics = new PanelAnalyticsService(db);
    await assert.rejects(analytics.totals(query({from: '2026-09-02T00:00:00Z', to: '2026-09-01T00:00:00Z'})), /Период/u);
    await assert.rejects(analytics.timeseries({...query(), bucket: 'day', timezone: 'invalid/zone'}), /часовой пояс/u);
    assert.equal((await analytics.totals(query({userId: "' OR 1=1 --"}))).totalTokens, 0);
});

void test('failed turns expose redacted provider diagnostics without an agent run', async (t) => {
    const db = await database(); t.after(() => db.destroy());
    const now = new Date();
    await db.getRepository(ConversationTurnQueueEntity).save({
        id: 'failed-turn', idempotencyKey: 'failed-turn', conversationKey: 'failed-thread', kind: 'user_messages',
        channel: 'slack', channelId: 'channel', threadId: 'thread', externalUserId: 'external',
        userId: 'initiator', isDirectMessage: false,
        payloadJson: JSON.stringify({kind: 'user_messages', message: {text: 'Please continue'}}),
        status: 'failed', stage: 'executing', agentRunId: null,
        errorCode: 'LlmApiProviderError', errorMessage: 'HTTP 400: JSON required. token=hidden Bearer abcdefghijklmnop',
        createdAt: now, finishedAt: now, expiresAt: now,
    });
    await db.query('DELETE FROM conversation_turn_queue');
    const detail = await new PanelAnalyticsService(db).thread('failed-thread', query());
    assert.equal(detail.messages[0].agentRunId, null);
    assert.match(JSON.stringify(detail.messages[0]), /HTTP 400: JSON required/u);
    assert.doesNotMatch(JSON.stringify(detail), /hidden|abcdefghijklmnop/u);
});
