import {Injectable} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {
    WorkflowActionJournalEntity,
    WorkflowBudgetAccountEntity,
    WorkflowProviderAttemptEntity,
} from '../../workflows/entities/workflow-recovery-state.entities';
import type {WorkflowCompletionMode, WorkflowExecutionPhase} from '../../workflows/entities/workflow-run.entity';
import {serializeIsoTimestamp} from '../../../shared/utils/iso-timestamp';
import {isRecord} from '../../../shared/utils/unknown.utils';

export type TraceSample<T> = {
    totalCount: number;
    sampleCount: number;
    truncated: boolean;
    items: T[];
};

export type WorkflowRecoveryTraceSnapshot = {
    runtime: {
        executionEpoch: number;
        executionPhase: WorkflowExecutionPhase;
        completionMode: WorkflowCompletionMode | null;
    };
    budgetAccounts: TraceSample<Record<string, unknown>>;
    providerAttempts: TraceSample<Record<string, unknown>>;
    providerAttemptTotals: {
        inclusive: Record<string, number>;
        byExecutionPhase: Record<string, Record<string, number>>;
    };
    actionJournal: TraceSample<Record<string, unknown>>;
};

@Injectable()
export class WorkflowTraceStateService {
    constructor(private readonly dataSource: DataSource) {}

