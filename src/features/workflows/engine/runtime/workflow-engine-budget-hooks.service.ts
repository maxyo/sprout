import {randomUUID} from 'node:crypto';
import {Injectable, Logger, Optional} from '@nestjs/common';
import {DataSource, type EntityManager} from 'typeorm';
import {z} from 'zod';
import type {ApiTokenCostAttribution} from '../../../agents/llm/internal/api-token-pricing';
import {ApiTokenPricingService} from '../../../agents/llm/api-token-pricing.service';
import type {RunTokenUsage} from '../../../../shared/contracts/app.types';
import {RunEntity} from '../../../../platform/persistence/entities/run.entity';
import {AgentMetricsService} from '../../../../platform/metrics/agent-metrics.service';
import type {AgentProviderBudgetHooks} from '../../../agents/runtime/agent.service';
import type {McpRuntimeToolBudgetHooks} from '../../../mcp/contracts/mcp-tool.types';
import {
    WorkflowActionJournalEntity,
    WorkflowBudgetAccountEntity,
    WorkflowProviderAttemptEntity,
} from '../../entities/workflow-recovery-state.entities';
import {WorkflowRunRelationEntity} from '../../entities/workflow-engine-state.entities';
import {WorkflowRunEntity} from '../../entities/workflow-run.entity';
import {stableJson, stableSha256} from '../common';
import type {WorkflowRuntimePolicy} from '../runtime-policy';
import {isUnlimitedWorkflowRuntimeLimit} from './workflow-runtime-limits';

const MAX_ANCESTOR_DEPTH = 50;
const MAX_AGGREGATE_BUDGET_COUNTER = 2_147_483_647;
const AGGREGATE_BUDGET_ACTION_NAME = 'workflow:aggregate-budget-reservation';

const AggregateBudgetUsageSchema = z.object({
    toolCalls: z.number().int().nonnegative().max(MAX_AGGREGATE_BUDGET_COUNTER),
    selectedItems: z.number().int().nonnegative().max(MAX_AGGREGATE_BUDGET_COUNTER),
    loopIterations: z.number().int().nonnegative().max(MAX_AGGREGATE_BUDGET_COUNTER),
    inputBytes: z.number().int().nonnegative().max(MAX_AGGREGATE_BUDGET_COUNTER),
    outputBytes: z.number().int().nonnegative().max(MAX_AGGREGATE_BUDGET_COUNTER),
}).strict();

const AggregateBudgetReservationInputSchema = AggregateBudgetUsageSchema.partial().extend({
    reservationKey: z.string()
        .min(1)
        .max(512)
        .refine((value) => value.trim().length > 0, 'Reservation key must not be blank.'),
}).strict().transform(({reservationKey, ...usage}) => ({
    reservationKey,
    usage: AggregateBudgetUsageSchema.parse({
        toolCalls: 0,
        selectedItems: 0,
        loopIterations: 0,
        inputBytes: 0,
        outputBytes: 0,
        ...usage,
    }),
}));

const PersistedAggregateBudgetReservationSchema = z.object({
    kind: z.literal(AGGREGATE_BUDGET_ACTION_NAME),
    reservationKeyDigest: z.string().min(1),
    usage: AggregateBudgetUsageSchema,
    ancestorWorkflowRunIds: z.array(z.string().min(1)).min(1),
}).strict();

type AggregateBudgetUsage = z.infer<typeof AggregateBudgetUsageSchema>;

type NormalizedProviderUsage = {
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
    actualTokens: number | null;
};

const EMPTY_PROVIDER_USAGE: NormalizedProviderUsage = {
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    actualTokens: null,
};

export type WorkflowEngineAggregateBudgetReservationInput = z.input<
    typeof AggregateBudgetReservationInputSchema
>;

export type WorkflowEngineAggregateBudgetReservationResult = {
    reservationId: string;
    reserved: boolean;
};

export type WorkflowEngineBudgetFence = {
    workflowRunId: string;
    executionEpoch: number;
    leaseToken: string;
    workflowName: string;
    stepId: string;
    stepAttempt: number;
    runtimePolicy: WorkflowRuntimePolicy;
};

export type WorkflowEngineBudgetFenceErrorReason =
    | 'budget_exhausted'
    | 'execution_fence'
    | 'state_invalid';

export class WorkflowEngineBudgetFenceError extends Error {
    override readonly name = 'WorkflowEngineBudgetFenceError';

    public constructor(
        message: string,
        public readonly reason: WorkflowEngineBudgetFenceErrorReason = 'state_invalid',
    ) {
        super(message);
    }
}

@Injectable()
export class WorkflowEngineBudgetHooksService {
    private readonly logger = new Logger(WorkflowEngineBudgetHooksService.name);

    public constructor(
        private readonly dataSource: DataSource,
        @Optional() private readonly pricing?: ApiTokenPricingService,
        @Optional() private readonly metrics?: AgentMetricsService,
    ) {}

