import {Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn} from 'typeorm';

@Entity({name: 'tool_call_logs'})
@Index('IDX_tool_call_logs_run_id', ['runId'])
@Index('IDX_tool_call_logs_tool_name', ['toolName'])
@Index('IDX_tool_call_logs_agent_name', ['agentName'])
@Index('IDX_tool_call_logs_created_at', ['createdAt'])
@Index('IDX_tool_call_logs_workflow_run_id', ['workflowRunId'])
export class ToolCallLogEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column({nullable: true, type: 'integer'})
    runId!: number | null;

    @Column({nullable: true, type: 'varchar'})
    workflowRunId!: string | null;

    @Column({type: 'varchar', default: 'source'})
    executionPhase!: string;

    @Column({nullable: true, type: 'varchar'})
    rootWorkflowName!: string | null;

    @Column({nullable: true, type: 'varchar'})
    executingWorkflowName!: string | null;

    @Column()
    agentName!: string;

    @Column()
    toolName!: string;

    @Column({type: 'text', nullable: true})
    params!: string | null;

    @Column({type: 'text', nullable: true})
    response!: string | null;

    @Column()
    status!: string;

    @Column({nullable: true, type: 'varchar'})
    errorType!: string | null;

    @Column({nullable: true, type: 'varchar'})
    errorCode!: string | null;

    @Column({nullable: true, type: 'text'})
    errorMessage!: string | null;

    @Column({nullable: true, type: 'datetime'})
    errorAt!: Date | null;

    @Column({nullable: true, type: 'integer'})
    durationMs!: number | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;
}
