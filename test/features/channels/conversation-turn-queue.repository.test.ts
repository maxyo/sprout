import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {after, afterEach, before, test} from 'node:test';
import {DataSource} from 'typeorm';
import {
    ConversationTurnQueueEntity,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.entity';
import {
    ConversationTurnFenceError,
    ConversationTurnQueueRepository,
    isConversationTurnUniqueConflict,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.repository';
import {
    CONVERSATION_TURN_RETENTION_MS,
    CONVERSATION_TURN_TERMINAL_RETENTION_MS,
    type ConversationTurnDestination,
    type ConversationTurnEnqueueInput,
    type ConversationTurnKind,
} from '../../../src/features/channels/core/queue/conversation-turn-queue.contracts';

const NOW = new Date('2026-08-13T00:00:00.000Z');
const CONVERSATION = 'telegram:dm:42';

let dataSource: DataSource;
let entries: ConversationTurnQueueRepository;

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
});

after(async () => {
    await dataSource.destroy();
});

afterEach(async () => {
    await dataSource.query('DELETE FROM "conversation_turn_queue"');
});

void test('a redelivered channel event returns the existing entry instead of a second turn', async () => {
    const first = await entries.enqueue(enqueueInput({idempotencyKey: 'telegram:event:1'}));
    const second = await entries.enqueue(enqueueInput({idempotencyKey: 'telegram:event:1'}));

    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.entry.id, first.entry.id);
    assert.equal(second.entry.sequence, first.entry.sequence);
});

void test('adjacent messages of one author fold into a single turn in arrival order', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));
    await entries.enqueue(enqueueInput({idempotencyKey: 'k2'}));
    await entries.enqueue(enqueueInput({idempotencyKey: 'k3'}));

    const claimed = await entries.claimNext(claimInput());

    assert.equal(claimed.length, 1);
    assert.deepEqual(
        claimed[0].entries.map((entry) => entry.idempotencyKey),
        ['k1', 'k2', 'k3'],
    );
    assert.equal(claimed[0].lease.attempt, 1);
    assert.equal(claimed[0].recovered, false);
});

void test('a batch stops at another author and at an internal event, keeping FIFO', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'a1'}));
    await entries.enqueue(enqueueInput({idempotencyKey: 'a2'}));
    await entries.enqueue(enqueueInput({
        idempotencyKey: 'b1',
        destination: destination({userId: 'telegram:99', externalUserId: '99'}),
    }));
    await entries.enqueue(enqueueInput({idempotencyKey: 'w1', kind: 'workflow_completion'}));

    const first = await entries.claimNext(claimInput());
    assert.deepEqual(first[0].entries.map((entry) => entry.idempotencyKey), ['a1', 'a2']);

    await entries.completeBatch(first[0].lease, {agentRunId: null, resultJson: null}, NOW);

    const second = await entries.claimNext(claimInput());
    assert.deepEqual(second[0].entries.map((entry) => entry.idempotencyKey), ['b1']);

    await entries.completeBatch(second[0].lease, {agentRunId: null, resultJson: null}, NOW);

    const third = await entries.claimNext(claimInput());
    assert.deepEqual(third[0].entries.map((entry) => entry.idempotencyKey), ['w1']);
    assert.equal(third[0].kind, 'workflow_completion');
});

void test('a conversation with a live lease is not claimed twice', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));

    const first = await entries.claimNext(claimInput());
    assert.equal(first.length, 1);

    await entries.enqueue(enqueueInput({idempotencyKey: 'k2'}));
    const second = await entries.claimNext(claimInput());

    assert.deepEqual(second, []);
});

void test('different conversations are claimed in parallel', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));
    await entries.enqueue(enqueueInput({
        idempotencyKey: 'k2',
        conversationKey: 'telegram:dm:99',
        destination: destination({userId: 'telegram:99', externalUserId: '99'}),
    }));

    const claimed = await entries.claimNext(claimInput());

    assert.deepEqual(
        claimed.map((batch) => batch.lease.conversationKey).sort(),
        ['telegram:dm:42', 'telegram:dm:99'],
    );
});

