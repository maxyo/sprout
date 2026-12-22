import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {
    Brackets,
    DataSource,
    In,
    type EntityManager,
    type Repository,
} from 'typeorm';
import type {ChannelKind} from '../contracts/chat.types';
import {
    boundConversationTurnError,
    ConversationTurnDestinationSchema,
    ConversationTurnPublicHistorySchema,
    CONVERSATION_TURN_MAX_BATCH_SIZE,
    CONVERSATION_TURN_TERMINAL_RETENTION_MS,
    type ClaimedConversationTurnBatch,
    type ConversationTurnBatchLease,
    type ConversationTurnEnqueueInput,
    type ConversationTurnEntry,
    type ConversationTurnKind,
    type ConversationTurnPublicHistory,
    type ConversationTurnStage,
    type ConversationTurnStatus,
} from './conversation-turn-queue.contracts';
import {ConversationTurnQueueEntity} from './conversation-turn-queue.entity';

export class ConversationTurnFenceError extends Error {
    readonly code = 'conversation_turn_fence_lost' as const;

    constructor(batchId: string) {
        super(`Conversation turn batch "${batchId}" lost its execution lease.`);
        this.name = 'ConversationTurnFenceError';
    }
}

export type ConversationTurnClaimInput = Readonly<{
    leaseOwnerId: string;
    now: Date;
    leaseMs: number;
    limit: number;
    channels: readonly ChannelKind[];
}>;

export type ConversationTurnFailure = Readonly<{
    code: string;
    message: string;
}>;

@Injectable()
export class ConversationTurnQueueRepository {
    constructor(
        @InjectRepository(ConversationTurnQueueEntity)
        private readonly entries: Repository<ConversationTurnQueueEntity>,
        private readonly dataSource: DataSource,
    ) {}

    /**
     * Idempotent by channel event identity: a redelivered Slack/Telegram event or a repeated
     * workflow completion returns the row that already exists instead of queueing a second turn.
     */
    async enqueue(
        input: ConversationTurnEnqueueInput,
    ): Promise<Readonly<{entry: ConversationTurnEntry; created: boolean}>> {
        const destination = ConversationTurnDestinationSchema.parse(input.destination);
        try {
            const row = await this.entries.save(this.entries.create({
                id: input.id,
                idempotencyKey: input.idempotencyKey,
                conversationKey: input.conversationKey,
                kind: input.kind,
                channel: destination.channel,
                channelId: destination.channelId,
                threadId: destination.threadId,
                externalUserId: destination.externalUserId,
                userId: destination.userId,
                tenantId: destination.tenantId,
                isDirectMessage: destination.isDirectMessage,
                payloadJson: input.payloadJson,
                status: 'pending',
                stage: 'queued',
                attempts: 0,
                leaseEpoch: 0,
                batchId: null,
                leaseOwnerId: null,
                leaseToken: null,
                leaseExpiresAt: null,
                agentRunId: null,
                executionJson: null,
                executedAt: null,
                resultJson: null,
                errorCode: null,
                errorMessage: null,
                startedAt: null,
                finishedAt: null,
                expiresAt: input.expiresAt,
            }));
            return {entry: toEntry(row), created: true};
        } catch (error) {
            if (!isConversationTurnUniqueConflict(error)) throw error;
            const existing = await this.findByIdempotencyKey(input.idempotencyKey);
            if (existing === null) throw error;
            return {entry: existing, created: false};
        }
    }

    async findByIdempotencyKey(idempotencyKey: string): Promise<ConversationTurnEntry | null> {
        const row = await this.entries.findOne({where: {idempotencyKey}});
        return row === null ? null : toEntry(row);
    }

    async findById(id: string): Promise<ConversationTurnEntry | null> {
        const row = await this.entries.findOne({where: {id}});
        return row === null ? null : toEntry(row);
    }

