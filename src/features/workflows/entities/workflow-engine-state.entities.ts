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

@Entity({name: 'workflow_result_outbox'})
@Index('UQ_workflow_result_outbox_completion', ['workflowRunId', 'completionSequence'], {unique: true})
@Index('IDX_workflow_result_outbox_pending', ['status', 'createdAt'])
@Index('IDX_workflow_result_outbox_claimable', ['status', 'claimExpiresAt', 'availableAt', 'createdAt'])
@Index('IDX_workflow_result_outbox_lease', ['status', 'claimToken', 'claimExpiresAt'])
@Index('UQ_workflow_result_outbox_claim_token', ['claimToken'], {
    unique: true,
    where: '"claimToken" IS NOT NULL',
})
@Check(
    'CHK_workflow_result_outbox_status',
    `"status" IN ('pending', 'dispatching', 'published', 'failed')`,
)
@Check('CHK_workflow_result_outbox_attempts', '"attempts" >= 0 AND "completionSequence" > 0')
@Check(
    'CHK_workflow_result_outbox_lease_state',
    `(
        "status" = 'dispatching'
        AND "claimToken" IS NOT NULL
        AND "claimOwnerId" IS NOT NULL
        AND "claimedAt" IS NOT NULL
        AND "claimExpiresAt" IS NOT NULL
    ) OR (
        "status" <> 'dispatching'
        AND "claimToken" IS NULL
        AND "claimOwnerId" IS NULL
        AND "claimedAt" IS NULL
        AND "claimExpiresAt" IS NULL
        AND "claimRenewedAt" IS NULL
    )`,
)
@Check(
    'CHK_workflow_result_outbox_publication_state',
    `("status" = 'published' AND "publishedAt" IS NOT NULL)
        OR ("status" <> 'published' AND "publishedAt" IS NULL)`,
)
export class WorkflowResultOutboxEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column({type: 'varchar'})
    workflowRunId!: string;

    @Column({type: 'integer'})
    completionSequence!: number;

    @Column({type: 'text'})
    destinationJson!: string;

    @Column({type: 'text'})
    envelopeJson!: string;

    @Column({type: 'varchar'})
    status!: 'pending' | 'dispatching' | 'published' | 'failed';

    @Column({type: 'integer', default: 0})
    attempts!: number;

    @Column({type: 'datetime', default: () => "datetime('now')"})
    availableAt!: Date;

    @Column({nullable: true, type: 'varchar'})
    claimToken!: string | null;

    @Column({nullable: true, type: 'varchar'})
    claimOwnerId!: string | null;

    @Column({nullable: true, type: 'datetime'})
    claimedAt!: Date | null;

    @Column({nullable: true, type: 'datetime'})
    claimExpiresAt!: Date | null;

    @Column({nullable: true, type: 'datetime'})
    claimRenewedAt!: Date | null;

    @Column({nullable: true, type: 'text'})
    lastError!: string | null;

    @Column({nullable: true, type: 'datetime'})
    publishedAt!: Date | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
@Entity({name: 'workflow_action_sets'})
@Index('UQ_workflow_action_set_digest', ['workflowRunId', 'actionDigest'], {unique: true})
@Index('IDX_workflow_action_set_status', ['workflowRunId', 'status'])
@Check(
    'CHK_workflow_action_set_approval_level',
    `"approvalLevel" IN ('none', 'normal', 'critical')`,
)
@Check(
    'CHK_workflow_action_set_status',
    `"status" IN (
        'prepared',
        'waiting',
        'approved',
        'consumed',
        'executing',
        'pending',
        'completed',
        'ambiguous',
        'cancelled'
    )`,
)
@Check('CHK_workflow_action_set_epoch', '"executionEpoch" >= 0')
@Check(
    'CHK_workflow_action_set_reconciliation_bounds',
    `"maxApprovalSetStages" >= 1
        AND "maxKnownContinuationAttemptsPerStage" >= 1
        AND "approvalStage" >= 1
        AND "approvalStage" <= "maxApprovalSetStages"
        AND "knownContinuationAttempts" >= 0
        AND "knownContinuationAttempts" <= "maxKnownContinuationAttemptsPerStage"`,
)
export class WorkflowActionSetEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    workflowRunId!: string;

    @Column({type: 'varchar'})
    stepId!: string;

    @Column({type: 'varchar'})
    ownerKey!: string;

    @Column({type: 'varchar'})
    actionDigest!: string;

    @Column({type: 'varchar'})
    approvalLevel!: 'none' | 'normal' | 'critical';

    @Column({type: 'text'})
    requestBytesJson!: string;

    @Column({type: 'text'})
    guardsJson!: string;

    @Column({type: 'varchar'})
    status!:
        | 'prepared'
        | 'waiting'
        | 'approved'
        | 'consumed'
        | 'executing'
        | 'pending'
        | 'completed'
        | 'ambiguous'
        | 'cancelled';

    @Column({type: 'integer'})
    executionEpoch!: number;

    @Column({nullable: true, type: 'varchar'})
    leaseToken!: string | null;

    @Column({type: 'integer', default: 1})
    maxApprovalSetStages!: number;

    @Column({type: 'integer', default: 1})
    maxKnownContinuationAttemptsPerStage!: number;

    @Column({type: 'integer', default: 1})
    approvalStage!: number;

    @Column({type: 'integer', default: 0})
    knownContinuationAttempts!: number;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}

