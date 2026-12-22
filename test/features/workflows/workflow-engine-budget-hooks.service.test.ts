import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Registry} from 'prom-client';
import {DataSource} from 'typeorm';
import {ApiTokenPricingService} from '../../../src/features/agents/llm/api-token-pricing.service';
import {
    WorkflowActionJournalEntity,
    WorkflowBudgetAccountEntity,
    WorkflowProviderAttemptEntity,
} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {WorkflowRunRelationEntity} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {
    createWorkflowRuntimePolicy,
    type WorkflowRuntimePolicy,
} from '../../../src/features/workflows/engine/runtime-policy';
import {
    WorkflowEngineBudgetFenceError,
    WorkflowEngineBudgetHooksService,
    type WorkflowEngineBudgetFence,
} from '../../../src/features/workflows/engine/runtime/workflow-engine-budget-hooks.service';
import type {AppConfig} from '../../../src/platform/config/app.config';
import {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';
import {LocalMetricsRegistryService} from '../../../src/platform/metrics/local-metrics-registry.service';

void test('aggregate usage is charged to the child chain once across execution leases', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'parent-run', 1, 'parent-lease');
        await saveRun(dataSource, 'child-run', 1, 'child-lease');
        await saveRelation(dataSource, 'parent-run', 'child-run');
        await saveBudget(dataSource, 'parent-run');
        await saveBudget(dataSource, 'child-run');

        const usage = {
            reservationKey: 'foreach:items:page-1',
            toolCalls: 2,
            selectedItems: 3,
            loopIterations: 3,
            inputBytes: 25,
            outputBytes: 40,
        };
        const service = new WorkflowEngineBudgetHooksService(dataSource);
        const first = await service.reserveAggregateUsage(
            fence('child-run', 1, 'child-lease'),
            usage,
        );
        assert.equal(first.reserved, true);
        await assertUsage(dataSource, 'parent-run', usage);
        await assertUsage(dataSource, 'child-run', usage);

        await dataSource.getRepository(WorkflowRunEntity).update(
            {id: 'child-run'},
            {
                executionEpoch: 2,
                leaseToken: 'child-lease-2',
                lockExpiresAt: new Date(Date.now() + 60_000),
            },
        );
        await dataSource.getRepository(WorkflowRunRelationEntity).update(
            {childWorkflowRunId: 'child-run'},
            {childExecutionEpoch: 2},
        );
        const replayed = await new WorkflowEngineBudgetHooksService(dataSource)
            .reserveAggregateUsage(
                fence('child-run', 2, 'child-lease-2'),
                usage,
            );
        assert.deepEqual(replayed, {
            reservationId: first.reservationId,
            reserved: false,
        });
        await assertUsage(dataSource, 'parent-run', usage);
        await assertUsage(dataSource, 'child-run', usage);
        assert.equal(
            await dataSource.getRepository(WorkflowActionJournalEntity).count(),
            1,
        );

        await assert.rejects(
            new WorkflowEngineBudgetHooksService(dataSource).reserveAggregateUsage(
                fence('child-run', 2, 'child-lease-2'),
                {...usage, selectedItems: 4},
            ),
            /conflicts with persisted usage/,
        );
        await assert.rejects(
            service.reserveAggregateUsage(
                fence('child-run', 1, 'child-lease'),
                {...usage, reservationKey: 'stale-owner'},
            ),
            /stale or fenced/,
        );
        await assertUsage(dataSource, 'parent-run', usage);
        await assertUsage(dataSource, 'child-run', usage);
    } finally {
        await dataSource.destroy();
    }
});

