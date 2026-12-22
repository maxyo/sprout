import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import type {Repository} from 'typeorm';
import type {
    LlmCredentialSource,
    RunMode,
    RunScopeSource,
    RunTokenUsage,
} from '../../../shared/contracts/app.types';
import {inferScopeSource} from '../../../features/agents/runtime/scope.utils';
import {RunEntity} from '../entities/run.entity';
import type {ApiTokenCostAttribution} from '../../../features/agents/llm/internal/api-token-pricing';
import {
    RunPromptMetadataV1Schema,
    type RunPromptMetadataV1,
} from '../../../features/agents/llm/run-prompt-metadata';
import type {AuditErrorMetadata} from '../audit-error-metadata';
import {
    AgentRunCompletionOutboxEntity,
} from '../../../features/agents/runtime/agent-run-completion-outbox.entity';

@Injectable()
export class RunRepository {
    constructor(
        @InjectRepository(RunEntity)
        private readonly repository: Repository<RunEntity>,
    ) {}

    async createRun(
        agent: string,
        mode: RunMode,
        sessionId: string | null,
        issueKey?: string,
        scopeId?: string,
        scopeSource?: RunScopeSource,
        parentRunId?: number | null,
        prompt?: string | null,
        provider?: string | null,
        llmCredentialOwnerUserId?: string | null,
        llmCredentialSource?: LlmCredentialSource | null,
        workflowRunId?: string | null,
        model?: string | null,
        reasoningEffort?: string | null,
        workflowName?: string | null,
        workflowNodeId?: string | null,
        workflowStepAttemptId?: number | null,
        promptMetadata?: RunPromptMetadataV1 | null,
        executionPhase = 'source',
        rootWorkflowName?: string | null,
        executingWorkflowName?: string | null,
        attribution?: {userId?: string | null; teamId?: string | null; conversationTraceId?: string | null},
    ): Promise<RunEntity> {
        const normalizedIssueKey = normalizeNullableString(issueKey);
        const normalizedSessionId = normalizeNullableString(sessionId);
        const scope = resolveScope(normalizedIssueKey, scopeId, scopeSource);
        const run = this.repository.create({
            agent,
            provider: normalizeNullableString(provider ?? null),
            model: normalizeNullableString(model ?? null),
            reasoningEffort: normalizeNullableString(reasoningEffort ?? null),
            llmCredentialOwnerUserId: normalizeNullableString(llmCredentialOwnerUserId ?? null),
            llmCredentialSource: normalizeCredentialSource(llmCredentialSource ?? null),
            mode,
            sessionId: normalizedSessionId,
            principalUserId: normalizeNullableString(attribution?.userId ?? null),
            teamId: normalizeNullableString(attribution?.teamId ?? null),
            conversationTraceId: normalizeNullableString(attribution?.conversationTraceId ?? null),
            finishedAt: null,
            issueKey: normalizedIssueKey,
            scopeId: scope?.id ?? null,
            scopeSource: scope?.source ?? null,
            workflowRunId: normalizeNullableString(workflowRunId ?? null),
            workflowName: normalizeNullableString(workflowName ?? null),
            workflowNodeId: normalizeNullableString(workflowNodeId ?? null),
            workflowStepAttemptId: normalizeNullablePositiveInteger(workflowStepAttemptId ?? null),
            executionPhase,
            rootWorkflowName: normalizeNullableString(rootWorkflowName ?? workflowName ?? null),
            executingWorkflowName: normalizeNullableString(executingWorkflowName ?? workflowName ?? null),
            status: 'running',
            errorCode: null,
            errorMessage: null,
            errorAt: null,
            parentRunId: parentRunId ?? null,
            prompt: normalizeNullableString(prompt ?? null),
            response: null,
            inputTokens: null,
            cachedInputTokens: null,
            outputTokens: null,
            totalTokens: null,
            cachedInputStatus: null,
            cachedInputSource: null,
            tokenUsageRawJson: null,
            pricingAttributionJson: null,
            promptMetadataJson: serializePromptMetadata(promptMetadata ?? null),
        });
        return this.repository.save(run);
    }

