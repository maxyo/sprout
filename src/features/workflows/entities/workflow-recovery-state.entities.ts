import {
    Check,
    Column,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryColumn,
    PrimaryGeneratedColumn,
    UpdateDateColumn,
} from 'typeorm';

@Entity({name: 'workflow_budget_accounts'})
@Index('UQ_workflow_budget_account_run', ['workflowRunId'], {unique: true})
@Index('IDX_workflow_budget_account_run', ['workflowRunId'])
@Check(
    'CHK_workflow_budget_account_counters',
    `"maxTokens" >= 0
        AND "usedTokens" >= 0
        AND "reservedTokens" >= 0
        AND ("maxTokens" = 0 OR "usedTokens" + "reservedTokens" <= "maxTokens")
        AND "maxCostNanoUsd" >= 0
        AND "usedCostNanoUsd" >= 0
        AND "reservedCostNanoUsd" >= 0
        AND ("maxCostNanoUsd" = 0 OR "usedCostNanoUsd" + "reservedCostNanoUsd" <= "maxCostNanoUsd")
        AND "maxActiveWallClockMs" >= 0
        AND "activeWallClockMs" >= 0
        AND "maxCalendarAgeMs" >= 0
        AND "maxLlmTurns" >= 0
        AND "llmTurns" >= 0
        AND ("maxLlmTurns" = 0 OR "llmTurns" <= "maxLlmTurns")
        AND "maxToolCalls" >= 0
        AND "toolCalls" >= 0
        AND ("maxToolCalls" = 0 OR "toolCalls" <= "maxToolCalls")
        AND "maxAgentCalls" >= 0
        AND "agentCalls" >= 0
        AND ("maxAgentCalls" = 0 OR "agentCalls" <= "maxAgentCalls")
        AND "maxSelectedItems" >= 0
        AND "selectedItems" >= 0
        AND ("maxSelectedItems" = 0 OR "selectedItems" <= "maxSelectedItems")
        AND "maxLoopIterations" >= 0
        AND "loopIterations" >= 0
        AND ("maxLoopIterations" = 0 OR "loopIterations" <= "maxLoopIterations")
        AND "maxInputBytes" >= 0
        AND "inputBytes" >= 0
        AND ("maxInputBytes" = 0 OR "inputBytes" <= "maxInputBytes")
        AND "maxOutputBytes" >= 0
        AND "outputBytes" >= 0
        AND ("maxOutputBytes" = 0 OR "outputBytes" <= "maxOutputBytes")`,
)
@Check(
    'CHK_workflow_budget_account_active_session',
    `("activeSessionStartedAt" IS NULL AND "activeSessionToken" IS NULL)
        OR ("activeSessionStartedAt" IS NOT NULL AND "activeSessionToken" IS NOT NULL)`,
)
export class WorkflowBudgetAccountEntity {
    @PrimaryColumn({type: 'varchar'}) id!: string;
    @Column({type: 'varchar'}) workflowRunId!: string;
    @Column({type: 'integer'}) maxTokens!: number;
    @Column({type: 'integer', default: 0}) usedTokens!: number;
    @Column({type: 'integer', default: 0}) reservedTokens!: number;
    @Column({type: 'integer'}) maxCostNanoUsd!: number;
    @Column({type: 'integer', default: 0}) usedCostNanoUsd!: number;
    @Column({type: 'integer', default: 0}) reservedCostNanoUsd!: number;
    @Column({type: 'integer'}) maxActiveWallClockMs!: number;
    @Column({type: 'integer', default: 0}) activeWallClockMs!: number;
    @Column({nullable: true, type: 'datetime'}) activeSessionStartedAt!: Date | null;
    @Column({nullable: true, type: 'varchar'}) activeSessionToken!: string | null;
    @Column({type: 'integer'}) maxCalendarAgeMs!: number;
    @Column({type: 'integer'}) maxLlmTurns!: number;
    @Column({type: 'integer', default: 0}) llmTurns!: number;
    @Column({type: 'integer'}) maxToolCalls!: number;
    @Column({type: 'integer', default: 0}) toolCalls!: number;
    @Column({type: 'integer'}) maxAgentCalls!: number;
    @Column({type: 'integer', default: 0}) agentCalls!: number;
    @Column({type: 'integer', default: 2_147_483_647}) maxSelectedItems!: number;
    @Column({type: 'integer', default: 0}) selectedItems!: number;
    @Column({type: 'integer', default: 2_147_483_647}) maxLoopIterations!: number;
    @Column({type: 'integer', default: 0}) loopIterations!: number;
    @Column({type: 'integer', default: 2_147_483_647}) maxInputBytes!: number;
    @Column({type: 'integer', default: 0}) inputBytes!: number;
    @Column({type: 'integer', default: 2_147_483_647}) maxOutputBytes!: number;
    @Column({type: 'integer', default: 0}) outputBytes!: number;
    @Column({nullable: true, type: 'varchar'}) exhaustedDimension!: string | null;
    @CreateDateColumn({type: 'datetime'}) createdAt!: Date;
    @UpdateDateColumn({type: 'datetime'}) updatedAt!: Date;
}

