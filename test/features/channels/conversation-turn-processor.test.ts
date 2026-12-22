import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {after, afterEach, before, test} from 'node:test';
import {EventEmitter2} from '@nestjs/event-emitter';
import {DataSource} from 'typeorm';
import {ChannelRegistryService} from '../../../src/features/channels/core/channel-registry.service';
import type {
    ChannelAdapter,
    ChatContext,
    OutgoingMessage,
} from '../../../src/features/channels/core/contracts/chat.types';
import {
    ConversationTurnQueueEntity,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.entity';
import {
    ConversationTurnQueueRepository,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.repository';
import {
    ConversationTurnQueueService,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.service';
import {
    ConversationTurnQueueMetricsService,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.metrics';
import {
    ConversationTurnProcessorService,
} from '../../../src/features/channels/core/queue/conversation-turn-processor.service';
import {
    ConversationTurnRunnerRegistry,
    type ConversationTurnFailureNotice,
    type ConversationTurnRequest,
    type ConversationTurnRunner,
} from '../../../src/features/channels/core/queue/conversation-turn-runner';
import {
    CONVERSATION_TURN_RENEW_MS,
    type ConversationTurnResult,
    type ConversationTurnSuccessfulExecution,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.contracts';
import type {
    ConversationTurnEnqueuedEvent,
} from '../../../src/features/channels/core/queue/conversation-turn.events';
import type {
    WorkflowCompletionTurnRunner,
} from '../../../src/features/channels/core/queue/workflow-completion-turn.runner';
import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';
import type {MetricsSink} from '../../../src/platform/metrics/metrics-sink';
import type {
    ConversationTurnExecutionProbe,
} from '../../../src/features/channels/core/queue/conversation-turn-execution-probe';

const CHAT: ChatContext = {
    channel: 'telegram',
    channelId: '100',
    threadId: null,
    externalUserId: '42',
    userId: 'telegram:42',
    tenantId: null,
    isDirectMessage: true,
};
const CONVERSATION = 'telegram:dm:42';

let dataSource: DataSource;
let entries: ConversationTurnQueueRepository;
let queue: ConversationTurnQueueService;
let metrics: ConversationTurnQueueMetricsService;
let posted: string[];
/** Whether an interrupted attempt already left an irreversible effect (a tool call or action). */
let irreversibleEffect: boolean;

before(async () => {
    dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [ConversationTurnQueueEntity],
        synchronize: true,
    });
    await dataSource.initialize();
    entries = new ConversationTurnQueueRepository(
        dataSource.getRepository(ConversationTurnQueueEntity),
        dataSource,
    );
    metrics = new ConversationTurnQueueMetricsService(noopMetricsSink());
    queue = new ConversationTurnQueueService(entries, metrics, new EventEmitter2());
});

after(async () => {
    await dataSource.destroy();
});

afterEach(async () => {
    await dataSource.query('DELETE FROM "conversation_turn_queue"');
});

void test('a batch of adjacent messages produces one agent run and one reply', async () => {
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);

    await enqueue('m1', 'first');
    await enqueue('m2', 'second');
    const drained = await processor.drainConversation(CONVERSATION);

    assert.deepEqual(drained, {claimed: 1, completed: 1, failed: 0});
    assert.equal(runner.executions.length, 1);
    assert.deepEqual(runner.executions[0], ['first', 'second']);
    assert.deepEqual(posted, ['reply to first|second']);
});

void test('a message that arrives during a turn is answered by the next turn, in order', async () => {
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);
    runner.onExecute = async () => {
        // Arrives while the first turn holds the conversation.
        if (runner.executions.length === 1) await enqueue('m2', 'second');
    };

    await enqueue('m1', 'first');
    const drained = await processor.drainConversation(CONVERSATION);

    assert.equal(drained.completed, 2);
    assert.deepEqual(runner.executions, [['first'], ['second']]);
    assert.deepEqual(posted, ['reply to first', 'reply to second']);
});

void test('a recovered turn delivers the recorded execution without running the agent again', async () => {
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);
    const now = new Date();

    // A worker that claimed, ran the agent, recorded it — and then died before delivering.
    await enqueue('m1', 'first');
    const claimed = await entries.claimNext({
        leaseOwnerId: 'dead-worker',
        now,
        leaseMs: 1,
        limit: 1,
        channels: ['telegram'],
    });
    await entries.recordExecution(claimed[0].lease, queue.serializeExecution({
        ok: true,
        delivery: 'assistant',
        replyText: 'reply produced before the crash',
        agentRunId: 7,
        agentSessionId: null,
        threadTitle: null,
        suggestedPrompts: [],
    }), now);

    const drained = await processor.drainConversation(CONVERSATION);

    assert.equal(drained.completed, 1);
    assert.deepEqual(runner.executions, [], 'the agent must not run twice');
    assert.deepEqual(posted, ['reply produced before the crash']);
    assert.equal((await entries.findByIdempotencyKey(key('m1')))?.status, 'completed');
});