    async findChildrenByParentId(parentRunId: number, limit = 50): Promise<RunEntity[]> {
        return this.repository.find({
            where: {parentRunId},
            order: {createdAt: 'DESC', id: 'DESC'},
            take: limit,
        });
    }

    async findByWorkflowRunId(workflowRunId: string, limit = 100): Promise<RunEntity[]> {
        const normalizedWorkflowRunId = normalizeNullableString(workflowRunId);
        if (!normalizedWorkflowRunId) return [];
        return this.repository.find({
            where: {workflowRunId: normalizedWorkflowRunId},
            order: {createdAt: 'DESC', id: 'DESC'},
            take: limit,
        });
    }

    async aggregateWorkflowTraceUsage(workflowRunId: string): Promise<WorkflowTraceUsageAggregateRow[]> {
        const normalizedWorkflowRunId = normalizeNullableString(workflowRunId);
        if (!normalizedWorkflowRunId) return [];
        const queryRunner = this.repository.manager.connection.createQueryRunner();
        let hasProviderAttempts: boolean;
        try {
            hasProviderAttempts = await queryRunner.hasTable('workflow_provider_attempts');
        } finally {
            await queryRunner.release();
        }
        if (!hasProviderAttempts) {
            throw new Error('Exact workflow trace usage requires the workflow_provider_attempts ledger');
        }

        const integrityRows = await this.repository.query<WorkflowTraceUsageIntegrityRaw[]>(`
            SELECT
                COALESCE(SUM(CASE
                    WHEN attempt."status" = 'settled' AND attempt."agentRunId" IS NULL THEN 1
                    ELSE 0
                END), 0) AS unlinkedSettledCount,
                COALESCE(SUM(CASE
                    WHEN attempt."executionPhase" IS NULL
                        OR attempt."executionPhase" NOT IN (
                            'source',
                            'recovery_supervisor',
                            'recovery_replay',
                            'recovery_continuation',
                            'recovery_verification'
                        )
                    THEN 1
                    ELSE 0
                END), 0) AS invalidAttemptPhaseCount,
                COALESCE(SUM(CASE
                    WHEN attempt."executionEpoch" IS NULL
                        OR attempt."executionEpoch" <= 0
                        OR attempt."executionEpoch" > COALESCE((
                            SELECT workflowRun."executionEpoch"
                            FROM "workflow_runs" workflowRun
                            WHERE workflowRun."id" = ?
                        ), -1)
                    THEN 1
                    ELSE 0
                END), 0) AS invalidAttemptEpochCount,
                COALESCE(SUM(CASE
                    WHEN attempt."agentRunId" IS NOT NULL
                        AND (
                            agentRun."id" IS NULL
                            OR agentRun."workflowRunId" IS NULL
                            OR agentRun."workflowRunId" <> attempt."workflowRunId"
                        )
                    THEN 1
                    ELSE 0
                END), 0) AS invalidAgentRunLinkCount,
                COALESCE(SUM(CASE
                    WHEN attempt."agentRunId" IS NOT NULL
                        AND agentRun."id" IS NOT NULL
                        AND agentRun."workflowRunId" = attempt."workflowRunId"
                        AND agentRun."executionPhase" <> attempt."executionPhase"
                    THEN 1
                    ELSE 0
                END), 0) AS phaseMismatchCount,
                (
                    SELECT COUNT(*)
                    FROM "runs" workflowAgentRun
                    WHERE workflowAgentRun."workflowRunId" = ?
                        AND (
                            workflowAgentRun."executionPhase" IS NULL
                            OR workflowAgentRun."executionPhase" NOT IN (
                                'source',
                                'recovery_supervisor',
                                'recovery_replay',
                                'recovery_continuation',
                                'recovery_verification'
                            )
                        )
                ) AS invalidAgentRunPhaseCount,
                CASE WHEN EXISTS (
                    SELECT 1
                    FROM "workflow_runs" workflowRun
                    WHERE workflowRun."id" = ?
                ) THEN 0 ELSE 1 END AS missingWorkflowRunCount,
                (
                    SELECT COUNT(*)
                    FROM "workflow_runs" workflowRun
                    WHERE workflowRun."id" = ?
                        AND (
                            workflowRun."executionEpoch" IS NULL
                            OR workflowRun."executionEpoch" < 0
                        )
                ) AS invalidWorkflowRunEpochCount,
                (
                    SELECT COUNT(*)
                    FROM "workflow_runs" workflowRun
                    WHERE workflowRun."id" = ?
                        AND (
                            workflowRun."executionPhase" IS NULL
                            OR workflowRun."executionPhase" NOT IN (
                                'source',
                                'recovery_supervisor',
                                'recovery_replay',
                                'recovery_continuation',
                                'recovery_verification'
                            )
                        )
                ) AS invalidWorkflowRunPhaseCount
            FROM "workflow_provider_attempts" attempt
            LEFT JOIN "runs" agentRun ON agentRun."id" = attempt."agentRunId"
            WHERE attempt."workflowRunId" = ?
        `, [
            normalizedWorkflowRunId,
            normalizedWorkflowRunId,
            normalizedWorkflowRunId,
            normalizedWorkflowRunId,
            normalizedWorkflowRunId,
            normalizedWorkflowRunId,
        ]);
        assertExactWorkflowTraceIntegrity(integrityRows[0], normalizedWorkflowRunId);

        const raw = await this.repository.query<WorkflowTraceUsageAggregateRaw[]>(`
            WITH settledByAgentRun AS (
                SELECT
                    attempt."agentRunId" AS agentRunId,
                    attempt."executionPhase" AS executionPhase,
                    CASE
                        WHEN COUNT(attempt."actualInputTokens") = COUNT(attempt."id")
                        THEN SUM(attempt."actualInputTokens")
                        ELSE NULL
                    END AS inputTokens,
                    CASE
                        WHEN COUNT(attempt."actualCachedInputTokens") = COUNT(attempt."id")
                        THEN SUM(attempt."actualCachedInputTokens")
                        ELSE NULL
                    END AS cachedInputTokens,
                    CASE
                        WHEN COUNT(attempt."actualOutputTokens") = COUNT(attempt."id")
                        THEN SUM(attempt."actualOutputTokens")
                        ELSE NULL
                    END AS outputTokens,
                    CASE
                        WHEN COUNT(attempt."actualTokens") = COUNT(attempt."id")
                        THEN SUM(attempt."actualTokens")
                        ELSE NULL
                    END AS totalTokens,
                    CASE
                        WHEN SUM(CASE
                            WHEN attempt."pricingStatus" = 'priced'
                                AND attempt."actualCostNanoUsd" IS NOT NULL
                            THEN 1
                            ELSE 0
                        END) = COUNT(attempt."id")
                        THEN SUM(attempt."actualCostNanoUsd") / 1000000000.0
                        ELSE NULL
                    END AS estimatedApiCostUsd
                FROM "workflow_provider_attempts" attempt
                INNER JOIN "runs" linkedRun ON linkedRun."id" = attempt."agentRunId"
                WHERE linkedRun."workflowRunId" = ?
                    AND attempt."status" = 'settled'
                GROUP BY attempt."agentRunId", attempt."executionPhase"
            ),
            exactUsage AS (
                SELECT
                    agentRun."id" AS agentRunId,
                    agentRun."executionPhase" AS executionPhase,
                    ledger.inputTokens AS inputTokens,
                    ledger.cachedInputTokens AS cachedInputTokens,
                    ledger.outputTokens AS outputTokens,
                    ledger.totalTokens AS totalTokens,
                    ledger.estimatedApiCostUsd AS estimatedApiCostUsd
                FROM "runs" agentRun
                LEFT JOIN settledByAgentRun ledger ON ledger.agentRunId = agentRun."id"
                    AND ledger.executionPhase = agentRun."executionPhase"
                WHERE agentRun."workflowRunId" = ?
            )
            SELECT
                executionPhase,
                COUNT(agentRunId) AS runCount,
                SUM(CASE
                    WHEN inputTokens IS NOT NULL
                        OR cachedInputTokens IS NOT NULL
                        OR outputTokens IS NOT NULL
                        OR totalTokens IS NOT NULL
                    THEN 1
                    ELSE 0
                END) AS meteredRunCount,
                SUM(CASE WHEN inputTokens IS NOT NULL THEN 1 ELSE 0 END) AS inputKnownRunCount,
                SUM(CASE WHEN cachedInputTokens IS NOT NULL THEN 1 ELSE 0 END) AS cachedInputKnownRunCount,
                SUM(CASE WHEN outputTokens IS NOT NULL THEN 1 ELSE 0 END) AS outputKnownRunCount,
                SUM(CASE WHEN totalTokens IS NOT NULL THEN 1 ELSE 0 END) AS totalKnownRunCount,
                SUM(CASE
                    WHEN inputTokens IS NOT NULL
                        AND cachedInputTokens IS NOT NULL
                        AND outputTokens IS NOT NULL
                    THEN 1
                    ELSE 0
                END) AS completeUsageRunCount,
                COALESCE(SUM(inputTokens), 0) AS inputTokens,
                COALESCE(SUM(cachedInputTokens), 0) AS cachedInputTokens,
                COALESCE(SUM(outputTokens), 0) AS outputTokens,
                COALESCE(SUM(totalTokens), 0) AS totalTokens,
                SUM(CASE
                    WHEN inputTokens IS NOT NULL
                        AND cachedInputTokens IS NOT NULL
                        AND outputTokens IS NOT NULL
                        AND estimatedApiCostUsd IS NOT NULL
                    THEN 1
                    ELSE 0
                END) AS pricedRunCount,
                COALESCE(SUM(CASE
                    WHEN inputTokens IS NOT NULL
                        AND cachedInputTokens IS NOT NULL
                        AND outputTokens IS NOT NULL
                    THEN estimatedApiCostUsd
                    ELSE 0
                END), 0) AS estimatedApiCostUsd
            FROM exactUsage
            GROUP BY executionPhase
            ORDER BY executionPhase ASC
        `, [normalizedWorkflowRunId, normalizedWorkflowRunId]);
        return mapWorkflowTraceUsageRows(raw);
    }