    async recentPublicHistory(beforeId: string, conversationKey: string): Promise<readonly ConversationTurnPublicHistory[]> {
        const rows: unknown[] = await this.entries.createQueryBuilder('entry')
            .innerJoin(ConversationTurnQueueEntity, 'boundary',
                'boundary.id = :beforeId AND boundary.conversationKey = :conversationKey',
                {beforeId, conversationKey})
            .select('entry.externalUserId', 'externalUserId')
            .addSelect("json_extract(entry.payloadJson, '$.message.messageId')", 'messageId')
            .addSelect("substr(json_extract(entry.payloadJson, '$.message.text'), 1, 4096)", 'text')
            .addSelect("CASE WHEN json_valid(entry.resultJson) AND json_extract(entry.resultJson, '$.delivery') IN ('assistant', 'assistant_fallback') THEN json_extract(entry.resultJson, '$.postedMessageId') END", 'postedMessageId')
            .addSelect("CASE WHEN json_valid(entry.resultJson) AND json_extract(entry.resultJson, '$.delivery') IN ('assistant', 'assistant_fallback') AND json_extract(entry.resultJson, '$.postedMessageId') IS NOT NULL THEN substr(json_extract(entry.resultJson, '$.outputText'), 1, 4096) END", 'outputText')
            .where('entry.conversationKey = :conversationKey', {conversationKey})
            .andWhere('entry.channel = boundary.channel AND entry.channelId = boundary.channelId')
            .andWhere('entry.threadId = boundary.threadId AND entry.tenantId IS boundary.tenantId')
            .andWhere("entry.channel = 'slack' AND entry.isDirectMessage = 0 AND boundary.isDirectMessage = 0")
            .andWhere('entry.sequence < boundary.sequence')
            .andWhere("entry.status = 'completed' AND entry.kind = 'user_messages'")
            .andWhere('json_valid(entry.payloadJson)')
            .orderBy('entry.sequence', 'DESC')
            .limit(12)
            .getRawMany<unknown>();
        return rows.flatMap((row) => {
            const parsed = ConversationTurnPublicHistorySchema.safeParse(row);
            return parsed.success ? [parsed.data] : [];
        }).reverse();
    }

    /**
     * Claims at most one turn per conversation key: a key whose earliest unfinished entry is
     * already leased is skipped entirely, so two workers never run overlapping turns in a thread.
     */
    async claimNext(
        input: ConversationTurnClaimInput,
    ): Promise<readonly ClaimedConversationTurnBatch[]> {
        const limit = Math.max(0, Math.min(Math.trunc(input.limit), 64));
        if (limit === 0 || input.channels.length === 0) return [];
        const heads = await this.selectClaimCandidates(input, limit * 4);
        const claimed: ClaimedConversationTurnBatch[] = [];
        for (const conversationKey of heads) {
            if (claimed.length >= limit) break;
            const batch = await this.claimConversation(conversationKey, input);
            if (batch !== null) claimed.push(batch);
        }
        return claimed;
    }

    /**
     * Claims the next turn of one conversation. The enqueue event names the conversation, so the
     * common path never scans the queue.
     */
    async claimConversationKey(
        conversationKey: string,
        input: ConversationTurnClaimInput,
    ): Promise<ClaimedConversationTurnBatch | null> {
        if (input.channels.length === 0) return null;
        return this.claimConversation(conversationKey, input);
    }

    async renewLease(
        lease: ConversationTurnBatchLease,
        now: Date,
        leaseMs: number,
    ): Promise<ConversationTurnBatchLease> {
        if (lease.entryIds.length === 0) return lease;
        const leaseExpiresAt = new Date(now.getTime() + leaseMs);
        const result = await this.entries.createQueryBuilder()
            .update(ConversationTurnQueueEntity)
            .set({leaseExpiresAt})
            .where(fenceWhere(), fenceParams(lease))
            .execute();
        if (result.affected !== lease.entryIds.length) {
            throw new ConversationTurnFenceError(lease.batchId);
        }
        return {...lease, leaseExpiresAt};
    }