    async reserveAggregateUsage(
        fence: WorkflowEngineBudgetFence,
        input: WorkflowEngineAggregateBudgetReservationInput,
    ): Promise<WorkflowEngineAggregateBudgetReservationResult> {
        const parsed = AggregateBudgetReservationInputSchema.parse(input);
        const identity = aggregateReservationIdentity(fence, parsed);
        try {
            return await this.dataSource.transaction(async (manager) => {
                await lockExecutionFence(manager, fence);
                const accounts = await ancestorBudgetAccounts(manager, fence.workflowRunId);
                const existing = await findAggregateReservation(manager, identity);
                if (existing !== null) {
                    assertMatchingAggregateReservation(existing, identity, accounts);
                    return {reservationId: identity.reservationId, reserved: false};
                }
                for (const account of accounts) {
                    await reserveAggregateAccount(manager, account, parsed.usage);
                }
                await manager.getRepository(WorkflowActionJournalEntity).insert({
                    id: identity.reservationId,
                    workflowRunId: fence.workflowRunId,
                    executionEpoch: fence.executionEpoch,
                    leaseToken: fence.leaseToken,
                    stepPathJson: identity.stepPathJson,
                    actionName: AGGREGATE_BUDGET_ACTION_NAME,
                    subjectDigest: identity.subjectDigest,
                    risk: 'idempotent',
                    status: 'observed',
                    resultJson: aggregateReservationResultJson(identity, accounts),
                    preconditionDigest: identity.preconditionDigest,
                    reconciliationJson: null,
                });
                return {reservationId: identity.reservationId, reserved: true};
            });
        } catch (error) {
            const recovered = await this.resolveConcurrentAggregateReservation(
                fence,
                identity,
            );
            if (recovered !== null) return recovered;
            throw error;
        }
    }

    providerBudget(fence: WorkflowEngineBudgetFence): AgentProviderBudgetHooks {
        return {
            reserve: async (input) => this.reserveProviderAttempt(fence, input),
            settle: async (attemptId, usage) => this.settleProviderAttempt(
                fence,
                attemptId,
                usage,
            ),
            release: async (attemptId) => this.releaseProviderAttempt(fence, attemptId),
            chargeUnknown: async (attemptId) => this.chargeUnknownProviderAttempt(
                fence,
                attemptId,
            ),
        };
    }

    toolBudget(
        fence: WorkflowEngineBudgetFence,
        allowedToolNames: ReadonlySet<string>,
    ): McpRuntimeToolBudgetHooks {
        return {
            reserve: async ({toolName, input}) => {
                if (!allowedToolNames.has(toolName)) {
                    throw new WorkflowEngineBudgetFenceError(
                        `Tool "${toolName}" is outside the immutable workflow agent envelope.`,
                    );
                }
                return this.reserveToolCall(fence, toolName, input);
            },
            settle: async (reservationId, output) => this.settleToolCall(
                fence,
                reservationId,
                output,
            ),
            chargeUnknown: async (reservationId, error) => this.chargeUnknownToolCall(
                fence,
                reservationId,
                error,
            ),
        };
    }

    private async reserveProviderAttempt(
        fence: WorkflowEngineBudgetFence,
        input: Parameters<AgentProviderBudgetHooks['reserve']>[0],
    ): Promise<{attemptId: string}> {
        return this.dataSource.transaction(async (manager) => {
            await assertExecutionFence(manager, fence);
            const attempts = manager.getRepository(WorkflowProviderAttemptEntity);
            const turn = input.retry + 1;
            const existing = await attempts.findOneBy({
                workflowRunId: fence.workflowRunId,
                executionEpoch: fence.executionEpoch,
                leaseToken: fence.leaseToken,
                stepId: fence.stepId,
                stepAttempt: fence.stepAttempt,
                turn,
                retry: input.retry,
            });
            if (existing !== null) {
                if (
                    existing.status === 'reserved'
                    && existing.provider === (input.provider ?? 'unknown')
                    && existing.model === (input.model ?? 'unknown')
                ) {
                    return {attemptId: existing.id};
                }
                throw new WorkflowEngineBudgetFenceError(
                    `Provider attempt for step "${fence.stepId}" turn ${turn} conflicts with `
                    + 'persisted execution state.',
                );
            }
            const accounts = await ancestorBudgetAccounts(manager, fence.workflowRunId);
            for (const account of accounts) {
                const updated = await manager.getRepository(WorkflowBudgetAccountEntity)
                    .createQueryBuilder().update()
                    .set({llmTurns: () => '"llmTurns" + 1'})
                    .where('id = :id', {id: account.id})
                    .andWhere('exhaustedDimension IS NULL')
                    .andWhere('(maxLlmTurns = 0 OR llmTurns < maxLlmTurns)')
                    .execute();
                if (updated.affected !== 1) {
                    throw new WorkflowEngineBudgetFenceError(
                        `Workflow model-call budget is exhausted for run "${account.workflowRunId}".`,
                        'budget_exhausted',
                    );
                }
            }
            const attemptId = randomUUID();
            await attempts.save(attempts.create({
                id: attemptId,
                workflowRunId: fence.workflowRunId,
                executionEpoch: fence.executionEpoch,
                leaseToken: fence.leaseToken,
                stepId: fence.stepId,
                stepAttempt: fence.stepAttempt,
                agentRunId: input.agentRunId ?? null,
                budgetAccountId: requiredOwnAccount(accounts, fence.workflowRunId).id,
                executionPhase: 'source',
                turn,
                retry: input.retry,
                provider: input.provider ?? 'unknown',
                model: input.model ?? 'unknown',
                pricingStatus: 'unpriced',
                reservedTokens: 0,
                reservedCostNanoUsd: 0,
                actualTokens: null,
                actualInputTokens: null,
                actualCachedInputTokens: null,
                actualOutputTokens: null,
                actualCostNanoUsd: null,
                status: 'reserved',
                denialReason: null,
                quotaReservationsJson: null,
                settledAt: null,
            }));
            return {attemptId};
        });
    }

