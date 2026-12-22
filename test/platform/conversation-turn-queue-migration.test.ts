import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {FreshBaseline1786300000000} from '../../src/platform/persistence/migrations/1786300000000-fresh-baseline';
import {
    AddConversationTurnQueue1786472000000,
} from '../../src/platform/persistence/migrations/1786472000000-add-conversation-turn-queue';
import {
    AddConversationTurnExecutionStage1786473000000,
} from '../../src/platform/persistence/migrations/1786473000000-add-conversation-turn-execution-stage';
import {
    ConversationTurnQueueEntity,
} from '../../src/features/channels/core/queue/conversation-turn-queue.entity';

const EXPECTED_COLUMNS = [
    'sequence',
    'id',
    'idempotencyKey',
    'conversationKey',
    'kind',
    'channel',
    'channelId',
    'threadId',
    'externalUserId',
    'userId',
    'tenantId',
    'isDirectMessage',
    'payloadJson',
    'status',
    'stage',
    'attempts',
    'leaseEpoch',
    'batchId',
    'leaseOwnerId',
    'leaseToken',
    'leaseExpiresAt',
    'agentRunId',
    'executionJson',
    'executedAt',
    'resultJson',
    'errorCode',
    'errorMessage',
    'startedAt',
    'finishedAt',
    'expiresAt',
    'createdAt',
    'updatedAt',
];

void test('the execution stage migration extends an already created queue table', async () => {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        migrations: [FreshBaseline1786300000000, AddConversationTurnQueue1786472000000],
        migrationsRun: true,
        synchronize: false,
    });
    await dataSource.initialize();
    try {
        // A row written before the upgrade must survive it: the queue holds unanswered messages.
        await dataSource.query(`
            INSERT INTO "conversation_turn_queue" (
                "id", "idempotencyKey", "conversationKey", "kind", "channel", "channelId",
                "threadId", "externalUserId", "userId", "tenantId", "isDirectMessage",
                "payloadJson", "status", "expiresAt"
            ) VALUES (
                'turn-1', 'telegram:event:1', 'telegram:dm:42', 'user_messages', 'telegram', '100',
                NULL, '42', 'telegram:42', NULL, 1,
                '{"messages":[{"text":"pending turn"}]}', 'pending', '2099-01-01 00:00:00'
            )
        `);

        await new AddConversationTurnExecutionStage1786473000000()
            .up(dataSource.createQueryRunner());

        const columns = await dataSource.query(
            'PRAGMA table_info("conversation_turn_queue")',
        ) as Array<{name: string}>;
        assert.deepEqual(columns.map(({name}) => name), EXPECTED_COLUMNS);

        const rows = await dataSource.query(
            'SELECT "id", "stage", "executionJson", "payloadJson" FROM "conversation_turn_queue"',
        ) as Array<{id: string; stage: string; executionJson: string | null; payloadJson: string}>;
        assert.deepEqual(rows, [{
            id: 'turn-1', stage: 'queued', executionJson: null,
            payloadJson: '{"messages":[{"text":"pending turn"}]}',
        }]);

        const indexes = await dataSource.query(
            'PRAGMA index_list("conversation_turn_queue")',
        ) as Array<{name: string; unique: number}>;
        assert.deepEqual(
            indexes
                .filter(({name}) => name.startsWith('UQ_conversation_turn_queue'))
                .map(({name, unique}) => ({name, unique}))
                .sort((left, right) => left.name.localeCompare(right.name)),
            [
                {name: 'UQ_conversation_turn_queue_id', unique: 1},
                {name: 'UQ_conversation_turn_queue_idempotency_key', unique: 1},
            ],
        );

        // The rebuilt table keeps the multi-column invariants an ALTER could not have carried.
        await assert.rejects(
            dataSource.query(
                `UPDATE "conversation_turn_queue" SET "executionJson" = '{}'`,
            ),
            /CHECK constraint failed/,
        );
        await assert.rejects(
            dataSource.query(`UPDATE "conversation_turn_queue" SET "stage" = 'unknown'`),
            /CHECK constraint failed/,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('the migrated schema matches the one the entity creates from scratch', async () => {
    const migrated = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        migrations: [
            FreshBaseline1786300000000,
            AddConversationTurnQueue1786472000000,
            AddConversationTurnExecutionStage1786473000000,
        ],
        migrationsRun: true,
        synchronize: false,
    });
    const fresh = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [ConversationTurnQueueEntity],
        synchronize: true,
    });
    await migrated.initialize();
    await fresh.initialize();
    try {
        const columnsOf = async (source: DataSource): Promise<Array<[string, string, number]>> => {
            const rows = await source.query(
                'PRAGMA table_info("conversation_turn_queue")',
            ) as Array<{name: string; type: string; notnull: number}>;
            return rows.map(({name, type, notnull}) => [name, type.toLowerCase(), notnull]);
        };
        assert.deepEqual(await columnsOf(migrated), await columnsOf(fresh));
    } finally {
        await migrated.destroy();
        await fresh.destroy();
    }
});
