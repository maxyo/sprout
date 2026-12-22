import {randomUUID} from 'node:crypto';
import type {DataSource} from 'typeorm';
import {z} from 'zod';
import type {LlmProviderBudgetHooks, LlmRunContext} from '../../features/agents/llm/contracts/executor.types';
import type {ApiTokenPricingService} from '../../features/agents/llm/api-token-pricing.service';
import type {RunTokenUsage} from '../../shared/contracts/app.types';

const ReservationPricingSchema = z.object({
    provider: z.string().nullable(), model: z.string().nullable(), occurredAt: z.string(),
});

export async function reconcileInterruptedDirectProviderUsage(dataSource: DataSource, processStartedAt: Date): Promise<void> {
    await dataSource.query(
        `UPDATE panel_usage_facts SET status = 'charged_unknown',
            errorCode = COALESCE(errorCode, 'provider_attempt_interrupted')
         WHERE id IN (SELECT usage.id FROM panel_usage_facts usage
            WHERE usage.sourceType = 'direct_provider_attempt' AND usage.status = 'reserved'
            AND (julianday(usage.occurredAt) < julianday(?) OR EXISTS (
                SELECT 1 FROM runs run WHERE run.id = usage.agentRunId
                AND run.status IN ('completed', 'failed', 'cancelled')
                AND julianday(run.finishedAt) < julianday('now', '-1 minute')
            )) LIMIT 1000) AND status = 'reserved'`,
        [processStartedAt.toISOString()],
    );
}

export function directProviderUsageHooks(
    dataSource: DataSource, context: LlmRunContext, pricing?: ApiTokenPricingService,
): LlmProviderBudgetHooks {
    return {
        reserve: async (input) => {
            const id = `direct:${randomUUID()}`;
            const runId = input.agentRunId ?? context.parentRunId ?? null;
            await dataSource.transaction(async (manager) => {
                await manager.query(
                    `INSERT INTO panel_usage_facts (
                        id, sourceType, sourceId, kind, occurredAt, status, provider, model,
                        userId, teamId, payerId, credentialSource, agent, agentRunId,
                        workflowRunId, workflowName, executingWorkflowName, definitionDigest, stepId,
                        sessionId, conversationId, inputTokens, cachedInputTokens, outputTokens,
                        totalTokens, estimatedCostNanoUsd, complete, pricingStatus, calls, errorCode, expiresAt
                    ) VALUES (?, 'direct_provider_attempt', ?, 'agent', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                        'reserved', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL,
                        ?, ?, NULL, NULL, NULL, NULL, NULL, 0, 'unpriced', 1, NULL, datetime('now', '+365 days'))`,
                    [id, id, input.provider, input.model, context.userId ?? null, context.teamId ?? null,
                        context.llmCredentialOwnerUserId ?? null, context.llmCredentialSource ?? null,
                        context.agent, runId, context.sessionId ?? null,
                        context.scopeSource === 'slack' || context.scopeSource === 'telegram' ? context.scopeId ?? null : null],
                );
                if (runId !== null) {
                    await manager.query('DELETE FROM panel_usage_facts WHERE sourceType = ? AND agentRunId = ?', ['agent_run', runId]);
                }
            });
            return {attemptId: id};
        },
        settle: async (id, usage) => {
            const complete = completeUsage(usage);
            const rows = await dataSource.query<unknown[]>(
                "SELECT provider, model, occurredAt FROM panel_usage_facts WHERE id = ? AND status = 'reserved'", [id],
            );
            if (rows.length === 0) return;
            const reservation = ReservationPricingSchema.parse(rows[0]);
            const cost = pricing === undefined ? null : await pricing.estimate(
                reservation.provider, reservation.model, context.reasoningEffort ?? null, usage,
                new Date(reservation.occurredAt),
            );
            await dataSource.query(
                `UPDATE panel_usage_facts SET status = ?, inputTokens = ?, cachedInputTokens = ?,
                    outputTokens = ?, totalTokens = ?, estimatedCostNanoUsd = ?, complete = ?, pricingStatus = ?
                 WHERE id = ? AND status = 'reserved'`,
                [complete ? 'settled' : 'charged_unknown', usage.inputTokens, usage.cachedInputTokens,
                    usage.outputTokens, usage.totalTokens ?? (usage.inputTokens === null || usage.outputTokens === null
                        ? null : usage.inputTokens + usage.outputTokens),
                    cost?.totalCost == null ? null : Math.round(cost.totalCost * 1_000_000_000), complete ? 1 : 0,
                    cost?.status ?? 'unpriced', id],
            );
        },
        release: async (id) => { await dataSource.query(
            "UPDATE panel_usage_facts SET status = 'released', calls = 0 WHERE id = ? AND status = 'reserved'", [id],
        ); },
        chargeUnknown: async (id) => { await dataSource.query(
            "UPDATE panel_usage_facts SET status = 'charged_unknown' WHERE id = ? AND status = 'reserved'", [id],
        ); },
    };
}

function completeUsage(usage: RunTokenUsage): boolean {
    return [usage.inputTokens, usage.cachedInputTokens, usage.outputTokens].every(
        (value) => value !== null && Number.isSafeInteger(value) && value >= 0,
    );
}