void test('aggregate usage rolls back every account and journal when one limit fails', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'parent-run', 1, 'parent-lease');
        await saveRun(dataSource, 'child-run', 1, 'child-lease');
        await saveRelation(dataSource, 'parent-run', 'child-run');
        await saveBudget(dataSource, 'parent-run', 10);
        await saveBudget(dataSource, 'child-run', 1);

        await assert.rejects(
            new WorkflowEngineBudgetHooksService(dataSource).reserveAggregateUsage(
                fence('child-run', 1, 'child-lease'),
                {reservationKey: 'too-many-items', selectedItems: 2},
            ),
            /budget is exhausted/,
        );
        assert.equal(
            (await requiredBudget(dataSource, 'parent-run')).selectedItems,
            0,
        );
        assert.equal(
            (await requiredBudget(dataSource, 'child-run')).selectedItems,
            0,
        );
        assert.equal(
            await dataSource.getRepository(WorkflowActionJournalEntity).count(),
            0,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('aggregate tool calls use the shared durable parent-child tool budget', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'parent-run', 1, 'parent-lease');
        await saveRun(dataSource, 'child-run', 1, 'child-lease');
        await saveRelation(dataSource, 'parent-run', 'child-run');
        await saveBudget(dataSource, 'parent-run');
        await saveBudget(dataSource, 'child-run');
        await dataSource.getRepository(WorkflowBudgetAccountEntity).update(
            {workflowRunId: 'parent-run'},
            {maxToolCalls: 1},
        );

        const service = new WorkflowEngineBudgetHooksService(dataSource);
        const first = await service.reserveAggregateUsage(
            fence('child-run', 1, 'child-lease'),
            {reservationKey: 'tool:first', toolCalls: 1},
        );
        assert.equal(first.reserved, true);
        assert.equal((await requiredBudget(dataSource, 'parent-run')).toolCalls, 1);
        assert.equal((await requiredBudget(dataSource, 'child-run')).toolCalls, 1);

        const replayed = await service.reserveAggregateUsage(
            fence('child-run', 1, 'child-lease'),
            {reservationKey: 'tool:first', toolCalls: 1},
        );
        assert.equal(replayed.reserved, false);
        assert.equal((await requiredBudget(dataSource, 'parent-run')).toolCalls, 1);

        const directToolBudget = service.toolBudget(
            {
                ...fence('child-run', 1, 'child-lease'),
                runtimePolicy: createWorkflowRuntimePolicy(),
            },
            new Set(['fixture.sample']),
        );
        await assert.rejects(
            directToolBudget.reserve({toolName: 'fixture.sample', input: {value: 1}}),
            (error: unknown) =>
                error instanceof WorkflowEngineBudgetFenceError
                && error.reason === 'budget_exhausted',
        );

        await assert.rejects(
            service.reserveAggregateUsage(
                fence('child-run', 1, 'child-lease'),
                {reservationKey: 'tool:second', toolCalls: 1},
            ),
            (error: unknown) =>
                error instanceof WorkflowEngineBudgetFenceError
                && error.reason === 'budget_exhausted',
        );
        assert.equal((await requiredBudget(dataSource, 'parent-run')).toolCalls, 1);
        assert.equal((await requiredBudget(dataSource, 'child-run')).toolCalls, 1);
        assert.equal(
            await dataSource.getRepository(WorkflowActionJournalEntity).count(),
            1,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('zero tool-call and byte limits remain unlimited in the durable ledger', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'unlimited-run', 1, 'unlimited-lease');
        await saveBudget(dataSource, 'unlimited-run');
        await dataSource.getRepository(WorkflowBudgetAccountEntity).update(
            {workflowRunId: 'unlimited-run'},
            {
                maxToolCalls: 0,
                maxInputBytes: 0,
                maxOutputBytes: 0,
            },
        );
        const runtimeFence: WorkflowEngineBudgetFence = {
            ...fence('unlimited-run', 1, 'unlimited-lease'),
            runtimePolicy: createWorkflowRuntimePolicy(),
        };
        const budget = new WorkflowEngineBudgetHooksService(dataSource).toolBudget(
            runtimeFence,
            new Set(['fixture.sample']),
        );

        const first = await budget.reserve({
            toolName: 'fixture.sample',
            input: {value: 'first'},
        });
        await budget.settle(first.reservationId, {ok: true});
        const second = await budget.reserve({
            toolName: 'fixture.sample',
            input: {value: 'second'},
        });
        await budget.settle(second.reservationId, {ok: true});

        const account = await requiredBudget(dataSource, 'unlimited-run');
        assert.equal(account.toolCalls, 2);
        assert.equal(account.exhaustedDimension, null);
    } finally {
        await dataSource.destroy();
    }
});