void test('a failed turn publishes one error, settles, and does not block the next message', async () => {
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);
    runner.onExecute = async () => {
        if (runner.executions.length === 1) throw new Error('executor blew up');
    };

    await enqueue('m1', 'first');
    await processor.drainConversation(CONVERSATION);

    const settled = await entries.findByIdempotencyKey(key('m1'));
    assert.equal(settled?.status, 'failed');
    assert.deepEqual(runner.failures, ['executor blew up']);
    assert.deepEqual(posted, ['failure notice']);

    await enqueue('m2', 'second');
    await processor.drainConversation(CONVERSATION);
    assert.equal((await entries.findByIdempotencyKey(key('m2')))?.status, 'completed');
});

void test('a turn interrupted by shutdown stays claimable instead of failing', async () => {
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
        started = resolve;
    });
    runner.onExecute = async (_messages, signal) => {
        started();
        await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => {
                resolve();
            }, {once: true});
        });
        // Executors surface a generic AbortError rather than the signal's own reason.
        const abortError = new Error('The operation was aborted');
        abortError.name = 'AbortError';
        throw abortError;
    };

    await enqueue('m1', 'first');
    const drain = processor.drainConversation(CONVERSATION);
    await running;
    await processor.onApplicationShutdown();
    await drain;

    const entry = await entries.findByIdempotencyKey(key('m1'));
    assert.equal(entry?.status, 'processing');
    assert.equal(entry?.stage, 'executing');
    assert.equal(entry?.finishedAt, null);
    assert.deepEqual(posted, [], 'shutdown must not answer the user with an error');
    assert.deepEqual(runner.failures, []);
});

void test('an interrupted agent run that changed nothing outside is simply run', async () => {
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);
    irreversibleEffect = false;
    const now = new Date();

    await enqueue('m1', 'first');
    const claimed = await entries.claimNext({
        leaseOwnerId: 'dead-worker',
        now,
        leaseMs: 1,
        limit: 1,
        channels: ['telegram'],
    });
    // The stage was committed, but no tool call or action was ever recorded for it.
    await entries.advanceStage(claimed[0].lease, 'executing');

    await processor.drainConversation(CONVERSATION);

    assert.deepEqual(runner.executions, [['first']], 'nothing irreversible happened, so run it');
    assert.deepEqual(posted, ['reply to first']);
    assert.equal((await entries.findByIdempotencyKey(key('m1')))?.status, 'completed');
});

void test('an interrupted agent run that already acted is reported, never replayed', async () => {
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);
    const now = new Date();

    await enqueue('m1', 'first');
    const claimed = await entries.claimNext({
        leaseOwnerId: 'dead-worker',
        now,
        leaseMs: 1,
        limit: 1,
        channels: ['telegram'],
    });
    // The worker committed its intent to run the agent and then died: tools may already have fired.
    await entries.advanceStage(claimed[0].lease, 'executing');

    await processor.drainConversation(CONVERSATION);

    assert.deepEqual(runner.executions, [], 'an uncertain agent run must not be repeated');
    const settled = await entries.findByIdempotencyKey(key('m1'));
    assert.equal(settled?.status, 'failed');
    assert.equal(settled?.errorCode, 'turn_outcome_uncertain');
    assert.equal(posted.length, 1);
});

void test('an interrupted delivery is finished when the channel never got the reply', async () => {
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);
    await interruptDuringDelivery('unsent reply');

    await processor.drainConversation(CONVERSATION);

    assert.deepEqual(posted, ['unsent reply'], 'the answer must not be lost');
    assert.deepEqual(runner.executions, [], 'the agent must not run again');
    // The lookup is bounded by the moment the execution was recorded, not by text alone.
    assert.equal(runner.verifiedWindows.length, 1);
    assert.equal((await entries.findByIdempotencyKey(key('m1')))?.status, 'completed');
});

