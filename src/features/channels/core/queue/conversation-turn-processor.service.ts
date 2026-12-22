import {hostname} from 'node:os';
import {randomUUID} from 'node:crypto';
import {
    Injectable,
    Logger,
    type OnApplicationBootstrap,
    type OnApplicationShutdown,
} from '@nestjs/common';
import {EventEmitter2, OnEvent} from '@nestjs/event-emitter';
import {redactWorkflowSensitiveString} from '../../../workflows/runtime/workflow-redaction';
import {ChannelRegistryService} from '../channel-registry.service';
import type {ChannelKind} from '../contracts/chat.types';
import {
    boundConversationTurnError,
    toChatContext,
    CONVERSATION_TURN_CLAIM_BATCH_SIZE,
    CONVERSATION_TURN_CLEANUP_BATCH_SIZE,
    CONVERSATION_TURN_CLEANUP_INTERVAL_MS,
    CONVERSATION_TURN_LEASE_MS,
    CONVERSATION_TURN_MAX_ATTEMPTS,
    CONVERSATION_TURN_RECONCILE_INTERVAL_MS,
    CONVERSATION_TURN_RENEW_MS,
    type ClaimedConversationTurnBatch,
    type ConversationTurnBatchLease,
    type ConversationTurnEntry,
    type ConversationTurnExecution,
    type ConversationTurnResult,
    type ConversationTurnSuccessfulExecution,
} from './conversation-turn-queue.contracts';
import {ConversationTurnExecutionProbe} from './conversation-turn-execution-probe';
import {ConversationTurnQueueMetricsService} from './conversation-turn-queue.metrics';
import {
    ConversationTurnFenceError,
    ConversationTurnQueueRepository,
} from './conversation-turn-queue.repository';
import {
    ConversationTurnQueueService,
    hashConversationKey,
} from './conversation-turn-queue.service';
import type {
    ConversationTurnBatchMessage,
    ConversationTurnRequest,
    ConversationTurnRunner,
} from './conversation-turn-runner';
import {ConversationTurnRunnerRegistry} from './conversation-turn-runner';
import {
    CONVERSATION_TURN_ENQUEUED_EVENT,
    CONVERSATION_TURN_SETTLED_EVENT,
    type ConversationTurnEnqueuedEvent,
    type ConversationTurnSettledEvent,
} from './conversation-turn.events';
import {WorkflowCompletionTurnRunner} from './workflow-completion-turn.runner';

const CONVERSATION_TURN_AGENT_NAME = 'assistant';

type TurnOutcome = 'completed' | 'failed' | 'fenced' | 'abandoned' | 'released';

type InterruptedStage = Readonly<{
    stage: 'executing' | 'delivering';
    code: string;
    message: string;
}>;

/** Why a turn was aborted. Both causes are infrastructure, so neither settles the turn. */
type AbortCause = 'shutdown' | 'lease_lost';

/**
 * Drains the durable conversation turn queue.
 *
 * Event-driven: an enqueue wakes exactly the conversation it belongs to, and finishing a turn
 * re-checks that same conversation, so a message that arrived mid-turn is picked up immediately.
 * Different conversations run in parallel; a single conversation never does.
 *
 * A turn runs in two durable stages — execute, then deliver — so recovery after a crash replays
 * only the delivery. A turn that fails for its own reasons is settled terminally: the user gets one
 * error message and the queue moves on. A turn interrupted by shutdown or a lost lease is left
 * alone, because that is infrastructure rather than a recorded agent failure.
 */