    async completeBatch(
        lease: ConversationTurnBatchLease,
        outcome: Readonly<{agentRunId: number | null; resultJson: string | null}>,
        now: Date,
    ): Promise<void> {
        if (lease.entryIds.length === 0) return;
        const result = await this.entries.createQueryBuilder()
            .update(ConversationTurnQueueEntity)
            .set({
                status: 'completed',
                agentRunId: outcome.agentRunId,
                resultJson: outcome.resultJson,
                leaseOwnerId: null,
                leaseToken: null,
                leaseExpiresAt: null,
                errorCode: null,
                errorMessage: null,
                finishedAt: now,
            })
            .where(fenceWhere(), fenceParams(lease))
            .execute();
        if (result.affected !== lease.entryIds.length) {
            throw new ConversationTurnFenceError(lease.batchId);
        }
    }

    /** Terminal by construction: a recorded turn failure is never replayed as a new attempt. */
    async failBatch(
        lease: ConversationTurnBatchLease,
        failure: ConversationTurnFailure,
        now: Date,
    ): Promise<void> {
        if (lease.entryIds.length === 0) return;
        const result = await this.entries.createQueryBuilder()
            .update(ConversationTurnQueueEntity)
            .set({
                status: 'failed',
                leaseOwnerId: null,
                leaseToken: null,
                leaseExpiresAt: null,
                errorCode: failure.code,
                errorMessage: boundConversationTurnError(failure.message),
                finishedAt: now,
            })
            .where(fenceWhere(), fenceParams(lease))
            .execute();
        if (result.affected !== lease.entryIds.length) {
            throw new ConversationTurnFenceError(lease.batchId);
        }
    }

    /**
     * Settles one entry of a live batch and narrows the lease to the rest. Used when a single
     * payload cannot be read: the unreadable record closes without taking the batch down with it.
     */
    async failEntry(
        lease: ConversationTurnBatchLease,
        entryId: string,
        failure: ConversationTurnFailure,
        now: Date,
    ): Promise<ConversationTurnBatchLease> {
        if (!lease.entryIds.includes(entryId)) return lease;
        const result = await this.entries.createQueryBuilder()
            .update(ConversationTurnQueueEntity)
            .set({
                status: 'failed',
                leaseOwnerId: null,
                leaseToken: null,
                leaseExpiresAt: null,
                errorCode: failure.code,
                errorMessage: boundConversationTurnError(failure.message),
                finishedAt: now,
            })
            .where('id = :entryId', {entryId})
            .andWhere('batchId = :batchId', {batchId: lease.batchId})
            .andWhere('leaseToken = :leaseToken', {leaseToken: lease.leaseToken})
            .andWhere('status = :status', {status: 'processing'})
            .execute();
        if (result.affected !== 1) throw new ConversationTurnFenceError(lease.batchId);
        return {...lease, entryIds: lease.entryIds.filter((id) => id !== entryId)};
    }

    /**
     * Commits the step a claimed turn is about to take. Written before the step so a crash leaves
     * evidence that it may have happened.
     */
    async advanceStage(
        lease: ConversationTurnBatchLease,
        stage: ConversationTurnStage,
        extra: Readonly<{executionJson: string; executedAt: Date}> | null = null,
    ): Promise<void> {
        if (lease.entryIds.length === 0) return;
        const result = await this.entries.createQueryBuilder()
            .update(ConversationTurnQueueEntity)
            .set({stage, ...(extra === null ? {} : extra)})
            .where(fenceWhere(), fenceParams(lease))
            .execute();
        if (result.affected !== lease.entryIds.length) {
            throw new ConversationTurnFenceError(lease.batchId);
        }
    }

    /**
     * Persists what the agent produced while the batch stays leased.
     *
     * This is the durable boundary between running the agent and publishing its reply: after it
     * commits, a recovered claim delivers the stored execution instead of running the agent again.
     */
    async recordExecution(
        lease: ConversationTurnBatchLease,
        executionJson: string,
        now: Date,
    ): Promise<void> {
        if (lease.entryIds.length === 0) return;
        await this.advanceStage(lease, 'executed', {executionJson, executedAt: now});
    }

