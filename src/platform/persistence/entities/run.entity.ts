import {Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn} from 'typeorm';
import type {RunMode, RunScopeSource} from '../../../shared/contracts/app.types';

@Entity({name: 'runs'})
@Index('IDX_runs_agent', ['agent'])
@Index('IDX_runs_session_id', ['sessionId'])
@Index('IDX_runs_issue_key', ['issueKey'])
@Index('IDX_runs_scope_id', ['scopeId'])
@Index('IDX_runs_scope_source', ['scopeSource'])
@Index('IDX_runs_agent_scope', ['agent', 'scopeSource', 'scopeId'])
@Index('IDX_runs_workflow_run_id', ['workflowRunId'])
@Index('IDX_runs_workflow_node', ['workflowRunId', 'workflowName', 'workflowNodeId'])
@Index('IDX_runs_workflow_step_attempt', ['workflowStepAttemptId'])
@Index('IDX_runs_llm_variant', ['provider', 'model', 'reasoningEffort'])
export class RunEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column()
    agent!: string;

    @Column({nullable: true, type: 'varchar'})
    provider!: string | null;

    @Column({nullable: true, type: 'varchar'})
    model!: string | null;

    @Column({nullable: true, type: 'varchar'})
    reasoningEffort!: string | null;

    @Column({nullable: true, type: 'varchar'})
    llmCredentialOwnerUserId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    llmCredentialSource!: string | null;

    @Column({type: 'varchar'})
    mode!: RunMode;

    @Column({nullable: true, type: 'varchar'})
    sessionId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    principalUserId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    teamId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    conversationTraceId!: string | null;

    @Column({nullable: true, type: 'datetime'})
    finishedAt!: Date | null;

    @Column({nullable: true, type: 'varchar'})
    issueKey!: string | null;

    @Column({nullable: true, type: 'varchar'})
    scopeSource!: RunScopeSource | null;

    @Column({nullable: true, type: 'varchar'})
    scopeId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    workflowRunId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    workflowName!: string | null;

    @Column({nullable: true, type: 'varchar'})
    workflowNodeId!: string | null;

    @Column({nullable: true, type: 'integer'})
    workflowStepAttemptId!: number | null;

    @Column({type: 'varchar', default: 'source'})
    executionPhase!: string;

    @Column({nullable: true, type: 'varchar'})
    rootWorkflowName!: string | null;

    @Column({nullable: true, type: 'varchar'})
    executingWorkflowName!: string | null;

    @Column()
    status!: string;

    @Column({nullable: true, type: 'varchar'})
    errorCode!: string | null;

    @Column({nullable: true, type: 'text'})
    errorMessage!: string | null;

    @Column({nullable: true, type: 'datetime'})
    errorAt!: Date | null;

    @Column({nullable: true, type: 'integer'})
    @Index('IDX_runs_parent_run_id')
    parentRunId!: number | null;

    @Column({nullable: true, type: 'text'})
    prompt!: string | null;

    @Column({nullable: true, type: 'text'})
    response!: string | null;

    @Column({nullable: true, type: 'integer'})
    inputTokens!: number | null;

    @Column({nullable: true, type: 'integer'})
    cachedInputTokens!: number | null;

    @Column({nullable: true, type: 'integer'})
    outputTokens!: number | null;

    @Column({nullable: true, type: 'integer'})
    totalTokens!: number | null;

    @Column({nullable: true, type: 'varchar'})
    cachedInputStatus!: string | null;

    @Column({nullable: true, type: 'varchar'})
    cachedInputSource!: string | null;

    @Column({nullable: true, type: 'text'})
    tokenUsageRawJson!: string | null;
    @Column({nullable: true, type: 'text'})
    pricingAttributionJson!: string | null;

    @Column({nullable: true, type: 'text'})
    promptMetadataJson!: string | null;

    @Column({nullable: true, type: 'varchar'})
    memoryFormationAdmissionStatus!: 'admitted' | 'deferred' | 'skipped' | null;

    @Column({nullable: true, type: 'varchar'})
    memoryFormationAdmissionReason!: string | null;

    @Column({nullable: true, type: 'datetime'})
    memoryFormationAdmissionRecordedAt!: Date | null;

    @Column({nullable: true, type: 'datetime'})
    memoryFormationAdmissionAvailableAt!: Date | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
