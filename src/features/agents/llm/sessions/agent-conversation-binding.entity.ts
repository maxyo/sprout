import {
    Check,
    Column,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryColumn,
    UpdateDateColumn,
} from 'typeorm';

@Entity({name: 'agent_conversation_bindings'})
@Index(
    'UQ_agent_conversation_bindings_scope',
    ['callerAgent', 'principalUserId', 'teamKey', 'targetAgent'],
    {unique: true},
)
@Index('IDX_agent_conversation_bindings_head', ['headContinuationId'])
@Index('IDX_agent_conversation_bindings_expires', ['expiresAt'])
@Check('CHK_agent_conversation_bindings_revision', '"revision" >= 0')
@Check(
    'CHK_agent_conversation_bindings_lease',
    '(("leaseToken" IS NULL AND "leaseExpiresAt" IS NULL) '
    + 'OR ("leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL))',
)
export class AgentConversationBindingEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    callerAgent!: string;

    @Column({type: 'varchar'})
    principalUserId!: string;

    @Column({type: 'varchar'})
    teamKey!: string;

    @Column({type: 'varchar'})
    targetAgent!: string;

    @Column({nullable: true, type: 'varchar'})
    headContinuationId!: string | null;

    @Column({default: 0, type: 'integer'})
    revision!: number;

    @Column({nullable: true, type: 'varchar'})
    leaseToken!: string | null;

    @Column({nullable: true, type: 'datetime'})
    leaseExpiresAt!: Date | null;

    @Column({type: 'datetime'})
    expiresAt!: Date;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
