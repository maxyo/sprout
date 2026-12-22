import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {EventEmitter2} from '@nestjs/event-emitter';
import {TOOL_METADATA_KEY, type McpToolContext, type ToolMetadata} from '@sprout/sdk';
import {DataSource} from 'typeorm';
import {WorkflowCommunicationToolsGroup} from '../../../src/features/workflows/communication/workflow-communication-tools.group';
import {WorkflowCommunicationMessageEntity} from '../../../src/features/workflows/entities/workflow-communication-message.entity';

let dataSource: DataSource;
let tools: WorkflowCommunicationToolsGroup;

before(async () => {
    dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [WorkflowCommunicationMessageEntity],
        synchronize: true,
    });
    await dataSource.initialize();
    tools = new WorkflowCommunicationToolsGroup(
        dataSource.getRepository(WorkflowCommunicationMessageEntity),
        new EventEmitter2(),
    );
});

after(async () => {
    await dataSource.destroy();
});

void test('workflow communication tools publish exact agent-only descriptors', () => {
    const expected = {
        sendMessage: {effect: 'mutation', idempotent: false, approvalFloor: 'none'},
        readMessages: {effect: 'read', idempotent: true, approvalFloor: undefined},
        waitForMessage: {effect: 'read', idempotent: true, approvalFloor: undefined},
    } as const;
    for (const [method, traits] of Object.entries(expected)) {
        const meta = Reflect.getMetadata(
            TOOL_METADATA_KEY,
            WorkflowCommunicationToolsGroup.prototype,
            method,
        ) as ToolMetadata | undefined;
        assert.ok(meta);
        assert.ok(meta.input);
        assert.ok(meta.output);
        assert.equal(meta.effect, traits.effect);
        assert.equal(meta.idempotent, traits.idempotent);
        assert.equal(meta.approvalFloor, traits.approvalFloor);
        assert.deepEqual(meta.surfaces, ['agent']);
    }
});

void test('workflow agents exchange durable messages in explicitly granted rooms', async () => {
    const alice = context('alice', ['architecture', 'delivery']);
    const bob = context('bob', ['architecture']);

    const sent = await tools.sendMessage({
        room: 'architecture',
        message: 'Prefer the simpler boundary.',
    }, alice);
    assert.deepEqual(sent, {
        message: {
            id: 1,
            agent: 'alice',
            message: 'Prefer the simpler boundary.',
            createdAt: assertString(sent, 'message', 'createdAt'),
        },
    });
    const persisted = await dataSource.getRepository(
        WorkflowCommunicationMessageEntity,
    ).findOneByOrFail({id: 1});
    assert.equal(persisted.body, 'Prefer the simpler boundary.');

    const read = await tools.readMessages({
        room: 'architecture',
        afterMessageId: 0,
        limit: 50,
        includeOwn: false,
    }, bob);
    assert.deepEqual(read, {
        messages: [{
            id: 1,
            agent: 'alice',
            message: 'Prefer the simpler boundary.',
            createdAt: assertString(read, 'messages', 0, 'createdAt'),
        }],
        nextMessageId: 1,
    });

    await assert.rejects(
        tools.readMessages({
            room: 'delivery',
            afterMessageId: 0,
            limit: 50,
            includeOwn: false,
        }, bob),
        /not granted/u,
    );
});

void test('wait_for_message wakes on another agents durable message', async () => {
    const alice = context('alice', ['debate']);
    const bob = context('bob', ['debate']);
    const waiting = tools.waitForMessage({
        room: 'debate',
        afterMessageId: 0,
        limit: 50,
        includeOwn: false,
        timeoutMs: 2_000,
    }, alice);

    await tools.sendMessage({room: 'debate', message: 'Counterpoint.'}, bob);
    const result = await waiting;
    assert.ok(isRecord(result));
    assert.equal(result.status, 'messages');
    assert.ok(Array.isArray(result.messages));
    assert.equal(result.messages.length, 1);
    assert.deepEqual(result.messages[0], {
        id: 2,
        agent: 'bob',
        message: 'Counterpoint.',
        createdAt: assertString(result, 'messages', 0, 'createdAt'),
    });
    assert.equal(result.nextMessageId, 2);
});

void test('wait_for_message returns its unchanged cursor on timeout', async () => {
    const result = await tools.waitForMessage({
        room: 'silent',
        afterMessageId: 42,
        limit: 10,
        includeOwn: false,
        timeoutMs: 5,
    }, context('observer', ['silent']));
    assert.deepEqual(result, {
        status: 'timeout',
        messages: [],
        nextMessageId: 42,
    });
});

function context(agentName: string, rooms: readonly string[]): McpToolContext {
    return {
        origin: {kind: 'agent', agentName},
        workflowRun: {
            id: '11111111-1111-4111-8111-111111111111',
            workflowName: 'debate',
            nodeId: `${agentName}-step`,
            communication: {rooms},
        },
    };
}

function assertString(value: unknown, ...path: Array<string | number>): string {
    let current = value;
    for (const segment of path) {
        assert.ok(isRecord(current) || Array.isArray(current));
        current = current[segment as never];
    }
    if (typeof current !== 'string') throw new TypeError('Expected string value.');
    return current;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