    private async settleProviderAttempt(
        fence: WorkflowEngineBudgetFence,
        attemptId: string,
        usage: RunTokenUsage,
    ): Promise<void> {
        const normalizedUsage = normalizeProviderUsage(usage);
        const preflight = await this.dataSource.transaction(async (manager) => {
            await assertExecutionFence(manager, fence);
            const attempt = await requiredProviderAttempt(manager, fence, attemptId);
            if (attempt.status === 'settled' || attempt.status === 'charged_unknown') {
                return null;
            }
            if (attempt.status !== 'reserved') {
                throw new WorkflowEngineBudgetFenceError(
                    `Provider attempt "${attemptId}" cannot settle from "${attempt.status}".`,
                );
            }
            return {
                provider: attempt.provider,
                model: attempt.model,
                reasoningEffort: await providerAttemptReasoningEffort(manager, attempt),
                createdAt: attempt.createdAt,
            };
        });
        if (preflight === null) return;

        const attribution = await this.resolveProviderPricing(
            preflight,
            normalizedUsage,
        );
        const actualCostNanoUsd = attribution === null
            ? null
            : costUsdToNanoUsd(attribution.totalCost);
        const pricingStatus = actualCostNanoUsd === null ? 'unpriced' : 'priced';
        const terminalStatus = normalizedUsage.actualTokens === null
            ? 'charged_unknown'
            : 'settled';
        const outcome = await this.dataSource.transaction(async (manager) => {
            const workflowRun = await assertExecutionFence(manager, fence);
            const attempt = await requiredProviderAttempt(manager, fence, attemptId);
            if (attempt.status === 'settled' || attempt.status === 'charged_unknown') {
                return null;
            }
            if (attempt.status !== 'reserved') {
                throw new WorkflowEngineBudgetFenceError(
                    `Provider attempt "${attemptId}" cannot settle from "${attempt.status}".`,
                );
            }
            const terminal = await manager.getRepository(WorkflowProviderAttemptEntity).update(
                {id: attempt.id, status: 'reserved'},
                {
                    status: terminalStatus,
                    pricingStatus,
                    actualTokens: normalizedUsage.actualTokens,
                    actualInputTokens: normalizedUsage.inputTokens,
                    actualCachedInputTokens: normalizedUsage.cachedInputTokens,
                    actualOutputTokens: normalizedUsage.outputTokens,
                    actualCostNanoUsd,
                    settledAt: new Date(),
                },
            );
            if (terminal.affected !== 1) {
                const current = await requiredProviderAttempt(manager, fence, attemptId);
                if (current.status === 'settled' || current.status === 'charged_unknown') {
                    return null;
                }
                throw new WorkflowEngineBudgetFenceError(
                    `Provider attempt "${attemptId}" lost its settlement fence.`,
                );
            }
            if (normalizedUsage.actualTokens !== null) {
                const accounts = await ancestorBudgetAccounts(manager, fence.workflowRunId);
                for (const account of accounts) {
                    await settleProviderAccount(
                        manager,
                        account,
                        normalizedUsage.actualTokens,
                        actualCostNanoUsd ?? 0,
                    );
                }
            }
            return {
                executionPhase: attempt.executionPhase,
                pricingStatus: terminalStatus === 'charged_unknown'
                    ? 'charged_unknown'
                    : pricingStatus,
                actualCostNanoUsd,
                workflowName: workflowRun.workflowName,
                workflowSource: workflowRun.workflowSource,
            } as const;
        });
        if (outcome === null) return;
        this.recordProviderSettlementMetrics(outcome, normalizedUsage);
    }

