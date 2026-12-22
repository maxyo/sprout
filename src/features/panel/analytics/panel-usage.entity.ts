import {Column, Entity, Index, PrimaryColumn} from 'typeorm';

@Entity({name: 'panel_usage_facts'})
@Index('IDX_panel_usage_time', ['occurredAt'])
@Index('IDX_panel_usage_agent_source', ['agentRunId', 'sourceType'])
@Index('IDX_panel_usage_event_time', {synchronize: false})
@Index('IDX_panel_usage_workflow', ['workflowRunId', 'occurredAt'])
@Index('IDX_panel_usage_user', ['userId', 'occurredAt'])
@Index('IDX_panel_usage_team', ['teamId', 'occurredAt'])
@Index('IDX_panel_usage_conversation', ['conversationId', 'occurredAt'])
@Index('IDX_panel_usage_session', ['sessionId', 'occurredAt'])
export class PanelUsageFactEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    sourceType!: string;

    @Column({type: 'varchar'})
    sourceId!: string;

    @Column({type: 'varchar'})
    kind!: string;

    @Column({type: 'datetime'})
    occurredAt!: Date;

    @Column({type: 'varchar'})
    status!: string;

    @Column({type: 'varchar', nullable: true})
    provider!: string | null;

    @Column({type: 'varchar', nullable: true})
    model!: string | null;

    @Column({type: 'varchar', nullable: true})
    userId!: string | null;

    @Column({type: 'varchar', nullable: true})
    teamId!: string | null;

    @Column({type: 'varchar', nullable: true})
    payerId!: string | null;

    @Column({type: 'varchar', nullable: true})
    credentialSource!: string | null;

    @Column({type: 'varchar', nullable: true})
    agent!: string | null;

    @Column({type: 'integer', nullable: true})
    agentRunId!: number | null;

    @Column({type: 'varchar', nullable: true})
    workflowRunId!: string | null;

    @Column({type: 'varchar', nullable: true})
    workflowName!: string | null;

    @Column({type: 'varchar', nullable: true})
    executingWorkflowName!: string | null;

    @Column({type: 'varchar', nullable: true})
    definitionDigest!: string | null;

    @Column({type: 'varchar', nullable: true})
    stepId!: string | null;

    @Column({type: 'varchar', nullable: true})
    sessionId!: string | null;

    @Column({type: 'varchar', nullable: true})
    conversationId!: string | null;

    @Column({type: 'integer', nullable: true})
    inputTokens!: number | null;

    @Column({type: 'integer', nullable: true})
    cachedInputTokens!: number | null;

    @Column({type: 'integer', nullable: true})
    outputTokens!: number | null;

    @Column({type: 'integer', nullable: true})
    totalTokens!: number | null;

    @Column({type: 'integer', nullable: true})
    estimatedCostNanoUsd!: number | null;

    @Column({type: 'boolean'})
    complete!: boolean;

    @Column({type: 'varchar'})
    pricingStatus!: string;

    @Column({type: 'integer'})
    calls!: number;

    @Column({type: 'varchar', nullable: true})
    errorCode!: string | null;

    @Column({type: 'datetime'})
    expiresAt!: Date;

}

@Entity({name: 'panel_conversation_turns'})
@Index('IDX_panel_turn_conversation', ['conversationId', 'createdAt'])
@Index('IDX_panel_turn_user', ['userId', 'createdAt'])
export class PanelConversationTurnEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    conversationId!: string;

    @Column({type: 'varchar'})
    channel!: string;

    @Column({type: 'varchar'})
    channelId!: string;

    @Column({type: 'varchar', nullable: true})
    threadId!: string | null;

    @Column({type: 'varchar', nullable: true})
    tenantId!: string | null;

    @Column({type: 'varchar'})
    userId!: string;

    @Column({type: 'varchar', nullable: true})
    teamId!: string | null;

    @Column({type: 'varchar'})
    kind!: string;

    @Column({type: 'varchar'})
    status!: string;

    @Column({type: 'varchar'})
    stage!: string;

    @Column({type: 'integer'})
    attempts!: number;

    @Column({type: 'integer', nullable: true})
    agentRunId!: number | null;

    @Column({type: 'varchar', nullable: true})
    sessionId!: string | null;

    @Column({type: 'text', nullable: true})
    messageText!: string | null;

    @Column({type: 'text', nullable: true})
    responseText!: string | null;

    @Column({type: 'varchar', nullable: true})
    errorCode!: string | null;

    @Column({type: 'text', nullable: true})
    errorMessage!: string | null;

    @Column({type: 'datetime'})
    createdAt!: Date;

    @Column({type: 'datetime', nullable: true})
    finishedAt!: Date | null;

    @Column({type: 'datetime'})
    expiresAt!: Date;

}

@Entity({name: 'panel_session_records'})
@Index('IDX_panel_session_created', ['createdAt'])
@Index('IDX_panel_session_user', ['userId', 'createdAt'])
export class PanelSessionRecordEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar', nullable: true})
    parentId!: string | null;

    @Column({type: 'varchar'})
    provider!: string;

    @Column({type: 'varchar'})
    model!: string;

    @Column({type: 'varchar'})
    runtimeMode!: string;

    @Column({type: 'varchar'})
    usage!: string;

    @Column({type: 'varchar'})
    agent!: string;

    @Column({type: 'varchar', nullable: true})
    userId!: string | null;

    @Column({type: 'varchar', nullable: true})
    teamId!: string | null;

    @Column({type: 'varchar', nullable: true})
    payerId!: string | null;

    @Column({type: 'varchar', nullable: true})
    scopeId!: string | null;

    @Column({type: 'datetime'})
    createdAt!: Date;

    @Column({type: 'datetime'})
    expiresAt!: Date;

    @Column({type: 'datetime'})
    retainedUntil!: Date;

}