    async load(workflowRunId: string, requestedLimit: number): Promise<WorkflowRecoveryTraceSnapshot> {
        const limit = Math.max(1, Math.min(200, Math.trunc(requestedLimit)));
        await requireProviderAttemptTable(this.dataSource);
        const budgetsRepository = this.dataSource.getRepository(WorkflowBudgetAccountEntity);
        const providerAttemptsRepository = this.dataSource.getRepository(WorkflowProviderAttemptEntity);
        const actionJournalRepository = this.dataSource.getRepository(WorkflowActionJournalEntity);
        const workflowRun = firstQueryRecord(await this.dataSource.query(
            `SELECT "executionEpoch", "executionPhase", "completionMode"
            FROM "workflow_runs"
            WHERE "id" = ?`,
            [workflowRunId],
        ));
        if (workflowRun === null) {
            throw new WorkflowTraceIntegrityError(
                `Workflow run "${workflowRunId}" does not exist.`,
            );
        }
        const executionEpoch = Number(workflowRun.executionEpoch);
        if (!Number.isSafeInteger(executionEpoch) || executionEpoch < 0) {
            throw new WorkflowTraceIntegrityError(
                `Workflow run "${workflowRunId}" has an invalid execution epoch.`,
            );
        }
        const [
            budgetAccountCount,
            budgetAccounts,
            providerAttemptCount,
            providerAttempts,
            providerAttemptTotals,
            providerAttemptIntegrity,
            actionCount,
            actions,
        ] = await Promise.all([
            budgetsRepository.count({where: {workflowRunId}}),
            budgetsRepository.find({where: {workflowRunId}, order: {createdAt: 'DESC'}, take: limit}),
            providerAttemptsRepository.count({where: {workflowRunId}}),
            providerAttemptsRepository.find({where: {workflowRunId}, order: {createdAt: 'DESC'}, take: limit}),
            providerAttemptsRepository.createQueryBuilder('attempt')
                    .select(providerAttemptPhaseExpression(), 'executionPhase')
                    .addSelect('COUNT(attempt.id)', 'attemptCount')
                    .addSelect(`SUM(CASE WHEN attempt.status = 'settled' THEN 1 ELSE 0 END)`, 'settledCount')
                    .addSelect(`SUM(CASE WHEN attempt.status = 'settled' AND attempt.agentRunId IS NOT NULL THEN 1 ELSE 0 END)`, 'linkedSettledCount')
                    .addSelect(`SUM(CASE WHEN attempt.status = 'charged_unknown' THEN 1 ELSE 0 END)`, 'chargedUnknownCount')
                    .addSelect(`SUM(CASE WHEN attempt.status = 'released' THEN 1 ELSE 0 END)`, 'releasedCount')
                    .addSelect(`SUM(CASE WHEN attempt.status = 'reserved' THEN 1 ELSE 0 END)`, 'reservedCount')
                    .addSelect(`SUM(CASE WHEN attempt.status = 'denied' THEN 1 ELSE 0 END)`, 'deniedCount')
                    .addSelect(`SUM(CASE WHEN attempt.status = 'charged_unknown' AND attempt.pricingStatus = 'priced' THEN 1 ELSE 0 END)`, 'pricedChargedUnknownCount')
                    .addSelect(`SUM(CASE WHEN attempt.status = 'charged_unknown' AND attempt.pricingStatus <> 'priced' THEN 1 ELSE 0 END)`, 'unpricedChargedUnknownCount')
                    .addSelect(`COALESCE(SUM(CASE WHEN attempt.status = 'settled' THEN COALESCE(attempt.actualTokens, attempt.reservedTokens) ELSE 0 END), 0)`, 'settledTokens')
                    .addSelect(`COALESCE(SUM(CASE WHEN attempt.status = 'settled' THEN COALESCE(attempt.actualCostNanoUsd, attempt.reservedCostNanoUsd) ELSE 0 END), 0)`, 'settledCostNanoUsd')
                    .addSelect(`COALESCE(SUM(CASE WHEN attempt.status = 'charged_unknown' THEN attempt.reservedTokens ELSE 0 END), 0)`, 'chargedUnknownTokens')
                    .addSelect(`COALESCE(SUM(CASE WHEN attempt.status = 'charged_unknown' THEN attempt.reservedCostNanoUsd ELSE 0 END), 0)`, 'chargedUnknownCostNanoUsd')
                    .addSelect(`COALESCE(SUM(CASE WHEN attempt.status = 'settled' THEN COALESCE(attempt.actualTokens, attempt.reservedTokens) WHEN attempt.status = 'charged_unknown' THEN attempt.reservedTokens ELSE 0 END), 0)`, 'chargedTokens')
                    .addSelect(`COALESCE(SUM(CASE WHEN attempt.status = 'settled' THEN COALESCE(attempt.actualCostNanoUsd, attempt.reservedCostNanoUsd) WHEN attempt.status = 'charged_unknown' THEN attempt.reservedCostNanoUsd ELSE 0 END), 0)`, 'chargedCostNanoUsd')
                    .where('attempt.workflowRunId = :workflowRunId', {workflowRunId})
                    .groupBy(providerAttemptPhaseExpression())
                .getRawMany<ProviderAttemptTotalsRaw>(),
            loadProviderAttemptIntegrity(this.dataSource, workflowRunId, executionEpoch),
            actionJournalRepository.count({where: {workflowRunId}}),
            actionJournalRepository.find({where: {workflowRunId}, order: {createdAt: 'DESC'}, take: limit}),
        ]);
        assertProviderAttemptIntegrity(workflowRunId, providerAttemptIntegrity);
        return {
                runtime: {
                    executionEpoch,
                    executionPhase: requireExecutionPhase(workflowRun.executionPhase),
                    completionMode: requireCompletionMode(workflowRun.completionMode),
                },
                budgetAccounts: traceSample(budgetAccounts.map((account) => ({
                    maxTokens: account.maxTokens,
                    usedTokens: account.usedTokens,
                    reservedTokens: account.reservedTokens,
                    maxCostUsd: nanoUsd(account.maxCostNanoUsd),
                    usedCostUsd: nanoUsd(account.usedCostNanoUsd),
                    reservedCostUsd: nanoUsd(account.reservedCostNanoUsd),
                    maxActiveWallClockMs: account.maxActiveWallClockMs,
                    activeWallClockMs: account.activeWallClockMs,
                    maxCalendarAgeMs: account.maxCalendarAgeMs,
                    maxLlmTurns: account.maxLlmTurns,
                    llmTurns: account.llmTurns,
                    maxToolCalls: account.maxToolCalls,
                    toolCalls: account.toolCalls,
                    maxAgentCalls: account.maxAgentCalls,
                    agentCalls: account.agentCalls,
                    exhaustedDimension: account.exhaustedDimension,
                    exhausted: account.exhaustedDimension !== null,
                    createdAt: serializeIsoTimestamp(account.createdAt),
                    updatedAt: serializeIsoTimestamp(account.updatedAt),
                })), budgetAccountCount),
                providerAttempts: traceSample(providerAttempts.map((attempt) => ({
                    id: attempt.id,
                    agentRunId: attempt.agentRunId,
                    budgetAccountId: attempt.budgetAccountId,
                    executionEpoch: attempt.executionEpoch,
                    stepId: attempt.stepId,
                    stepAttempt: attempt.stepAttempt,
                    executionPhase: requireExecutionPhase(attempt.executionPhase),
                    turn: attempt.turn,
                    retry: attempt.retry,
                    provider: attempt.provider,
                    model: attempt.model,
                    pricingStatus: attempt.pricingStatus,
                    reservedTokens: attempt.reservedTokens,
                    reservedCostUsd: nanoUsd(attempt.reservedCostNanoUsd),
                    actualTokens: attempt.actualTokens,
                    actualInputTokens: attempt.actualInputTokens,
                    actualCachedInputTokens: attempt.actualCachedInputTokens,
                    actualOutputTokens: attempt.actualOutputTokens,
                    actualCostUsd: attempt.actualCostNanoUsd === null ? null : nanoUsd(attempt.actualCostNanoUsd),
                    status: attempt.status,
                    denialReason: attempt.denialReason,
                    createdAt: serializeIsoTimestamp(attempt.createdAt),
                    settledAt: serializeIsoTimestamp(attempt.settledAt),
                })), providerAttemptCount),
                providerAttemptTotals: mapProviderAttemptTotals(providerAttemptTotals),
                actionJournal: traceSample(actions.map((action) => ({
                    id: action.id,
                    executionEpoch: action.executionEpoch,
                    stepPath: parsePersistedJson(workflowRunId, 'workflow_action_journal.stepPathJson', action.stepPathJson),
                    actionName: action.actionName,
                    subjectDigest: action.subjectDigest,
                    risk: action.risk,
                    status: action.status,
                    cachedResult: action.resultJson !== null,
                    preconditionDigest: action.preconditionDigest,
                    reconciliation: parsePersistedJson(
                        workflowRunId,
                        'workflow_action_journal.reconciliationJson',
                        action.reconciliationJson,
                    ),
                    createdAt: serializeIsoTimestamp(action.createdAt),
                    updatedAt: serializeIsoTimestamp(action.updatedAt),
                })), actionCount),
        };
    }
}