    /**
     * Returns a claimed batch to the queue untouched. Used when the turn never started — no runner
     * is registered for the channel yet — so the entries stay eligible instead of being answered
     * with a failure the user did not cause.
     */
    async releaseBatch(lease: ConversationTurnBatchLease): Promise<void> {
        if (lease.entryIds.length === 0) return;
        await this.entries.createQueryBuilder()
            .update(ConversationTurnQueueEntity)
            .set({
                status: 'pending',
                batchId: null,
                leaseOwnerId: null,
                leaseToken: null,
                leaseExpiresAt: null,
                startedAt: null,
                stage: 'queued',
                // The claim never ran, so it must not consume the recovery budget.
                attempts: () => 'MAX("attempts" - 1, 0)',
            })
            .where(fenceWhere(), fenceParams(lease))
            .execute();
    }

    async cleanup(now: Date, limit: number): Promise<number> {
        const boundedLimit = Math.max(0, Math.min(Math.trunc(limit), 5_000));
        if (boundedLimit === 0) return 0;
        const terminalBefore = new Date(now.getTime() - CONVERSATION_TURN_TERMINAL_RETENTION_MS);
        return this.dataSource.transaction(async (manager) => {
            const repository = this.repository(manager);
            const rows = await repository.createQueryBuilder('entry')
                .select('entry.id', 'id')
                .where(new Brackets((where) => {
                    where.where(new Brackets((terminal) => {
                        terminal.where('entry.status IN (:...terminalStatuses)', {
                            terminalStatuses: ['completed', 'failed'],
                        }).andWhere('entry.finishedAt <= :terminalBefore', {terminalBefore});
                    })).orWhere(new Brackets((expired) => {
                        expired.where('entry.expiresAt <= :now', {now})
                            .andWhere(new Brackets((unleased) => {
                                unleased.where('entry.status != :processing', {processing: 'processing'})
                                    .orWhere('entry.leaseExpiresAt IS NULL')
                                    .orWhere('entry.leaseExpiresAt <= :now', {now});
                            }));
                    }));
                }))
                .orderBy('entry.sequence', 'ASC')
                .limit(boundedLimit)
                .getRawMany<{id: string}>();
            const ids = rows.map(({id}) => id);
            if (ids.length === 0) return 0;
            const result = await repository.createQueryBuilder()
                .delete()
                .from(ConversationTurnQueueEntity)
                .where({id: In(ids)})
                .execute();
            return result.affected ?? 0;
        });
    }

    async countByStatus(
        now: Date,
    ): Promise<Readonly<{pending: number; processing: number; oldestPendingAgeMs: number}>> {
        const rows = await this.entries.createQueryBuilder('entry')
            .select('entry.status', 'status')
            .addSelect('COUNT(1)', 'total')
            .addSelect('MIN(entry.createdAt)', 'oldest')
            .where('entry.status IN (:...statuses)', {statuses: ['pending', 'processing']})
            .groupBy('entry.status')
            .getRawMany<{status: string; total: number; oldest: string | null}>();
        let pending = 0;
        let processing = 0;
        let oldestPendingAgeMs = 0;
        for (const row of rows) {
            const total = row.total;
            if (row.status === 'pending') {
                pending = total;
                const oldest = row.oldest === null ? null : new Date(row.oldest);
                if (oldest !== null && !Number.isNaN(oldest.getTime())) {
                    oldestPendingAgeMs = Math.max(0, now.getTime() - oldest.getTime());
                }
            } else if (row.status === 'processing') {
                processing = total;
            }
        }
        return {pending, processing, oldestPendingAgeMs};
    }