    private async releaseProviderAttempt(
        fence: WorkflowEngineBudgetFence,
        attemptId: string,
    ): Promise<void> {
        await this.dataSource.transaction(async (manager) => {
            await assertExecutionFence(manager, fence);
            const attempt = await requiredProviderAttempt(manager, fence, attemptId);
            if (attempt.status === 'released') return;
            if (attempt.status !== 'reserved') {
                throw new WorkflowEngineBudgetFenceError(
                    `Provider attempt "${attemptId}" cannot release from "${attempt.status}".`,
                );
            }
            const terminal = await manager.getRepository(WorkflowProviderAttemptEntity).update(
                {id: attempt.id, status: 'reserved'},
                {status: 'released', settledAt: new Date()},
            );
            if (terminal.affected !== 1) {
                const current = await requiredProviderAttempt(manager, fence, attemptId);
                if (current.status === 'released') return;
                throw new WorkflowEngineBudgetFenceError(
                    `Provider attempt "${attemptId}" lost its release fence.`,
                );
            }
            const accounts = await ancestorBudgetAccounts(manager, fence.workflowRunId);
            for (const account of accounts) {
                const updated = await manager.getRepository(WorkflowBudgetAccountEntity)
                    .createQueryBuilder().update()
                    .set({llmTurns: () => '"llmTurns" - 1'})
                    .where('id = :id', {id: account.id})
                    .andWhere('llmTurns > 0')
                    .execute();
                if (updated.affected !== 1) {
                    throw new WorkflowEngineBudgetFenceError(
                        `Workflow model-call counter for run "${account.workflowRunId}" is invalid.`,
                    );
                }
            }
        });
    }

    private async chargeUnknownProviderAttempt(
        fence: WorkflowEngineBudgetFence,
        attemptId: string,
    ): Promise<void> {
        const outcome = await this.dataSource.transaction(async (manager) => {
            const workflowRun = await assertExecutionFence(manager, fence);
            const attempt = await requiredProviderAttempt(manager, fence, attemptId);
            if (attempt.status === 'charged_unknown') return null;
            if (attempt.status !== 'reserved') {
                throw new WorkflowEngineBudgetFenceError(
                    `Provider attempt "${attemptId}" cannot be charged from "${attempt.status}".`,
                );
            }
            const terminal = await manager.getRepository(WorkflowProviderAttemptEntity).update(
                {id: attempt.id, status: 'reserved'},
                {
                    status: 'charged_unknown',
                    pricingStatus: 'unpriced',
                    actualTokens: null,
                    actualInputTokens: null,
                    actualCachedInputTokens: null,
                    actualOutputTokens: null,
                    actualCostNanoUsd: null,
                    settledAt: new Date(),
                },
            );
            if (terminal.affected !== 1) {
                const current = await requiredProviderAttempt(manager, fence, attemptId);
                if (current.status === 'charged_unknown') return null;
                throw new WorkflowEngineBudgetFenceError(
                    `Provider attempt "${attemptId}" lost its unknown-charge fence.`,
                );
            }
            return {
                executionPhase: attempt.executionPhase,
                pricingStatus: 'charged_unknown' as const,
                actualCostNanoUsd: null,
                workflowName: workflowRun.workflowName,
                workflowSource: workflowRun.workflowSource,
            };
        });
        if (outcome === null) return;
        this.recordProviderSettlementMetrics(outcome, EMPTY_PROVIDER_USAGE);
    }

    private async resolveProviderPricing(
        attempt: {
            provider: string;
            model: string;
            reasoningEffort: string | null;
            createdAt: Date;
        },
        usage: NormalizedProviderUsage,
    ): Promise<ApiTokenCostAttribution | null> {
        if (this.pricing === undefined) return null;
        try {
            return await this.pricing.estimate(
                attempt.provider,
                attempt.model,
                attempt.reasoningEffort,
                usage,
                attempt.createdAt,
            );
        } catch (error) {
            this.logger.warn(
                `Failed to price workflow provider attempt: ${errorMessage(error)}.`,
            );
            return null;
        }
    }

    private recordProviderSettlementMetrics(
        outcome: {
            executionPhase: string;
            pricingStatus: 'priced' | 'unpriced' | 'charged_unknown';
            actualCostNanoUsd: number | null;
            workflowName: string;
            workflowSource: string;
        },
        usage: NormalizedProviderUsage,
    ): void {
        if (this.metrics === undefined) return;
        try {
            if (outcome.pricingStatus !== 'charged_unknown') {
                for (const [type, value] of [
                    ['input', usage.inputTokens],
                    ['cached_input', usage.cachedInputTokens],
                    ['output', usage.outputTokens],
                ] as const) {
                    if (value === null || value <= 0) continue;
                    this.metrics.recordWorkflowOperational(
                        'workflow.llm.tokens',
                        outcome.workflowName,
                        {execution_phase: outcome.executionPhase, type},
                        value,
                        {workflowSource: outcome.workflowSource},
                    );
                }
            }
            this.metrics.recordWorkflowOperational(
                'workflow.llm.cost',
                outcome.workflowName,
                {
                    execution_phase: outcome.executionPhase,
                    pricing_status: outcome.pricingStatus,
                },
                (outcome.actualCostNanoUsd ?? 0) / 1_000_000_000,
                {workflowSource: outcome.workflowSource},
            );
        } catch (error) {
            this.logger.warn(
                `Failed to emit workflow provider usage metrics: ${errorMessage(error)}.`,
            );
        }
    }