function traceSample<T>(items: T[], totalCount: number): TraceSample<T> {
    return {
        totalCount,
        sampleCount: items.length,
        truncated: items.length < totalCount,
        items,
    };
}

function requireExecutionPhase(value: unknown): WorkflowExecutionPhase {
    const normalized = typeof value === 'string' ? value.trim() : '';
    if (!EXECUTION_PHASES.has(normalized as WorkflowExecutionPhase)) {
        throw new Error(`Invalid persisted workflow execution phase "${normalized || '<empty>'}".`);
    }
    return normalized as WorkflowExecutionPhase;
}

function requireCompletionMode(value: unknown): WorkflowCompletionMode | null {
    if (value === null) return null;
    if (
        value === 'original'
        || value === 'recovered_resumed'
        || value === 'recovered_replaced_tail'
    ) {
        return value;
    }
    throw new WorkflowTraceIntegrityError(
        'Invalid persisted workflow completion mode.',
    );
}

const EXECUTION_PHASES = new Set<WorkflowExecutionPhase>([
    'source',
    'recovery_supervisor',
    'recovery_replay',
    'recovery_continuation',
    'recovery_verification',
]);

function nanoUsd(value: number): number {
    return Math.round((value / 1_000_000_000) * 100_000_000) / 100_000_000;
}

export class WorkflowTraceIntegrityError extends Error {
    readonly code = 'workflow_trace_integrity_failure' as const;

    constructor(message: string) {
        super(message);
        this.name = WorkflowTraceIntegrityError.name;
    }
}

function parsePersistedJson(workflowRunId: string, field: string, value: string | null): unknown {
    if (value === null) return null;
    try {
        return JSON.parse(value) as unknown;
    } catch {
        throw new WorkflowTraceIntegrityError(
            `Workflow run "${workflowRunId}" contains corrupted persisted JSON in ${field}.`,
        );
    }
}

type ProviderAttemptIntegrity = {
    invalidPhaseCount: number;
    invalidEpochCount: number;
    unlinkedSettledCount: number;
    invalidAgentRunLinkCount: number;
    mismatchedAgentRunPhaseCount: number;
};

async function requireProviderAttemptTable(dataSource: DataSource): Promise<void> {
    const queryRunner = dataSource.createQueryRunner();
    try {
        if (!await queryRunner.hasTable('workflow_provider_attempts')) {
            throw new Error('Required workflow provider-attempt table is missing.');
        }
    } finally {
        await queryRunner.release();
    }
}