void test('an expired lease is recovered while a renewed one keeps its owner', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));
    const claimed = await entries.claimNext(claimInput({leaseMs: 1_000}));
    const lease = claimed[0].lease;

    const stillHeld = await entries.claimNext(claimInput({now: new Date(NOW.getTime() + 500)}));
    assert.deepEqual(stillHeld, []);

    const renewed = await entries.renewLease(lease, new Date(NOW.getTime() + 500), 10_000);
    const afterRenew = await entries.claimNext(claimInput({now: new Date(NOW.getTime() + 5_000)}));
    assert.deepEqual(afterRenew, []);
    assert.equal(renewed.leaseExpiresAt.getTime(), NOW.getTime() + 10_500);

    const recovered = await entries.claimNext(claimInput({
        now: new Date(NOW.getTime() + 20_000),
        leaseOwnerId: 'worker-2',
    }));
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].recovered, true);
    assert.equal(recovered[0].lease.attempt, 2);

    // The dead worker can no longer settle what it lost.
    await assert.rejects(
        entries.completeBatch(lease, {agentRunId: null, resultJson: null}, NOW),
        (error: unknown) => error instanceof ConversationTurnFenceError,
    );
});

void test('a failed turn is terminal and never claimed again', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));
    const claimed = await entries.claimNext(claimInput());

    await entries.failBatch(claimed[0].lease, {code: 'turn_failed', message: 'boom'}, NOW);

    const again = await entries.claimNext(claimInput({now: new Date(NOW.getTime() + 600_000)}));
    assert.deepEqual(again, []);
    const settled = await entries.findByIdempotencyKey('k1');
    assert.equal(settled?.status, 'failed');
    assert.equal(settled?.errorCode, 'turn_failed');
    assert.notEqual(settled?.finishedAt, null);
});

void test('a failed turn does not block the next message in the same conversation', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));
    const first = await entries.claimNext(claimInput());
    await entries.failBatch(first[0].lease, {code: 'turn_failed', message: 'boom'}, NOW);

    await entries.enqueue(enqueueInput({idempotencyKey: 'k2'}));
    const second = await entries.claimNext(claimInput());

    assert.deepEqual(second[0].entries.map((entry) => entry.idempotencyKey), ['k2']);
});

void test('one unreadable entry is closed without taking its batch down', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));
    await entries.enqueue(enqueueInput({idempotencyKey: 'k2'}));
    const claimed = await entries.claimNext(claimInput());
    const broken = claimed[0].entries[0];

    const narrowed = await entries.failEntry(claimed[0].lease, broken.id, {
        code: 'payload_unreadable',
        message: 'unreadable',
    }, NOW);

    assert.deepEqual(narrowed.entryIds, claimed[0].entries.slice(1).map((entry) => entry.id));
    await entries.completeBatch(narrowed, {agentRunId: null, resultJson: null}, NOW);

    assert.equal((await entries.findByIdempotencyKey('k1'))?.status, 'failed');
    assert.equal((await entries.findByIdempotencyKey('k2'))?.status, 'completed');
});

void test('a released batch stays queued and does not spend the recovery budget', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));
    const claimed = await entries.claimNext(claimInput());
    assert.equal(claimed[0].lease.attempt, 1);

    await entries.releaseBatch(claimed[0].lease);
    assert.equal((await entries.findByIdempotencyKey('k1'))?.attempts, 0);

    const again = await entries.claimNext(claimInput());
    assert.deepEqual(again[0].entries.map((entry) => entry.idempotencyKey), ['k1']);
    assert.equal(again[0].lease.attempt, 1);
});

void test('a recovered turn replays delivery only, on exactly the executed batch', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));
    await entries.enqueue(enqueueInput({idempotencyKey: 'k2'}));
    const claimed = await entries.claimNext(claimInput({leaseMs: 1_000}));
    assert.equal(claimed[0].executionJson, null);

    await entries.recordExecution(claimed[0].lease, '{"ok":true}', NOW);
    // The user keeps typing while the worker is dying.
    await entries.enqueue(enqueueInput({idempotencyKey: 'k3'}));

    const recovered = await entries.claimNext(claimInput({
        now: new Date(NOW.getTime() + 20_000),
        leaseOwnerId: 'worker-2',
    }));

    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].executionJson, '{"ok":true}');
    // k3 arrived after the agent ran, so it belongs to the next turn, not to this reply.
    assert.deepEqual(recovered[0].entries.map((entry) => entry.idempotencyKey), ['k1', 'k2']);

    await entries.completeBatch(
        recovered[0].lease,
        {agentRunId: null, resultJson: null},
        new Date(NOW.getTime() + 20_000),
    );
    const next = await entries.claimNext(claimInput({now: new Date(NOW.getTime() + 21_000)}));
    assert.deepEqual(next[0].entries.map((entry) => entry.idempotencyKey), ['k3']);
});