@Entity({name: 'workflow_approval_uses'})
@Index('UQ_workflow_approval_use_approval', ['approvalId'], {unique: true})
@Index('UQ_workflow_approval_use_action_set', ['actionSetId'], {unique: true})
export class WorkflowApprovalUseEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    actionSetId!: string;

    @Column({type: 'varchar'})
    approvalId!: string;

    @Column({type: 'varchar'})
    actionDigest!: string;

    @Column({type: 'varchar'})
    useToken!: string;

    @Column({type: 'datetime'})
    usedAt!: Date;
}

@Entity({name: 'workflow_session_checkpoints'})
@Index('IDX_workflow_session_checkpoint_run', ['workflowRunId', 'stepId'])
@Index('UQ_workflow_session_checkpoint_continuation', ['continuationId'], {unique: true})
@Index('IDX_workflow_session_checkpoint_binding', [
    'ownerUserId',
    'teamId',
    'bindingDigest',
    'expiresAt',
    'revokedAt',
])
@Check(
    'CHK_workflow_session_checkpoint_strategy',
    `("strategy" = 'fresh' AND "parentCheckpointId" IS NULL)
        OR ("strategy" = 'fork' AND "parentCheckpointId" IS NOT NULL)`,
)
export class WorkflowSessionCheckpointEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    workflowRunId!: string;

    @Column({type: 'varchar'})
    stepId!: string;

    @Column({type: 'varchar'})
    ownerUserId!: string;

    @Column({nullable: true, type: 'varchar'})
    teamId!: string | null;

    @Column({type: 'varchar'})
    executableDigest!: string;

    @Column({type: 'varchar'})
    subjectDigest!: string;

    @Column({type: 'varchar'})
    bindingDigest!: string;

    @Column({type: 'varchar'})
    strategy!: 'fresh' | 'fork';

    @Column({type: 'varchar'})
    provider!: string;

    @Column({type: 'varchar'})
    model!: string;

    @Column({nullable: true, type: 'varchar'})
    parentCheckpointId!: string | null;

    @Column({type: 'varchar'})
    continuationId!: string;

    @Column({type: 'text'})
    descriptorJson!: string;

    @Column({nullable: true, type: 'datetime'})
    expiresAt!: Date | null;

    @Column({nullable: true, type: 'datetime'})
    revokedAt!: Date | null;

    @Column({nullable: true, type: 'datetime'})
    lastUsedAt!: Date | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;
}

