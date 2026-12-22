import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {RunLifecycleService} from '../../../../src/features/agents/llm/run-lifecycle.service';
import {RunEntity} from '../../../../src/platform/persistence/entities/run.entity';
import {RunRepository} from '../../../../src/platform/persistence/repositories/run.repository';
import type {AppConfig} from '../../../../src/platform/config/app.config';

void test('workflow run token pricing is estimated and persisted end to end', async () => {
    const dataSource = new DataSource({type: 'better-sqlite3', database: ':memory:', entities: [RunEntity], synchronize: true});
    await dataSource.initialize();
    try {
        const repository = new RunRepository(dataSource.getRepository(RunEntity));
        const lifecycle = new RunLifecycleService(repository, {
            llmApiTokenPricing: [{
                provider: 'codex', model: 'gpt-e2e', apiModel: 'gpt-e2e',
                inputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5, outputUsdPerMillion: 8,
                currency: 'USD', version: 'e2e-v1', effectiveFrom: '2026-01-01T00:00:00.000Z',
                provenance: 'verified e2e catalog',
            }],
            llmPricingCacheTtlMs: 60_000,
        } as AppConfig);
        const runId = await lifecycle.startRun({
            agent: 'developer', provider: 'codex', model: 'gpt-e2e',
            mode: 'agent',
            workflowRunId: 'wf-e2e', workflowName: 'implement-repository-work-item', workflowNodeId: 'developer',
        }, null);
        await lifecycle.finishRun(runId, 'completed', null, {inputTokens: 100, cachedInputTokens: 20, outputTokens: 30});

        const persisted = await repository.findById(runId ?? -1);
        assert.match(persisted?.pricingAttributionJson ?? '', /"pricingVersion":"e2e-v1"/);
    } finally {
        await dataSource.destroy();
    }
});