void test('provider turns consume the exact physical model-call allowance', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'provider-run', 1, 'provider-lease');
        await saveBudget(dataSource, 'provider-run');
        await dataSource.getRepository(WorkflowBudgetAccountEntity).update(
            {workflowRunId: 'provider-run'},
            {maxLlmTurns: 2},
        );
        const budget = new WorkflowEngineBudgetHooksService(dataSource).providerBudget(
            fence('provider-run', 1, 'provider-lease'),
        );
        const request = {
            provider: 'anthropic',
            model: 'claude-sonnet',
            reasoningEffort: null,
            mode: 'direct' as const,
            maxInputTokens: 1_000,
            maxOutputTokens: 100,
        };

        const initial = await budget.reserve({...request, retry: 0});
        await budget.settle(initial.attemptId, {
            inputTokens: 20,
            cachedInputTokens: 0,
            outputTokens: 5,
        });
        const outputRetry = await budget.reserve({...request, retry: 1});
        await budget.settle(outputRetry.attemptId, {
            inputTokens: 25,
            cachedInputTokens: 20,
            outputTokens: 5,
        });

        await assert.rejects(
            budget.reserve({...request, retry: 2}),
            (error: unknown) =>
                error instanceof WorkflowEngineBudgetFenceError
                && error.reason === 'budget_exhausted'
                && /model-call budget is exhausted/u.test(error.message),
        );
        const account = await requiredBudget(dataSource, 'provider-run');
        assert.equal(account.llmTurns, 2);
        assert.equal(account.usedTokens, 55);
        assert.equal(account.usedCostNanoUsd, 0);
        assert.equal(
            await dataSource.getRepository(WorkflowProviderAttemptEntity).countBy({
                workflowRunId: 'provider-run',
            }),
            2,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('priced provider usage charges every ancestor once without double-counting cache', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'priced-parent', 1, 'parent-lease');
        await saveRun(dataSource, 'priced-child', 1, 'child-lease');
        await saveRelation(dataSource, 'priced-parent', 'priced-child');
        await saveBudget(dataSource, 'priced-parent');
        await saveBudget(dataSource, 'priced-child');
        for (const workflowRunId of ['priced-parent', 'priced-child']) {
            await dataSource.getRepository(WorkflowBudgetAccountEntity).update(
                {workflowRunId},
                {maxTokens: 0, maxCostNanoUsd: 0},
            );
        }

        const registry = new LocalMetricsRegistryService(new Registry());
        const metrics = new AgentMetricsService(registry);
        metrics.configureWorkflowNames(['budget-test'], 1);
        const service = new WorkflowEngineBudgetHooksService(
            dataSource,
            pricingService([{
                provider: 'codex',
                model: 'gpt-budget',
                inputUsdPerMillion: 2,
                cachedInputUsdPerMillion: 0.5,
                outputUsdPerMillion: 8,
                currency: 'USD',
                version: 'budget-v1',
                effectiveFrom: '2026-01-01T00:00:00.000Z',
                provenance: 'budget test catalog',
            }]),
            metrics,
        );
        const budget = service.providerBudget(
            fence('priced-child', 1, 'child-lease'),
        );
        const reserved = await budget.reserve({
            provider: 'codex',
            model: 'gpt-budget',
            reasoningEffort: null,
            mode: 'direct',
            maxInputTokens: 1_000,
            maxOutputTokens: 100,
            retry: 0,
        });
        const usage = {
            inputTokens: 100,
            cachedInputTokens: 20,
            outputTokens: 30,
            totalTokens: 9_999,
        };
        await budget.settle(reserved.attemptId, usage);
        await budget.settle(reserved.attemptId, usage);

        for (const workflowRunId of ['priced-parent', 'priced-child']) {
            const account = await requiredBudget(dataSource, workflowRunId);
            assert.equal(account.usedTokens, 130);
            assert.equal(account.usedCostNanoUsd, 410_000);
        }
        const attempt = await dataSource.getRepository(WorkflowProviderAttemptEntity)
            .findOneByOrFail({id: reserved.attemptId});
        assert.equal(attempt.status, 'settled');
        assert.equal(attempt.pricingStatus, 'priced');
        assert.equal(attempt.actualTokens, 130);
        assert.equal(attempt.actualInputTokens, 100);
        assert.equal(attempt.actualCachedInputTokens, 20);
        assert.equal(attempt.actualOutputTokens, 30);
        assert.equal(attempt.actualCostNanoUsd, 410_000);

        const snapshot = await registry.snapshot({
            names: ['workflow_llm_tokens_total', 'workflow_llm_estimated_cost_usd_total'],
        });
        const samples = snapshot.metrics.flatMap((metric) => metric.samples);
        assert.deepEqual(
            samples
                .filter((sample) => sample.name === 'workflow_llm_tokens_total')
                .map((sample) => [sample.labels.type, sample.value]),
            [['input', 100], ['cached_input', 20], ['output', 30]],
        );
        assert.ok(samples.some((sample) =>
            sample.name === 'workflow_llm_estimated_cost_usd_total'
            && sample.labels.workflow_name === 'budget-test'
            && sample.labels.execution_phase === 'source'
            && sample.labels.pricing_status === 'priced'
            && sample.value === 0.00041,
        ));
    } finally {
        await dataSource.destroy();
    }
});