    async findById(id: number): Promise<RunEntity | null> {
        return this.repository.findOne({where: {id}});
    }

    async findLatestByAgent(
        agent: string,
        issueKey?: string,
        scopeId?: string,
        scopeSource?: RunScopeSource,
        provider?: string | null,
    ): Promise<RunEntity | null> {
        const normalizedIssueKey = normalizeNullableString(issueKey);
        const normalizedProvider = normalizeNullableString(provider ?? null);
        const scope = resolveScope(normalizedIssueKey, scopeId, scopeSource);
        const providerFilter = normalizedProvider ? {provider: normalizedProvider} : {};
        if (scope) {
            const byScoped = await this.repository.findOne({
                where: {agent, scopeId: scope.id, scopeSource: scope.source, ...providerFilter},
                order: {createdAt: 'DESC', id: 'DESC'},
            });
            if (byScoped) return byScoped;
            const byScopeIdOnly = await this.repository.findOne({
                where: {agent, scopeId: scope.id, ...providerFilter},
                order: {createdAt: 'DESC', id: 'DESC'},
            });
            if (byScopeIdOnly) return byScopeIdOnly;
        }
        if (normalizedIssueKey) {
            return this.repository.findOne({
                where: {agent, issueKey: normalizedIssueKey, ...providerFilter},
                order: {createdAt: 'DESC', id: 'DESC'},
            });
        }

        return null;
    }

