import {
    Check,
    Column,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryGeneratedColumn,
    UpdateDateColumn,
} from 'typeorm';

export type WorkflowStepStateStatus = 'started' | 'waiting' | 'completed' | 'failed';

@Entity({name: 'workflow_step_states'})
@Index('IDX_workflow_step_states_run', ['workflowRunId'])
@Index('IDX_workflow_step_states_step', ['stepId'])
@Index('IDX_workflow_step_states_status', ['status'])
@Index('UQ_workflow_step_states_run_step_attempt', ['workflowRunId', 'workflowName', 'stepId', 'attempt'], {unique: true})
@Check(
    'CHK_workflow_step_states_status',
    `"status" IN ('started', 'waiting', 'completed', 'failed')`,
)
@Check(
    'CHK_workflow_step_states_counters',
    `"attempt" > 0
        AND "executionEpoch" > 0
        AND ("durationMs" IS NULL OR "durationMs" >= 0)`,
)
@Check(
    'CHK_workflow_step_states_execution_phase',
    `"executionPhase" IN (
        'source',
        'recovery_supervisor',
        'recovery_replay',
        'recovery_continuation',
        'recovery_verification'
    )`,
)
@Check(
    'CHK_workflow_step_states_lifecycle',
    `(
        "status" = 'started'
        AND "outputJson" IS NULL
        AND "error" IS NULL
        AND "durationMs" IS NULL
        AND "finishedAt" IS NULL
    ) OR (
        "status" = 'waiting'
        AND "outputJson" IS NULL
        AND "error" IS NULL
        AND "durationMs" IS NOT NULL
        AND "finishedAt" IS NOT NULL
    ) OR (
        "status" = 'completed'
        AND "outputJson" IS NOT NULL
        AND "error" IS NULL
        AND "durationMs" IS NOT NULL
        AND "finishedAt" IS NOT NULL
    ) OR (
        "status" = 'failed'
        AND "outputJson" IS NULL
        AND "error" IS NOT NULL
        AND "durationMs" IS NOT NULL
        AND "finishedAt" IS NOT NULL
    )`,
)
export class WorkflowStepStateEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column({type: 'varchar'})
    workflowRunId!: string;

    @Column({type: 'varchar'})
    workflowName!: string;

    @Column({type: 'varchar'})
    stepId!: string;

    @Column({type: 'varchar'})
    stepType!: string;

    @Column({type: 'integer'})
    attempt!: number;

    @Column({type: 'varchar'})
    status!: WorkflowStepStateStatus;

    @Column({type: 'integer'})
    executionEpoch!: number;

    @Column({type: 'varchar'})
    leaseToken!: string;

    @Column({nullable: true, type: 'varchar'})
    waitRequestId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    subjectDigest!: string | null;

    @Column({type: 'varchar', default: 'source'})
    executionPhase!: string;

    @Column({type: 'varchar'})
    idempotencyKey!: string;

    @Column({nullable: true, type: 'text'})
    inputJson!: string | null;

    @Column({nullable: true, type: 'text'})
    outputJson!: string | null;

    @Column({type: 'text'})
    metadataJson!: string;

    @Column({nullable: true, type: 'text'})
    error!: string | null;

    @Column({nullable: true, type: 'integer'})
    durationMs!: number | null;

    @Column({type: 'datetime'})
    startedAt!: Date;

    @Column({nullable: true, type: 'datetime'})
    finishedAt!: Date | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