    private async selectClaimCandidates(
        input: ConversationTurnClaimInput,
        limit: number,
    ): Promise<readonly string[]> {
        const rows = await this.entries.createQueryBuilder('entry')
            .select('entry.conversationKey', 'conversationKey')
            .addSelect('MIN(entry.sequence)', 'headSequence')
            .where('entry.status IN (:...statuses)', {statuses: ['pending', 'processing']})
            .andWhere('entry.expiresAt > :now', {now: input.now})
            .andWhere('entry.channel IN (:...channels)', {channels: [...input.channels]})
            .groupBy('entry.conversationKey')
            .orderBy('headSequence', 'ASC')
            .limit(limit)
            .getRawMany<{conversationKey: string}>();
        return rows.map((row) => row.conversationKey);
    }

    private async claimConversation(
        conversationKey: string,
        input: ConversationTurnClaimInput,
    ): Promise<ClaimedConversationTurnBatch | null> {
        return this.dataSource.transaction(async (manager) => {
            const repository = this.repository(manager);
            const unfinished = await repository.createQueryBuilder('entry')
                .where('entry.conversationKey = :conversationKey', {conversationKey})
                .andWhere('entry.status IN (:...statuses)', {statuses: ['pending', 'processing']})
                .andWhere('entry.expiresAt > :now', {now: input.now})
                .orderBy('entry.sequence', 'ASC')
                .take(CONVERSATION_TURN_MAX_BATCH_SIZE * 2)
                .getMany();
            const head = unfinished.at(0);
            if (head === undefined) return null;
            if (!input.channels.includes(head.channel as ChannelKind)) return null;
            if (head.status === 'processing' && isLiveLease(head, input.now)) return null;

            const members = selectBatchMembers(unfinished, input.now);
            const batchId = randomUUID();
            const leaseToken = randomUUID();
            const leaseExpiresAt = new Date(input.now.getTime() + input.leaseMs);
            const claimedRows: ConversationTurnQueueEntity[] = [];
            for (const member of members) {
                const result = await repository.createQueryBuilder()
                    .update(ConversationTurnQueueEntity)
                    .set({
                        status: 'processing',
                        attempts: member.attempts + 1,
                        leaseEpoch: member.leaseEpoch + 1,
                        batchId,
                        leaseOwnerId: input.leaseOwnerId,
                        leaseToken,
                        leaseExpiresAt,
                        startedAt: member.startedAt ?? input.now,
                        finishedAt: null,
                    })
                    .where('id = :id', {id: member.id})
                    .andWhere('leaseEpoch = :leaseEpoch', {leaseEpoch: member.leaseEpoch})
                    .andWhere('status = :status', {status: member.status})
                    .execute();
                if (result.affected !== 1) return null;
                claimedRows.push(await repository.findOneByOrFail({id: member.id}));
            }
            if (claimedRows.length === 0) return null;

            const claimedHead = claimedRows[0];
            return {
                lease: {
                    batchId,
                    conversationKey,
                    entryIds: claimedRows.map((row) => row.id),
                    leaseOwnerId: input.leaseOwnerId,
                    leaseToken,
                    leaseExpiresAt,
                    attempt: claimedHead.attempts,
                },
                kind: claimedHead.kind,
                channel: claimedHead.channel as ChannelKind,
                destination: destinationOf(claimedHead),
                entries: claimedRows.map(toEntry),
                recovered: head.status === 'processing',
                executionJson: head.executionJson,
                stage: assertStage(head),
            };
        });
    }

    private repository(manager?: EntityManager): Repository<ConversationTurnQueueEntity> {
        return manager?.getRepository(ConversationTurnQueueEntity) ?? this.entries;
    }
}

/**
 * Folds adjacent user messages of the same canonical author into one turn and stops at the first
 * entry that must stay separate: another author, or an internal event such as a workflow
 * completion. Recovered members of a dead batch stay in front because they are already earlier.
 */
