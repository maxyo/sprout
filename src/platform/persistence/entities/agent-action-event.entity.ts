import {Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn} from 'typeorm';

export type AgentActionEventKind =
    | 'session_started'
    | 'turn_started'
    | 'turn_completed'
    | 'agent_message'
    | 'tool_call_started'
    | 'tool_call_completed'
    | 'tool_result'
    | 'result_envelope';

@Entity({name: 'agent_action_events'})
@Index('IDX_agent_action_events_workflow_run_id', ['workflowRunId'])
@Index('IDX_agent_action_events_run_id', ['runId'])
@Index('IDX_agent_action_events_agent_name', ['agentName'])
@Index('IDX_agent_action_events_kind', ['kind'])
@Index('IDX_agent_action_events_created_at', ['createdAt'])
export class AgentActionEventEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column({type: 'varchar'})
    workflowRunId!: string;

    @Column({type: 'varchar', default: 'source'})
    executionPhase!: string;

    @Column({nullable: true, type: 'varchar'})
    rootWorkflowName!: string | null;

    @Column({nullable: true, type: 'varchar'})
    executingWorkflowName!: string | null;

    @Column({type: 'integer'})
    runId!: number;

    @Column()
    agentName!: string;

    @Column({nullable: true, type: 'varchar'})
    provider!: string | null;

    @Column({type: 'varchar'})
    kind!: AgentActionEventKind;

    @Column({type: 'integer'})
    sequence!: number;

    @Column({nullable: true, type: 'varchar'})
    toolKind!: string | null;

    @Column({nullable: true, type: 'varchar'})
    toolName!: string | null;

    @Column({nullable: true, type: 'varchar'})
    toolId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    status!: string | null;

    @Column({nullable: true, type: 'boolean'})
    isError!: boolean | null;

    @Column({nullable: true, type: 'integer'})
    exitCode!: number | null;

    @Column({nullable: true, type: 'text'})
    inputJson!: string | null;

    @Column({nullable: true, type: 'text'})
    outputJson!: string | null;

    @Column({nullable: true, type: 'text'})
    text!: string | null;

    @Column({nullable: true, type: 'text'})
    metadataJson!: string | null;

    @Column({nullable: true, type: 'integer'})
    inputTokens!: number | null;

    @Column({nullable: true, type: 'integer'})
    cachedInputTokens!: number | null;

    @Column({nullable: true, type: 'integer'})
    outputTokens!: number | null;

    @Column({nullable: true, type: 'datetime'})
    eventTimestamp!: Date | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;
}