async function loadProviderAttemptIntegrity(
    dataSource: DataSource,
    workflowRunId: string,
    executionEpoch: number,
): Promise<ProviderAttemptIntegrity> {
    const phases = [...EXECUTION_PHASES].map((phase) => `'${phase}'`).join(', ');
    const integrity = firstQueryRecord(await dataSource.query(
        `SELECT
            COALESCE(SUM(CASE WHEN attempt."executionPhase" NOT IN (${phases}) THEN 1 ELSE 0 END), 0) AS "invalidPhaseCount",
            COALESCE(SUM(CASE WHEN attempt."executionEpoch" <= 0 OR attempt."executionEpoch" > ? THEN 1 ELSE 0 END), 0) AS "invalidEpochCount",
            COALESCE(SUM(CASE WHEN attempt."status" = 'settled' AND attempt."agentRunId" IS NULL THEN 1 ELSE 0 END), 0) AS "unlinkedSettledCount",
            COALESCE(SUM(CASE WHEN attempt."agentRunId" IS NOT NULL AND (run."id" IS NULL OR run."workflowRunId" <> attempt."workflowRunId") THEN 1 ELSE 0 END), 0) AS "invalidAgentRunLinkCount",
            COALESCE(SUM(CASE WHEN attempt."agentRunId" IS NOT NULL AND run."id" IS NOT NULL AND run."workflowRunId" = attempt."workflowRunId" AND run."executionPhase" <> attempt."executionPhase" THEN 1 ELSE 0 END), 0) AS "mismatchedAgentRunPhaseCount"
        FROM "workflow_provider_attempts" attempt
        LEFT JOIN "runs" run ON run."id" = attempt."agentRunId"
        WHERE attempt."workflowRunId" = ?`,
        [executionEpoch, workflowRunId],
    ));
    if (integrity === null) {
        throw new WorkflowTraceIntegrityError(
            `Workflow run "${workflowRunId}" integrity queries returned no result.`,
        );
    }
    return {
        invalidPhaseCount: integrityCount(integrity.invalidPhaseCount, 'invalidPhaseCount'),
        invalidEpochCount: integrityCount(integrity.invalidEpochCount, 'invalidEpochCount'),
        unlinkedSettledCount: integrityCount(integrity.unlinkedSettledCount, 'unlinkedSettledCount'),
        invalidAgentRunLinkCount: integrityCount(integrity.invalidAgentRunLinkCount, 'invalidAgentRunLinkCount'),
        mismatchedAgentRunPhaseCount: integrityCount(
            integrity.mismatchedAgentRunPhaseCount,
            'mismatchedAgentRunPhaseCount',
        ),
    };
}

function firstQueryRecord(value: unknown): Record<string, unknown> | null {
    if (!Array.isArray(value) || !isRecord(value[0])) return null;
    return value[0];
}

function integrityCount(value: unknown, field: string): number {
    const count = Number(value);
    if (!Number.isSafeInteger(count) || count < 0) {
        throw new WorkflowTraceIntegrityError(
            `Workflow provider-attempt integrity count "${field}" is invalid.`,
        );
    }
    return count;
}

function assertProviderAttemptIntegrity(
    workflowRunId: string,
    integrity: ProviderAttemptIntegrity,
): void {
    if (integrity.invalidPhaseCount > 0) {
        throw new WorkflowTraceIntegrityError(`Workflow run "${workflowRunId}" has provider attempts with invalid execution phases.`);
    }
    if (integrity.invalidEpochCount > 0) {
        throw new WorkflowTraceIntegrityError(`Workflow run "${workflowRunId}" has provider attempts with invalid execution epochs.`);
    }
    if (integrity.unlinkedSettledCount > 0) {
        throw new WorkflowTraceIntegrityError(`Workflow run "${workflowRunId}" has settled provider attempts without agent-run links.`);
    }
    if (integrity.invalidAgentRunLinkCount > 0) {
        throw new WorkflowTraceIntegrityError(`Workflow run "${workflowRunId}" has provider attempts linked to missing or unrelated agent runs.`);
    }
    if (integrity.mismatchedAgentRunPhaseCount > 0) {
        throw new WorkflowTraceIntegrityError(`Workflow run "${workflowRunId}" has provider attempts whose execution phases differ from their agent runs.`);
    }
}