    private async reserveToolCall(
        fence: WorkflowEngineBudgetFence,
        toolName: string,
        input: unknown,
    ): Promise<{reservationId: string}> {
        const serializedInput = stableJson(input);
        const inputBytes = Buffer.byteLength(serializedInput, 'utf8');
        if (!isUnlimitedWorkflowRuntimeLimit(fence.runtimePolicy.limits.contextBytes)
            && inputBytes > fence.runtimePolicy.limits.contextBytes) {
            throw new WorkflowEngineBudgetFenceError(
                `Tool "${toolName}" input exceeds workflow context byte limit.`,
                'budget_exhausted',
            );
        }
        return this.dataSource.transaction(async (manager) => {
            await assertExecutionFence(manager, fence);
            const accounts = await ancestorBudgetAccounts(manager, fence.workflowRunId);
            for (const account of accounts) {
                const updated = await manager.getRepository(WorkflowBudgetAccountEntity)
                    .createQueryBuilder().update()
                    .set({
                        toolCalls: () => '"toolCalls" + 1',
                        inputBytes: () => `"inputBytes" + ${inputBytes}`,
                    })
                    .where('id = :id', {id: account.id})
                    .andWhere('exhaustedDimension IS NULL')
                    .andWhere('(maxToolCalls = 0 OR toolCalls < maxToolCalls)')
                    .andWhere(
                        '(maxInputBytes = 0 OR inputBytes + :inputBytes <= maxInputBytes)',
                        {inputBytes},
                    )
                    .execute();
                if (updated.affected !== 1) {
                    throw new WorkflowEngineBudgetFenceError(
                        `Workflow tool-call budget is exhausted for run "${account.workflowRunId}".`,
                        'budget_exhausted',
                    );
                }
            }
            const reservationId = randomUUID();
            const journal = manager.getRepository(WorkflowActionJournalEntity);
            await journal.save(journal.create({
                id: reservationId,
                workflowRunId: fence.workflowRunId,
                executionEpoch: fence.executionEpoch,
                leaseToken: fence.leaseToken,
                stepPathJson: stableJson([fence.workflowName, fence.stepId]),
                actionName: `mcp:${toolName}`,
                subjectDigest: stableSha256({
                    reservationId,
                    inputDigest: stableSha256(input),
                }),
                risk: 'read_only',
                status: 'dispatching',
                resultJson: stableJson({
                    inputBytes,
                    inputDigest: stableSha256(input),
                    outputBytes: null,
                    outputDigest: null,
                }),
                preconditionDigest: null,
                reconciliationJson: null,
            }));
            return {reservationId};
        });
    }

    private async settleToolCall(
        fence: WorkflowEngineBudgetFence,
        reservationId: string,
        output: unknown,
    ): Promise<void> {
        const outputBytes = Buffer.byteLength(stableJson(output), 'utf8');
        if (!isUnlimitedWorkflowRuntimeLimit(fence.runtimePolicy.limits.outputBytes)
            && outputBytes > fence.runtimePolicy.limits.outputBytes) {
            throw new WorkflowEngineBudgetFenceError(
                `Tool result exceeds workflow output byte limit.`,
                'budget_exhausted',
            );
        }
        await this.dataSource.transaction(async (manager) => {
            await assertExecutionFence(manager, fence);
            const journal = await requiredToolReservation(manager, fence, reservationId);
            if (journal.status === 'observed') return;
            const accounts = await ancestorBudgetAccounts(manager, fence.workflowRunId);
            for (const account of accounts) {
                const updated = await manager.getRepository(WorkflowBudgetAccountEntity)
                    .createQueryBuilder().update()
                    .set({outputBytes: () => `"outputBytes" + ${outputBytes}`})
                    .where('id = :id', {id: account.id})
                    .andWhere('exhaustedDimension IS NULL')
                    .andWhere(
                        '(maxOutputBytes = 0 OR outputBytes + :outputBytes <= maxOutputBytes)',
                        {outputBytes},
                    )
                    .execute();
                if (updated.affected !== 1) {
                    throw new WorkflowEngineBudgetFenceError(
                        `Workflow output-byte budget is exhausted for run `
                        + `"${account.workflowRunId}".`,
                        'budget_exhausted',
                    );
                }
            }
            const inputAttestation = parseToolAttestation(journal.resultJson);
            const updated = await manager.getRepository(WorkflowActionJournalEntity).update(
                {id: journal.id, status: 'dispatching'},
                {
                    status: 'observed',
                    resultJson: stableJson({
                        ...inputAttestation,
                        outputBytes,
                        outputDigest: stableSha256(output),
                    }),
                },
            );
            if (updated.affected !== 1) {
                throw new WorkflowEngineBudgetFenceError(
                    `Tool reservation "${reservationId}" lost its observation fence.`,
                );
            }
        });
    }