function selectBatchMembers(
    unfinished: readonly ConversationTurnQueueEntity[],
    now: Date,
): readonly ConversationTurnQueueEntity[] {
    const head = unfinished[0];
    // A recovered batch whose agent already ran must be re-delivered exactly as it was executed;
    // messages that arrived after the crash belong to the next turn, not to this reply.
    if (head.executionJson !== null) {
        return unfinished.filter((row) => row.batchId === head.batchId);
    }
    if (head.kind !== 'user_messages') return [head];
    const members: ConversationTurnQueueEntity[] = [head];
    for (const candidate of unfinished.slice(1)) {
        if (members.length >= CONVERSATION_TURN_MAX_BATCH_SIZE) break;
        if (candidate.kind !== 'user_messages') break;
        if (candidate.userId !== head.userId) break;
        if (candidate.status === 'processing' && isLiveLease(candidate, now)) break;
        members.push(candidate);
    }
    return members;
}

function isLiveLease(row: ConversationTurnQueueEntity, now: Date): boolean {
    return row.leaseExpiresAt !== null && new Date(row.leaseExpiresAt).getTime() > now.getTime();
}

function fenceWhere(): string {
    return 'batchId = :batchId AND leaseOwnerId = :leaseOwnerId '
        + 'AND leaseToken = :leaseToken AND status = :status AND id IN (:...entryIds)';
}

function fenceParams(lease: ConversationTurnBatchLease): Readonly<Record<string, unknown>> {
    return {
        batchId: lease.batchId,
        leaseOwnerId: lease.leaseOwnerId,
        leaseToken: lease.leaseToken,
        status: 'processing',
        entryIds: [...lease.entryIds],
    };
}

function destinationOf(row: ConversationTurnQueueEntity) {
    return ConversationTurnDestinationSchema.parse({
        channel: row.channel,
        channelId: row.channelId,
        threadId: row.threadId,
        externalUserId: row.externalUserId,
        userId: row.userId,
        tenantId: row.tenantId,
        isDirectMessage: row.isDirectMessage,
    });
}

function toEntry(row: ConversationTurnQueueEntity): ConversationTurnEntry {
    return Object.freeze({
        sequence: row.sequence,
        id: row.id,
        idempotencyKey: row.idempotencyKey,
        conversationKey: row.conversationKey,
        kind: assertKind(row),
        destination: destinationOf(row),
        payloadJson: row.payloadJson,
        status: assertStatus(row),
        stage: assertStage(row),
        attempts: row.attempts,
        batchId: row.batchId,
        agentRunId: row.agentRunId,
        executionJson: row.executionJson,
        executedAt: copyDate(row.executedAt),
        resultJson: row.resultJson,
        errorCode: row.errorCode,
        errorMessage: row.errorMessage,
        startedAt: copyDate(row.startedAt),
        finishedAt: copyDate(row.finishedAt),
        expiresAt: new Date(row.expiresAt),
        createdAt: new Date(row.createdAt),
    });
}

function assertKind(row: ConversationTurnQueueEntity): ConversationTurnKind {
    const kind: string = row.kind;
    if (kind === 'user_messages' || kind === 'workflow_completion') return kind;
    throw new Error(`Conversation turn "${row.id}" has invalid kind "${kind}".`);
}

function assertStage(row: ConversationTurnQueueEntity): ConversationTurnStage {
    const stage: string = row.stage;
    if (stage === 'queued' || stage === 'executing'
        || stage === 'executed' || stage === 'delivering') {
        return stage;
    }
    throw new Error(`Conversation turn "${row.id}" has invalid stage "${stage}".`);
}

function assertStatus(row: ConversationTurnQueueEntity): ConversationTurnStatus {
    const status: string = row.status;
    if (status === 'pending' || status === 'processing'
        || status === 'completed' || status === 'failed') {
        return status;
    }
    throw new Error(`Conversation turn "${row.id}" has invalid status "${status}".`);
}

function copyDate(value: Date | null): Date | null {
    return value === null ? null : new Date(value);
}

export function isConversationTurnUniqueConflict(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes('UNIQUE constraint failed: conversation_turn_queue.idempotencyKey')
        || message.includes('UQ_conversation_turn_queue_idempotency_key');
}