void test('a recorded execution stores JSON together with its timestamp', async () => {
    const {entry} = await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));
    await dataSource.query(
        `UPDATE "conversation_turn_queue" SET "executionJson" = '{"ok":true}', "executedAt" = CURRENT_TIMESTAMP WHERE "id" = ?`,
        [entry.id],
    );
    assert.equal((await entries.findById(entry.id))?.executionJson, '{"ok":true}');
});

void test('claims are limited to channels that can currently run a turn', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));

    assert.deepEqual(await entries.claimNext(claimInput({channels: ['slack']})), []);
    assert.equal((await entries.claimNext(claimInput({channels: ['telegram']}))).length, 1);
});

void test('cleanup removes settled and expired entries but never a live claim', async () => {
    await entries.enqueue(enqueueInput({idempotencyKey: 'settled'}));
    const claimed = await entries.claimNext(claimInput());
    await entries.completeBatch(claimed[0].lease, {agentRunId: null, resultJson: null}, NOW);

    await entries.enqueue(enqueueInput({
        idempotencyKey: 'expired',
        expiresAt: new Date(NOW.getTime() - 1),
    }));
    await entries.enqueue(enqueueInput({
        idempotencyKey: 'live',
        conversationKey: 'telegram:dm:77',
        destination: destination({userId: 'telegram:77', externalUserId: '77'}),
    }));
    const live = await entries.claimNext(claimInput());
    assert.equal(live.length, 1);

    const deleted = await entries.cleanup(
        new Date(NOW.getTime() + CONVERSATION_TURN_TERMINAL_RETENTION_MS + 1),
        100,
    );

    assert.equal(deleted, 2);
    assert.equal(await entries.findByIdempotencyKey('settled'), null);
    assert.equal(await entries.findByIdempotencyKey('expired'), null);
    assert.notEqual(await entries.findByIdempotencyKey('live'), null);
});

void test('the persisted schema rejects states the queue must never reach', async () => {
    const {entry} = await entries.enqueue(enqueueInput({idempotencyKey: 'k1'}));

    for (const statement of [
        `UPDATE "conversation_turn_queue" SET "status" = 'unknown' WHERE "id" = ?`,
        `UPDATE "conversation_turn_queue" SET "kind" = 'unknown' WHERE "id" = ?`,
        `UPDATE "conversation_turn_queue" SET "channel" = 'discord' WHERE "id" = ?`,
        `UPDATE "conversation_turn_queue" SET "attempts" = -1 WHERE "id" = ?`,
            `UPDATE "conversation_turn_queue" SET "payloadJson" = '' WHERE "id" = ?`,
        // processing without a lease
        `UPDATE "conversation_turn_queue" SET "status" = 'processing' WHERE "id" = ?`,
        // terminal without a finish timestamp
        `UPDATE "conversation_turn_queue" SET "status" = 'completed' WHERE "id" = ?`,
        // a result on a non-completed row
            `UPDATE "conversation_turn_queue" SET "resultJson" = '{"ok":true}' WHERE "id" = ?`,
    ]) {
        await assert.rejects(
            dataSource.query(statement, [entry.id]),
            /CHECK constraint failed/,
            statement,
        );
    }

    await assert.rejects(
        entries.enqueue(enqueueInput({idempotencyKey: 'k1'})).then(async (result) => {
            if (!result.created) throw new Error('unique conflict was swallowed');
        }),
        /unique conflict was swallowed/,
    );
});

void test('a duplicate idempotency key is recognised as a unique conflict', () => {
    assert.equal(
        isConversationTurnUniqueConflict(
            new Error('UNIQUE constraint failed: conversation_turn_queue.idempotencyKey'),
        ),
        true,
    );
    assert.equal(isConversationTurnUniqueConflict(new Error('unrelated')), false);
});

