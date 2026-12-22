import {Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn} from 'typeorm';

@Entity({name: 'workflow_communication_messages'})
@Index('IDX_workflow_communication_messages_room_order', [
    'workflowRunId',
    'room',
    'id',
])
export class WorkflowCommunicationMessageEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column({type: 'varchar'})
    workflowRunId!: string;

    @Column({type: 'varchar'})
    workflowName!: string;

    @Column({type: 'varchar'})
    room!: string;

    @Column({type: 'varchar'})
    senderAgent!: string;

    @Column({type: 'varchar'})
    senderStepId!: string;

    @Column({type: 'text'})
    body!: string;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;
}