    private async chargeUnknownToolCall(
        fence: WorkflowEngineBudgetFence,
        reservationId: string,
        error: unknown,
    ): Promise<void> {
        await this.dataSource.transaction(async (manager) => {
            await assertExecutionFence(manager, fence);
            const journal = await requiredToolReservation(manager, fence, reservationId);
            if (journal.status === 'observed') return;
            const inputAttestation = parseToolAttestation(journal.resultJson);
            await manager.getRepository(WorkflowActionJournalEntity).update(
                {id: journal.id, status: 'dispatching'},
                {
                    status: 'observed',
                    resultJson: stableJson({
                        ...inputAttestation,
                        outputBytes: null,
                        outputDigest: null,
                        errorDigest: stableSha256(errorMessage(error)),
                    }),
                },
            );
        });
    }

    private async resolveConcurrentAggregateReservation(
        fence: WorkflowEngineBudgetFence,
        identity: AggregateReservationIdentity,
    ): Promise<WorkflowEngineAggregateBudgetReservationResult | null> {
        return this.dataSource.transaction(async (manager) => {
            await lockExecutionFence(manager, fence);
            const accounts = await ancestorBudgetAccounts(manager, fence.workflowRunId);
            const existing = await findAggregateReservation(manager, identity);
            if (existing === null) return null;
            assertMatchingAggregateReservation(existing, identity, accounts);
            return {reservationId: identity.reservationId, reserved: false};
        });
    }
}

type AggregateReservationIdentity = {
    workflowRunId: string;
    reservationId: string;
    subjectDigest: string;
    preconditionDigest: string;
    reservationKeyDigest: string;
    stepPathJson: string;
    usage: AggregateBudgetUsage;
};

function aggregateReservationIdentity(
    fence: WorkflowEngineBudgetFence,
    input: z.output<typeof AggregateBudgetReservationInputSchema>,
): AggregateReservationIdentity {
    const subjectDigest = stableSha256({
        kind: AGGREGATE_BUDGET_ACTION_NAME,
        workflowRunId: fence.workflowRunId,
        reservationKey: input.reservationKey,
    });
    const stepPathJson = stableJson([fence.workflowName, fence.stepId]);
    return {
        workflowRunId: fence.workflowRunId,
        reservationId: subjectDigest,
        subjectDigest,
        reservationKeyDigest: stableSha256(input.reservationKey),
        preconditionDigest: stableSha256({
            kind: AGGREGATE_BUDGET_ACTION_NAME,
            stepPathJson,
            usage: input.usage,
        }),
        stepPathJson,
        usage: input.usage,
    };
}

async function lockExecutionFence(
    manager: EntityManager,
    fence: WorkflowEngineBudgetFence,
): Promise<void> {
    const result = await manager.getRepository(WorkflowRunEntity)
        .createQueryBuilder().update()
        .set({executionEpoch: () => '"executionEpoch"'})
        .where('id = :workflowRunId', {workflowRunId: fence.workflowRunId})
        .andWhere('status = :status', {status: 'running'})
        .andWhere('executionEpoch = :executionEpoch', {
            executionEpoch: fence.executionEpoch,
        })
        .andWhere('leaseToken = :leaseToken', {leaseToken: fence.leaseToken})
        .andWhere('lockExpiresAt > :now', {now: new Date()})
        .execute();
    if (result.affected !== 1) {
        throw new WorkflowEngineBudgetFenceError(
            `Workflow run "${fence.workflowRunId}" budget reservation is stale or fenced.`,
            'execution_fence',
        );
    }
}

async function findAggregateReservation(
    manager: EntityManager,
    identity: AggregateReservationIdentity,
): Promise<WorkflowActionJournalEntity | null> {
    return manager.getRepository(WorkflowActionJournalEntity).findOneBy({
        workflowRunId: identity.workflowRunId,
        subjectDigest: identity.subjectDigest,
    });
}

function aggregateReservationResultJson(
    identity: AggregateReservationIdentity,
    accounts: readonly WorkflowBudgetAccountEntity[],
): string {
    return stableJson({
        kind: AGGREGATE_BUDGET_ACTION_NAME,
        reservationKeyDigest: identity.reservationKeyDigest,
        usage: identity.usage,
        ancestorWorkflowRunIds: accounts.map(({workflowRunId}) => workflowRunId),
    });
}

