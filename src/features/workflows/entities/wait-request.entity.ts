import {Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn} from 'typeorm';

export type WaitRequestType =
    | 'approval'
    | 'question'
    | 'user_input'
    | 'blocker_resolution'
    | 'missing_input'
    | 'manual_decision';

export type WaitRequestStatus = 'active' | 'resumed' | 'rejected' | 'expired' | 'cancelled';
export type WaitRequestOriginKind = 'workflow' | 'agent' | 'delegate' | 'mcp' | 'schedule' | 'trigger';
@Entity({name: 'wait_requests'})
@Index('IDX_wait_requests_workflow_run', ['workflowRunId'])
@Index('IDX_wait_requests_root_workflow_run', ['rootWorkflowRunId'])
@Index('IDX_wait_requests_status_type', ['status', 'type'])
@Index('IDX_wait_requests_subject', ['subjectKey', 'status'])
@Index('UQ_wait_requests_active_subject_digest', ['subjectKey', 'subjectDigest'], {unique: true, where: '"status" = \'active\''})
@Index('UQ_wait_requests_unconsumed_single_action_grant', ['subjectDigest'], {
    unique: true,
    where: '"status" = \'resumed\' AND "rootWorkflowRunId" IS NULL AND "consumedAt" IS NULL AND "subjectDigest" IS NOT NULL',
})
export class WaitRequestEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({nullable: true, type: 'varchar'})
    workflowRunId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    workflowName!: string | null;

    @Column({nullable: true, type: 'varchar'})
    workflowSource!: string | null;

    @Column({nullable: true, type: 'varchar'})
    stepId!: string | null;

    @Column({type: 'varchar', default: 'workflow'})
    originKind!: WaitRequestOriginKind;

    @Column({type: 'varchar', default: 'workflow_step'})
    subjectKind!: string;

    @Column({nullable: true, type: 'varchar'})
    subjectKey!: string | null;

    @Column({nullable: true, type: 'varchar'})
    subjectDigest!: string | null;

    @Column({nullable: true, type: 'varchar'})
    executableDigest!: string | null;

    @Column({nullable: true, type: 'varchar'})
    inputDigest!: string | null;

    @Column({nullable: true, type: 'varchar'})
    capabilityDigest!: string | null;

    @Column({nullable: true, type: 'varchar'})
    rootWorkflowRunId!: string | null;

    @Column({nullable: true, type: 'integer'})
    executionEpoch!: number | null;

    @Column({nullable: true, type: 'text'})
    stepPathJson!: string | null;

    @Column({nullable: true, type: 'varchar'})
    agentRunId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    definitionRevision!: string | null;

    @Column({type: 'varchar'})
    type!: WaitRequestType;

    @Column({type: 'varchar'})
    status!: WaitRequestStatus;

    @Column({type: 'text'})
    promptJson!: string;

    @Column({type: 'text'})
    resumeContractJson!: string;

    @Column({nullable: true, type: 'varchar'})
    approvalLevel!: string | null;

    @Column({nullable: true, type: 'varchar'})
    policyDigest!: string | null;

    @Column({nullable: true, type: 'text'})
    requesterConstraintsJson!: string | null;

    @Column({nullable: true, type: 'text'})
    approverConstraintsJson!: string | null;

    @Column({nullable: true, type: 'text'})
    deliveryReferenceJson!: string | null;

    @Column({nullable: true, type: 'datetime'})
    expiresAt!: Date | null;

    @Column({nullable: true, type: 'datetime'})
    consumedAt!: Date | null;

    @Column({nullable: true, type: 'varchar'})
    consumedByIdempotencyKey!: string | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