void test('an interrupted delivery is not repeated when the channel already shows the reply', async () => {
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);
    await interruptDuringDelivery('reply the user can already see');
    posted.push('reply the user can already see');

    await processor.drainConversation(CONVERSATION);

    assert.deepEqual(posted, ['reply the user can already see'], 'exactly one copy');
    const settled = await entries.findByIdempotencyKey(key('m1'));
    assert.equal(settled?.status, 'completed');
    assert.equal(settled?.agentRunId, 11);
});

void test('an unverifiable interrupted delivery is not repeated', async () => {
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);
    runner.deliveryVerifiable = null;
    await interruptDuringDelivery('unverifiable reply');

    await processor.drainConversation(CONVERSATION);

    // A duplicate reply is the one outcome the user cannot undo, so silence wins the tie.
    assert.deepEqual(posted, []);
    assert.equal((await entries.findByIdempotencyKey(key('m1')))?.status, 'completed');
});

/** Leaves `m1` exactly where a worker that died mid-publish would have left it. */
async function interruptDuringDelivery(replyText: string): Promise<void> {
    const now = new Date();
    await enqueue('m1', 'first');
    const claimed = await entries.claimNext({
        leaseOwnerId: 'dead-worker',
        now,
        leaseMs: 1,
        limit: 1,
        channels: ['telegram'],
    });
    await entries.recordExecution(claimed[0].lease, queue.serializeExecution({
        ok: true,
        delivery: 'assistant',
        replyText,
        agentRunId: 11,
        agentSessionId: null,
        threadTitle: null,
        suggestedPrompts: [],
    }), now);
    await entries.advanceStage(claimed[0].lease, 'delivering');
}

void test('an unreadable payload closes its own entry and lets the turn continue', async () => {
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);

    await enqueue('m1', 'first');
    await dataSource.query(
        `UPDATE "conversation_turn_queue" SET "payloadJson" = '{'`,
    );
    await enqueue('m2', 'second');

    await processor.drainConversation(CONVERSATION);

    const broken = await entries.findByIdempotencyKey(key('m1'));
    assert.equal(broken?.status, 'failed');
    assert.equal(broken?.errorCode, 'payload_unreadable');
    assert.deepEqual(runner.executions, [['second']]);
    assert.equal((await entries.findByIdempotencyKey(key('m2')))?.status, 'completed');
});

void test('the batch lease is still renewed while the reply is being published', async (t) => {
    // Publishing is an unbounded call to the channel provider. If renewal stops first, the lease
    // expires mid-post, the reconcile sweep claims the batch, the channel truthfully reports that
    // nothing has landed yet, and the same reply goes out twice.
    t.mock.timers.enable({apis: ['setInterval']});
    const runner = new RecordingRunner();
    const processor = makeProcessor(runner);
    const renewedBatches: string[] = [];
    const renewLease = entries.renewLease.bind(entries);
    t.mock.method(entries, 'renewLease', async (...args: Parameters<typeof renewLease>) => {
        renewedBatches.push(args[0].batchId);
        return renewLease(...args);
    });

    let releaseDelivery = (): void => {};
    const deliveryStarted = new Promise<void>((started) => {
        runner.onDeliver = async () => {
            started();
            await new Promise<void>((done) => {
                releaseDelivery = done;
            });
        };
    });

    await enqueue('m1', 'first');
    const drain = processor.drainConversation(CONVERSATION);
    await deliveryStarted;
    t.mock.timers.tick(CONVERSATION_TURN_RENEW_MS);
    await new Promise((resolve) => setImmediate(resolve));
    releaseDelivery();
    await drain;

    assert.equal(renewedBatches.length > 0, true, 'the lease must be renewed during delivery');
    assert.deepEqual(posted, ['reply to first']);
});

void test('an enqueue event drains the conversation without waiting for the reconcile pass', async () => {
    const runner = new RecordingRunner();
    const events = new EventEmitter2();
    const processor = makeProcessor(runner, events);
    events.on('conversation.turn.enqueued', (...args: unknown[]) => {
        processor.onConversationTurnEnqueued(args[0] as ConversationTurnEnqueuedEvent);
    });

    await enqueue('m1', 'first', events);
    await waitFor(() => posted.length === 1);

    assert.deepEqual(posted, ['reply to first']);
});

