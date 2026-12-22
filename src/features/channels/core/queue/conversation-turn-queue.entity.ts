import {
    Check,
    Column,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryGeneratedColumn,
    UpdateDateColumn,
} from 'typeorm';
import type {
    ConversationTurnKind,
    ConversationTurnStage,
    ConversationTurnStatus,
} from './conversation-turn-queue.contracts';

/**
 * Durable FIFO of assistant conversation turns.
 *
 * `sequence` is the ordering key rather than `createdAt`: a burst of Slack events lands inside the
 * same millisecond, and FIFO across a thread has to be total, not approximate.
 */
@Entity({name: 'conversation_turn_queue'})
@Index('IDX_conversation_turn_queue_conversation', ['conversationKey', 'status', 'sequence'])
@Index('IDX_conversation_turn_queue_status', ['status', 'sequence'])
@Index('IDX_conversation_turn_queue_lease', ['status', 'leaseExpiresAt'])
@Index('IDX_conversation_turn_queue_batch', ['batchId'])
@Index('IDX_conversation_turn_queue_expires', ['expiresAt'])
@Check(
    'CHK_conversation_turn_queue_kind',
    '"kind" IN (\'user_messages\', \'workflow_completion\')',
)
@Check(
    'CHK_conversation_turn_queue_status',
    '"status" IN (\'pending\', \'processing\', \'completed\', \'failed\')',
)
@Check('CHK_conversation_turn_queue_channel', '"channel" IN (\'slack\', \'telegram\')')
@Check(
    'CHK_conversation_turn_queue_stage',
    '"stage" IN (\'queued\', \'executing\', \'executed\', \'delivering\')',
)
@Check('CHK_conversation_turn_queue_attempts', '"attempts" >= 0')
@Check('CHK_conversation_turn_queue_lease_epoch', '"leaseEpoch" >= 0')
@Check('CHK_conversation_turn_queue_payload', 'length("payloadJson") > 0')
@Check(
    'CHK_conversation_turn_queue_processing_lease',
    '(("status" = \'processing\' AND "leaseOwnerId" IS NOT NULL '
    + 'AND "leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL '
    + 'AND "batchId" IS NOT NULL) '
    + 'OR ("status" <> \'processing\' AND "leaseOwnerId" IS NULL '
    + 'AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL))',
)
@Check(
    'CHK_conversation_turn_queue_terminal',
    '(("status" IN (\'completed\', \'failed\') AND "finishedAt" IS NOT NULL) '
    + 'OR ("status" IN (\'pending\', \'processing\') AND "finishedAt" IS NULL))',
)
@Check(
    'CHK_conversation_turn_queue_result',
    '"resultJson" IS NULL OR "status" = \'completed\'',
)
@Check(
    'CHK_conversation_turn_queue_execution',
    '("executedAt" IS NULL AND "executionJson" IS NULL) '
    + 'OR ("executedAt" IS NOT NULL AND "executionJson" IS NOT NULL)',
)
export class ConversationTurnQueueEntity {
    @PrimaryGeneratedColumn({type: 'integer'})
    sequence!: number;

    @Column({type: 'varchar', unique: true})
    id!: string;

    @Column({type: 'varchar', unique: true})
    idempotencyKey!: string;

    @Column({type: 'varchar'})
    conversationKey!: string;

    @Column({type: 'varchar'})
    kind!: ConversationTurnKind;

    @Column({type: 'varchar'})
    channel!: string;

    @Column({type: 'varchar'})
    channelId!: string;

    @Column({nullable: true, type: 'varchar'})
    threadId!: string | null;

    @Column({type: 'varchar'})
    externalUserId!: string;

    @Column({type: 'varchar'})
    userId!: string;

    @Column({nullable: true, type: 'varchar'})
    tenantId!: string | null;

    @Column({type: 'boolean'})
    isDirectMessage!: boolean;

    @Column({type: 'text'})
    payloadJson!: string;

    @Column({type: 'varchar'})
    status!: ConversationTurnStatus;

    /**
     * How far this turn got. Read on recovery to decide what may be replayed: an interrupted
     * `executing` may not run the agent again, an interrupted `delivering` may not post again.
     */
    @Column({default: 'queued', type: 'varchar'})
    stage!: ConversationTurnStage;

    @Column({default: 0, type: 'integer'})
    attempts!: number;

    @Column({default: 0, type: 'integer'})
    leaseEpoch!: number;

    @Column({nullable: true, type: 'varchar'})
    batchId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    leaseOwnerId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    leaseToken!: string | null;

    @Column({nullable: true, type: 'datetime'})
    leaseExpiresAt!: Date | null;

    @Column({nullable: true, type: 'integer'})
    agentRunId!: number | null;

    @Column({nullable: true, type: 'text'})
    executionJson!: string | null;

    @Column({nullable: true, type: 'datetime'})
    executedAt!: Date | null;

    @Column({nullable: true, type: 'text'})
    resultJson!: string | null;

    @Column({nullable: true, type: 'varchar'})
    errorCode!: string | null;

    @Column({nullable: true, type: 'text'})
    errorMessage!: string | null;

    @Column({nullable: true, type: 'datetime'})
    startedAt!: Date | null;

    @Column({nullable: true, type: 'datetime'})
    finishedAt!: Date | null;

    @Column({type: 'datetime'})
    expiresAt!: Date;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}
