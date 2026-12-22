import {Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn} from 'typeorm';

export type ScheduledWorkflowRunStatus = 'running' | 'queued' | 'succeeded' | 'failed' | 'skipped' | 'recovery_required';

@Entity({name: 'scheduled_workflow_runs'})
@Index('IDX_scheduled_workflow_runs_schedule', ['scheduleId'])
@Index('IDX_scheduled_workflow_runs_status', ['status'])
@Index('IDX_scheduled_workflow_runs_scheduled_for', ['scheduledFor'])
@Index('UQ_scheduled_workflow_runs_idempotency_key', ['idempotencyKey'], {unique: true})
@Index('IDX_scheduled_workflow_runs_lock_expires_at', ['lockExpiresAt'])
export class ScheduledWorkflowRunEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column({type: 'varchar'})
    scheduleId!: string;

    @Column({type: 'datetime'})
    scheduledFor!: Date;

    @Column({type: 'varchar', nullable: true})
    idempotencyKey!: string | null;

    @Column({type: 'varchar', nullable: true})
    leaseOwner!: string | null;

    @Column({type: 'datetime', nullable: true})
    lockExpiresAt!: Date | null;

    @Column({type: 'datetime', nullable: true})
    startedAt!: Date | null;

    @Column({type: 'datetime', nullable: true})
    finishedAt!: Date | null;

    @Column({type: 'varchar'})
    status!: ScheduledWorkflowRunStatus;

    @Column({type: 'varchar', nullable: true})
    workflowRunId!: string | null;

    @Column({type: 'text', nullable: true})
    outputJson!: string | null;

    @Column({type: 'text', nullable: true})
    outputText!: string | null;

    @Column({type: 'text', nullable: true})
    error!: string | null;

    @Column({type: 'integer', nullable: true})
    durationMs!: number | null;

    @Column({type: 'varchar', nullable: true})
    postedMessageId!: string | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