@Entity({name: 'workflow_run_relations'})
@Index('UQ_workflow_run_relation_child', ['childWorkflowRunId'], {unique: true})
@Index('IDX_workflow_run_relation_parent', ['parentWorkflowRunId', 'status'])
@Index('IDX_workflow_run_relation_cancellation', [
    'parentWorkflowRunId',
    'status',
    'cancellationRequestedAt',
])
@Check('CHK_workflow_run_relation_distinct_runs', '"parentWorkflowRunId" <> "childWorkflowRunId"')
@Check(
    'CHK_workflow_run_relation_status',
    `"status" IN (
        'active',
        'cancelling',
        'completed',
        'failed',
        'cancelled',
        'recovery_required'
    )`,
)
@Check(
    'CHK_workflow_run_relation_epochs',
    '"parentExecutionEpoch" >= 0 AND "childExecutionEpoch" >= 0',
)
@Check(
    'CHK_workflow_run_relation_cancellation_state',
    `("cancellationRequestedAt" IS NULL AND "cancellationRequestDigest" IS NULL)
        OR ("cancellationRequestedAt" IS NOT NULL AND "cancellationRequestDigest" IS NOT NULL)`,
)
@Check(
    'CHK_workflow_run_relation_terminal_state',
    `(
        "status" IN ('active', 'cancelling')
        AND "terminalStatus" IS NULL
        AND "terminalCompletionSequence" IS NULL
        AND "terminalResultDigest" IS NULL
        AND "terminalAt" IS NULL
    ) OR (
        "status" IN ('completed', 'failed', 'cancelled', 'recovery_required')
        AND "terminalStatus" = "status"
        AND "terminalCompletionSequence" > 0
        AND "terminalResultDigest" IS NOT NULL
        AND "terminalAt" IS NOT NULL
    )`,
)
export class WorkflowRunRelationEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    parentWorkflowRunId!: string;

    @Column({type: 'varchar'})
    childWorkflowRunId!: string;

    @Column({type: 'varchar'})
    stepId!: string;

    @Column({nullable: true, type: 'varchar'})
    itemKey!: string | null;

    @Column({type: 'integer'})
    parentExecutionEpoch!: number;

    @Column({type: 'integer'})
    childExecutionEpoch!: number;

    @Column({type: 'varchar'})
    status!:
        | 'active'
        | 'cancelling'
        | 'completed'
        | 'failed'
        | 'cancelled'
        | 'recovery_required';

    @Column({nullable: true, type: 'datetime'})
    cancellationRequestedAt!: Date | null;

    @Column({nullable: true, type: 'varchar'})
    cancellationRequestDigest!: string | null;

    @Column({nullable: true, type: 'varchar'})
    terminalStatus!: 'completed' | 'failed' | 'cancelled' | 'recovery_required' | null;

    @Column({nullable: true, type: 'integer'})
    terminalCompletionSequence!: number | null;

    @Column({nullable: true, type: 'varchar'})
    terminalResultDigest!: string | null;

    @Column({nullable: true, type: 'datetime'})
    terminalAt!: Date | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}

@Entity({name: 'workflow_question_sets'})
@Index('UQ_workflow_question_set_revision', ['workflowRunId', 'stepId', 'revision'], {unique: true})
@Index('UQ_workflow_question_set_id_revision', ['id', 'revision'], {unique: true})
@Index('UQ_workflow_question_set_open', ['workflowRunId', 'stepId'], {
    unique: true,
    where: '"status" = \'open\'',
})
@Index('IDX_workflow_question_set_status', ['status', 'expiresAt'])
@Check(
    'CHK_workflow_question_set_policy',
    `"policy" IN ('first', 'all', 'quorum')
        AND "expectedWaiterCount" > 0
        AND "quorumThreshold" > 0
        AND "quorumThreshold" <= "expectedWaiterCount"
        AND (
            ("policy" = 'first' AND "quorumThreshold" = 1)
            OR ("policy" = 'all' AND "quorumThreshold" = "expectedWaiterCount")
            OR "policy" = 'quorum'
        )`,
)
@Check(
    'CHK_workflow_question_set_lifecycle',
    `(
        "status" = 'open'
        AND "canonicalAnswerSetJson" IS NULL
        AND "canonicalAnswerDigest" IS NULL
        AND "answeredAt" IS NULL
        AND "terminalSequence" IS NULL
    ) OR (
        "status" = 'answered'
        AND "canonicalAnswerSetJson" IS NOT NULL
        AND "canonicalAnswerDigest" IS NOT NULL
        AND "answeredAt" IS NOT NULL
        AND "terminalSequence" > 0
    ) OR (
        "status" IN ('expired', 'cancelled', 'superseded')
        AND "canonicalAnswerSetJson" IS NULL
        AND "canonicalAnswerDigest" IS NULL
        AND "answeredAt" IS NULL
        AND "terminalSequence" > 0
    )`,
)
@Check('CHK_workflow_question_set_revision_values', '"revision" > 0 AND "casVersion" >= 0')
@Check('CHK_workflow_question_set_mode', `"mode" IN ('form', 'reply')`)
export class WorkflowQuestionSetEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    workflowRunId!: string;

    @Column({type: 'varchar'})
    stepId!: string;

    @Column({type: 'integer', default: 1})
    revision!: number;

    @Column({type: 'integer', default: 0})
    casVersion!: number;

    @Column({type: 'varchar'})
    policy!: 'first' | 'all' | 'quorum';

    @Column({type: 'integer'})
    expectedWaiterCount!: number;

    @Column({type: 'integer'})
    quorumThreshold!: number;

    @Column({type: 'text'})
    questionsJson!: string;

    @Column({nullable: true, type: 'text'})
    canonicalAnswerSetJson!: string | null;

    @Column({nullable: true, type: 'varchar'})
    canonicalAnswerDigest!: string | null;

    @Column({type: 'varchar'})
    status!: 'open' | 'answered' | 'expired' | 'cancelled' | 'superseded';

    @Column({nullable: true, type: 'datetime'})
    expiresAt!: Date | null;

    @Column({nullable: true, type: 'datetime'})
    answeredAt!: Date | null;

    @Column({nullable: true, type: 'integer'})
    terminalSequence!: number | null;

    @Column({type: 'varchar', default: 'form'})
    mode!: 'form' | 'reply';

    @Column({nullable: true, type: 'varchar'})
    threadBindingId!: string | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}