void test('unpriced and incomplete usage stay explicit in the ledger and metrics', async () => {
    const dataSource = await createDataSource();
    try {
        await saveRun(dataSource, 'unpriced-run', 1, 'unpriced-lease');
        await saveBudget(dataSource, 'unpriced-run');
        const registry = new LocalMetricsRegistryService(new Registry());
        const metrics = new AgentMetricsService(registry);
        metrics.configureWorkflowNames(['budget-test'], 1);
        const budget = new WorkflowEngineBudgetHooksService(
            dataSource,
            pricingService([]),
            metrics,
        ).providerBudget(fence('unpriced-run', 1, 'unpriced-lease'));
        const request = {
            provider: 'missing-provider',
            model: 'missing-model',
            reasoningEffort: null,
            mode: 'direct' as const,
            maxInputTokens: 1_000,
            maxOutputTokens: 100,
        };

        const unpriced = await budget.reserve({...request, retry: 0});
        await budget.settle(unpriced.attemptId, {
            inputTokens: 10,
            cachedInputTokens: 2,
            outputTokens: 5,
        });
        const incomplete = await budget.reserve({...request, retry: 1});
        await budget.settle(incomplete.attemptId, {
            inputTokens: null,
            cachedInputTokens: 0,
            outputTokens: 7,
            totalTokens: 7,
        });

        const account = await requiredBudget(dataSource, 'unpriced-run');
        assert.equal(account.usedTokens, 15);
        assert.equal(account.usedCostNanoUsd, 0);
        const attempts = await dataSource.getRepository(WorkflowProviderAttemptEntity)
            .find({order: {retry: 'ASC'}});
        assert.equal(attempts[0]?.status, 'settled');
        assert.equal(attempts[0]?.pricingStatus, 'unpriced');
        assert.equal(attempts[0]?.actualTokens, 15);
        assert.equal(attempts[0]?.actualCostNanoUsd, null);
        assert.equal(attempts[1]?.status, 'charged_unknown');
        assert.equal(attempts[1]?.actualTokens, null);
        assert.equal(attempts[1]?.actualInputTokens, null);
        assert.equal(attempts[1]?.actualOutputTokens, 7);
        assert.equal(attempts[1]?.actualCostNanoUsd, null);

        const snapshot = await registry.snapshot({
            names: ['workflow_llm_estimated_cost_usd_total'],
        });
        const costSamples = snapshot.metrics.flatMap((metric) => metric.samples);
        assert.ok(costSamples.some((sample) =>
            sample.labels.pricing_status === 'unpriced' && sample.value === 0,
        ));
        assert.ok(costSamples.some((sample) =>
            sample.labels.pricing_status === 'charged_unknown' && sample.value === 0,
        ));
    } finally {
        await dataSource.destroy();
    }
});

async function createDataSource(): Promise<DataSource> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [
            WorkflowActionJournalEntity,
            WorkflowBudgetAccountEntity,
            WorkflowProviderAttemptEntity,
            WorkflowRunEntity,
            WorkflowRunRelationEntity,
        ],
    });
    await dataSource.initialize();
    return dataSource;
}

async function saveRun(
    dataSource: DataSource,
    id: string,
    executionEpoch: number,
    leaseToken: string,
): Promise<void> {
    const now = new Date();
    const digest = `sha256:${'a'.repeat(64)}`;
    const repository = dataSource.getRepository(WorkflowRunEntity);
    await repository.save(repository.create({
        id,
        workflowName: 'budget-test',
        scope: 'personal',
        ownerUserId: 'user-1',
        direction: null,
        createdByUserId: 'user-1',
        workflowConfigId: 'workflow-config-1',
        idempotencyScope: null,
        idempotencyKey: null,
        idempotencyRequestHash: null,
        catalogSnapshotId: 'snapshot-1',
        workflowSource: 'catalog',
        launchChannel: null,
        launchChannelId: null,
        launchThreadId: null,
        launchExternalUserId: null,
        launchTenantId: null,
        launchIsDirectMessage: false,
        leaseOwnerId: 'worker-1',
        executionEpoch,
        leaseToken,
        executionPhase: 'source',
        resumeRequestedAt: null,
        completionMode: null,
        executableSnapshotJson: 'encrypted-snapshot',
        launchExecutableDigest: digest,
        launchInputDigest: digest,
        launchCapabilityDigest: digest,
        launchPolicyDigest: digest,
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
        resultEnvelopeJson: '{}',
        completionSequence: 0,
        recoveryJson: null,
        startedAt: now,
        finishedAt: null,
    }));
}