@Entity({name: 'workflow_provider_attempts'})
@Index('IDX_workflow_provider_attempt_run_phase', ['workflowRunId', 'executionPhase'])
@Index('IDX_workflow_provider_attempt_agent_run', ['agentRunId'])
@Index('IDX_workflow_provider_attempt_execution_fence', [
    'workflowRunId',
    'executionEpoch',
    'leaseToken',
    'stepId',
    'stepAttempt',
    'status',
])
@Index('UQ_workflow_provider_attempt_execution', [
    'workflowRunId',
    'executionEpoch',
    'leaseToken',
    'stepId',
    'stepAttempt',
    'turn',
    'retry',
], {
    unique: true,
})
@Check(
    'CHK_workflow_provider_attempt_execution',
    `"executionEpoch" > 0
        AND "stepAttempt" > 0
        AND "turn" >= 0
        AND "retry" >= 0
        AND length("leaseToken") > 0
        AND length("stepId") > 0`,
)
@Check(
    'CHK_workflow_provider_attempt_phase',
    `"executionPhase" IN (
        'source',
        'recovery_supervisor',
        'recovery_replay',
        'recovery_continuation',
        'recovery_verification'
    )`,
)
@Check(
    'CHK_workflow_provider_attempt_pricing',
    `"pricingStatus" IN ('priced', 'unpriced')`,
)
@Check(
    'CHK_workflow_provider_attempt_status',
    `"status" IN ('reserved', 'settled', 'released', 'charged_unknown', 'denied')`,
)
@Check(
    'CHK_workflow_provider_attempt_usage',
    `"reservedTokens" >= 0
        AND "reservedCostNanoUsd" >= 0
        AND ("actualTokens" IS NULL OR "actualTokens" >= 0)
        AND ("actualInputTokens" IS NULL OR "actualInputTokens" >= 0)
        AND ("actualCachedInputTokens" IS NULL OR "actualCachedInputTokens" >= 0)
        AND ("actualOutputTokens" IS NULL OR "actualOutputTokens" >= 0)
        AND ("actualCostNanoUsd" IS NULL OR "actualCostNanoUsd" >= 0)`,
)
@Check(
    'CHK_workflow_provider_attempt_lifecycle',
    `(
        "status" = 'reserved'
        AND "settledAt" IS NULL
        AND "denialReason" IS NULL
    ) OR (
        "status" = 'denied'
        AND "settledAt" IS NOT NULL
        AND "denialReason" IS NOT NULL
    ) OR (
        "status" IN ('settled', 'released', 'charged_unknown')
        AND "settledAt" IS NOT NULL
        AND "denialReason" IS NULL
    )`,
)
export class WorkflowProviderAttemptEntity {
    @PrimaryColumn({type: 'varchar'}) id!: string;
    @Column({type: 'varchar'}) workflowRunId!: string;
    @Column({type: 'integer'}) executionEpoch!: number;
    @Column({type: 'varchar'}) leaseToken!: string;
    @Column({type: 'varchar'}) stepId!: string;
    @Column({type: 'integer'}) stepAttempt!: number;
    @Column({nullable: true, type: 'integer'}) agentRunId!: number | null;
    @Column({type: 'varchar'}) budgetAccountId!: string;
    @Column({type: 'varchar'}) executionPhase!: string;
    @Column({type: 'integer'}) turn!: number;
    @Column({type: 'integer'}) retry!: number;
    @Column({type: 'varchar'}) provider!: string;
    @Column({type: 'varchar'}) model!: string;
    @Column({type: 'varchar'}) pricingStatus!: 'priced' | 'unpriced';
    @Column({type: 'integer'}) reservedTokens!: number;
    @Column({type: 'integer'}) reservedCostNanoUsd!: number;
    @Column({nullable: true, type: 'integer'}) actualTokens!: number | null;
    @Column({nullable: true, type: 'integer'}) actualInputTokens!: number | null;
    @Column({nullable: true, type: 'integer'}) actualCachedInputTokens!: number | null;
    @Column({nullable: true, type: 'integer'}) actualOutputTokens!: number | null;
    @Column({nullable: true, type: 'integer'}) actualCostNanoUsd!: number | null;
    @Column({type: 'varchar'}) status!: 'reserved' | 'settled' | 'released' | 'charged_unknown' | 'denied';
    @Column({nullable: true, type: 'varchar'}) denialReason!: string | null;
    @Column({nullable: true, type: 'text'}) quotaReservationsJson!: string | null;
    @CreateDateColumn({type: 'datetime'}) createdAt!: Date;
    @Column({nullable: true, type: 'datetime'}) settledAt!: Date | null;
}

