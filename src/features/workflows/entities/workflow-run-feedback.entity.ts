import {
    Check,
    Column,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryGeneratedColumn,
    UpdateDateColumn,
} from 'typeorm';

export const WORKFLOW_RUN_FEEDBACK_RATINGS = ['positive', 'negative'] as const;
export type WorkflowRunFeedbackRating = typeof WORKFLOW_RUN_FEEDBACK_RATINGS[number];

@Entity({name: 'workflow_run_feedback'})
@Index(
    'UQ_workflow_run_feedback_run_actor',
    ['workflowRunId', 'actorUserId'],
    {unique: true},
)
@Check('CHK_workflow_run_feedback_rating', `"rating" IN ('positive', 'negative')`)
@Check('CHK_workflow_run_feedback_source', `"source" = 'slack'`)
export class WorkflowRunFeedbackEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column({type: 'varchar'})
    workflowRunId!: string;

    @Column({type: 'varchar'})
    actorUserId!: string;

    @Column({type: 'varchar'})
    rating!: WorkflowRunFeedbackRating;

    @Column({type: 'varchar', default: 'slack'})
    source!: 'slack';

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