class RecordingRunner implements ConversationTurnRunner {
    readonly channel = 'telegram' as const;
    readonly executions: string[][] = [];
    readonly failures: string[] = [];
    deliveryVerifiable: boolean | null = true;
    readonly verifiedWindows: Date[] = [];
    onExecute: (messages: string[], signal: AbortSignal) => Promise<void> = async () => undefined;
    onDeliver: () => Promise<void> = async () => undefined;

    async executeTurn(
        request: ConversationTurnRequest,
        signal: AbortSignal,
    ): Promise<ConversationTurnSuccessfulExecution> {
        if (request.kind !== 'user_messages') throw new Error('unexpected turn kind');
        const texts = request.messages.map((message) => message.text);
        this.executions.push(texts);
        await this.onExecute(texts, signal);
        return {
            ok: true,
            delivery: 'assistant',
            replyText: `reply to ${texts.join('|')}`,
            agentRunId: null,
            agentSessionId: null,
            threadTitle: null,
            suggestedPrompts: [],
        };
    }

    /** Mirrors a channel lookup: the reply counts as delivered once it appears in `posted`. */
    async hasDelivered(
        _request: ConversationTurnRequest,
        execution: ConversationTurnSuccessfulExecution,
        since: Date | null,
    ): Promise<boolean | null> {
        if (this.deliveryVerifiable === null || since === null) return null;
        this.verifiedWindows.push(since);
        return execution.replyText !== null && posted.includes(execution.replyText);
    }

    async deliverTurn(
        _request: ConversationTurnRequest,
        execution: ConversationTurnSuccessfulExecution,
    ): Promise<ConversationTurnResult> {
        await this.onDeliver();
        if (execution.replyText !== null) posted.push(execution.replyText);
        return {
            delivery: 'assistant',
            outputText: execution.replyText,
            postedMessageId: null,
            agentRunId: execution.agentRunId,
            agentSessionId: execution.agentSessionId,
            handoffError: null,
        };
    }

    describeFailure(
        _request: ConversationTurnRequest,
        error: unknown,
    ): ConversationTurnFailureNotice {
        return {
            errorCode: 'test_failure',
            errorMessage: error instanceof Error ? error.message : String(error),
            userMessage: 'failure notice',
        };
    }

    async publishFailure(
        _request: ConversationTurnRequest,
        failure: ConversationTurnFailureNotice,
    ): Promise<ConversationTurnResult | null> {
        this.failures.push(failure.errorMessage);
        posted.push(failure.userMessage ?? 'failure notice');
        return null;
    }
}

function makeProcessor(
    runner: ConversationTurnRunner,
    events: EventEmitter2 = new EventEmitter2(),
): ConversationTurnProcessorService {
    posted = [];
    irreversibleEffect = true;
    const channels = new ChannelRegistryService(
        {recordChannelDelivery() {}} as unknown as AgentMetricsService,
    );
    channels.register(telegramAdapter());
    const runners = new ConversationTurnRunnerRegistry();
    runners.register(runner);
    return new ConversationTurnProcessorService(
        entries,
        queue,
        runners,
        {} as unknown as WorkflowCompletionTurnRunner,
        channels,
        metrics,
        events,
        {
            async hasIrreversibleEffect() {
                return irreversibleEffect;
            },
        } as unknown as ConversationTurnExecutionProbe,
    );
}

function telegramAdapter(): ChannelAdapter {
    return {
        kind: 'telegram',
        client: {
            async postReply(_ctx: ChatContext, msg: OutgoingMessage) {
                posted.push(msg.text);
                return {messageId: randomUUID()};
            },
            async postPrivate() {
                return {messageId: null};
            },
            async updateMessage() {},
            async resolveUserProfile() {
                return {};
            },
        },
        interaction: {} as never,
        approval: {} as never,
    };
}

async function enqueue(
    messageId: string,
    text: string,
    events?: EventEmitter2,
): Promise<void> {
    const target = events === undefined ? queue : withEmitter(events);
    await target.enqueueUserMessage({
        chat: CHAT,
        message: {messageId, eventId: `tg:${messageId}`, text, createdAt: null, attachments: []},
    });
}

/** Same repository and cipher, a different emitter — so the enqueue event reaches one processor. */
function withEmitter(events: EventEmitter2): ConversationTurnQueueService {
    return new ConversationTurnQueueService(entries, metrics, events);
}

function key(messageId: string): string {
    return `user_messages:telegram:event:${encodeURIComponent(`tg:${messageId}`)}`;
}

function noopMetricsSink(): MetricsSink {
    return {recordOperation() {}, recordMeasurement() {}};
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('timed out waiting for condition');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}