type ProviderAttemptTotalsRaw = {
    executionPhase: string | null;
    attemptCount: string | number | null;
    settledCount: string | number | null;
    linkedSettledCount: string | number | null;
    chargedUnknownCount: string | number | null;
    releasedCount: string | number | null;
    reservedCount: string | number | null;
    deniedCount: string | number | null;
    pricedChargedUnknownCount: string | number | null;
    unpricedChargedUnknownCount: string | number | null;
    settledTokens: string | number | null;
    settledCostNanoUsd: string | number | null;
    chargedUnknownTokens: string | number | null;
    chargedUnknownCostNanoUsd: string | number | null;
    chargedTokens: string | number | null;
    chargedCostNanoUsd: string | number | null;
};

function mapProviderAttemptTotals(rows: readonly ProviderAttemptTotalsRaw[]): WorkflowRecoveryTraceSnapshot['providerAttemptTotals'] {
    const inclusive = emptyProviderAttemptTotals();
    const byExecutionPhase: Record<string, Record<string, number>> = {};
    for (const row of rows) {
        const totals = {
            attemptCount: aggregateNumber(row.attemptCount, 'attemptCount'),
            settledCount: aggregateNumber(row.settledCount, 'settledCount'),
            linkedSettledCount: aggregateNumber(row.linkedSettledCount, 'linkedSettledCount'),
            chargedUnknownCount: aggregateNumber(row.chargedUnknownCount, 'chargedUnknownCount'),
            releasedCount: aggregateNumber(row.releasedCount, 'releasedCount'),
            reservedCount: aggregateNumber(row.reservedCount, 'reservedCount'),
            deniedCount: aggregateNumber(row.deniedCount, 'deniedCount'),
            pricedChargedUnknownCount: aggregateNumber(
                row.pricedChargedUnknownCount,
                'pricedChargedUnknownCount',
            ),
            unpricedChargedUnknownCount: aggregateNumber(
                row.unpricedChargedUnknownCount,
                'unpricedChargedUnknownCount',
            ),
            settledTokens: aggregateNumber(row.settledTokens, 'settledTokens'),
            settledCostUsd: nanoUsd(aggregateNumber(row.settledCostNanoUsd, 'settledCostNanoUsd')),
            chargedUnknownTokens: aggregateNumber(row.chargedUnknownTokens, 'chargedUnknownTokens'),
            chargedUnknownCostUsd: nanoUsd(aggregateNumber(
                row.chargedUnknownCostNanoUsd,
                'chargedUnknownCostNanoUsd',
            )),
            chargedTokens: aggregateNumber(row.chargedTokens, 'chargedTokens'),
            chargedCostUsd: nanoUsd(aggregateNumber(row.chargedCostNanoUsd, 'chargedCostNanoUsd')),
        };
        if (totals.settledCount !== totals.linkedSettledCount) {
            throw new Error('Workflow trace has settled provider attempts without exact agent-run links.');
        }
        byExecutionPhase[requireExecutionPhase(row.executionPhase)] = totals;
        for (const [key, value] of Object.entries(totals)) inclusive[key] += value;
    }
    for (const key of ['settledCostUsd', 'chargedUnknownCostUsd', 'chargedCostUsd']) {
        inclusive[key] = Math.round(inclusive[key] * 100_000_000) / 100_000_000;
    }
    return {inclusive, byExecutionPhase};
}

function emptyProviderAttemptTotals(): Record<string, number> {
    return {
        attemptCount: 0,
        settledCount: 0,
        linkedSettledCount: 0,
        chargedUnknownCount: 0,
        releasedCount: 0,
        reservedCount: 0,
        deniedCount: 0,
        pricedChargedUnknownCount: 0,
        unpricedChargedUnknownCount: 0,
        settledTokens: 0,
        settledCostUsd: 0,
        chargedUnknownTokens: 0,
        chargedUnknownCostUsd: 0,
        chargedTokens: 0,
        chargedCostUsd: 0,
    };
}

function aggregateNumber(value: string | number | null, field: string): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Workflow provider-attempt aggregate field "${field}" is invalid.`);
    }
    return parsed;
}

function providerAttemptPhaseExpression(): string {
    return 'attempt.executionPhase';
}