@Entity({name: 'workflow_action_journal'})
@Index('UQ_workflow_action_subject', ['workflowRunId', 'subjectDigest'], {unique: true})
export class WorkflowActionJournalEntity {
    @PrimaryColumn({type: 'varchar'}) id!: string;
    @Column({type: 'varchar'}) workflowRunId!: string;
    @Column({type: 'integer'}) executionEpoch!: number;
    @Column({nullable: true, type: 'varchar'}) leaseToken!: string | null;
    @Column({type: 'text'}) stepPathJson!: string;
    @Column({type: 'varchar'}) actionName!: string;
    @Column({type: 'varchar'}) subjectDigest!: string;
    @Column({type: 'varchar'}) risk!: 'read_only' | 'idempotent' | 'mutating' | 'unknown';
    @Column({type: 'varchar'}) status!: 'planned' | 'dispatching' | 'observed' | 'reconciled';
    @Column({nullable: true, type: 'text'}) resultJson!: string | null;
    @Column({nullable: true, type: 'varchar'}) preconditionDigest!: string | null;
    @Column({nullable: true, type: 'text'}) reconciliationJson!: string | null;
    @CreateDateColumn({type: 'datetime'}) createdAt!: Date;
    @UpdateDateColumn({type: 'datetime'}) updatedAt!: Date;
}

@Entity({name: 'approval_delivery_outbox'})
@Index('IDX_approval_delivery_pending', ['deliveredAt', 'createdAt'])
@Index('UQ_approval_delivery_wait_request', ['waitRequestId'], {unique: true})
export class ApprovalDeliveryOutboxEntity {
    @PrimaryGeneratedColumn() id!: number;
    @Column({type: 'varchar'}) waitRequestId!: string;
    @Column({type: 'text'}) destinationJson!: string;
    @Column({type: 'text'}) payloadJson!: string;
    @Column({type: 'integer', default: 0}) attempts!: number;
    @Column({nullable: true, type: 'datetime'}) deliveredAt!: Date | null;
    @Column({nullable: true, type: 'text'}) lastError!: string | null;
    @Column({nullable: true, type: 'varchar'}) claimToken!: string | null;
    @Column({nullable: true, type: 'datetime'}) claimExpiresAt!: Date | null;
    @CreateDateColumn({type: 'datetime'}) createdAt!: Date;
}
