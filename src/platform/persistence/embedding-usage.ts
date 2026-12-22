import {randomUUID} from 'node:crypto';
import type {DataSource} from 'typeorm';
import {z} from 'zod';

export const EmbeddingUsageAttributionSchema = z.object({
    userId: z.string().nullable().optional(),
    teamId: z.string().nullable().optional(),
    agentRunId: z.number().int().positive().nullable().optional(),
    workflowRunId: z.string().nullable().optional(),
    stepId: z.string().nullable().optional(),
    conversationId: z.string().nullable().optional(),
    operation: z.enum(['recall', 'write', 'formation', 'backfill', 'system']).optional(),
});
export type EmbeddingUsageAttribution = z.infer<typeof EmbeddingUsageAttributionSchema>;
export type EmbeddingProviderUsage = Readonly<{inputTokens: number | null; model: string | null}>;

export async function startEmbeddingUsage(
    dataSource: DataSource, model: string, attribution?: EmbeddingUsageAttribution,
): Promise<string> {
    const context = EmbeddingUsageAttributionSchema.parse(attribution ?? {});
    const id = randomUUID();
    await dataSource.query(
        `INSERT INTO panel_usage_facts (
            id, sourceType, sourceId, kind, occurredAt, status, provider, model,
            userId, teamId, payerId, credentialSource, agent, agentRunId,
            workflowRunId, workflowName, executingWorkflowName, definitionDigest, stepId,
            sessionId, conversationId, inputTokens, cachedInputTokens, outputTokens,
            totalTokens, estimatedCostNanoUsd, complete, pricingStatus, calls, errorCode, expiresAt
        ) SELECT ?, 'embedding_request', ?, 'embedding', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            'reserved', 'openai', ?, COALESCE(?, agentRun.principalUserId),
            COALESCE(?, agentRun.teamId), NULL, 'system', ?, ?,
            COALESCE(?, agentRun.workflowRunId), COALESCE(agentRun.rootWorkflowName, workflow.workflowName),
            agentRun.executingWorkflowName, workflow.launchExecutableDigest, COALESCE(?, agentRun.workflowNodeId),
            agentRun.sessionId, COALESCE(?, agentRun.conversationTraceId, workflow.conversationTraceId),
            NULL, 0, 0, NULL, NULL, 0, 'unpriced', 1, NULL, datetime('now', '+365 days')
        FROM (SELECT 1) LEFT JOIN runs agentRun ON agentRun.id = ?
        LEFT JOIN workflow_runs workflow ON workflow.id = COALESCE(?, agentRun.workflowRunId)`,
        [`embedding:${id}`, id, model, context.userId ?? null, context.teamId ?? null,
            `memory-embedding:${context.operation ?? 'system'}`, context.agentRunId ?? null,
            context.workflowRunId ?? null, context.stepId ?? null, context.conversationId ?? null,
            context.agentRunId ?? null, context.workflowRunId ?? null],
    );
    return `embedding:${id}`;
}

export async function finishEmbeddingUsage(
    dataSource: DataSource, id: string, usage: EmbeddingProviderUsage | null, failed: boolean,
): Promise<void> {
    const input = usage?.inputTokens ?? null;
    await dataSource.query(
        `UPDATE panel_usage_facts SET status = ?, inputTokens = ?, totalTokens = ?,
            model = COALESCE(?, model), complete = ?, errorCode = ? WHERE id = ? AND status = 'reserved'`,
        [failed ? 'failed' : input === null ? 'charged_unknown' : 'settled', input, input,
            usage?.model ?? null, input === null ? 0 : 1, failed ? 'embedding_provider_failed' : null, id],
    );
}