@Entity({name: 'workflow_thread_bindings'})
@Index('UQ_workflow_thread_binding_active', ['channel', 'channelId', 'threadId'], {
    unique: true,
    where: `"status" = 'active'`,
})
@Index('IDX_workflow_thread_binding_root', ['rootWorkflowRunId', 'status'])
@Index('IDX_workflow_thread_binding_owner', ['ownerWorkflowRunId', 'ownerStepId', 'status'])
@Check(
    'CHK_workflow_thread_binding_lifecycle',
    `("status" = 'active' AND "closedAt" IS NULL) OR ("status" = 'closed' AND "closedAt" IS NOT NULL)`,
)
@Check('CHK_workflow_thread_binding_channel', `"channel" IN ('slack', 'telegram')`)
export class WorkflowThreadBindingEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    rootWorkflowRunId!: string;

    @Column({type: 'varchar'})
    ownerWorkflowRunId!: string;

    @Column({type: 'varchar'})
    ownerStepId!: string;

    @Column({type: 'varchar'})
    channel!: 'slack' | 'telegram';

    @Column({type: 'varchar'})
    channelId!: string;

    /** Empty string when the conversation has no thread, so the active-thread index stays unique. */
    @Column({type: 'varchar'})
    threadId!: string;

    @Column({type: 'text'})
    respondersJson!: string;

    @Column({type: 'varchar'})
    status!: 'active' | 'closed';

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @Column({nullable: true, type: 'datetime'})
    closedAt!: Date | null;
}

@Entity({name: 'workflow_thread_inbox'})
@Index('UQ_workflow_thread_inbox_message', ['channel', 'channelId', 'externalMessageId'], {
    unique: true,
})
@Index('IDX_workflow_thread_inbox_pending', ['bindingId', 'status', 'sequence'])
@Check('CHK_workflow_thread_inbox_status', `"status" IN ('pending', 'consumed', 'discarded')`)
@Check(
    'CHK_workflow_thread_inbox_consumption',
    `("status" = 'pending' AND "consumedAt" IS NULL AND "questionSetId" IS NULL)
        OR ("status" = 'consumed' AND "consumedAt" IS NOT NULL AND "questionSetId" IS NOT NULL)
        OR ("status" = 'discarded' AND "consumedAt" IS NOT NULL)`,
)
export class WorkflowThreadInboxEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    bindingId!: string;

    @Column({type: 'varchar'})
    channel!: 'slack' | 'telegram';

    @Column({type: 'varchar'})
    channelId!: string;

    @Column({type: 'varchar'})
    externalMessageId!: string;

    @Column({type: 'integer'})
    sequence!: number;

    @Column({type: 'varchar'})
    actorUserId!: string;

    @Column({type: 'text'})
    text!: string;

    @Column({type: 'varchar'})
    status!: 'pending' | 'consumed' | 'discarded';

    @Column({nullable: true, type: 'varchar'})
    questionSetId!: string | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @Column({nullable: true, type: 'datetime'})
    consumedAt!: Date | null;
}

