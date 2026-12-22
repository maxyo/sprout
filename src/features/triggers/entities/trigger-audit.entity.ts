import {Column, Entity, Index, PrimaryColumn} from 'typeorm';
import type {TriggerAuditStatus} from '../runtime/trigger-audit.service';

@Entity({name: 'trigger_audit_records'})
@Index('IDX_trigger_audit_trigger_created_at', ['triggerId', 'createdAt'])
@Index('IDX_trigger_audit_provider_type_status_created_at', ['provider', 'type', 'status', 'createdAt'])
@Index('IDX_trigger_audit_correlation_id', ['correlationId'])
@Index('IDX_trigger_audit_idempotency_key', ['idempotencyKey'])
@Index('IDX_trigger_audit_created_at', ['createdAt'])
export class TriggerAuditEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    triggerId!: string;

    @Column({type: 'varchar'})
    provider!: string;

    @Column({type: 'varchar'})
    type!: string;

    @Column({type: 'varchar'})
    status!: TriggerAuditStatus;

    @Column({type: 'varchar'})
    eventId!: string;

    @Column({type: 'varchar'})
    idempotencyKey!: string;

    @Column({type: 'varchar'})
    correlationId!: string;

    @Column({type: 'varchar', nullable: true})
    workflowName!: string | null;

    @Column({type: 'varchar', nullable: true})
    workflowRunId!: string | null;

    @Column({type: 'integer'})
    attempts!: number;

    @Column({type: 'text', nullable: true})
    reason!: string | null;

    @Column({type: 'text', nullable: true})
    mappedInputsJson!: string | null;

    @Column({type: 'text', nullable: true})
    filtersJson!: string | null;

    @Column({type: 'text', nullable: true})
    integrationRefsJson!: string | null;

    @Column({type: 'text', nullable: true})
    metadataJson!: string | null;

    @Column({type: 'datetime'})
    createdAt!: Date;
}
