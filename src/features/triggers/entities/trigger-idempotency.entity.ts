import {Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn} from 'typeorm';

export type TriggerIdempotencyStatus = 'pending' | 'completed' | 'failed';

@Entity({name: 'trigger_idempotency_keys'})
@Index('IDX_trigger_idempotency_status', ['status'])
export class TriggerIdempotencyEntity {
    @PrimaryColumn({type: 'varchar'})
    idempotencyKey!: string;

    @Column({type: 'varchar'})
    triggerId!: string;

    @Column({type: 'varchar'})
    provider!: string;

    @Column({type: 'varchar'})
    type!: string;

    @Column({type: 'varchar'})
    eventId!: string;

    @Column({type: 'varchar'})
    correlationId!: string;

    @Column({type: 'varchar'})
    status!: TriggerIdempotencyStatus;

    @Column({nullable: true, type: 'varchar'})
    workflowRunId!: string | null;

    @Column({nullable: true, type: 'text'})
    error!: string | null;

    @Column({nullable: true, type: 'datetime'})
    finishedAt!: Date | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