@Entity({name: 'workflow_question_answers'})
@Index('UQ_workflow_question_answer_ordinal', ['questionSetId', 'answerOrdinal'], {unique: true})
@Index('IDX_workflow_question_answer_run', ['workflowRunId', 'questionSetId'])
@Index('IDX_workflow_question_answer_wait', ['waitRequestId', 'disposition'])
@Index('UQ_workflow_question_answer_wait_accepted', ['questionSetId', 'waitRequestId'], {
    unique: true,
    where: `"disposition" = 'accepted'`,
})
@Index('UQ_workflow_question_answer_responder', ['questionSetId', 'responderUserId'], {
    unique: true,
    where: `"disposition" = 'accepted' AND "responderUserId" IS NOT NULL`,
})
@Check('CHK_workflow_question_answer_ordinal', '"answerOrdinal" > 0 AND "questionSetRevision" > 0')
@Check(
    'CHK_workflow_question_answer_disposition',
    `"disposition" IN (
        'accepted',
        'rejected_wrong_waiter',
        'rejected_stale_revision',
        'rejected_terminal',
        'rejected_superseded',
        'rejected_malformed',
        'rejected_duplicate'
    )`,
)
@Check(
    'CHK_workflow_question_answer_canonical',
    `(
        "disposition" = 'accepted'
        AND "canonicalAnswerJson" IS NOT NULL
        AND "canonicalAnswerDigest" IS NOT NULL
    ) OR (
        "disposition" <> 'accepted'
        AND "canonicalAnswerJson" IS NULL
        AND "canonicalAnswerDigest" IS NULL
    )`,
)
export class WorkflowQuestionAnswerEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    workflowRunId!: string;

    @Column({type: 'varchar'})
    questionSetId!: string;

    @Column({type: 'integer'})
    questionSetRevision!: number;

    @Column({type: 'varchar'})
    waitRequestId!: string;

    @Column({type: 'integer'})
    answerOrdinal!: number;

    @Column({nullable: true, type: 'varchar'})
    responderUserId!: string | null;

    @Column({type: 'text'})
    responseJson!: string;

    @Column({nullable: true, type: 'text'})
    canonicalAnswerJson!: string | null;

    @Column({nullable: true, type: 'varchar'})
    canonicalAnswerDigest!: string | null;

    @Column({type: 'varchar'})
    disposition!:
        | 'accepted'
        | 'rejected_wrong_waiter'
        | 'rejected_stale_revision'
        | 'rejected_terminal'
        | 'rejected_superseded'
        | 'rejected_malformed'
        | 'rejected_duplicate';

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;
}

@Entity({name: 'workflow_external_evaluations'})
@Index('UQ_workflow_external_evaluation_submission', ['submissionKey'], {unique: true})
@Index('UQ_workflow_external_evaluation_request', ['submissionKey', 'requestHash'], {unique: true})
@Index(
    'UQ_workflow_external_evaluation_execution',
    ['submissionKey', 'evaluatorExecutionId'],
    {unique: true, where: '"evaluatorExecutionId" IS NOT NULL'},
)
@Index('UQ_workflow_external_evaluation_manifest', ['manifestId'], {
    unique: true,
    where: '"manifestId" IS NOT NULL',
})
@Index('IDX_workflow_external_evaluation_run', ['workflowRunId'])
@Check(
    'CHK_workflow_external_evaluation_status',
    `"status" IN ('pending', 'submitted', 'completed', 'ambiguous', 'failed')`,
)
@Check('CHK_workflow_external_evaluation_attempts', '"attempts" >= 0')
@Check(
    'CHK_workflow_external_evaluation_manifest',
    `("manifestId" IS NULL AND "manifestDigest" IS NULL)
        OR ("manifestId" IS NOT NULL AND "manifestDigest" IS NOT NULL)`,
)
@Check(
    'CHK_workflow_external_evaluation_completed',
    `"status" <> 'completed'
        OR (
            "evaluatorExecutionId" IS NOT NULL
            AND "manifestId" IS NOT NULL
            AND "manifestDigest" IS NOT NULL
            AND "responseJson" IS NOT NULL
            AND "responseSignature" IS NOT NULL
        )`,
)
export class WorkflowExternalEvaluationEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    workflowRunId!: string;

    @Column({type: 'varchar'})
    submissionKey!: string;

    @Column({type: 'varchar'})
    requestHash!: string;

    @Column({nullable: true, type: 'varchar'})
    evaluatorExecutionId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    manifestId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    manifestDigest!: string | null;

    @Column({type: 'text'})
    requestJson!: string;

    @Column({nullable: true, type: 'text'})
    responseJson!: string | null;

    @Column({nullable: true, type: 'varchar'})
    responseSignature!: string | null;

    @Column({nullable: true, type: 'integer'})
    costNanoUsd!: number | null;

    @Column({type: 'varchar'})
    status!: 'pending' | 'submitted' | 'completed' | 'ambiguous' | 'failed';

    @Column({type: 'integer', default: 0})
    attempts!: number;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