function assertMatchingAggregateReservation(
    journal: WorkflowActionJournalEntity,
    identity: AggregateReservationIdentity,
    accounts: readonly WorkflowBudgetAccountEntity[],
): void {
    if (
        journal.id !== identity.reservationId
        || journal.actionName !== AGGREGATE_BUDGET_ACTION_NAME
        || journal.subjectDigest !== identity.subjectDigest
        || journal.risk !== 'idempotent'
        || journal.status !== 'observed'
        || journal.stepPathJson !== identity.stepPathJson
        || journal.preconditionDigest !== identity.preconditionDigest
        || journal.resultJson === null
    ) {
        throw aggregateReservationConflict(identity);
    }
    let persisted: z.infer<typeof PersistedAggregateBudgetReservationSchema>;
    try {
        persisted = PersistedAggregateBudgetReservationSchema.parse(
            JSON.parse(journal.resultJson) as unknown,
        );
    } catch {
        throw aggregateReservationConflict(identity);
    }
    const expected = JSON.parse(
        aggregateReservationResultJson(identity, accounts),
    ) as unknown;
    if (stableJson(persisted) !== stableJson(expected)) {
        throw aggregateReservationConflict(identity);
    }
}

function aggregateReservationConflict(
    identity: AggregateReservationIdentity,
): WorkflowEngineBudgetFenceError {
    return new WorkflowEngineBudgetFenceError(
        `Aggregate workflow budget reservation "${identity.reservationId}" conflicts with `
        + 'persisted usage.',
    );
}

async function reserveAggregateAccount(
    manager: EntityManager,
    account: WorkflowBudgetAccountEntity,
    usage: AggregateBudgetUsage,
): Promise<void> {
    const result = await manager.getRepository(WorkflowBudgetAccountEntity)
        .createQueryBuilder().update()
        .set({
            toolCalls: () => '"toolCalls" + :toolCalls',
            selectedItems: () => '"selectedItems" + :selectedItems',
            loopIterations: () => '"loopIterations" + :loopIterations',
            inputBytes: () => '"inputBytes" + :inputBytes',
            outputBytes: () => '"outputBytes" + :outputBytes',
        })
        .where('id = :accountId', {accountId: account.id})
        .andWhere('"exhaustedDimension" IS NULL')
        .andWhere('("maxToolCalls" = 0 OR "toolCalls" + :toolCalls <= "maxToolCalls")')
        .andWhere('("maxSelectedItems" = 0 OR "selectedItems" + :selectedItems <= "maxSelectedItems")')
        .andWhere('("maxLoopIterations" = 0 OR "loopIterations" + :loopIterations <= "maxLoopIterations")')
        .andWhere('("maxInputBytes" = 0 OR "inputBytes" + :inputBytes <= "maxInputBytes")')
        .andWhere('("maxOutputBytes" = 0 OR "outputBytes" + :outputBytes <= "maxOutputBytes")')
        .setParameters(usage)
        .execute();
    if (result.affected !== 1) {
        throw new WorkflowEngineBudgetFenceError(
            `Aggregate workflow budget is exhausted for run "${account.workflowRunId}".`,
            'budget_exhausted',
        );
    }
}

async function settleProviderAccount(
    manager: EntityManager,
    account: WorkflowBudgetAccountEntity,
    actualTokens: number,
    actualCostNanoUsd: number,
): Promise<void> {
    const result = await manager.getRepository(WorkflowBudgetAccountEntity)
        .createQueryBuilder().update()
        .set({
            usedTokens: () => '"usedTokens" + :actualTokens',
            usedCostNanoUsd: () => '"usedCostNanoUsd" + :actualCostNanoUsd',
        })
        .where('id = :accountId', {accountId: account.id})
        .andWhere(
            '("maxTokens" = 0 OR "usedTokens" + "reservedTokens" + :actualTokens <= "maxTokens")',
        )
        .andWhere(
            '("maxCostNanoUsd" = 0 OR "usedCostNanoUsd" + "reservedCostNanoUsd" + :actualCostNanoUsd <= "maxCostNanoUsd")',
        )
        .setParameters({actualTokens, actualCostNanoUsd})
        .execute();
    if (result.affected !== 1) {
        throw new WorkflowEngineBudgetFenceError(
            `Workflow provider usage exceeds the durable budget for run `
            + `"${account.workflowRunId}".`,
            'budget_exhausted',
        );
    }
}

async function assertExecutionFence(
    manager: EntityManager,
    fence: WorkflowEngineBudgetFence,
): Promise<WorkflowRunEntity> {
    const run = await manager.getRepository(WorkflowRunEntity).findOneBy({
        id: fence.workflowRunId,
    });
    if (
        run === null
        || run.status !== 'running'
        || run.executionEpoch !== fence.executionEpoch
        || run.leaseToken !== fence.leaseToken
        || run.lockExpiresAt <= new Date()
    ) {
        throw new WorkflowEngineBudgetFenceError(
            `Workflow run "${fence.workflowRunId}" budget reservation is stale or fenced.`,
            'execution_fence',
        );
    }
    return run;
}