    async finishRun(
        runId: number,
        status: string,
        sessionId: string | null,
        tokenUsage?: RunTokenUsage | null,
        response?: string | null,
        pricingAttribution?: ApiTokenCostAttribution | null,
        failure?: AuditErrorMetadata | null,
        completionPayloadJson?: string,
    ): Promise<void> {
        const normalizedSessionId = normalizeNullableString(sessionId);
        await this.repository.manager.transaction(async (manager) => {
            const result = await manager.getRepository(RunEntity).update(
                {id: runId},
                {
                    status,
                    sessionId: normalizedSessionId,
                    finishedAt: new Date(),
                    response: normalizeNullableString(response ?? null),
                    inputTokens: tokenUsage?.inputTokens ?? null,
                    cachedInputTokens: tokenUsage?.cachedInputTokens ?? null,
                    outputTokens: tokenUsage?.outputTokens ?? null,
                    totalTokens: tokenUsage?.totalTokens ?? null,
                    cachedInputStatus: tokenUsage?.cachedInputStatus ?? null,
                    cachedInputSource: tokenUsage?.cachedInputSource ?? null,
                    tokenUsageRawJson: tokenUsage?.rawUsage
                        ? JSON.stringify(tokenUsage.rawUsage)
                        : null,
                    pricingAttributionJson: pricingAttribution
                        ? JSON.stringify(pricingAttribution)
                        : null,
                    errorCode: status === 'failed'
                        ? failure?.errorCode ?? 'run_failed'
                        : null,
                    errorMessage: status === 'failed'
                        ? failure?.errorMessage ?? 'Agent run failed.'
                        : null,
                    errorAt: status === 'failed' ? failure?.errorAt ?? new Date() : null,
                },
            );
            if (result.affected !== 1) {
                throw new Error(`Run ${runId} does not exist.`);
            }
            if (completionPayloadJson === undefined) return;
            await manager.createQueryBuilder()
                .insert()
                .into(AgentRunCompletionOutboxEntity)
                .values({
                    runId,
                    payloadJson: completionPayloadJson,
                    attempts: 0,
                    availableAt: new Date(),
                    lastError: null,
                })
                .orIgnore()
                .execute();
        });
    }
}

