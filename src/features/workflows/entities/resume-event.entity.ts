import {Column, CreateDateColumn, Entity, Index, PrimaryColumn} from 'typeorm';

export type ResumeEventAction = 'approve' | 'reject' | 'answer' | 'resolve' | 'cancel' | 'expire';

export type ResumeEventType =
    | 'wait_request.created'
    | 'wait_request.migrated'
    | 'wait_request.resumed'
    | 'wait_request.rejected'
    | 'wait_request.expired'
    | 'wait_request.cancelled'
    | 'wait_request.grant_consumed'
    | 'wait_request.grant_bound';

@Entity({name: 'resume_events'})
@Index('IDX_resume_events_wait_request_sequence', ['waitRequestId', 'sequence'], {unique: true})
@Index('IDX_resume_events_idempotency_key', ['idempotencyKey'])
@Index('IDX_resume_events_created_at', ['createdAt'])
export class ResumeEventEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    waitRequestId!: string;

    @Column({type: 'integer'})
    sequence!: number;

    @Column({type: 'varchar'})
    type!: ResumeEventType;

    @Column({nullable: true, type: 'varchar'})
    actorUserId!: string | null;

    @Column({nullable: true, type: 'text'})
    actorJson!: string | null;

    @Column({nullable: true, type: 'varchar'})
    action!: ResumeEventAction | null;

    @Column({nullable: true, type: 'varchar'})
    idempotencyKey!: string | null;

    @Column({nullable: true, type: 'text'})
    payloadJson!: string | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;
}
