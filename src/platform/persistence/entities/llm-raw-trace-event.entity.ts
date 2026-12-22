import {Check, Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn} from 'typeorm';

export const LLM_RAW_TRACE_EVENT_KINDS = [
    'run_context',
    'provider_request',
    'provider_response',
    'provider_error',
    'tool_request',
    'tool_response',
    'tool_error',
] as const;

export type LlmRawTraceEventKind = typeof LLM_RAW_TRACE_EVENT_KINDS[number];
export type LlmRawTraceRuntime = 'api' | 'cli';

@Entity({name: 'llm_raw_trace_events'})
@Index('IDX_llm_raw_trace_events_run_order', ['runId', 'id'])
@Index('IDX_llm_raw_trace_events_workflow_run_order', ['workflowRunId', 'id'])
@Index('IDX_llm_raw_trace_events_exchange_order', ['exchangeId', 'id'])
@Index('IDX_llm_raw_trace_events_created_order', ['createdAt', 'id'])
@Check(
    'CHK_llm_raw_trace_events_kind',
    '"kind" IN (\'run_context\', \'provider_request\', \'provider_response\', '
    + '\'provider_error\', \'tool_request\', \'tool_response\', \'tool_error\')',
)
@Check(
    'CHK_llm_raw_trace_events_runtime',
    '"runtime" IS NULL OR "runtime" IN (\'api\', \'cli\')',
)
@Check(
    'CHK_llm_raw_trace_events_owner',
    '"runId" IS NOT NULL OR "workflowRunId" IS NOT NULL',
)
@Check(
    'CHK_llm_raw_trace_events_exchange',
    '"kind" = \'run_context\' OR "exchangeId" IS NOT NULL',
)
@Check(
    'CHK_llm_raw_trace_events_payload',
    'length("payloadJson") > 0',
)
export class LlmRawTraceEventEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column({nullable: true, type: 'integer'})
    runId!: number | null;

    @Column({nullable: true, type: 'varchar'})
    workflowRunId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    exchangeId!: string | null;

    @Column({type: 'varchar'})
    kind!: LlmRawTraceEventKind;

    @Column({nullable: true, type: 'varchar'})
    sessionId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    provider!: string | null;

    @Column({nullable: true, type: 'varchar'})
    model!: string | null;

    @Column({nullable: true, type: 'varchar'})
    runtime!: LlmRawTraceRuntime | null;

    @Column({type: 'text'})
    payloadJson!: string;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;
}