async function saveRelation(
    dataSource: DataSource,
    parentWorkflowRunId: string,
    childWorkflowRunId: string,
): Promise<void> {
    const repository = dataSource.getRepository(WorkflowRunRelationEntity);
    await repository.save(repository.create({
        id: `${parentWorkflowRunId}:${childWorkflowRunId}`,
        parentWorkflowRunId,
        childWorkflowRunId,
        stepId: 'nested',
        itemKey: null,
        parentExecutionEpoch: 1,
        childExecutionEpoch: 1,
        status: 'active',
        cancellationRequestedAt: null,
        cancellationRequestDigest: null,
        terminalStatus: null,
        terminalCompletionSequence: null,
        terminalResultDigest: null,
        terminalAt: null,
    }));
}

async function saveBudget(
    dataSource: DataSource,
    workflowRunId: string,
    maxSelectedItems = 100,
): Promise<void> {
    const repository = dataSource.getRepository(WorkflowBudgetAccountEntity);
    await repository.save(repository.create({
        id: `budget:${workflowRunId}`,
        workflowRunId,
        maxTokens: 100,
        usedTokens: 0,
        reservedTokens: 0,
        maxCostNanoUsd: 100,
        usedCostNanoUsd: 0,
        reservedCostNanoUsd: 0,
        maxActiveWallClockMs: 60_000,
        activeWallClockMs: 0,
        activeSessionStartedAt: null,
        activeSessionToken: null,
        maxCalendarAgeMs: 60_000,
        maxLlmTurns: 100,
        llmTurns: 0,
        maxToolCalls: 100,
        toolCalls: 0,
        maxAgentCalls: 100,
        agentCalls: 0,
        maxSelectedItems,
        selectedItems: 0,
        maxLoopIterations: 100,
        loopIterations: 0,
        maxInputBytes: 1_000,
        inputBytes: 0,
        maxOutputBytes: 1_000,
        outputBytes: 0,
        exhaustedDimension: null,
    }));
}

function fence(
    workflowRunId: string,
    executionEpoch: number,
    leaseToken: string,
): WorkflowEngineBudgetFence {
    return {
        workflowRunId,
        executionEpoch,
        leaseToken,
        workflowName: 'budget-test',
        stepId: 'foreach',
        stepAttempt: 1,
        runtimePolicy: {} as WorkflowRuntimePolicy,
    };
}

async function assertUsage(
    dataSource: DataSource,
    workflowRunId: string,
    usage: {
        toolCalls: number;
        selectedItems: number;
        loopIterations: number;
        inputBytes: number;
        outputBytes: number;
    },
): Promise<void> {
    const account = await requiredBudget(dataSource, workflowRunId);
    assert.deepEqual({
        toolCalls: account.toolCalls,
        selectedItems: account.selectedItems,
        loopIterations: account.loopIterations,
        inputBytes: account.inputBytes,
        outputBytes: account.outputBytes,
    }, {
        toolCalls: usage.toolCalls,
        selectedItems: usage.selectedItems,
        loopIterations: usage.loopIterations,
        inputBytes: usage.inputBytes,
        outputBytes: usage.outputBytes,
    });
}

async function requiredBudget(
    dataSource: DataSource,
    workflowRunId: string,
): Promise<WorkflowBudgetAccountEntity> {
    return dataSource.getRepository(WorkflowBudgetAccountEntity)
        .findOneByOrFail({workflowRunId});
}

function pricingService(
    prices: AppConfig['llmApiTokenPricing'],
): ApiTokenPricingService {
    return new ApiTokenPricingService({
        llmOpenAiPricingUrl: '',
        llmAnthropicPricingUrl: '',
        llmPricingCacheTtlMs: 60_000,
        llmApiTokenPricing: prices,
    } as AppConfig);
}
