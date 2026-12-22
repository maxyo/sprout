import {
    Column,
    CreateDateColumn,
    Entity,
    Index,
    JoinColumn,
    ManyToOne,
    PrimaryColumn,
} from 'typeorm';
import {
    AgentConversationBindingEntity,
} from '../../agents/llm/sessions/agent-conversation-binding.entity';

@Entity({name: 'dynamic_workflow_definitions'})
@Index(
    'UQ_dynamic_workflow_binding_definition',
    ['conversationBindingId', 'sourceDigest'],
    {unique: true},
)
@Index(
    'IDX_dynamic_workflow_owner_binding_created',
    ['ownerUserId', 'ownerTeamId', 'conversationBindingId', 'createdAt'],
)
export class DynamicWorkflowDefinitionEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar', update: false})
    conversationBindingId!: string;

    @ManyToOne(() => AgentConversationBindingEntity, {
        nullable: false,
        onDelete: 'CASCADE',
    })
    @JoinColumn({
        name: 'conversationBindingId',
        referencedColumnName: 'id',
        foreignKeyConstraintName: 'FK_dynamic_workflow_conversation_binding',
    })
    conversationBinding!: AgentConversationBindingEntity;

    @Column({type: 'varchar', update: false})
    ownerUserId!: string;

    @Column({type: 'varchar', nullable: true, update: false})
    ownerTeamId!: string | null;

    @Column({type: 'varchar', update: false})
    workflowName!: string;

    @Column({type: 'text', nullable: true, update: false})
    description!: string | null;

    @Column({type: 'varchar', update: false})
    sourceDigest!: string;

    @Column({type: 'text', update: false})
    sourceJson!: string;

    @Column({type: 'integer', update: false})
    conversationBindingRevision!: number;

    @CreateDateColumn({type: 'datetime', update: false})
    createdAt!: Date;
}
