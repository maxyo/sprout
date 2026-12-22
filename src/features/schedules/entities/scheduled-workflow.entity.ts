import {Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn} from 'typeorm';

export type ScheduledWorkflowScope = 'personal' | 'team';
export type ScheduledWorkflowStatus = 'active' | 'paused' | 'disabled';
export type ScheduledWorkflowOutputMode = 'channel' | 'none';
export type ScheduledWorkflowChannel = 'slack' | 'telegram';
export type ScheduledWorkflowKind = 'once' | 'cron' | 'interval' | 'external_trigger' | 'workflow_event';

@Entity({name: 'scheduled_workflows'})
@Index('IDX_scheduled_workflows_owner', ['ownerUserId'])
@Index('IDX_scheduled_workflows_team', ['direction', 'scope'])
@Index('IDX_scheduled_workflows_due', ['status', 'nextRunAt'])
@Index('IDX_scheduled_workflows_trigger', ['scheduleKind', 'triggerProvider', 'triggerType'])
export class ScheduledWorkflowEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    name!: string;

    @Column({type: 'varchar'})
    workflowName!: string;

    @Column({type: 'text'})
    definitionJson!: string;

    @Column({type: 'varchar'})
    scope!: ScheduledWorkflowScope;

    @Column({type: 'varchar', nullable: true})
    ownerUserId!: string | null;

    @Column({type: 'varchar', nullable: true})
    direction!: string | null;

    @Column({type: 'varchar'})
    createdByUserId!: string;

    @Column({type: 'varchar', default: 'cron'})
    scheduleKind!: ScheduledWorkflowKind;

    @Column({type: 'varchar'})
    cronExpression!: string;

    @Column({type: 'varchar'})
    timezone!: string;

    @Column({type: 'datetime', nullable: true})
    runAt!: Date | null;

    @Column({type: 'integer', nullable: true})
    intervalSeconds!: number | null;

    @Column({type: 'integer', nullable: true})
    requestedDelaySeconds!: number | null;

    @Column({type: 'varchar', nullable: true})
    triggerProvider!: string | null;

    @Column({type: 'varchar', nullable: true})
    triggerType!: string | null;

    @Column({type: 'text', nullable: true})
    triggerConfigJson!: string | null;

    @Column({type: 'text'})
    inputsJson!: string;

    @Column({type: 'varchar'})
    outputMode!: ScheduledWorkflowOutputMode;

    @Column({type: 'varchar', nullable: true})
    outputChannel!: ScheduledWorkflowChannel | null;

    @Column({type: 'varchar', nullable: true})
    outputChannelId!: string | null;

    @Column({type: 'varchar', nullable: true})
    outputThreadId!: string | null;

    @Column({type: 'varchar', nullable: true})
    outputExternalUserId!: string | null;

    @Column({type: 'varchar', nullable: true})
    outputUserId!: string | null;

    @Column({type: 'varchar', nullable: true})
    outputTenantId!: string | null;

    @Column({type: 'boolean', default: false})
    outputIsDirectMessage!: boolean;

    /** Publish a live-updating status message for each run. Requires channel output. */
    @Column({type: 'boolean', default: false})
    realtimeReport!: boolean;

    @Column({type: 'varchar', default: 'active'})
    status!: ScheduledWorkflowStatus;

    @Column({type: 'integer', default: 0})
    failureCount!: number;

    @Column({type: 'datetime', nullable: true})
    lastFailureAt!: Date | null;

    @Column({type: 'datetime', nullable: true})
    nextRunAt!: Date | null;

    @Column({type: 'datetime', nullable: true})
    lastRunAt!: Date | null;

    @Column({type: 'text', nullable: true})
    disabledReason!: string | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
