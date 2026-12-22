import assert from 'node:assert/strict';
import test from 'node:test';
import {z} from 'zod';
import {ReplayMessageSchema} from '../src/contracts';
import {buildReplayTurns} from '../src/replay';

const at = '2026-09-01T09:00:00Z';

function message(input: Partial<z.input<typeof ReplayMessageSchema>> & {
    id: string;
    session: string;
    turn: number;
    role: 'user' | 'assistant' | 'tool';
}): ReturnType<typeof ReplayMessageSchema.parse> {
    return ReplayMessageSchema.parse({
        principal: input.role === 'user' ? 'alice' : undefined,
        content: input.id,
        observedAt: at,
        ...input,
    });
}

void test('replay groups source messages into completed turns and preserves message coordinates', () => {
    const turns = buildReplayTurns([
        message({id: 'm1', session: 's-alpha', turn: 0, role: 'user'}),
        message({id: 'm2', session: 's-alpha', turn: 0, role: 'assistant'}),
        message({id: 'm3', session: 's-beta', turn: 0, role: 'user'}),
        message({id: 'm4', session: 's-beta', turn: 0, role: 'assistant'}),
        message({id: 'm5', session: 's-alpha', turn: 1, role: 'user'}),
        message({id: 'm6', session: 's-alpha', turn: 1, role: 'assistant'}),
    ]);

    assert.deepEqual(turns.map((turn) => ({
        id: turn.turnId,
        sessionNumber: turn.sessionNumber,
        messages: turn.messages.map((item) => `${String(item.messageNumber)}:${item.id}`),
    })), [
        {id: 's-alpha:turn:0', sessionNumber: 1, messages: ['1:m1', '2:m2']},
        {id: 's-beta:turn:0', sessionNumber: 2, messages: ['1:m3', '2:m4']},
        {id: 's-alpha:turn:1', sessionNumber: 1, messages: ['3:m5', '4:m6']},
    ]);
});

void test('replay rejects shapes that the completed-turn endpoint cannot represent', () => {
    assert.throws(() => buildReplayTurns([
        message({id: 'assistant', session: 's', turn: 0, role: 'assistant'}),
        message({id: 'user', session: 's', turn: 0, role: 'user'}),
    ]), /non-terminal assistant/u);
    assert.throws(() => buildReplayTurns([
        message({id: 'tool', session: 's', turn: 0, role: 'tool'}),
    ]), /unsupported role/u);
    assert.throws(() => buildReplayTurns([
        message({id: 'user', session: 's', turn: 0, role: 'user'}),
    ]), /exactly one assistant/u);
});

void test('replay requires one channel address for the whole completed turn', () => {
    assert.throws(() => buildReplayTurns([
        message({
            id: 'channel',
            session: 's',
            turn: 0,
            role: 'user',
            channel: {kind: 'thread', provider: 'slack', channelId: 'C1', threadId: 'T1'},
        }),
        message({id: 'plain', session: 's', turn: 0, role: 'assistant'}),
    ]), /mixes channel and non-channel/u);
    assert.throws(() => buildReplayTurns([
        message({
            id: 'first',
            session: 's',
            turn: 0,
            role: 'user',
            channel: {kind: 'channel', provider: 'slack', channelId: 'C1'},
        }),
        message({
            id: 'second',
            session: 's',
            turn: 0,
            role: 'assistant',
            channel: {kind: 'channel', provider: 'slack', channelId: 'C1'},
        }),
        message({
            id: 'third',
            session: 's',
            turn: 1,
            role: 'user',
            channel: {kind: 'channel', provider: 'slack', channelId: 'C2'},
        }),
        message({
            id: 'fourth',
            session: 's',
            turn: 1,
            role: 'assistant',
            channel: {kind: 'channel', provider: 'slack', channelId: 'C2'},
        }),
    ]), /changes channel coordinates/u);
});
