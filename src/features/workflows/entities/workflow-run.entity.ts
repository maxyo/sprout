import {Check, Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn} from 'typeorm';

export type WorkflowRunStatus =
    | 'queued'
    | 'running'
    | 'waiting'
    | 'cancelling'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'recovery_required';
export type WorkflowRunScope = 'personal' | 'team';
export type WorkflowRunSource = 'catalog' | 'dynamic';
export type WorkflowExecutionPhase = 'source' | 'recovery_supervisor' | 'recovery_replay' | 'recovery_continuation' | 'recovery_verification';
export type WorkflowCompletionMode = 'original' | 'recovered_resumed' | 'recovered_replaced_tail';

@Entity({name: 'workflow_runs'})
@Index('IDX_workflow_runs_status', ['status'])
@Index('IDX_workflow_runs_lease', ['status', 'lockExpiresAt'])
@Index('IDX_workflow_runs_workflow', ['workflowName'])
@Index('IDX_workflow_runs_owner', ['scope', 'ownerUserId'])
@Index('IDX_workflow_runs_direction', ['scope', 'direction'])
@Index('IDX_workflow_runs_conversation_trace', ['conversationTraceId', 'createdAt'])
@Index('UQ_workflow_runs_idempotency_scope_key', ['idempotencyScope', 'idempotencyKey'], {
    unique: true,
    where: '"idempotencyKey" IS NOT NULL',
})
@Check('CHK_workflow_runs_source', `"workflowSource" IN ('catalog', 'dynamic')`)
@Check(
    'CHK_workflow_runs_definition_source',
    `(
        "workflowSource" = 'catalog'
        AND "workflowConfigId" IS NOT NULL
        AND "dynamicWorkflowDefinitionId" IS NULL
        AND "dynamicWorkflowDefinitionDigest" IS NULL
        AND "dynamicLaunchApprovalAttestationJson" IS NULL
    ) OR (
        "workflowSource" = 'dynamic'
        AND "workflowConfigId" IS NULL
        AND "dynamicWorkflowDefinitionId" IS NOT NULL
        AND "dynamicWorkflowDefinitionDigest" IS NOT NULL
        AND "dynamicLaunchApprovalAttestationJson" IS NOT NULL
        AND json_valid("dynamicLaunchApprovalAttestationJson")
        AND json_type("dynamicLaunchApprovalAttestationJson") = 'object'
    )`,
)
@Check(
    'CHK_workflow_runs_scope',
    `("scope" = 'personal' AND "ownerUserId" IS NOT NULL AND "direction" IS NULL)
        OR ("scope" = 'team' AND "ownerUserId" IS NULL AND "direction" IS NOT NULL)`,
)
@Check(
    'CHK_workflow_runs_idempotency_binding',
    `(
        "idempotencyScope" IS NULL
        AND "idempotencyKey" IS NULL
        AND "idempotencyRequestHash" IS NULL
    ) OR (
        "idempotencyScope" IS NOT NULL
        AND "idempotencyKey" IS NOT NULL
        AND "idempotencyRequestHash" IS NOT NULL
    )`,
)
@Check(
    'CHK_workflow_runs_status',
    `"status" IN (
        'queued',
        'running',
        'waiting',
        'cancelling',
        'completed',
        'failed',
        'cancelled',
        'recovery_required'
    )`,
)
@Check(
    'CHK_workflow_runs_execution_phase',
    `"executionPhase" IN (
        'source',
        'recovery_supervisor',
        'recovery_replay',
        'recovery_continuation',
        'recovery_verification'
    )`,
)
@Check(
    'CHK_workflow_runs_completion_mode',
    `"completionMode" IS NULL OR "completionMode" IN (
        'original',
        'recovered_resumed',
        'recovered_replaced_tail'
    )`,
)
@Check(
    'CHK_workflow_runs_counters',
    '"executionEpoch" >= 0 AND "completionSequence" >= 0',
)
@Check(
    'CHK_workflow_runs_cancellation',
    `"status" <> 'cancelling' OR "cancellationRequestedAt" IS NOT NULL`,
)
@Check(
    'CHK_workflow_runs_lifecycle',
    `(
        "status" IN ('queued', 'running', 'waiting', 'cancelling')
        AND "completionSequence" = 0
        AND "finishedAt" IS NULL
    ) OR (
        "status" IN ('queued', 'running', 'waiting', 'cancelling')
        AND "completionSequence" > 0
        AND "completionMode" = 'recovered_resumed'
        AND "finishedAt" IS NULL
        AND "outputsJson" IS NULL
        AND "error" IS NULL
        AND "recoveryJson" IS NULL
        AND (
            (
                "status" = 'queued'
                AND "startedAt" IS NULL
                AND "pendingPromptJson" IS NULL
                AND "resumeRequestedAt" IS NULL
                AND "cancellationRequestedAt" IS NULL
            ) OR (
                "status" = 'running'
                AND "startedAt" IS NOT NULL
                AND "pendingPromptJson" IS NULL
                AND "resumeRequestedAt" IS NULL
                AND "cancellationRequestedAt" IS NULL
            ) OR (
                "status" = 'waiting'
                AND "startedAt" IS NOT NULL
                AND "cancellationRequestedAt" IS NULL
            ) OR (
                "status" = 'cancelling'
                AND "pendingPromptJson" IS NULL
                AND "resumeRequestedAt" IS NULL
                AND "cancellationRequestedAt" IS NOT NULL
            )
        )
    ) OR (
        "status" IN ('completed', 'failed', 'cancelled', 'recovery_required')
        AND "completionSequence" > 0
        AND "finishedAt" IS NOT NULL
    )`,
)
@Check(
    'CHK_workflow_runs_started_state',
    `("status" = 'queued' AND "startedAt" IS NULL) OR "status" <> 'queued'`,
)
@Check(
    'CHK_workflow_runs_terminal_payload',
    `(
        "status" = 'completed'
        AND "outputsJson" IS NOT NULL
        AND "error" IS NULL
        AND "recoveryJson" IS NULL
    ) OR (
        "status" IN ('failed', 'cancelled')
        AND "outputsJson" IS NULL
        AND "error" IS NOT NULL
        AND "recoveryJson" IS NULL
    ) OR (
        "status" = 'recovery_required'
        AND "outputsJson" IS NULL
        AND "error" IS NOT NULL
        AND "recoveryJson" IS NOT NULL
    ) OR "status" IN ('queued', 'running', 'waiting', 'cancelling')`,
)
export class WorkflowRunEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    workflowName!: string;

    @Column({nullable: true, type: 'varchar', update: false})
    workflowDisplayName!: string | null;

    @Column({nullable: true, type: 'text', update: false})
    workflowDescription!: string | null;

    @Column({type: 'varchar'})
    scope!: WorkflowRunScope;

    @Column({nullable: true, type: 'varchar'})
    ownerUserId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    direction!: string | null;

    @Column({type: 'varchar', nullable: true})
    attributionTeamId!: string | null;

    @Column({type: 'varchar'})
    createdByUserId!: string;

    @Column({nullable: true, type: 'varchar'})
    workflowConfigId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    dynamicWorkflowDefinitionId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    dynamicWorkflowDefinitionDigest!: string | null;

    @Column({nullable: true, type: 'varchar'})
    idempotencyScope!: string | null;

    @Column({nullable: true, type: 'varchar'})
    idempotencyKey!: string | null;

    @Column({nullable: true, type: 'varchar'})
    idempotencyRequestHash!: string | null;

    @Column({type: 'varchar'})
    catalogSnapshotId!: string;

    @Column({type: 'varchar', default: 'catalog'})
    workflowSource!: WorkflowRunSource;

    @Column({nullable: true, type: 'varchar'})
    launchChannel!: string | null;

    @Column({nullable: true, type: 'varchar'})
    launchChannelId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    launchThreadId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    launchExternalUserId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    launchTenantId!: string | null;

    @Column({default: false, type: 'boolean'})
    launchIsDirectMessage!: boolean;

    @Column({nullable: true, type: 'varchar'})
    conversationTraceId!: string | null;

    @Column({nullable: true, type: 'integer'})
    sourceAgentRunId!: number | null;

    @Column({type: 'varchar'})
    leaseOwnerId!: string;

    @Column({type: 'integer', default: 0})
    executionEpoch!: number;

    @Column({type: 'varchar', default: ''})
    leaseToken!: string;

    @Column({type: 'varchar', default: 'source'})
    executionPhase!: WorkflowExecutionPhase;

    @Column({nullable: true, type: 'datetime'})
    resumeRequestedAt!: Date | null;

    @Column({nullable: true, type: 'varchar'})
    completionMode!: WorkflowCompletionMode | null;

    @Column({type: 'text'})
    executableSnapshotJson!: string;

    @Column({type: 'varchar'})
    launchExecutableDigest!: string;

    @Column({type: 'varchar'})
    launchInputDigest!: string;

    @Column({type: 'varchar'})
    launchCapabilityDigest!: string;

    @Column({type: 'varchar'})
    launchPolicyDigest!: string;

    @Column({nullable: true, type: 'text'})
    dynamicLaunchApprovalAttestationJson!: string | null;

    @Column({nullable: true, type: 'text'})
    catalogLaunchApprovalAttestationJson!: string | null;

    @Column({type: 'datetime'})
    heartbeatAt!: Date;

    @Column({type: 'datetime'})
    lockExpiresAt!: Date;

    @Column({type: 'varchar'})
    status!: WorkflowRunStatus;

    @Column({type: 'text'})
    workflowConfigJson!: string;

    @Column({type: 'text'})
    inputsJson!: string;

    @Column({type: 'text'})
    callerContextJson!: string;

    @Column({type: 'text', default: '[]'})
    triggerAncestryJson!: string;

    @Column({type: 'text'})
    connectionBindingsJson!: string;

    @Column({type: 'text'})
    runtimePolicyJson!: string;

    @Column({nullable: true, type: 'text'})
    outputsJson!: string | null;

    @Column({nullable: true, type: 'text'})
    pendingPromptJson!: string | null;

    @Column({nullable: true, type: 'text'})
    error!: string | null;

    @Column({nullable: true, type: 'datetime'})
    cancellationRequestedAt!: Date | null;

    @Column({type: 'text'})
    resultEnvelopeJson!: string;

    @Column({type: 'integer', default: 0})
    completionSequence!: number;

    @Column({nullable: true, type: 'text'})
    recoveryJson!: string | null;

    @Column({nullable: true, type: 'datetime'})
    startedAt!: Date | null;

    @Column({nullable: true, type: 'datetime'})
    finishedAt!: Date | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
