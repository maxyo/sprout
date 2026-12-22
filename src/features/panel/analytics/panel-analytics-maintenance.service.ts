import {Injectable, Logger, type OnModuleInit, type OnModuleDestroy} from '@nestjs/common';
import {InjectDataSource} from '@nestjs/typeorm';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {ApiTokenPricingService} from '../../agents/llm/api-token-pricing.service';
import {reconcileInterruptedDirectProviderUsage} from '../../../platform/persistence/direct-provider-usage';

const PricingRowSchema = z.object({
    id: z.string(), provider: z.string().nullable(), model: z.string().nullable(),
    kind: z.enum(['agent', 'workflow', 'formation', 'embedding']),
    inputTokens: z.number(), cachedInputTokens: z.number(), outputTokens: z.number(),
    occurredAt: z.string(),
    sourceRunId: z.number().int().positive().nullable(),
    runProvider: z.string().nullable(), runModel: z.string().nullable(),
    runReasoningEffort: z.string().nullable(),
}).strict();

function pricingProvider(provider: string | null): string | null {
    return provider === 'openai' ? 'codex' : provider === 'anthropic' ? 'claude' : provider;
}

@Injectable()
export class PanelAnalyticsMaintenanceService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(PanelAnalyticsMaintenanceService.name);
    private timer: NodeJS.Timeout | undefined;
    private running = false;
    private pricingCursor = '';
    private readonly processStartedAt = new Date(Date.now() - process.uptime() * 1000);

    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly pricing: ApiTokenPricingService,
    ) {}

    onModuleInit(): void {
        this.timer = setInterval(() => { void this.maintain(); }, 60_000);
        this.timer.unref();
        void this.maintain();
    }

    onModuleDestroy(): void { if (this.timer !== undefined) clearInterval(this.timer); }

    async maintain(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            await reconcileInterruptedDirectProviderUsage(this.dataSource, this.processStartedAt);
            for (const [table, column] of [
                ['panel_usage_facts', 'expiresAt'], ['panel_conversation_turns', 'expiresAt'],
                ['panel_session_records', 'retainedUntil'],
            ]) {
                await this.dataSource.query(
                    `DELETE FROM "${table}" WHERE id IN (
                        SELECT id FROM "${table}" WHERE julianday("${column}") < julianday('now') LIMIT 1000)`,
                );
            }
            const rows = await this.dataSource.query<unknown[]>(
                `SELECT usage.id, usage.provider, usage.model, usage.kind,
                    usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, usage.occurredAt,
                    run.id AS sourceRunId, run.provider AS runProvider, run.model AS runModel,
                    run.reasoningEffort AS runReasoningEffort
                 FROM panel_usage_facts usage LEFT JOIN runs run ON run.id = usage.agentRunId
                 WHERE usage.calls > 0 AND usage.complete = 1
                 AND usage.pricingStatus IN ('unpriced', 'unavailable') AND usage.estimatedCostNanoUsd IS NULL
                 AND usage.id > ? ORDER BY usage.id LIMIT 100`,
                [this.pricingCursor],
            );
            for (const raw of rows) {
                const row = PricingRowSchema.parse(raw);
                const provider = pricingProvider(row.provider);
                const requiresRunVariant = row.kind === 'agent' || row.kind === 'workflow';
                if (requiresRunVariant && (row.sourceRunId === null || row.model !== row.runModel
                    || provider !== pricingProvider(row.runProvider))) {
                    this.pricingCursor = row.id;
                    continue;
                }
                const price = await this.pricing.estimate(provider, row.model, requiresRunVariant ? row.runReasoningEffort : null, {
                    inputTokens: row.inputTokens, cachedInputTokens: row.cachedInputTokens,
                    outputTokens: row.outputTokens, totalTokens: row.inputTokens + row.outputTokens,
                    cachedInputStatus: row.cachedInputTokens === 0 ? 'zero' : 'actual',
                    cachedInputSource: 'durable_usage', rawUsage: null,
                }, new Date(row.occurredAt));
                await this.dataSource.query(
                    'UPDATE panel_usage_facts SET estimatedCostNanoUsd = ?, pricingStatus = ? WHERE id = ? AND estimatedCostNanoUsd IS NULL',
                    [price.totalCost === null ? null : Math.round(price.totalCost * 1_000_000_000),
                        price.totalCost === null ? 'unavailable' : price.status, row.id],
                );
                this.pricingCursor = row.id;
            }
            if (rows.length < 100) this.pricingCursor = '';
        } catch (error) {
            this.logger.warn(`Analytics maintenance failed: ${error instanceof Error ? error.message : 'unknown error'}`);
        } finally { this.running = false; }
    }
}