void test('public history reads recent completed text without executions, future turns or other destinations', async () => {
    const sharedDestination = destination({channel: 'slack', channelId: 'C1', threadId: '1', tenantId: 'T1', isDirectMessage: false});
    const add = async (index: number, overrides: Partial<ConversationTurnEnqueueInput> = {}) => {
        const saved = await entries.enqueue(enqueueInput({idempotencyKey: `history-${index}`, conversationKey: 'shared',
            destination: sharedDestination,
            payloadJson: JSON.stringify({kind: 'user_messages', message: {messageId: String(index), text: 'x'.repeat(20_000), attachments: []}}),
            ...overrides}));
        await dataSource.getRepository(ConversationTurnQueueEntity).update({id: saved.entry.id}, {
            status: 'completed', finishedAt: NOW,
            resultJson: JSON.stringify({delivery: 'assistant', postedMessageId: `${index}.5`, outputText: 'visible reply', agentSessionId: 'private-session'}),
            executionJson: JSON.stringify({credentials: 'never-projected'}), executedAt: NOW,
        });
        return saved.entry;
    };
    for (let index = 1; index <= 20; index += 1) await add(index);
    await add(21, {destination: {...sharedDestination, tenantId: 'other'}});
    await add(22, {destination: {...sharedDestination, threadId: 'other'}});
    await add(23, {destination: {...sharedDestination, isDirectMessage: true}});
    const boundary = await entries.enqueue(enqueueInput({idempotencyKey: 'boundary', conversationKey: 'shared', destination: sharedDestination}));
    await add(24);
    const history = await entries.recentPublicHistory(boundary.entry.id, 'shared');
    assert.equal(history.length, 12);
    assert.deepEqual(history.map((row) => row.messageId), Array.from({length: 12}, (_, index) => String(index + 9)));
    assert.equal(history[0].text.length, 4096);
    assert.equal(history[0].outputText, 'visible reply');
    assert.doesNotMatch(JSON.stringify(history), /private-session|never-projected/);
    assert.deepEqual(await entries.recentPublicHistory(boundary.entry.id, 'foreign-key'), []);
    const privateBoundary = await entries.enqueue(enqueueInput({idempotencyKey: 'dm-boundary', conversationKey: 'shared', destination: {...sharedDestination, isDirectMessage: true}}));
    assert.deepEqual(await entries.recentPublicHistory(privateBoundary.entry.id, 'shared'), []);
});

void test('public history omits undelivered assistant output and malformed payloads', async () => {
    const sharedDestination = destination({channel: 'slack', channelId: 'C1', threadId: '1', isDirectMessage: false});
    for (const [id, payloadJson, postedMessageId] of [
        ['not-posted', '{"message":{"messageId":"1","text":"public request"}}', null],
        ['corrupt', 'invalid JSON', '2'],
    ] as const) {
        const row = await entries.enqueue(enqueueInput({idempotencyKey: id, destination: sharedDestination, payloadJson}));
        await dataSource.getRepository(ConversationTurnQueueEntity).update({id: row.entry.id}, {
            status: 'completed', finishedAt: NOW,
            resultJson: JSON.stringify({delivery: 'assistant', postedMessageId, outputText: 'unpublished text'}),
        });
    }
    const boundary = await entries.enqueue(enqueueInput({idempotencyKey: 'boundary', destination: sharedDestination}));
    const history = await entries.recentPublicHistory(boundary.entry.id, CONVERSATION);
    assert.deepEqual(history, [{externalUserId: '42', messageId: '1', text: 'public request', postedMessageId: null, outputText: null}]);
});

function destination(
    overrides: Partial<ConversationTurnDestination> = {},
): ConversationTurnDestination {
    return {
        channel: 'telegram',
        channelId: '100',
        threadId: null,
        externalUserId: '42',
        userId: 'telegram:42',
        tenantId: null,
        isDirectMessage: true,
        ...overrides,
    };
}

function enqueueInput(overrides: Partial<ConversationTurnEnqueueInput> & {
    idempotencyKey: string;
    kind?: ConversationTurnKind;
}): ConversationTurnEnqueueInput {
    return {
        id: randomUUID(),
        conversationKey: CONVERSATION,
        kind: 'user_messages',
        destination: destination(),
        payloadJson: '{"kind":"user_messages","message":{"messageId":"m","eventId":null,"text":"x","createdAt":null,"attachments":[]}}',
        expiresAt: new Date(NOW.getTime() + CONVERSATION_TURN_RETENTION_MS),
        ...overrides,
    };
}

function claimInput(overrides: Partial<{
    leaseOwnerId: string;
    now: Date;
    leaseMs: number;
    limit: number;
    channels: readonly ('slack' | 'telegram')[];
}> = {}) {
    return {
        leaseOwnerId: 'worker-1',
        now: NOW,
        leaseMs: 60_000,
        limit: 8,
        channels: ['telegram' as const, 'slack' as const],
        ...overrides,
    };
}
