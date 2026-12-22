import {
    Check,
    Column,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryColumn,
    UpdateDateColumn,
} from 'typeorm';

@Entity({name: 'agent_run_completion_outbox'})
@Index('IDX_agent_run_completion_outbox_pending', ['availableAt', 'createdAt'])
@Check('CHK_agent_run_completion_outbox_attempts', '"attempts" >= 0')
@Check('CHK_agent_run_completion_outbox_payload', 'length("payloadJson") > 0')
export class AgentRunCompletionOutboxEntity {
    @PrimaryColumn({type: 'integer'})
    runId!: number;

    @Column({type: 'text'})
    payloadJson!: string;

    @Column({default: 0, type: 'integer'})
    attempts!: number;

    @Column({type: 'datetime'})
    availableAt!: Date;

    @Column({nullable: true, type: 'text'})
    lastError!: string | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