async function ancestorBudgetAccounts(
    manager: EntityManager,
    workflowRunId: string,
): Promise<WorkflowBudgetAccountEntity[]> {
    const ids: string[] = [];
    const seen = new Set<string>();
    let currentId: string | null = workflowRunId;
    while (currentId !== null) {
        if (seen.has(currentId) || ids.length >= MAX_ANCESTOR_DEPTH) {
            throw new WorkflowEngineBudgetFenceError(
                `Workflow run "${workflowRunId}" has an invalid ancestor chain.`,
            );
        }
        seen.add(currentId);
        ids.push(currentId);
        const relation = await manager.getRepository(WorkflowRunRelationEntity)
            .findOneBy({childWorkflowRunId: currentId});
        currentId = relation?.parentWorkflowRunId ?? null;
    }
    const accounts: WorkflowBudgetAccountEntity[] = [];
    for (const id of [...ids].reverse()) {
        const account = await manager.getRepository(WorkflowBudgetAccountEntity).findOneBy({
            workflowRunId: id,
        });
        if (account === null) {
            throw new WorkflowEngineBudgetFenceError(
                `Workflow run "${id}" has no durable source budget account.`,
            );
        }
        accounts.push(account);
    }
    return accounts;
}

function requiredOwnAccount(
    accounts: readonly WorkflowBudgetAccountEntity[],
    workflowRunId: string,
): WorkflowBudgetAccountEntity {
    const account = accounts.find((candidate) => candidate.workflowRunId === workflowRunId);
    if (account === undefined) {
        throw new WorkflowEngineBudgetFenceError(
            `Workflow run "${workflowRunId}" has no own budget account.`,
        );
    }
    return account;
}

async function requiredProviderAttempt(
    manager: EntityManager,
    fence: WorkflowEngineBudgetFence,
    attemptId: string,
): Promise<WorkflowProviderAttemptEntity> {
    const attempt = await manager.getRepository(WorkflowProviderAttemptEntity).findOneBy({
        id: attemptId,
        workflowRunId: fence.workflowRunId,
        executionEpoch: fence.executionEpoch,
        leaseToken: fence.leaseToken,
        stepId: fence.stepId,
        stepAttempt: fence.stepAttempt,
    });
    if (attempt === null) {
        throw new WorkflowEngineBudgetFenceError(
            `Provider attempt "${attemptId}" is missing or fenced.`,
        );
    }
    return attempt;
}

async function requiredToolReservation(
    manager: EntityManager,
    fence: WorkflowEngineBudgetFence,
    reservationId: string,
): Promise<WorkflowActionJournalEntity> {
    const journal = await manager.getRepository(WorkflowActionJournalEntity).findOneBy({
        id: reservationId,
        workflowRunId: fence.workflowRunId,
        executionEpoch: fence.executionEpoch,
        leaseToken: fence.leaseToken,
        risk: 'read_only',
    });
    if (journal === null) {
        throw new WorkflowEngineBudgetFenceError(
            `Tool reservation "${reservationId}" is missing or fenced.`,
        );
    }
    return journal;
}

function parseToolAttestation(value: string | null): Record<string, unknown> {
    if (value === null) return {};
    try {
        const parsed = JSON.parse(value) as unknown;
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : {};
    } catch {
        throw new WorkflowEngineBudgetFenceError('Tool reservation attestation is invalid.');
    }
}

async function providerAttemptReasoningEffort(
    manager: EntityManager,
    attempt: WorkflowProviderAttemptEntity,
): Promise<string | null> {
    if (attempt.agentRunId === null || !manager.connection.hasMetadata(RunEntity)) {
        return null;
    }
    const run = await manager.getRepository(RunEntity).findOneBy({id: attempt.agentRunId});
    return run?.workflowRunId === attempt.workflowRunId ? run.reasoningEffort : null;
}

function normalizeProviderUsage(usage: RunTokenUsage): NormalizedProviderUsage {
    const inputTokens = normalizeUsageCounter(usage.inputTokens);
    const cachedInputTokens = normalizeUsageCounter(usage.cachedInputTokens);
    const outputTokens = normalizeUsageCounter(usage.outputTokens);
    const total = inputTokens === null || outputTokens === null
        ? null
        : inputTokens + outputTokens;
    return {
        inputTokens,
        cachedInputTokens,
        outputTokens,
        actualTokens: total !== null && Number.isSafeInteger(total) ? total : null,
    };
}

function normalizeUsageCounter(value: number | null): number | null {
    return Number.isSafeInteger(value) && value !== null && value >= 0 ? value : null;
}

function costUsdToNanoUsd(value: number | null): number | null {
    if (value === null || !Number.isFinite(value) || value < 0) return null;
    const nanoUsd = Math.round(value * 1_000_000_000);
    return Number.isSafeInteger(nanoUsd) && nanoUsd >= 0 ? nanoUsd : null;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