function normalizeNullablePositiveInteger(value: number | null): number | null {
    return Number.isSafeInteger(value) && value !== null && value > 0 ? value : null;
}

function serializePromptMetadata(metadata: RunPromptMetadataV1 | null): string | null {
    return metadata ? JSON.stringify(RunPromptMetadataV1Schema.parse(metadata)) : null;
}

type ResolvedScope = {
    source: RunScopeSource;
    id: string;
};

export type WorkflowTraceUsageAggregateRow = {
    executionPhase: string;
    runCount: number;
    meteredRunCount: number;
    inputKnownRunCount: number;
    cachedInputKnownRunCount: number;
    outputKnownRunCount: number;
    totalKnownRunCount: number;
    completeUsageRunCount: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    totalTokens: number;
    pricedRunCount: number;
    estimatedApiCostUsd: number;
};

type WorkflowTraceUsageAggregateRaw = Record<keyof WorkflowTraceUsageAggregateRow, string | number | null>;

type WorkflowTraceUsageIntegrityRaw = {
    unlinkedSettledCount: string | number | null;
    invalidAttemptPhaseCount: string | number | null;
    invalidAttemptEpochCount: string | number | null;
    invalidAgentRunLinkCount: string | number | null;
    phaseMismatchCount: string | number | null;
    invalidAgentRunPhaseCount: string | number | null;
    missingWorkflowRunCount: string | number | null;
    invalidWorkflowRunEpochCount: string | number | null;
    invalidWorkflowRunPhaseCount: string | number | null;
};

const WORKFLOW_TRACE_EXECUTION_PHASES = new Set([
    'source',
    'recovery_supervisor',
    'recovery_replay',
    'recovery_continuation',
    'recovery_verification',
]);