@Injectable()
export class ConversationTurnProcessorService
implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(ConversationTurnProcessorService.name);
    private readonly workerId = `${hostname()}:${process.pid}:${randomUUID()}`;
    private readonly shutdown = new AbortController();
    private readonly drains = new Map<string, Promise<void>>();
    private readonly rewake = new Set<string>();
    private timer: NodeJS.Timeout | null = null;
    private activeReconcile: Promise<void> | null = null;
    private lastCleanupAt = 0;
    private stopped = false;

    constructor(
        private readonly entries: ConversationTurnQueueRepository,
        private readonly queue: ConversationTurnQueueService,
        private readonly runners: ConversationTurnRunnerRegistry,
        private readonly completions: WorkflowCompletionTurnRunner,
        private readonly channels: ChannelRegistryService,
        private readonly metrics: ConversationTurnQueueMetricsService,
        private readonly events: EventEmitter2,
        private readonly executionProbe: ConversationTurnExecutionProbe,
    ) {}

    onApplicationBootstrap(): void {
        this.stopped = false;
        this.startReconcile();
        this.timer = setInterval(() => {
            this.startReconcile();
        }, CONVERSATION_TURN_RECONCILE_INTERVAL_MS);
        this.timer.unref();
        this.logger.log('Conversation turn processor started.');
    }

    async onApplicationShutdown(): Promise<void> {
        this.stopped = true;
        this.shutdown.abort(new ConversationTurnShutdownError());
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
        await Promise.all([this.activeReconcile, ...this.drains.values()]);
    }

    @OnEvent(CONVERSATION_TURN_ENQUEUED_EVENT)
    onConversationTurnEnqueued(event: ConversationTurnEnqueuedEvent): void {
        this.wake(event.conversationKey);
    }

    /** Drains one conversation to exhaustion. Exposed for tests and for the reconcile pass. */
    async drainConversation(conversationKey: string): Promise<Readonly<{
        claimed: number;
        completed: number;
        failed: number;
    }>> {
        let claimed = 0;
        let completed = 0;
        let failed = 0;
        for (;;) {
            const channels = this.claimableChannels();
            if (channels.length === 0) break;
            const batch = await this.entries.claimConversationKey(conversationKey, {
                leaseOwnerId: this.workerId,
                now: new Date(),
                leaseMs: CONVERSATION_TURN_LEASE_MS,
                limit: 1,
                channels,
            });
            if (batch === null) break;
            claimed += 1;
            const outcome = await this.process(batch);
            if (outcome === 'completed') completed += 1;
            if (outcome === 'failed') failed += 1;
            if (outcome === 'released' || outcome === 'abandoned') break;
        }
        return {claimed, completed, failed};
    }

    /**
     * Safety-net sweep. It claims work the enqueue event could not deliver — rows committed by a
     * process that then died, and leases abandoned mid-turn.
     */
    async reconcileOnce(now = new Date()): Promise<Readonly<{
        claimed: number;
        completed: number;
        failed: number;
    }>> {
        const channels = this.claimableChannels();
        const claimed = channels.length === 0 ? [] : await this.entries.claimNext({
            leaseOwnerId: this.workerId,
            now,
            leaseMs: CONVERSATION_TURN_LEASE_MS,
            limit: CONVERSATION_TURN_CLAIM_BATCH_SIZE,
            channels,
        });
        const outcomes = await Promise.all(claimed.map((batch) => this.process(batch)));
        for (const batch of claimed) this.wake(batch.lease.conversationKey);
        if (now.getTime() - this.lastCleanupAt >= CONVERSATION_TURN_CLEANUP_INTERVAL_MS) {
            this.lastCleanupAt = now.getTime();
            await this.reportBacklogAndCleanup(now);
        }
        return {
            claimed: claimed.length,
            completed: outcomes.filter((outcome) => outcome === 'completed').length,
            failed: outcomes.filter((outcome) => outcome === 'failed').length,
        };
    }

    /**
     * Starts (or re-arms) the drain of one conversation. A conversation already draining is marked
     * instead of started twice — that is what keeps one turn per thread.
     */
    private wake(conversationKey: string): void {
        if (this.stopped) return;
        if (this.drains.has(conversationKey)) {
            this.rewake.add(conversationKey);
            return;
        }
        const drain = this.drainConversation(conversationKey)
            .then(() => undefined)
            .catch((error: unknown) => {
                if (this.stopped) return;
                this.logger.warn(
                    `Conversation turn drain failed conversation=${hashConversationKey(conversationKey)}: `
                    + safeErrorMessage(error),
                );
            })
            .finally(() => {
                this.drains.delete(conversationKey);
                if (this.rewake.delete(conversationKey)) this.wake(conversationKey);
            });
        this.drains.set(conversationKey, drain);
    }

    private claimableChannels(): readonly ChannelKind[] {
        return this.channels.list().map((adapter) => adapter.kind);
    }

    private startReconcile(): void {
        if (this.stopped || this.activeReconcile !== null) return;
        const pass = this.reconcile();
        this.activeReconcile = pass;
        void pass.finally(() => {
            if (this.activeReconcile === pass) this.activeReconcile = null;
        });
    }

    private async reconcile(): Promise<void> {
        try {
            await this.reconcileOnce();
        } catch (error) {
            if (this.stopped) return;
            this.logger.warn(
                `Conversation turn reconcile failed and will retry: ${safeErrorMessage(error)}`,
            );
        }
    }

    private async process(batch: ClaimedConversationTurnBatch): Promise<TurnOutcome> {
        const startedAt = Date.now();
        const conversation = hashConversationKey(batch.lease.conversationKey);
        const readable = await this.readBatch(batch);
        if (readable === null) {
            this.recordAttempt(batch, 'failed', startedAt, 'payload_unreadable');
            return 'failed';
        }
        const {lease, request} = readable;

        const runner = request.kind === 'workflow_completion'
            ? this.completions
            : this.runners.tryGet(batch.channel);
        if (runner === null) {
            await this.entries.releaseBatch(lease);
            this.logger.warn(
                `No conversation turn runner for channel="${batch.channel}"; `
                + `batch=${lease.batchId} conversation=${conversation} stays queued.`,
            );
            return 'released';
        }

        if (batch.lease.attempt > CONVERSATION_TURN_MAX_ATTEMPTS) {
            await this.settle(batch, lease, request, runner, {
                ok: false,
                errorCode: 'turn_recovery_exhausted',
                errorMessage: 'Conversation turn exceeded its recovery budget.',
                userMessage: null,
            });
            this.recordAttempt(batch, 'failed', startedAt, 'turn_recovery_exhausted');
            return 'failed';
        }

        const attempt = new ConversationTurnAttempt(this.shutdown.signal);
        const heartbeat = this.startHeartbeat(lease, attempt);

        try {
            const interrupted = await this.resolveInterruptedStage(batch);
            if (interrupted !== null) {
                const outcome = await this.settleInterrupted(
                    batch,
                    heartbeat.lease(),
                    request,
                    runner,
                    interrupted,
                );
                await heartbeat.stop();
                this.recordAttempt(batch, outcome, startedAt, interrupted.code);
                this.logger.warn(
                    `Conversation turn ${outcome} after an interrupted ${interrupted.stage} stage `
                    + `batch=${lease.batchId} conversation=${conversation}.`,
                );
                return outcome;
            }
            const stored = this.readStoredExecution(batch);
            if (stored === null) {
                // Committed before the agent runs: a crash after this point must never re-run it.
                await this.entries.advanceStage(heartbeat.lease(), 'executing');
            }
            const execution = stored ?? await this.execute(request, runner, attempt);
            if (stored === null) {
                // Durable boundary: after this commits, recovery re-delivers but never re-runs.
                await this.entries.recordExecution(
                    heartbeat.lease(),
                    this.queue.serializeExecution(execution),
                    new Date(),
                );
            }
            // The heartbeat has to outlive delivery. Publishing is an unbounded call to the
            // channel provider, and stopping renewal first let the lease expire mid-post: the
            // reconcile sweep then claimed the batch, asked the channel, was told nothing had
            // landed yet, and published the same reply a second time.
            const outcome = await this.settle(
                batch,
                heartbeat.lease(),
                request,
                runner,
                execution,
            );
            await heartbeat.stop();
            this.recordAttempt(
                batch,
                outcome,
                startedAt,
                execution.ok ? undefined : execution.errorCode,
            );
            this.logger.log(
                `Conversation turn ${outcome} batch=${lease.batchId} conversation=${conversation} `
                + `channel=${batch.channel} kind=${batch.kind} size=${lease.entryIds.length} `
                + `replayed=${stored === null ? 'false' : 'true'}.`,
            );
            return outcome;
        } catch (error) {
            await heartbeat.stop();
            const cause = attempt.cause(error);
            if (cause !== null) {
                // Nothing is settled: the lease expires and a later claim resumes this turn.
                const status = cause === 'shutdown' ? 'abandoned' : 'fenced';
                this.logger.log(
                    `Conversation turn ${status} batch=${lease.batchId} conversation=${conversation}; `
                    + 'the lease will be recovered.',
                );
                this.recordAttempt(batch, status, startedAt, cause);
                return status;
            }
            if (error instanceof ConversationTurnFenceError) {
                this.recordAttempt(batch, 'fenced', startedAt, error.code);
                return 'fenced';
            }
            this.logger.warn(
                `Conversation turn settlement failed batch=${lease.batchId} `
                + `conversation=${conversation}: ${safeErrorMessage(error)}`,
            );
            throw error;
        } finally {
            attempt.dispose();
        }
    }

    /** Runs the agent, converting its own failures into a recorded terminal execution. */
    private async execute(
        request: ConversationTurnRequest,
        runner: ConversationTurnRunner | WorkflowCompletionTurnRunner,
        attempt: ConversationTurnAttempt,
    ): Promise<ConversationTurnExecution> {
        try {
            return await runner.executeTurn(request, attempt.signal);
        } catch (error) {
            // An abort is infrastructure and must reach `process` untouched.
            if (attempt.cause(error) !== null) throw error;
            if (error instanceof ConversationTurnFenceError) throw error;
            const notice = runner.describeFailure(request, error);
            return {
                ok: false,
                errorCode: notice.errorCode,
                errorMessage: boundConversationTurnError(notice.errorMessage),
                userMessage: notice.userMessage === null
                    ? null
                    : boundConversationTurnError(notice.userMessage),
            };
        }
    }

    /** Publishes the recorded execution and settles the batch. Delivery alone is replayable. */
    private async settle(
        batch: ClaimedConversationTurnBatch,
        lease: ConversationTurnBatchLease,
        request: ConversationTurnRequest,
        runner: ConversationTurnRunner | WorkflowCompletionTurnRunner,
        execution: ConversationTurnExecution,
    ): Promise<'completed' | 'failed'> {
        const now = new Date();
        // Committed before anything is published: a crash after this point must not post twice.
        await this.entries.advanceStage(lease, 'delivering');
        if (execution.ok) {
            const result = await runner.deliverTurn(request, execution);
            await this.entries.completeBatch(lease, {
                agentRunId: result.agentRunId,
                resultJson: this.queue.serializeResult(result),
            }, now);
            this.emitSettled(batch, lease, 'completed');
            return 'completed';
        }

        let published: ConversationTurnResult | null = null;
        try {
            published = await runner.publishFailure(request, {
                errorCode: execution.errorCode,
                errorMessage: execution.errorMessage,
                userMessage: execution.userMessage,
            });
        } catch (publishError) {
            this.logger.warn(
                `Conversation turn failure notice could not be delivered batch=${lease.batchId}: `
                + safeErrorMessage(publishError),
            );
        }
        if (published !== null) {
            await this.entries.completeBatch(lease, {
                agentRunId: published.agentRunId,
                resultJson: this.queue.serializeResult(published),
            }, now);
            this.emitSettled(batch, lease, 'completed');
            return 'completed';
        }
        await this.entries.failBatch(lease, {
            code: execution.errorCode,
            message: execution.errorMessage,
        }, now);
        this.emitSettled(batch, lease, 'failed');
        return 'failed';
    }

    /**
     * Classifies a claim that recovered an attempt stopped mid-step.
     *
     * Neither step can be replayed safely: the agent may already have called tools, and the channel
     * may already have shown the reply. The turn is therefore settled as-is and the uncertainty is
     * reported, rather than repeating a side effect the user would see twice.
     */
    private async resolveInterruptedStage(
        batch: ClaimedConversationTurnBatch,
    ): Promise<InterruptedStage | null> {
        if (batch.stage === 'executing' && batch.executionJson === null) {
            // The stage is committed before the call, so most interruptions land here with nothing
            // having left the process. Recorded tool calls and actions settle which case this is.
            if (!await this.leftIrreversibleEffect(batch)) return null;
            return {
                stage: 'executing',
                code: 'turn_outcome_uncertain',
                message: 'The agent run was interrupted after acting and its outcome is unknown.',
            };
        }
        if (batch.stage === 'delivering') {
            return {
                stage: 'delivering',
                code: 'turn_delivery_uncertain',
                message: 'The reply was interrupted while being published.',
            };
        }
        return null;
    }

    private async leftIrreversibleEffect(batch: ClaimedConversationTurnBatch): Promise<boolean> {
        const startedAt = batch.entries.at(0)?.startedAt;
        if (startedAt === undefined || startedAt === null) return true;
        try {
            return await this.executionProbe.hasIrreversibleEffect({
                agentName: CONVERSATION_TURN_AGENT_NAME,
                scopeId: batch.lease.conversationKey,
                since: startedAt,
            });
        } catch (error) {
            // Unable to prove nothing happened, so assume something did.
            this.logger.warn(
                `Conversation turn execution probe failed batch=${batch.lease.batchId}: `
                + safeErrorMessage(error),
            );
            return true;
        }
    }

    /**
     * Settles an interrupted attempt without repeating its step. An interrupted delivery completes
     * silently — the reply was probably sent — while an interrupted agent run tells the user, since
     * nothing may have reached them.
     */
    private async settleInterrupted(
        batch: ClaimedConversationTurnBatch,
        lease: ConversationTurnBatchLease,
        request: ConversationTurnRequest,
        runner: ConversationTurnRunner | WorkflowCompletionTurnRunner,
        interrupted: InterruptedStage,
    ): Promise<'completed' | 'failed'> {
        const now = new Date();
        if (interrupted.stage === 'delivering') {
            const stored = this.readStoredExecution(batch);
            const since = batch.entries.at(0)?.executedAt ?? null;
            if (stored !== null && stored.ok
                && await this.needsRedelivery(request, runner, stored, since)) {
                const result = await runner.deliverTurn(request, stored);
                await this.entries.completeBatch(lease, {
                    agentRunId: result.agentRunId,
                    resultJson: this.queue.serializeResult(result),
                }, now);
                this.emitSettled(batch, lease, 'completed');
                return 'completed';
            }
            await this.entries.completeBatch(lease, {
                agentRunId: stored !== null && stored.ok ? stored.agentRunId : null,
                resultJson: null,
            }, now);
            this.emitSettled(batch, lease, 'completed');
            return 'completed';
        }
        let published: ConversationTurnResult | null = null;
        try {
            published = await runner.publishFailure(request, {
                errorCode: interrupted.code,
                errorMessage: interrupted.message,
                userMessage: null,
            });
        } catch (publishError) {
            this.logger.warn(
                `Conversation turn failure notice could not be delivered batch=${lease.batchId}: `
                + safeErrorMessage(publishError),
            );
        }
        if (published !== null) {
            await this.entries.completeBatch(lease, {
                agentRunId: published.agentRunId,
                resultJson: this.queue.serializeResult(published),
            }, now);
            this.emitSettled(batch, lease, 'completed');
            return 'completed';
        }
        await this.entries.failBatch(lease, {
            code: interrupted.code,
            message: interrupted.message,
        }, now);
        this.emitSettled(batch, lease, 'failed');
        return 'failed';
    }

    /**
     * Whether an interrupted delivery still has to be published. Asking the channel is what makes
     * the retry safe: without an answer the queue does not post again, since a duplicate reply is
     * the one outcome the user cannot undo.
     */
    private async needsRedelivery(
        request: ConversationTurnRequest,
        runner: ConversationTurnRunner | WorkflowCompletionTurnRunner,
        execution: ConversationTurnSuccessfulExecution,
        since: Date | null,
    ): Promise<boolean> {
        try {
            const delivered = await runner.hasDelivered(request, execution, since);
            if (delivered === null) {
                this.logger.warn(
                    'Conversation turn delivery could not be verified; not publishing again.',
                );
                return false;
            }
            return !delivered;
        } catch (error) {
            this.logger.warn(
                `Conversation turn delivery verification failed: ${safeErrorMessage(error)}`,
            );
            return false;
        }
    }

    private readStoredExecution(
        batch: ClaimedConversationTurnBatch,
    ): ConversationTurnExecution | null {
        if (batch.executionJson === null) return null;
        const execution = this.queue.readExecution(batch.executionJson);
        if (execution !== null) return execution;
        // An unreadable execution cannot be re-run safely either, so the turn fails as itself.
        return {
            ok: false,
            errorCode: 'execution_unreadable',
            errorMessage: 'Stored conversation turn execution could not be read.',
            userMessage: null,
        };
    }

    /**
     * Restores the batch payloads. An entry whose payload cannot be decrypted or parsed is closed
     * on its own — the queue must not stall on it, and its contents must not reach a log.
     */
    private async readBatch(batch: ClaimedConversationTurnBatch): Promise<Readonly<{
        lease: ConversationTurnBatchLease;
        request: ConversationTurnRequest;
    }> | null> {
        const chat = toChatContext(batch.destination);
        let lease = batch.lease;
        const messages: ConversationTurnBatchMessage[] = [];
        for (const entry of batch.entries) {
            const payload = this.tryReadPayload(entry);
            if (payload === null) {
                lease = await this.entries.failEntry(lease, entry.id, {
                    code: 'payload_unreadable',
                    message: boundConversationTurnError(
                        'Stored conversation turn payload could not be read.',
                    ),
                }, new Date());
                // Anyone waiting on this exact entry must learn it is terminal, not time out.
                this.events.emit(CONVERSATION_TURN_SETTLED_EVENT, {
                    batchId: batch.lease.batchId,
                    conversationKey: batch.lease.conversationKey,
                    channel: batch.channel,
                    kind: batch.kind,
                    entryIds: [entry.id],
                    status: 'failed',
                } satisfies ConversationTurnSettledEvent);
                continue;
            }
            if (payload.kind === 'workflow_completion') {
                return {
                    lease,
                    request: {
                        kind: 'workflow_completion',
                        batchId: lease.batchId,
                        conversationKey: lease.conversationKey,
                        chat,
                        completion: payload.completion,
                    },
                };
            }
            messages.push({...payload.message, queueId: entry.id});
        }
        if (messages.length === 0) return null;
        return {
            lease,
            request: {
                kind: 'user_messages',
                batchId: lease.batchId,
                conversationKey: lease.conversationKey,
                chat,
                messages,
            },
        };
    }

    private tryReadPayload(entry: ConversationTurnEntry): ReturnType<
        ConversationTurnQueueService['readPayload']
    > | null {
        try {
            return this.queue.readPayload(entry);
        } catch (error) {
            this.logger.warn(
                `Conversation turn payload is unreadable id=${entry.id} `
                + `conversation=${hashConversationKey(entry.conversationKey)}: `
                + errorCodeOf(error),
            );
            return null;
        }
    }

    private emitSettled(
        batch: ClaimedConversationTurnBatch,
        lease: ConversationTurnBatchLease,
        status: ConversationTurnSettledEvent['status'],
    ): void {
        this.events.emit(CONVERSATION_TURN_SETTLED_EVENT, {
            batchId: lease.batchId,
            conversationKey: lease.conversationKey,
            channel: batch.channel,
            kind: batch.kind,
            entryIds: lease.entryIds,
            status,
        } satisfies ConversationTurnSettledEvent);
    }

    private startHeartbeat(
        lease: ConversationTurnBatchLease,
        attempt: ConversationTurnAttempt,
    ): Readonly<{lease: () => ConversationTurnBatchLease; stop: () => Promise<void>}> {
        let current = lease;
        let renewal: Promise<void> | null = null;
        const timer = setInterval(() => {
            if (renewal !== null) return;
            renewal = this.entries.renewLease(current, new Date(), CONVERSATION_TURN_LEASE_MS)
                .then((renewed) => {
                    current = renewed;
                })
                .catch((error: unknown) => {
                    attempt.abort('lease_lost', error);
                })
                .finally(() => {
                    renewal = null;
                });
        }, CONVERSATION_TURN_RENEW_MS);
        timer.unref();
        return {
            lease: () => current,
            stop: async () => {
                clearInterval(timer);
                if (renewal !== null) await renewal;
            },
        };
    }

    private recordAttempt(
        batch: ClaimedConversationTurnBatch,
        status: 'completed' | 'failed' | 'fenced' | 'abandoned',
        startedAt: number,
        errorCode?: string,
    ): void {
        this.metrics.recordAttempt({
            status,
            channel: batch.channel,
            kind: batch.kind,
            batchSize: batch.entries.length,
            durationMs: Date.now() - startedAt,
            recovered: batch.recovered,
            ...(errorCode === undefined ? {} : {errorCode}),
        });
    }

    private async reportBacklogAndCleanup(now: Date): Promise<void> {
        this.metrics.recordBacklog(await this.entries.countByStatus(now));
        const deleted = await this.entries.cleanup(now, CONVERSATION_TURN_CLEANUP_BATCH_SIZE);
        this.metrics.recordCleanup(deleted);
        if (deleted > 0) {
            this.logger.log(`Conversation turn cleanup removed ${deleted} settled entries.`);
        }
    }
}