function assertExactWorkflowTraceIntegrity(
    row: WorkflowTraceUsageIntegrityRaw | undefined,
    workflowRunId: string,
): void {
    if (!row) {
        throw new Error(`Exact workflow trace integrity could not be read for run ${workflowRunId}`);
    }
    const violations = Object.entries(row)
        .map(([name, value]) => [name, strictNonNegativeAggregate(value, name)] as const)
        .filter(([, count]) => count > 0);
    if (violations.length === 0) return;
    const details = violations.map(([name, count]) => `${name}=${count}`).join(', ');
    throw new Error(`Exact workflow trace linkage is inconsistent for run ${workflowRunId}: ${details}`);
}

function mapWorkflowTraceUsageRows(rows: readonly WorkflowTraceUsageAggregateRaw[]): WorkflowTraceUsageAggregateRow[] {
    return rows.map((row) => ({
        executionPhase: requireWorkflowTraceExecutionPhase(row.executionPhase),
        runCount: strictNonNegativeAggregate(row.runCount, 'runCount'),
        meteredRunCount: strictNonNegativeAggregate(row.meteredRunCount, 'meteredRunCount'),
        inputKnownRunCount: strictNonNegativeAggregate(row.inputKnownRunCount, 'inputKnownRunCount'),
        cachedInputKnownRunCount: strictNonNegativeAggregate(
            row.cachedInputKnownRunCount,
            'cachedInputKnownRunCount',
        ),
        outputKnownRunCount: strictNonNegativeAggregate(row.outputKnownRunCount, 'outputKnownRunCount'),
        totalKnownRunCount: strictNonNegativeAggregate(row.totalKnownRunCount, 'totalKnownRunCount'),
        completeUsageRunCount: strictNonNegativeAggregate(
            row.completeUsageRunCount,
            'completeUsageRunCount',
        ),
        inputTokens: strictNonNegativeAggregate(row.inputTokens, 'inputTokens'),
        cachedInputTokens: strictNonNegativeAggregate(row.cachedInputTokens, 'cachedInputTokens'),
        outputTokens: strictNonNegativeAggregate(row.outputTokens, 'outputTokens'),
        totalTokens: strictNonNegativeAggregate(row.totalTokens, 'totalTokens'),
        pricedRunCount: strictNonNegativeAggregate(row.pricedRunCount, 'pricedRunCount'),
        estimatedApiCostUsd: strictNonNegativeAggregate(
            row.estimatedApiCostUsd,
            'estimatedApiCostUsd',
        ),
    }));
}

function requireWorkflowTraceExecutionPhase(value: string | number | null): string {
    if (typeof value !== 'string' || !WORKFLOW_TRACE_EXECUTION_PHASES.has(value)) {
        throw new Error(`Invalid exact workflow trace execution phase: ${String(value)}`);
    }
    return value;
}

function strictNonNegativeAggregate(value: string | number | null, field: string): number {
    if (value === null || (typeof value === 'string' && value.trim().length === 0)) {
        throw new Error(`Missing exact workflow trace aggregate ${field}`);
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid exact workflow trace aggregate ${field}: ${String(value)}`);
    }
    return parsed;
}

function normalizeNullableString(value: string | null | undefined): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function normalizeCredentialSource(value: LlmCredentialSource | null | undefined): LlmCredentialSource | null {
    return value === 'personal' || value === 'team' ? value : null;
}

function resolveScope(
    issueKey: string | null,
    scopeId: string | undefined,
    scopeSource: RunScopeSource | undefined,
): ResolvedScope | null {
    const normalizedScopeId = normalizeNullableString(scopeId);
    if (normalizedScopeId) {
        return {
            id: normalizedScopeId,
            source: scopeSource ?? inferScopeSource(normalizedScopeId),
        };
    }

    if (!issueKey) return null;
    return {
        source: 'jira',
        id: `jira:${issueKey}`,
    };
}