/**
 * Tracks why an attempt was aborted.
 *
 * The thrown error cannot be trusted for this: HTTP clients and LLM executors surface a generic
 * `AbortError` rather than the reason the signal carried, and mistaking that for a business failure
 * would answer the user with an error and burn the message permanently.
 */
class ConversationTurnAttempt {
    private readonly controller = new AbortController();
    private abortCause: AbortCause | null = null;
    private readonly onShutdown: () => void;

    constructor(private readonly shutdownSignal: AbortSignal) {
        this.onShutdown = (): void => {
            this.abort('shutdown', shutdownSignal.reason);
        };
        if (shutdownSignal.aborted) this.onShutdown();
        else shutdownSignal.addEventListener('abort', this.onShutdown, {once: true});
    }

    get signal(): AbortSignal {
        return this.controller.signal;
    }

    abort(cause: AbortCause, reason: unknown): void {
        this.abortCause ??= cause;
        this.controller.abort(reason);
    }

    /** The infrastructure cause of this error, or null when the turn failed on its own terms. */
    cause(error: unknown): AbortCause | null {
        if (this.abortCause === null) return null;
        if (!this.controller.signal.aborted) return null;
        if (error instanceof ConversationTurnFenceError) return 'lease_lost';
        return this.abortCause;
    }

    dispose(): void {
        this.shutdownSignal.removeEventListener('abort', this.onShutdown);
    }
}

export class ConversationTurnShutdownError extends Error {
    readonly code = 'conversation_turn_worker_stopping' as const;

    constructor() {
        super('Conversation turn processor is stopping.');
        this.name = 'ConversationTurnShutdownError';
    }
}

function errorCodeOf(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'code' in error) {
        const code = String(error.code).trim();
        if (code.length > 0) return code.slice(0, 128);
    }
    if (error instanceof Error && error.name.trim().length > 0) return error.name.slice(0, 128);
    return 'conversation_turn_error';
}

function safeErrorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return redactWorkflowSensitiveString(message);
}
